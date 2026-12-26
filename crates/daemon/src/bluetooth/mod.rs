pub mod accessory_setup;
pub mod ancs;
mod hci;
pub mod pairing;
mod phone_slot;

use crate::app::msgpack::{
    create_audio_data_event, create_audio_recording_started_event,
    create_audio_recording_stopped_event, create_daemon_ready_event, MsgPackMessage,
    MsgPackProtocolHandler, MAX_INBOUND_BUFFER,
};
use crate::audio;
use crate::{
    app::{AppMessage, AppMessagePriority},
    error::Result,
    http::WebSocketServer,
    iap2::{Iap2Connection, Iap2ConnectionOptions},
    system::config::Config,
};
use audio::{AudioCommand, AudioEvent, WakeWordCommand};
use base64::Engine;
use bluer::{
    rfcomm::{Profile, ReqError, Role, SocketAddr, Stream},
    Adapter, AdapterEvent, Address, Device, DeviceEvent, DeviceProperty, ErrorKind,
    InternalErrorKind, Session, Uuid,
};
use bytes::BytesMut;
use dbus::blocking::Connection;
use dbus::Path;
use futures::StreamExt;
use libnocturne::generated::bluetooth::{
    BluetoothConnectionEvent, BluetoothDeviceConnectRequest, BluetoothDeviceConnectResponse,
    BluetoothDeviceDisconnectRequest, BluetoothDeviceDisconnectResponse, BluetoothDeviceEvent,
    BluetoothDeviceUnpairRequest, BluetoothDeviceUnpairResponse, BluetoothPairingEvent,
};
use libnocturne::generated::bt_only::{AudioRecordingStartedEvent, AudioRecordingStoppedEvent};
use phone_slot::{promote_recent_pairing, DeviceGrant, PhoneSlot, FRESH_PAIR_WINDOW};
use serde::{Deserialize, Serialize};
use serde_json as json;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::signal::unix::{signal, SignalKind};
use tokio::sync::{broadcast, mpsc, Mutex};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tracing::{debug, error, info, warn};

pub struct GenericConnection {
    pub connection_id: String,
    pub device_address: Address,
    pub tx: mpsc::UnboundedSender<AppMessage>,
}

struct GenericConnectionIdentity {
    connection_id: String,
    device: Address,
}
const IAP2_RFCOMM_CHANNEL: u8 = 1;
const ANCS_SERVICE_UUID: Uuid = Uuid::from_u128(0x7905F431_B5CE_4E99_A40F_4B1E122D00D0);

const IAP2_RECONNECT_INITIAL_DELAY: Duration = Duration::from_secs(2);
const IAP2_RECONNECT_MAX_DELAY: Duration = Duration::from_secs(30);
const IAP2_HALF_OPEN_ATTEMPTS: u8 = 3;
const FRESH_PAIR_RETRY_DELAYS: [Duration; 3] = [
    Duration::from_secs(2),
    Duration::from_secs(4),
    Duration::from_secs(8),
];
const MACOS_POST_AUTH_PROBE_AT: Duration = Duration::from_secs(32);
const DEFAULT_ADAPTER_RETRY_INTERVAL: Duration = Duration::from_millis(250);
const MAX_ADAPTER_RETRY_INTERVAL: Duration = Duration::from_secs(5);
const ANDROID_WAKE_GRANT_TTL: Duration = Duration::from_secs(30);
const KNOWN_MACOS_CONNECTORS_PATH: &str = "/var/lib/nocturne/known-macos-connectors.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConnectionOutcome {
    Connected,
    WaitingForIos,
    WaitingForMacConnector,
    WaitingForAndroid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Iap2CandidateClassification {
    Candidate,
    Other,
    Incomplete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArmIap2ReconnectOutcome {
    Armed,
    AlreadyActive,
    NotPaired,
    Blocked,
    NotCandidate,
    IncompleteMetadata,
    Unavailable,
}

struct HalfOpenRepair {
    armed: bool,
    failed_rounds: u8,
}

impl HalfOpenRepair {
    fn new(known_iap2_peer: bool) -> Self {
        Self {
            armed: known_iap2_peer,
            failed_rounds: 0,
        }
    }

    fn should_disconnect(&mut self, le_only: bool, sessions_active: bool) -> bool {
        if !self.armed || !le_only || sessions_active {
            self.failed_rounds = 0;
            return false;
        }
        self.failed_rounds += 1;
        if self.failed_rounds < IAP2_HALF_OPEN_ATTEMPTS {
            return false;
        }
        self.armed = false;
        true
    }
}

fn typed_json<T: Serialize>(payload: T) -> json::Value {
    json::to_value(payload).unwrap_or_else(|_| json::json!({}))
}

fn remove_generic_connection(
    connections: &mut Vec<GenericConnection>,
    connection_id: &str,
    device: Address,
) -> bool {
    connections.retain(|connection| connection.connection_id != connection_id);
    connections
        .iter()
        .any(|connection| connection.device_address == device)
}

fn target_peer(message: &AppMessage) -> Option<String> {
    serde_json::from_slice::<json::Value>(&message.data)
        .ok()
        .and_then(|data| {
            data.get("_targetPeer")
                .and_then(|peer| peer.as_str())
                .map(ToOwned::to_owned)
        })
}

fn target_connection(message: &AppMessage) -> Option<String> {
    serde_json::from_slice::<json::Value>(&message.data)
        .ok()
        .and_then(|data| {
            data.get("_targetConnection")
                .and_then(|route| route.as_str())
                .map(ToOwned::to_owned)
        })
}

fn spp_connection_route(connection_id: &str) -> String {
    format!("spp:{connection_id}")
}

fn should_route_message(message: &AppMessage, route: &str, peer: Address) -> bool {
    if let Some(target) = target_connection(message) {
        return target == route;
    }

    match target_peer(message) {
        Some(target) => target == peer.to_string(),
        None => true,
    }
}

pub(crate) fn metadata_identifies_computer(
    icon: Option<&str>,
    class: Option<u32>,
    alias: Option<&str>,
    name: Option<&str>,
) -> bool {
    if icon == Some("computer") || class.map(|value| (value >> 8) & 0x1f) == Some(0x01) {
        return true;
    }

    [alias, name].into_iter().flatten().any(|value| {
        let lower = value.to_lowercase();
        lower.contains("macbook")
            || lower.contains("mac mini")
            || lower.contains("mac studio")
            || lower.contains("imac")
            || lower.contains("nocturne connector")
    })
}

struct Iap2ConnectionInputs {
    connections: Arc<Mutex<Vec<Iap2Connection>>>,
    generic_connections: Arc<Mutex<Vec<GenericConnection>>>,
    phone_slot: Arc<Mutex<PhoneSlot>>,
    adapter: Adapter,
    reconnects: Arc<Mutex<HashMap<Address, JoinHandle<()>>>>,
    recent_pairings: Arc<Mutex<HashMap<Address, Instant>>>,
    known_macos_connectors: KnownMacOSConnectors,
    ancs_manager: Option<ancs::AncsManager>,
    websocket_server: Option<Arc<WebSocketServer>>,
    audio_event_rx: broadcast::Receiver<AudioEvent>,
    audio_cmd_tx: mpsc::UnboundedSender<AudioCommand>,
    wakeword_pause_tx: mpsc::UnboundedSender<WakeWordCommand>,
    ota_cmd_tx: Option<mpsc::Sender<crate::ota::Command>>,
}

impl Iap2ConnectionInputs {
    fn fork(&self) -> Self {
        Self {
            connections: self.connections.clone(),
            generic_connections: self.generic_connections.clone(),
            phone_slot: self.phone_slot.clone(),
            adapter: self.adapter.clone(),
            reconnects: self.reconnects.clone(),
            recent_pairings: self.recent_pairings.clone(),
            known_macos_connectors: self.known_macos_connectors.clone(),
            ancs_manager: self.ancs_manager.clone(),
            websocket_server: self.websocket_server.clone(),
            audio_event_rx: self.audio_event_rx.resubscribe(),
            audio_cmd_tx: self.audio_cmd_tx.clone(),
            wakeword_pause_tx: self.wakeword_pause_tx.clone(),
            ota_cmd_tx: self.ota_cmd_tx.clone(),
        }
    }
}

#[derive(Clone)]
struct KnownMacOSConnectors {
    peers: Arc<Mutex<HashSet<Address>>>,
    path: Arc<PathBuf>,
}

#[derive(Deserialize, Serialize)]
struct PersistedMacOSConnectors {
    addresses: Vec<String>,
}

impl KnownMacOSConnectors {
    async fn load(path: PathBuf) -> Self {
        let peers = match tokio::fs::read(&path).await {
            Ok(data) => match serde_json::from_slice::<PersistedMacOSConnectors>(&data) {
                Ok(state) => state
                    .addresses
                    .into_iter()
                    .filter_map(|value| match Address::from_str(&value) {
                        Ok(address) => Some(address),
                        Err(error) => {
                            warn!(%value, %error, "Ignoring invalid persisted macOS connector address");
                            None
                        }
                    })
                    .collect(),
                Err(error) => {
                    warn!(%error, path = %path.display(), "Ignoring malformed macOS connector registry");
                    HashSet::new()
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => HashSet::new(),
            Err(error) => {
                warn!(%error, path = %path.display(), "Failed to load macOS connector registry");
                HashSet::new()
            }
        };
        Self {
            peers: Arc::new(Mutex::new(peers)),
            path: Arc::new(path),
        }
    }

    async fn contains(&self, address: Address) -> bool {
        self.peers.lock().await.contains(&address)
    }

    async fn remember(&self, address: Address) {
        let mut peers = self.peers.lock().await;
        if !peers.insert(address) {
            return;
        }
        if let Err(error) = self.persist(&peers).await {
            warn!(%address, %error, "Failed to persist learned macOS connector identity");
        } else {
            info!(%address, "Remembered macOS connector identity");
        }
    }

    async fn forget(&self, addresses: &[Address]) {
        let mut peers = self.peers.lock().await;
        let mut changed = false;
        for address in addresses {
            changed |= peers.remove(address);
        }
        if changed {
            if let Err(error) = self.persist(&peers).await {
                warn!(%error, "Failed to persist removal from macOS connector registry");
            }
        }
    }

    async fn persist(&self, peers: &HashSet<Address>) -> std::io::Result<()> {
        let Some(parent) = self.path.parent() else {
            return Err(std::io::Error::other("registry path has no parent"));
        };
        tokio::fs::create_dir_all(parent).await?;
        let mut addresses: Vec<_> = peers.iter().map(ToString::to_string).collect();
        addresses.sort_unstable();
        let data = serde_json::to_vec(&PersistedMacOSConnectors { addresses })
            .map_err(std::io::Error::other)?;
        let temporary = self.path.with_extension("json.tmp");
        tokio::fs::write(&temporary, data).await?;
        tokio::fs::rename(temporary, self.path.as_ref()).await
    }
}

struct ResolvedBluezDevice {
    device: Device,
    object_address: Address,
    canonical_address: Address,
}

struct BluezDeviceCandidate {
    object_address: Address,
    remote_address: Option<Address>,
    paired: bool,
    connected: bool,
}

fn select_device_address(
    requested: Address,
    candidates: &[BluezDeviceCandidate],
) -> Option<(Address, Address)> {
    let canonical_address = candidates
        .iter()
        .find(|candidate| candidate.object_address == requested)
        .and_then(|candidate| candidate.remote_address)
        .unwrap_or(requested);

    candidates
        .iter()
        .filter(|candidate| {
            candidate.remote_address.unwrap_or(candidate.object_address) == canonical_address
        })
        .max_by_key(|candidate| {
            (
                candidate.paired,
                candidate.connected,
                candidate.object_address == requested,
            )
        })
        .map(|candidate| (candidate.object_address, canonical_address))
}

fn name_identifies_ios_device(value: Option<&str>) -> bool {
    value.is_some_and(|name| {
        let normalized = name.trim().to_ascii_lowercase();
        normalized.contains("iphone") || normalized.contains("ipad") || normalized.contains("ipod")
    })
}

fn metadata_identifies_iap2_device(
    name: Option<&str>,
    alias: Option<&str>,
    cached_apple_service: bool,
) -> bool {
    cached_apple_service || name_identifies_ios_device(name) || name_identifies_ios_device(alias)
}

fn classify_iap2_metadata(
    name: Option<&str>,
    alias: Option<&str>,
    cached_apple_service: bool,
    metadata_ready: bool,
) -> Iap2CandidateClassification {
    if metadata_identifies_iap2_device(name, alias, cached_apple_service) {
        Iap2CandidateClassification::Candidate
    } else if metadata_ready {
        Iap2CandidateClassification::Other
    } else {
        Iap2CandidateClassification::Incomplete
    }
}

fn iap2_metadata_is_ready(name: Option<&str>, cached_service_count: Option<usize>) -> bool {
    name.is_some() || cached_service_count.is_some_and(|count| count > 0)
}

fn device_type_identifies_ios(device_type: &str) -> bool {
    matches!(
        device_type.trim().to_ascii_lowercase().as_str(),
        "ios" | "iphone" | "ipad" | "ipod"
    )
}

fn device_monitor_events(
    known: Vec<Address>,
    events: impl futures::Stream<Item = AdapterEvent>,
) -> impl futures::Stream<Item = (AdapterEvent, bool)> {
    let mut monitored = HashSet::new();
    let snapshot = known
        .into_iter()
        .map(|address| (AdapterEvent::DeviceAdded(address), true));
    futures::stream::iter(snapshot)
        .chain(events.map(|event| (event, false)))
        .filter(move |(event, _)| {
            let forward = match event {
                AdapterEvent::DeviceAdded(address) => monitored.insert(*address),
                AdapterEvent::DeviceRemoved(address) => {
                    monitored.remove(address);
                    true
                }
                _ => false,
            };
            std::future::ready(forward)
        })
}

fn iap2_reconnect_allowed(paired: bool, blocked: bool) -> bool {
    paired && !blocked
}

fn fresh_pair_retry_delay(attempt: usize, macos: bool, elapsed: Duration) -> Option<Duration> {
    if macos && attempt == FRESH_PAIR_RETRY_DELAYS.len() {
        return Some(
            MACOS_POST_AUTH_PROBE_AT
                .saturating_sub(elapsed)
                .max(FRESH_PAIR_RETRY_DELAYS[0]),
        );
    }
    FRESH_PAIR_RETRY_DELAYS.get(attempt).copied()
}

fn promote_map_key<T>(
    entries: &mut HashMap<Address, T>,
    old_address: Address,
    canonical_address: Address,
) -> bool {
    if old_address == canonical_address {
        return true;
    }
    if entries.contains_key(&canonical_address) {
        entries.remove(&old_address);
        return false;
    }
    if let Some(entry) = entries.remove(&old_address) {
        entries.insert(canonical_address, entry);
    }
    true
}

fn is_transient_adapter_startup_error(error: &bluer::Error) -> bool {
    matches!(error.kind, ErrorKind::NotFound | ErrorKind::NotReady)
        || matches!(
            &error.kind,
            ErrorKind::Internal(InternalErrorKind::DBus(name))
                if matches!(
                    name.as_str(),
                    "org.bluez.Error.Busy"
                        | "org.freedesktop.DBus.Error.ServiceUnknown"
                        | "org.freedesktop.DBus.Error.NameHasNoOwner"
                )
        )
}

#[derive(Debug, PartialEq, Eq)]
enum AdapterConfigurationStep<'a> {
    Powered(bool),
    Alias(&'a str),
    Discoverable(bool),
    Pairable(bool),
    DiscoverableTimeout(u32),
    PairableTimeout(u32),
}

fn adapter_configuration_steps(device_name: &str) -> [AdapterConfigurationStep<'_>; 6] {
    [
        AdapterConfigurationStep::Alias(device_name),
        AdapterConfigurationStep::Powered(true),
        AdapterConfigurationStep::Discoverable(false),
        AdapterConfigurationStep::Pairable(false),
        AdapterConfigurationStep::DiscoverableTimeout(0),
        AdapterConfigurationStep::PairableTimeout(0),
    ]
}

async fn configure_adapter(adapter: &Adapter, device_name: &str) -> bluer::Result<()> {
    for step in adapter_configuration_steps(device_name) {
        match step {
            AdapterConfigurationStep::Powered(powered) => adapter.set_powered(powered).await?,
            AdapterConfigurationStep::Alias(alias) => adapter.set_alias(alias.to_string()).await?,
            AdapterConfigurationStep::Discoverable(discoverable) => {
                adapter.set_discoverable(discoverable).await?
            }
            AdapterConfigurationStep::Pairable(pairable) => adapter.set_pairable(pairable).await?,
            AdapterConfigurationStep::DiscoverableTimeout(timeout) => {
                adapter.set_discoverable_timeout(timeout).await?
            }
            AdapterConfigurationStep::PairableTimeout(timeout) => {
                adapter.set_pairable_timeout(timeout).await?
            }
        }
    }
    Ok(())
}

async fn wait_for_ready_bluetooth(device_name: &str) -> (Session, Adapter) {
    let mut attempts = 0_u32;
    let mut retry_interval = DEFAULT_ADAPTER_RETRY_INTERVAL;

    loop {
        let result: bluer::Result<(Session, Adapter)> = async {
            let session = Session::new().await?;
            let adapter = session.default_adapter().await?;
            configure_adapter(&adapter, device_name).await?;
            Ok((session, adapter))
        }
        .await;

        match result {
            Ok((session, adapter)) => {
                if attempts > 0 {
                    info!(attempts, "Bluetooth adapter became ready");
                }
                return (session, adapter);
            }
            Err(error) => {
                attempts += 1;
                if attempts == 1 || attempts.is_power_of_two() {
                    let retry_ms = retry_interval.as_millis();
                    if is_transient_adapter_startup_error(&error) {
                        warn!(
                            %error,
                            attempts,
                            retry_ms,
                            "Bluetooth adapter is not ready; waiting for BlueZ"
                        );
                    } else {
                        warn!(
                            %error,
                            attempts,
                            retry_ms,
                            "Bluetooth initialization failed; retrying without stopping the daemon"
                        );
                    }
                }
                tokio::time::sleep(retry_interval).await;
                retry_interval =
                    std::cmp::min(retry_interval.saturating_mul(2), MAX_ADAPTER_RETRY_INTERVAL);
            }
        }
    }
}

pub struct BluetoothDaemon {
    session: Session,
    adapter: Adapter,
    device_name: String,
    accessory_setup: Option<accessory_setup::AccessorySetupBootstrap>,
    ancs_monitor: Option<ancs::AncsMonitor>,
    ancs_manager: Option<ancs::AncsManager>,
    recent_pairings: Arc<Mutex<HashMap<Address, Instant>>>,
    known_macos_connectors: KnownMacOSConnectors,
    connections: Arc<Mutex<Vec<Iap2Connection>>>,
    iap2_reconnects: Arc<Mutex<HashMap<Address, JoinHandle<()>>>>,
    generic_connections: Arc<Mutex<Vec<GenericConnection>>>,
    android_wake_grant: Arc<Mutex<Option<DeviceGrant>>>,
    /// Held while a session is admitted, so only one device can win.
    phone_slot: Arc<Mutex<PhoneSlot>>,
    ws_to_app_rx: Option<mpsc::UnboundedReceiver<AppMessage>>,
    websocket_server: Option<Arc<WebSocketServer>>,
    audio_event_rx: broadcast::Receiver<AudioEvent>,
    audio_cmd_tx: mpsc::UnboundedSender<AudioCommand>,
    wakeword_pause_tx: mpsc::UnboundedSender<WakeWordCommand>,
    ota_cmd_tx: Option<mpsc::Sender<crate::ota::Command>>,
}

impl BluetoothDaemon {
    pub async fn new(
        _config: Config,
        ws_to_app_rx: Option<mpsc::UnboundedReceiver<AppMessage>>,
        websocket_server: Option<Arc<WebSocketServer>>,
        audio_event_rx: broadcast::Receiver<AudioEvent>,
        audio_cmd_tx: mpsc::UnboundedSender<AudioCommand>,
        wakeword_pause_tx: mpsc::UnboundedSender<WakeWordCommand>,
        ota_cmd_tx: Option<mpsc::Sender<crate::ota::Command>>,
    ) -> Result<Self> {
        let device_name = crate::system::config::get_bluetooth_device_name().unwrap_or_else(|e| {
            warn!(
                "Failed to get dynamic device name, falling back to 'Nocturne': {}",
                e
            );
            "Nocturne".to_string()
        });
        let (session, adapter) = wait_for_ready_bluetooth(&device_name).await;

        info!("Using Bluetooth adapter: {}", adapter.name());
        info!("Set Bluetooth device name to: {}", device_name);

        if let Err(e) = pairing::start_agent_thread(websocket_server.clone()) {
            warn!("Failed to start Bluetooth pairing agent: {}", e);
        }

        let known_macos_connectors =
            KnownMacOSConnectors::load(PathBuf::from(KNOWN_MACOS_CONNECTORS_PATH)).await;

        Ok(BluetoothDaemon {
            session,
            adapter,
            device_name,
            accessory_setup: None,
            ancs_monitor: None,
            ancs_manager: None,
            recent_pairings: Arc::new(Mutex::new(HashMap::new())),
            known_macos_connectors,
            connections: Arc::new(Mutex::new(Vec::new())),
            iap2_reconnects: Arc::new(Mutex::new(HashMap::new())),
            generic_connections: Arc::new(Mutex::new(Vec::new())),
            android_wake_grant: Arc::new(Mutex::new(None)),
            phone_slot: Arc::new(Mutex::new(PhoneSlot::default())),
            ws_to_app_rx,
            websocket_server,
            audio_event_rx,
            audio_cmd_tx,
            wakeword_pause_tx,
            ota_cmd_tx,
        })
    }

    fn iap2_connection_inputs(&self) -> Iap2ConnectionInputs {
        Iap2ConnectionInputs {
            connections: self.connections.clone(),
            generic_connections: self.generic_connections.clone(),
            phone_slot: self.phone_slot.clone(),
            adapter: self.adapter.clone(),
            reconnects: self.iap2_reconnects.clone(),
            recent_pairings: self.recent_pairings.clone(),
            known_macos_connectors: self.known_macos_connectors.clone(),
            ancs_manager: self.ancs_manager.clone(),
            websocket_server: self.websocket_server.clone(),
            audio_event_rx: self.audio_event_rx.resubscribe(),
            audio_cmd_tx: self.audio_cmd_tx.clone(),
            wakeword_pause_tx: self.wakeword_pause_tx.clone(),
            ota_cmd_tx: self.ota_cmd_tx.clone(),
        }
    }

    async fn resolve_bluez_device(
        adapter: &Adapter,
        requested: Address,
    ) -> Option<ResolvedBluezDevice> {
        let object_addresses = adapter.device_addresses().await.ok()?;
        let mut candidates = Vec::with_capacity(object_addresses.len());

        for object_address in object_addresses {
            let Ok(device) = adapter.device(object_address) else {
                continue;
            };
            let remote_address = device.remote_address().await.ok();
            let (paired, connected) = tokio::join!(device.is_paired(), device.is_connected());
            candidates.push(BluezDeviceCandidate {
                object_address,
                remote_address,
                paired: paired.unwrap_or(false),
                connected: connected.unwrap_or(false),
            });
        }

        let (object_address, canonical_address) = select_device_address(requested, &candidates)?;
        let device = adapter.device(object_address).ok()?;

        Some(ResolvedBluezDevice {
            device,
            object_address,
            canonical_address,
        })
    }

    async fn canonical_address(adapter: &Adapter, address: Address) -> Address {
        Self::resolve_bluez_device(adapter, address)
            .await
            .map_or(address, |resolved| resolved.canonical_address)
    }

    async fn classify_iap2_candidate(device: &Device) -> Iap2CandidateClassification {
        match device.is_paired().await {
            Ok(true) => {}
            Ok(false) => return Iap2CandidateClassification::Other,
            Err(_) => return Iap2CandidateClassification::Incomplete,
        }

        let uuids = device.uuids().await;
        let cached_apple_service = matches!(
            &uuids,
            Ok(Some(uuids))
                if uuids.contains(&iap2_rs::IAP2_DEVICE_UUID)
                    || uuids.contains(&ANCS_SERVICE_UUID)
        );
        let name = device.name().await.ok().flatten();
        let alias = device.alias().await.ok();

        classify_iap2_metadata(
            name.as_deref(),
            alias.as_deref(),
            cached_apple_service,
            iap2_metadata_is_ready(
                name.as_deref(),
                match &uuids {
                    Ok(Some(uuids)) => Some(uuids.len()),
                    _ => None,
                },
            ),
        )
    }

    async fn device_is_iap2_candidate(device: &Device) -> bool {
        Self::classify_iap2_candidate(device).await == Iap2CandidateClassification::Candidate
    }

    async fn check_stale_advertisements(&self) {
        match self.adapter.active_advertising_instances().await {
            Ok(count) if count > 0 => {
                warn!(
                    "Detected {} active advertising instance(s) from a previous run. \
                     If BLE advertising misbehaves, restart bluetooth: \
                     sudo systemctl restart bluetooth",
                    count
                );
            }
            Ok(_) => {
                debug!("No stale advertisements detected");
            }
            Err(e) => {
                debug!("Could not check active advertising instances: {}", e);
            }
        }
    }

    pub async fn run(&mut self) -> Result<()> {
        self.check_stale_advertisements().await;

        self.start_listener().await?;

        self.start_device_monitor().await;

        self.kickoff_iap2_reconnects().await;

        info!("Bluetooth daemon running, waiting for connections...");

        if let Some(mut ws_rx) = self.ws_to_app_rx.take() {
            let connections = Arc::clone(&self.connections);
            let generic_connections = Arc::clone(&self.generic_connections);
            let websocket_server = self.websocket_server.clone();
            let android_wake_grant = self.android_wake_grant.clone();
            let connect_inputs = self.iap2_connection_inputs();
            let audio_cmd_tx = self.audio_cmd_tx.clone();
            let wakeword_pause_tx = self.wakeword_pause_tx.clone();
            tokio::spawn(async move {
                while let Some(ws_message) = ws_rx.recv().await {
                    debug!("Received WebSocket message: {:?}", ws_message);

                    if ws_message.protocol == "bluetooth.control" {
                        debug!("Processing bluetooth control message");

                        if let Ok(data) = serde_json::from_slice::<json::Value>(&ws_message.data) {
                            if let Some(method) = data.get("method").and_then(|m| m.as_str()) {
                                match method {
                                    "bluetooth.device.connect" => {
                                        let request = data
                                            .get("params")
                                            .cloned()
                                            .ok_or_else(|| "missing params".to_string())
                                            .and_then(|params| {
                                                serde_json::from_value::<
                                                    BluetoothDeviceConnectRequest,
                                                >(
                                                    params
                                                )
                                                .map_err(|e| e.to_string())
                                            });

                                        if let Ok(request) = request {
                                            let requested_channel = request.channel.unwrap_or(0);
                                            let requested_device_type =
                                                request.device_type.unwrap_or_default();
                                            let address_str = request.address;
                                            if let Ok(address) = Address::from_str(&address_str) {
                                                let connect_inputs = connect_inputs.fork();
                                                let ws_server_clone = websocket_server.clone();
                                                let msg_id = ws_message.id.clone();
                                                let address_str_clone = address_str.clone();
                                                let android_wake_grant_clone =
                                                    android_wake_grant.clone();

                                                tokio::spawn(async move {
                                                    let connect_result =
                                                        BluetoothDaemon::connect_to_device(
                                                            address,
                                                            requested_channel,
                                                            requested_device_type.as_str(),
                                                            connect_inputs,
                                                            android_wake_grant_clone.clone(),
                                                        )
                                                        .await;

                                                    match connect_result {
                                                    Ok(outcome) => match outcome {
                                                        ConnectionOutcome::Connected => {
                                                            info!(
                                                                "Successfully connected to {}",
                                                                address
                                                            );
                                                            if let Some(ws_server) =
                                                                &ws_server_clone
                                                            {
                                                                ws_server.send_response(
                                                                    msg_id,
                                                                    typed_json(BluetoothDeviceConnectResponse {
                                                                        status: "connected".to_string(),
                                                                        device: address_str_clone,
                                                                    }),
                                                                ).await;
                                                            }
                                                        }
                                                        ConnectionOutcome::WaitingForIos => {
                                                            info!(
                                                                "Waiting for iOS device {} to open iAP2",
                                                                address
                                                            );
                                                            if let Some(ws_server) =
                                                                &ws_server_clone
                                                            {
                                                                ws_server.send_response(
                                                                    msg_id,
                                                                    typed_json(BluetoothDeviceConnectResponse {
                                                                        status: "waiting_for_ios".to_string(),
                                                                        device: address_str_clone,
                                                                    }),
                                                                ).await;
                                                            }
                                                        }
                                                        ConnectionOutcome::WaitingForMacConnector => {
                                                            info!(
                                                                "Waiting for macOS connector {} to dial back over SPP",
                                                                address
                                                            );
                                                            if let Some(ws_server) =
                                                                &ws_server_clone
                                                            {
                                                                ws_server.send_response(
                                                                    msg_id,
                                                                    typed_json(BluetoothDeviceConnectResponse {
                                                                        status: "waiting_for_macos_connector".to_string(),
                                                                        device: address_str_clone,
                                                                    }),
                                                                ).await;
                                                            }
                                                        }
                                                        ConnectionOutcome::WaitingForAndroid => {
                                                            info!(
                                                                "Waiting for Android device {} to connect back over SPP",
                                                                address
                                                            );
                                                            if let Some(ws_server) =
                                                                &ws_server_clone
                                                            {
                                                                ws_server.send_response(
                                                                    msg_id,
                                                                    typed_json(BluetoothDeviceConnectResponse {
                                                                        status: "waiting_for_android".to_string(),
                                                                        device: address_str_clone,
                                                                    }),
                                                                ).await;
                                                            }
                                                        }
                                                    },
                                                    Err(e) => {
                                                        error!(
                                                            "Failed to connect to {}: {}",
                                                            address, e
                                                        );
                                                            if let Some(ws_server) =
                                                                &ws_server_clone
                                                            {
                                                                ws_server.send_response(
                                                                    msg_id,
                                                                    serde_json::json!({
                                                                        "error": format!("Connection failed: {}", e)
                                                                    }),
                                                                ).await;
                                                            }
                                                        }
                                                    }
                                                });
                                            } else {
                                                warn!("Invalid Bluetooth address: {}", address_str);
                                                if let Some(ws_server) = &websocket_server {
                                                    ws_server
                                                        .send_response(
                                                            ws_message.id,
                                                            serde_json::json!({
                                                                "error": "Invalid Bluetooth address"
                                                            }),
                                                        )
                                                        .await;
                                                }
                                            }
                                        } else if let Some(ws_server) = &websocket_server {
                                            ws_server
                                                .send_response(
                                                    ws_message.id,
                                                    json::json!({ "error": "Missing or invalid address parameter" }),
                                                )
                                                .await;
                                        }
                                    }
                                    "bluetooth.device.disconnect" => {
                                        let address_str = data
                                            .get("params")
                                            .cloned()
                                            .and_then(|params| {
                                                serde_json::from_value::<
                                                    BluetoothDeviceDisconnectRequest,
                                                >(
                                                    params
                                                )
                                                .ok()
                                            })
                                            .map(|request| request.address);

                                        let ws_server_clone = websocket_server.clone();
                                        let msg_id = ws_message.id.clone();

                                        match address_str {
                                            None => {
                                                warn!("Missing address in bluetooth.device.disconnect");
                                                if let Some(ws_server) = &websocket_server {
                                                    ws_server
                                                        .send_response(
                                                            ws_message.id,
                                                            serde_json::json!({
                                                                "error": "Missing address parameter"
                                                            }),
                                                        )
                                                        .await;
                                                }
                                            }
                                            Some(addr) => match Address::from_str(&addr) {
                                                Err(_) => {
                                                    warn!("Invalid Bluetooth address: {}", addr);
                                                    if let Some(ws_server) = &websocket_server {
                                                        ws_server.send_response(
                                                                ws_message.id,
                                                                serde_json::json!({
                                                                    "error": "Invalid Bluetooth address"
                                                                }),
                                                            ).await;
                                                    }
                                                }
                                                Ok(address) => {
                                                    let inputs = connect_inputs.fork();
                                                    tokio::spawn(async move {
                                                        match Self::disconnect_requested_peer(
                                                            address, &inputs,
                                                        )
                                                        .await
                                                        {
                                                            Ok(()) => {
                                                                info!(
                                                                    "Disconnected from {}",
                                                                    address
                                                                );
                                                                if let Some(ws_server) =
                                                                    &ws_server_clone
                                                                {
                                                                    ws_server.send_response(
                                                                        msg_id,
                                                                        typed_json(BluetoothDeviceDisconnectResponse {
                                                                            status: "disconnected".to_string(),
                                                                            device: addr,
                                                                        }),
                                                                    ).await;
                                                                }
                                                            }
                                                            Err(e) => {
                                                                error!(
                                                                    "Failed to disconnect {}: {}",
                                                                    address, e
                                                                );
                                                                if let Some(ws_server) =
                                                                    &ws_server_clone
                                                                {
                                                                    ws_server.send_response(
                                                                            msg_id,
                                                                            serde_json::json!({
                                                                                "error": e.to_string()
                                                                            }),
                                                                        ).await;
                                                                }
                                                            }
                                                        }
                                                    });
                                                }
                                            },
                                        }
                                    }
                                    "bluetooth.device.unpair" | "bluetooth.device.forget" => {
                                        let address_str = data
                                            .get("params")
                                            .cloned()
                                            .and_then(|params| {
                                                serde_json::from_value::<
                                                        BluetoothDeviceUnpairRequest,
                                                    >(
                                                        params
                                                    )
                                                    .ok()
                                            })
                                            .map(|request| request.address);

                                        let ws_server_clone = websocket_server.clone();
                                        let msg_id = ws_message.id.clone();

                                        match address_str {
                                            None => {
                                                warn!("Missing address in bluetooth.device.unpair");
                                                if let Some(ws_server) = &websocket_server {
                                                    ws_server
                                                        .send_response(
                                                            ws_message.id,
                                                            serde_json::json!({
                                                                "error": "Missing address parameter"
                                                            }),
                                                        )
                                                        .await;
                                                }
                                            }
                                            Some(addr) => match Address::from_str(&addr) {
                                                Err(_) => {
                                                    warn!("Invalid Bluetooth address: {}", addr);
                                                    if let Some(ws_server) = &websocket_server {
                                                        ws_server.send_response(
                                                                ws_message.id,
                                                                serde_json::json!({
                                                                    "error": "Invalid Bluetooth address"
                                                                }),
                                                            ).await;
                                                    }
                                                }
                                                Ok(address) => {
                                                    let inputs = connect_inputs.fork();
                                                    tokio::spawn(async move {
                                                        match Self::unpair_device(address, &inputs)
                                                            .await
                                                        {
                                                            Ok(()) => {
                                                                info!("Unpaired {}", address);
                                                                if let Some(ws_server) =
                                                                    &ws_server_clone
                                                                {
                                                                    ws_server.send_response(
                                                                            msg_id,
                                                                            typed_json(BluetoothDeviceUnpairResponse {
                                                                                status: "unpaired".to_string(),
                                                                                device: addr,
                                                                            }),
                                                                        ).await;
                                                                }
                                                            }
                                                            Err(e) => {
                                                                error!(
                                                                    "Failed to unpair {}: {}",
                                                                    address, e
                                                                );
                                                                if let Some(ws_server) =
                                                                    &ws_server_clone
                                                                {
                                                                    ws_server.send_response(
                                                                            msg_id,
                                                                            serde_json::json!({
                                                                                "error": e.to_string()
                                                                            }),
                                                                        ).await;
                                                                }
                                                            }
                                                        }
                                                    });
                                                }
                                            },
                                        }
                                    }
                                    _ => {
                                        warn!("Unknown bluetooth control method: {}", method);
                                    }
                                }
                            }
                        }
                        continue;
                    }

                    if let Ok(data) = serde_json::from_slice::<json::Value>(&ws_message.data) {
                        if let Some(method) = data.get("method").and_then(|m| m.as_str()) {
                            if method == "voice.cancel" {
                                debug!(
                                    "Voice cancel requested; stopping audio capture before routing to phone"
                                );
                                let _ = audio_cmd_tx.send(AudioCommand::Stop);
                            }
                            if method == "audio.record.start" {
                                let (ack_tx, ack_rx) = tokio::sync::oneshot::channel();
                                let _ = wakeword_pause_tx.send(WakeWordCommand::Pause {
                                    ack: Some(ack_tx),
                                    persist: false,
                                });
                                match tokio::time::timeout(
                                    std::time::Duration::from_secs(1),
                                    ack_rx,
                                )
                                .await
                                {
                                    Ok(Ok(())) => {}
                                    _ => warn!("Wakeword pause ack timed out, proceeding anyway"),
                                }
                                let _ = audio_cmd_tx.send(AudioCommand::Start);
                                if let Some(ws_server) = &websocket_server {
                                    ws_server
                                        .send_response(
                                            ws_message.id.clone(),
                                            serde_json::json!({ "status": "recording" }),
                                        )
                                        .await;
                                }
                                continue;
                            }
                            if method == "audio.record.stop" {
                                let _ = audio_cmd_tx.send(AudioCommand::Stop);
                                if let Some(ws_server) = &websocket_server {
                                    ws_server
                                        .send_response(
                                            ws_message.id.clone(),
                                            serde_json::json!({ "status": "idle" }),
                                        )
                                        .await;
                                }
                                continue;
                            }
                            if method == "wakeword.pause" {
                                let _ = wakeword_pause_tx.send(WakeWordCommand::Pause {
                                    ack: None,
                                    persist: true,
                                });
                                if let Some(ws_server) = &websocket_server {
                                    ws_server
                                        .send_response(
                                            ws_message.id.clone(),
                                            serde_json::json!({ "status": "paused" }),
                                        )
                                        .await;
                                }
                                continue;
                            }
                            if method == "wakeword.resume" {
                                let _ = wakeword_pause_tx
                                    .send(WakeWordCommand::Resume { persist: true });
                                if let Some(ws_server) = &websocket_server {
                                    ws_server
                                        .send_response(
                                            ws_message.id.clone(),
                                            serde_json::json!({ "status": "resumed" }),
                                        )
                                        .await;
                                }
                                continue;
                            }
                        }
                    }

                    let conns = connections.lock().await;
                    let mut success_count = 0;
                    for conn in conns.iter() {
                        if !should_route_message(
                            &ws_message,
                            &conn.route_id(),
                            conn.device_address(),
                        ) {
                            continue;
                        }
                        if let Err(e) = conn.send_websocket_message(ws_message.clone()).await {
                            warn!("Failed to send WebSocket message to iAP2 connection: {}", e);
                        } else {
                            debug!("Successfully routed WebSocket message to iAP2 connection");
                            success_count += 1;
                        }
                    }
                    drop(conns);

                    let generic_conns = generic_connections.lock().await;
                    for conn in generic_conns.iter() {
                        if !should_route_message(
                            &ws_message,
                            &spp_connection_route(&conn.connection_id),
                            conn.device_address,
                        ) {
                            continue;
                        }
                        if let Err(e) = conn.tx.send(ws_message.clone()) {
                            warn!("Failed to send WebSocket message to SPP connection: {}", e);
                        } else {
                            debug!("Successfully routed WebSocket message to SPP connection");
                            success_count += 1;
                        }
                    }
                    drop(generic_conns);

                    if success_count > 0 {
                        debug!(
                            "Broadcast WebSocket message to {} connection(s)",
                            success_count
                        );
                    }
                }
            });
        }
        let mut sigint =
            signal(SignalKind::interrupt()).map_err(crate::error::NocturnedError::Io)?;
        let mut sigterm =
            signal(SignalKind::terminate()).map_err(crate::error::NocturnedError::Io)?;

        tokio::select! {
            _ = sigint.recv() => {
                info!("Received SIGINT, shutting down...");
            }
            _ = sigterm.recv() => {
                info!("Received SIGTERM, shutting down...");
            }
        }

        self.cleanup().await?;

        Ok(())
    }

    async fn kickoff_iap2_reconnects(&self) {
        let addresses = match self.adapter.device_addresses().await {
            Ok(addrs) => addrs,
            Err(e) => {
                warn!(
                    "Failed to enumerate devices for iAP2 reconnect kickoff: {}",
                    e
                );
                return;
            }
        };
        for address in addresses {
            Self::arm_iap2_reconnect(self.iap2_connection_inputs(), address, false).await;
        }
    }

    async fn start_listener(&mut self) -> Result<()> {
        self.register_accessory_setup_bootstrap().await;
        self.start_ancs_monitor();

        let accessory_uuid = iap2_rs::IAP2_ACCESSORY_UUID.to_string();

        info!("Registering iAP2 accessory profile");
        self.register_iap2_profile(&accessory_uuid).await?;
        info!("iAP2 accessory service UUID: {}", accessory_uuid);

        info!("Registering iAP2 device dial-in profile");
        self.register_iap2_client_profile().await?;
        info!("iAP2 device service UUID: {}", iap2_rs::IAP2_DEVICE_UUID);

        info!("Registering SPP profile for generic devices");
        self.register_spp_profile().await?;
        info!("SPP Service UUID: 00001101-0000-1000-8000-00805f9b34fb");

        self.register_bluetooth_agent().await?;
        if let Some(websocket_server) = &self.websocket_server {
            let discoverable = websocket_server
                .restore_pairing_window(&self.adapter)
                .await?;
            info!(discoverable, "Restored requested Bluetooth pairing window");
        } else {
            self.adapter.set_discoverable(false).await?;
            self.adapter.set_pairable(false).await?;
        }

        Ok(())
    }

    fn start_ancs_monitor(&mut self) {
        let Some(websocket_server) = self.websocket_server.clone() else {
            debug!("ANCS monitor disabled because no WebSocket server is configured");
            return;
        };
        let (manager, monitor) = ancs::AncsMonitor::start(
            self.adapter.clone(),
            websocket_server,
            self.phone_slot.clone(),
            self.generic_connections.clone(),
        );
        self.ancs_manager = Some(manager);
        self.ancs_monitor = Some(monitor);
        info!("ANCS iPhone notification monitor started");
    }

    /// Registers the AccessorySetupKit GATT pairing service and its connectable
    /// advertisement. Bonded peers keep the advertisement alive so iOS can
    /// restore the LE link used by ANCS without reopening classic discovery.
    async fn register_accessory_setup_bootstrap(&mut self) {
        let device_name = self.device_name.clone();
        let device_serial =
            crate::system::config::get_serial_number().unwrap_or_else(|_| device_name.clone());
        match accessory_setup::AccessorySetupBootstrap::register(
            &self.adapter,
            accessory_setup::ReconnectAdvertising {
                slot: self.phone_slot.clone(),
                iap2: self.connections.clone(),
                spp: self.generic_connections.clone(),
            },
            &device_name,
            &device_serial,
        )
        .await
        {
            Ok(bootstrap) => {
                info!(
                    service_uuid = %accessory_setup::ACCESSORY_SETUP_SERVICE,
                    characteristic_uuid = %accessory_setup::ACCESSORY_SETUP_CHARACTERISTIC,
                    "AccessorySetupKit BLE bootstrap registered"
                );
                self.accessory_setup = Some(bootstrap);
            }
            Err(e) => {
                warn!(
                    error = %e,
                    "AccessorySetupKit BLE bootstrap unavailable; continuing without it"
                );
            }
        }
    }

    async fn start_device_monitor(&self) {
        let adapter = self.adapter.clone();
        let websocket_server = self.websocket_server.clone();
        let connection_inputs = self.iap2_connection_inputs();

        tokio::spawn(async move {
            match adapter.events().await {
                Ok(events) => {
                    info!("Device monitor started");
                    let known = adapter.device_addresses().await.unwrap_or_else(|error| {
                        warn!(%error, "Failed to enumerate existing Bluetooth devices");
                        Vec::new()
                    });
                    let mut events = device_monitor_events(known, events);
                    while let Some((event, existing)) = events.next().await {
                        match event {
                            AdapterEvent::DeviceAdded(address) => {
                                info!("Device added: {}", address);

                                if let Ok(device) = adapter.device(address) {
                                    let ws = websocket_server.clone();
                                    let inputs = connection_inputs.fork();
                                    tokio::spawn(async move {
                                        Self::monitor_device_events(
                                            device, address, ws, inputs, existing,
                                        )
                                        .await;
                                    });
                                }
                            }
                            AdapterEvent::DeviceRemoved(address) => {
                                info!("Device removed: {}", address);
                                connection_inputs
                                    .phone_slot
                                    .lock()
                                    .await
                                    .cancel_fresh_pair(address);
                                Self::cancel_iap2_reconnect(&connection_inputs.reconnects, address)
                                    .await;
                                pairing::pairing_finished(&address.to_string());
                                if let Some(ws) = &websocket_server {
                                    ws.broadcast_event(
                                        "bluetooth.device".to_string(),
                                        typed_json(BluetoothDeviceEvent {
                                            event: "removed".to_string(),
                                            device: address.to_string(),
                                        }),
                                    )
                                    .await;
                                }
                            }
                            _ => {}
                        }
                    }
                }
                Err(e) => {
                    error!("Failed to start device monitor: {}", e);
                }
            }
        });
    }

    async fn monitor_device_events(
        device: Device,
        address: Address,
        websocket_server: Option<Arc<WebSocketServer>>,
        connection_inputs: Iap2ConnectionInputs,
        existing: bool,
    ) {
        let previously_paired = existing && device.is_paired().await.unwrap_or(false);
        match device.events().await {
            Ok(mut events) => {
                let mut peer = device.remote_address().await.unwrap_or(address);
                if previously_paired {
                    connection_inputs
                        .phone_slot
                        .lock()
                        .await
                        .startup_bonds
                        .insert(peer);
                } else if device.is_paired().await.unwrap_or(false) {
                    Self::handle_pairing_state(
                        address,
                        true,
                        &websocket_server,
                        &connection_inputs,
                    )
                    .await;
                }
                if device.is_connected().await.unwrap_or(false) {
                    Self::reject_unsolicited_link(&connection_inputs, &device, peer).await;
                }

                while let Some(event) = events.next().await {
                    match event {
                        DeviceEvent::PropertyChanged(DeviceProperty::Paired(paired)) => {
                            Self::handle_pairing_state(
                                address,
                                paired,
                                &websocket_server,
                                &connection_inputs,
                            )
                            .await;
                        }
                        DeviceEvent::PropertyChanged(DeviceProperty::RemoteAddress(identity)) => {
                            peer = identity;
                        }
                        DeviceEvent::PropertyChanged(DeviceProperty::Connected(connected)) => {
                            info!("Device {} connected status changed: {}", peer, connected);
                            if connected {
                                Self::reject_unsolicited_link(&connection_inputs, &device, peer)
                                    .await;
                            } else {
                                pairing::pairing_finished(&address.to_string());
                            }
                            if let Some(ws) = &websocket_server {
                                ws.broadcast_event(
                                    "bluetooth.device".to_string(),
                                    typed_json(BluetoothDeviceEvent {
                                        event: if connected {
                                            "connected"
                                        } else {
                                            "disconnected"
                                        }
                                        .to_string(),
                                        device: peer.to_string(),
                                    }),
                                )
                                .await;
                            }
                        }
                        _ => {}
                    }
                }
                if peer != address
                    && Self::resolve_bluez_device(&connection_inputs.adapter, peer)
                        .await
                        .is_none()
                {
                    Self::cancel_iap2_reconnect(&connection_inputs.reconnects, peer).await;
                }
            }
            Err(e) => {
                debug!("Failed to monitor device {} events: {}", address, e);
            }
        }
    }

    async fn reject_unsolicited_link(
        inputs: &Iap2ConnectionInputs,
        device: &Device,
        peer: Address,
    ) {
        let slot = inputs.phone_slot.lock().await;
        let paired_at = inputs.recent_pairings.lock().await.get(&peer).copied();
        if !slot.disconnected.contains(&peer)
            && !slot.startup_bonds.contains(&peer)
            && paired_at.is_none()
        {
            return;
        }
        let peers = Self::connected_peers(inputs).await;
        if peers.contains(&peer) || !slot.must_yield(peer, &peers, paired_at) {
            return;
        }
        drop(slot);
        info!(%peer, "Disconnecting unsolicited Bluetooth link");
        if let Err(error) = device.disconnect().await {
            warn!(%peer, %error, "Failed to disconnect unsolicited Bluetooth link");
        }
    }

    async fn handle_pairing_state(
        object_address: Address,
        paired: bool,
        websocket_server: &Option<Arc<WebSocketServer>>,
        connection_inputs: &Iap2ConnectionInputs,
    ) {
        let canonical_address =
            Self::resolve_bluez_device(&connection_inputs.adapter, object_address)
                .await
                .map(|resolved| resolved.canonical_address)
                .unwrap_or(object_address);
        info!(
            %object_address,
            device = %canonical_address,
            paired,
            "Device paired status observed"
        );
        let recovery = {
            let mut slot = connection_inputs.phone_slot.lock().await;
            let mut recent_pairings = connection_inputs.recent_pairings.lock().await;
            slot.observe_pairing(
                &mut recent_pairings,
                object_address,
                canonical_address,
                paired,
            )
        };
        if paired {
            pairing::pairing_finished(&object_address.to_string());
            pairing::pairing_finished(&canonical_address.to_string());
            if recovery.is_none() {
                return;
            }
        }
        if !paired {
            for address in [object_address, canonical_address] {
                Self::cancel_iap2_reconnect(&connection_inputs.reconnects, address).await;
            }
            connection_inputs
                .known_macos_connectors
                .forget(&[object_address, canonical_address])
                .await;
        }
        if let Some(ws) = websocket_server {
            ws.broadcast_event(
                "bluetooth.pairing".to_string(),
                typed_json(BluetoothPairingEvent {
                    event: Some(if paired { "paired" } else { "unpaired" }.to_string()),
                    r#type: None,
                    device: canonical_address.to_string(),
                }),
            )
            .await;
        }
        if let Some(cancel) = recovery {
            let recovery_inputs = connection_inputs.fork();
            tokio::spawn(async move {
                Self::arm_fresh_pair_transport(recovery_inputs, canonical_address, cancel).await;
            });
        }
    }

    async fn register_iap2_profile(&self, accessory_uuid: &str) -> Result<()> {
        let uuid = Uuid::from_str(accessory_uuid).map_err(|e| {
            crate::error::NocturnedError::Config(format!("Invalid iAP2 UUID: {}", e))
        })?;

        let profile = Profile {
            uuid,
            service: Some(uuid),
            name: Some("iAP2".to_string()),
            role: Some(Role::Server),
            channel: Some(IAP2_RFCOMM_CHANNEL as u16),
            require_authentication: Some(false),
            require_authorization: Some(false),
            auto_connect: Some(true),
            service_record: Some(Self::create_sdp_record_xml(accessory_uuid)),
            version: Some(0x0102),
            ..Default::default()
        };

        self.spawn_iap2_profile_handler(profile, "accessory").await
    }

    async fn register_iap2_client_profile(&self) -> Result<()> {
        let profile = Profile {
            uuid: iap2_rs::IAP2_DEVICE_UUID,
            name: Some("iAP2 (device dial-in)".to_string()),
            role: Some(Role::Client),
            require_authentication: Some(false),
            require_authorization: Some(false),
            auto_connect: Some(true),
            ..Default::default()
        };

        self.spawn_iap2_profile_handler(profile, "device").await
    }

    async fn spawn_iap2_profile_handler(
        &self,
        profile: Profile,
        direction: &'static str,
    ) -> Result<()> {
        let handle = self.session.register_profile(profile).await?;
        let inputs = self.iap2_connection_inputs();

        tokio::spawn(async move {
            futures::pin_mut!(handle);
            while let Some(req) = handle.next().await {
                let transport_device = req.device();
                let device = Self::canonical_address(&inputs.adapter, transport_device).await;
                if Self::must_yield(&inputs, &*inputs.phone_slot.lock().await, device).await {
                    info!(%device, direction, "Rejecting unsolicited iAP2 connection");
                    req.reject(ReqError::Rejected);
                    continue;
                }

                match req.accept() {
                    Ok(stream) => {
                        info!(%transport_device, direction, "New iAP2 RFCOMM connection");

                        if let Err(e) = Self::establish_iap2_stream(
                            transport_device,
                            stream,
                            inputs.fork(),
                            true,
                        )
                        .await
                        {
                            error!("Failed to handle iAP2 connection: {}", e);
                        }
                    }
                    Err(e) => {
                        error!("Failed to accept iAP2 RFCOMM connection: {}", e);
                    }
                }
            }
        });

        Ok(())
    }

    async fn register_spp_profile(&self) -> Result<()> {
        let spp_uuid = Uuid::from_str("00001101-0000-1000-8000-00805f9b34fb").map_err(|e| {
            crate::error::NocturnedError::Config(format!("Invalid SPP UUID: {}", e))
        })?;

        let profile = Profile {
            uuid: spp_uuid,
            name: Some("Nocturne".to_string()),
            role: Some(Role::Server),
            channel: Some(2),
            require_authentication: Some(true),
            require_authorization: Some(false),
            auto_connect: Some(false),
            service_record: Some(self.create_spp_record_xml()),
            version: Some(0x0102),
            ..Default::default()
        };

        let session = self.session.clone();
        let generic_connections = self.generic_connections.clone();
        let websocket_server = self.websocket_server.clone();
        let android_wake_grant = self.android_wake_grant.clone();
        let adapter = self.adapter.clone();
        let audio_event_rx = self.audio_event_rx.resubscribe();
        let ota_cmd_tx = self.ota_cmd_tx.clone();
        let inputs = self.iap2_connection_inputs();

        let handle = session.register_profile(profile).await?;

        tokio::spawn(async move {
            futures::pin_mut!(handle);
            while let Some(req) = handle.next().await {
                let transport_device = req.device();
                let device = Self::canonical_address(&adapter, transport_device).await;
                let paired = match adapter.device(transport_device) {
                    Ok(remote) => remote.is_paired().await.unwrap_or(false),
                    Err(_) => false,
                };
                let wake_granted = {
                    let mut grant = android_wake_grant.lock().await;
                    let granted = grant.is_some_and(|grant| {
                        grant.address == device && grant.expires_at > Instant::now()
                    });
                    if grant.is_some_and(|grant| grant.expires_at <= Instant::now()) {
                        *grant = None;
                    }
                    granted
                };
                if !paired && !wake_granted {
                    info!(
                        "Rejecting SPP connection from {} because it is not paired and Android wake is not armed",
                        device
                    );
                    req.reject(ReqError::Rejected);
                    continue;
                }

                let mut phone_slot = inputs.phone_slot.lock().await;
                if Self::must_yield(&inputs, &phone_slot, device).await {
                    info!(%device, "Rejecting unsolicited SPP connection");
                    req.reject(ReqError::Rejected);
                    continue;
                }

                if paired {
                    info!("Accepting SPP connection from paired device {}", device);
                } else {
                    info!(
                        "Accepting SPP connection from {} (explicit wake grant)",
                        device
                    );
                }

                match req.accept() {
                    Ok(stream) => {
                        info!("New SPP connection from generic device: {}", device);

                        if wake_granted {
                            let mut grant = android_wake_grant.lock().await;
                            if grant.is_some_and(|grant| grant.address == device) {
                                *grant = None;
                            }
                        }

                        let ws_server = websocket_server.clone();
                        if let Some(ws) = &ws_server {
                            ws.broadcast_event(
                                "bluetooth.connection".to_string(),
                                typed_json(BluetoothConnectionEvent {
                                    event: "connection_established".to_string(),
                                    device: device.to_string(),
                                    connection_type: Some("generic".to_string()),
                                    device_type: None,
                                    channel: None,
                                    initiated_by: None,
                                }),
                            )
                            .await;
                        }

                        let (app_tx, app_rx) = mpsc::unbounded_channel::<AppMessage>();
                        let connection_id = uuid::Uuid::new_v4().to_string();

                        {
                            let mut conns = generic_connections.lock().await;
                            conns.push(GenericConnection {
                                connection_id: connection_id.clone(),
                                device_address: device,
                                tx: app_tx,
                            });
                        }

                        let generic_conns = generic_connections.clone();
                        let ws_clone = ws_server.clone();
                        let audio_rx = audio_event_rx.resubscribe();
                        let ota_cmd = ota_cmd_tx.clone();
                        tokio::spawn(async move {
                            Self::run_spp_msgpack_handler(
                                GenericConnectionIdentity {
                                    connection_id,
                                    device,
                                },
                                stream,
                                generic_conns,
                                ws_clone,
                                app_rx,
                                audio_rx,
                                ota_cmd,
                            )
                            .await;
                        });

                        phone_slot.session_started(device);
                        Self::disconnect_other_devices(&inputs, device).await;
                    }
                    Err(e) => {
                        error!("Failed to accept SPP connection: {}", e);
                    }
                }
            }
        });

        Ok(())
    }

    async fn run_spp_msgpack_handler(
        connection: GenericConnectionIdentity,
        mut stream: Stream,
        generic_connections: Arc<Mutex<Vec<GenericConnection>>>,
        websocket_server: Option<Arc<WebSocketServer>>,
        mut app_rx: mpsc::UnboundedReceiver<AppMessage>,
        mut audio_event_rx: broadcast::Receiver<AudioEvent>,
        ota_cmd_tx: Option<mpsc::Sender<crate::ota::Command>>,
    ) {
        let GenericConnectionIdentity {
            connection_id,
            device,
        } = connection;
        info!(
            "Starting MsgPack protocol handler for SPP device: {}",
            device
        );

        let mut handler = if let Some(ref ws) = websocket_server {
            MsgPackProtocolHandler::with_image_cache(Some(Arc::clone(ws)), ws.image_cache())
        } else {
            MsgPackProtocolHandler::new(None)
        };
        if let Some(ota_cmd_tx) = ota_cmd_tx {
            handler.set_ota_cmd_tx(ota_cmd_tx);
        }
        handler.set_connection_peer(device);
        let connection_route = spp_connection_route(&connection_id);
        handler.set_connection_route(connection_route.clone());

        let (session_tx, mut session_rx) = mpsc::unbounded_channel::<AppMessage>();
        handler.set_session_info(session_tx, 0).await;

        let app_ready_received = handler.app_ready_flag();
        let daemon_ready_interval = Duration::from_secs(3);
        let mut last_daemon_ready = std::time::Instant::now();

        Self::send_spp_daemon_ready(&mut stream).await;

        let mut audio_events_closed = false;

        let mut read_buf = [0u8; 4096];
        let mut input_buffer = SppLineBuffer::default();

        loop {
            tokio::select! {
                result = stream.read(&mut read_buf) => {
                    match result {
                        Ok(0) => {
                            info!("SPP connection closed by {}", device);
                            break;
                        }
                        Ok(n) => {
                            debug!("Received {} bytes from SPP device {}", n, device);
                            input_buffer.push(&read_buf[..n], device);

                            let mut write_error = false;
                            while let Some(b64_data) = input_buffer.next_line() {

                                let decoded = match base64::engine::general_purpose::STANDARD.decode(&b64_data) {
                                    Ok(d) => d,
                                    Err(e) => {
                                        error!("Failed to decode base64 from SPP: {}", e);
                                        continue;
                                    }
                                };

                                debug!("Decoded {} base64 bytes to {} raw bytes", b64_data.len(), decoded.len());

                                let msg = AppMessage {
                                    id: uuid::Uuid::new_v4().to_string(),
                                    protocol: "com.usenocturne.daemon".to_string(),
                                    session_id: 0,
                                    priority: AppMessagePriority::Normal,
                                    data: bytes::Bytes::from(decoded),
                                };

                                debug!("Calling handle_message for msg_id={}", msg.id);
                                let result = handler.handle_message(msg).await;
                                debug!("handle_message returned: is_ok={}, has_some={}",
                                    result.is_ok(),
                                    result.as_ref().map(|r| r.is_some()).unwrap_or(false));

                                match result {
                                    Ok(Some(response)) => {
                                        let b64_response = base64::engine::general_purpose::STANDARD.encode(&response.data);
                                        let b64_with_newline = format!("{}\n", b64_response);
                                        debug!("Sending {} bytes response as {} base64 chars", response.data.len(), b64_response.len());
                                        if let Err(e) = stream.write_all(b64_with_newline.as_bytes()).await {
                                            error!("Failed to write response to SPP stream: {}", e);
                                            write_error = true;
                                            break;
                                        }
                                        if let Err(e) = stream.flush().await {
                                            error!("Failed to flush SPP stream: {}", e);
                                        }
                                        debug!("Response sent and flushed to SPP");
                                    }
                                    Ok(None) => {
                                        debug!("handle_message returned Ok(None) - no response needed");
                                    }
                                    Err(e) => {
                                        error!("Error handling SPP message: {}", e);
                                    }
                                }
                            }
                            if write_error {
                                break;
                            }
                        }
                        Err(e) => {
                            info!("SPP connection error for {}: {}", device, e);
                            break;
                        }
                    }
                }

                Some(msg) = session_rx.recv() => {
                    debug!("Sending {} bytes to SPP device {}", msg.data.len(), device);
                    let b64_data = base64::engine::general_purpose::STANDARD.encode(&msg.data);
                    let b64_with_newline = format!("{}\n", b64_data);
                    if let Err(e) = stream.write_all(b64_with_newline.as_bytes()).await {
                        error!("Failed to write to SPP stream: {}", e);
                        break;
                    }
                    if let Err(e) = stream.flush().await {
                        error!("Failed to flush SPP stream: {}", e);
                    }
                }

                Some(msg) = app_rx.recv() => {
                    debug!("Forwarding app message to SPP device {}: {} bytes", device, msg.data.len());

                    let msgpack_message = match MsgPackProtocolHandler::outbound_app_message(msg.id.clone(), &msg.data) {
                        Ok(message) => message,
                        Err(err) => {
                            error!(%err, "Failed to encode app message for SPP");
                            continue;
                        }
                    };
                    if let MsgPackMessage::Call { method, .. } = &msgpack_message {
                            handler.mark_as_websocket_message(msg.id.clone());
                            handler.mark_method_for_message(msg.id.clone(), method.to_string());

                            if method == "spotify.image.fetch" {
                                if let Ok(parsed) = serde_json::from_slice::<json::Value>(&msg.data) {
                                    if let Some(url) = parsed.get("params")
                                    .and_then(|p| p.get("url"))
                                    .and_then(|u| u.as_str())
                                {
                                    handler.mark_as_image_request(msg.id.clone(), url.to_string());
                                    }
                                }
                            }
                    }

                    if let Ok(msgpack_data) = rmp_serde::to_vec_named(&msgpack_message) {
                        if let Ok(chunks) = MsgPackProtocolHandler::create_chunks(&msgpack_data) {
                            for chunk in chunks {
                                let b64_chunk = base64::engine::general_purpose::STANDARD.encode(&chunk);
                                let b64_with_newline = format!("{}\n", b64_chunk);
                                if let Err(e) = stream.write_all(b64_with_newline.as_bytes()).await {
                                    error!("Failed to write chunk to SPP stream: {}", e);
                                    break;
                                }
                            }
                            if let Err(e) = stream.flush().await {
                                error!("Failed to flush SPP stream: {}", e);
                            }
                        }
                    }
                }

                audio_event = audio_event_rx.recv(), if !audio_events_closed => {
                    match audio_event {
                        Ok(event) => {
                            let msg = match &event {
                                AudioEvent::Data { seq, opus_data, timestamp_ms } => {
                                    create_audio_data_event(*seq, opus_data, *timestamp_ms)
                                }
                                AudioEvent::Started { sample_rate, channels, frame_ms } => {
                                    create_audio_recording_started_event(AudioRecordingStartedEvent {
                                        sample_rate: *sample_rate,
                                        channels: *channels,
                                        frame_ms: *frame_ms,
                                        noise_suppressed: Some(true),
                                    })
                                }
                                AudioEvent::Stopped { reason, total_frames } => {
                                    create_audio_recording_stopped_event(AudioRecordingStoppedEvent {
                                        reason: reason.clone(),
                                        total_frames: *total_frames,
                                    })
                                }
                                AudioEvent::MicLevel { .. } => continue,
                            };
                            if let Ok(serialized) = rmp_serde::to_vec_named(&msg) {
                                if let Ok(chunks) = MsgPackProtocolHandler::create_chunks(&serialized) {
                                    for chunk in chunks {
                                        let b64_chunk = base64::engine::general_purpose::STANDARD.encode(&chunk);
                                        let b64_with_newline = format!("{}\n", b64_chunk);
                                        if let Err(e) = stream.write_all(b64_with_newline.as_bytes()).await {
                                            error!("Failed to write audio data to SPP stream: {}", e);
                                            break;
                                        }
                                    }
                                    let _ = stream.flush().await;
                                }
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(n)) => {
                            warn!("SPP audio event receiver lagged by {} messages", n);
                        }
                        Err(broadcast::error::RecvError::Closed) => {
                            debug!("Audio event channel closed for SPP handler");
                            audio_events_closed = true;
                        }
                    }
                }

                _ = tokio::time::sleep(Duration::from_millis(500)) => {
                    if !app_ready_received.load(std::sync::atomic::Ordering::Relaxed)
                        && last_daemon_ready.elapsed() >= daemon_ready_interval
                    {
                        Self::send_spp_daemon_ready(&mut stream).await;
                        last_daemon_ready = std::time::Instant::now();
                    }
                }
            }
        }

        let has_remaining_connection = {
            let mut conns = generic_connections.lock().await;
            remove_generic_connection(&mut conns, &connection_id, device)
        };

        if let Some(ws_server) = &websocket_server {
            ws_server.clear_app_ready_for_route(&connection_route).await;
        }

        if has_remaining_connection {
            info!(
                "SPP connection {} for {} closed while another connection remains active",
                connection_id, device
            );
        } else if let Some(ws_server) = &websocket_server {
            ws_server
                .broadcast_event(
                    "bluetooth.connection".to_string(),
                    typed_json(BluetoothConnectionEvent {
                        event: "connection_closed".to_string(),
                        device: device.to_string(),
                        connection_type: Some("android".to_string()),
                        device_type: None,
                        channel: None,
                        initiated_by: None,
                    }),
                )
                .await;
        }

        info!(
            "MsgPack protocol handler stopped for SPP device: {}",
            device
        );
    }

    async fn send_spp_daemon_ready(stream: &mut Stream) {
        let event = create_daemon_ready_event();

        if let Ok(serialized) = rmp_serde::to_vec_named(&event) {
            if let Ok(chunks) = MsgPackProtocolHandler::create_chunks(&serialized) {
                for chunk in chunks {
                    let b64_chunk = base64::engine::general_purpose::STANDARD.encode(&chunk);
                    let b64_with_newline = format!("{}\n", b64_chunk);
                    if let Err(e) = stream.write_all(b64_with_newline.as_bytes()).await {
                        error!("Failed to send daemon.ready over SPP: {}", e);
                        return;
                    }
                }
                if let Err(e) = stream.flush().await {
                    error!("Failed to flush SPP stream after daemon.ready: {}", e);
                }
                info!("Sent daemon.ready to Android over SPP");
            }
        }
    }

    fn create_sdp_record_xml(uuid: &str) -> String {
        format!(
            r#"<?xml version="1.0" encoding="UTF-8" ?>
<record>
    <attribute id="0x0001"><sequence><uuid value="{uuid}" /></sequence></attribute>
    <attribute id="0x0004"><sequence>
        <sequence><uuid value="0x0100" /></sequence>
        <sequence><uuid value="0x0003" /><uint8 value="0x{channel:02x}" /></sequence>
    </sequence></attribute>
    <attribute id="0x0005"><sequence><uuid value="0x1002" /></sequence></attribute>
    <attribute id="0x0006"><sequence>
        <uint16 value="0x656e" />
        <uint16 value="0x006a" />
        <uint16 value="0x0100" />
    </sequence></attribute>
    <attribute id="0x0008"><uint8 value="0xff" /></attribute>
    <attribute id="0x0009"><sequence>
        <sequence><uuid value="0x1101" /><uint16 value="0x0100" /></sequence>
    </sequence></attribute>
    <attribute id="0x0100"><text value="Wireless iAP" /></attribute>
</record>
"#,
            uuid = uuid,
            channel = IAP2_RFCOMM_CHANNEL,
        )
    }

    fn create_spp_record_xml(&self) -> String {
        let device_name = crate::system::config::get_bluetooth_device_name().unwrap_or_else(|e| {
            warn!(
                "Failed to get dynamic device name, falling back to 'Nocturne': {}",
                e
            );
            "Nocturne".to_string()
        });

        format!(
            r#"<?xml version="1.0" encoding="UTF-8" ?>
<record>
    <attribute id="0x0001">
        <sequence>
            <uuid value="0x1101" />
        </sequence>
    </attribute>
    <attribute id="0x0004">
        <sequence>
            <sequence>
                <uuid value="0x0100" />
            </sequence>
            <sequence>
                <uuid value="0x0003" />
                <uint8 value="0x02" />
            </sequence>
        </sequence>
    </attribute>
    <attribute id="0x0009">
        <sequence>
            <sequence>
                <uuid value="0x1101" />
                <uint16 value="0x0102" />
            </sequence>
        </sequence>
    </attribute>
    <attribute id="0x0100">
        <text value="{}" />
    </attribute>
    <attribute id="0x0101">
        <text value="Serial Port" />
    </attribute>
</record>"#,
            device_name
        )
    }

    async fn register_bluetooth_agent(&self) -> Result<()> {
        let result = tokio::task::spawn_blocking(|| -> Result<()> {
            let conn = Connection::new_system().map_err(|e| {
                crate::error::NocturnedError::Config(format!(
                    "Failed to connect to D-Bus for agent: {}",
                    e
                ))
            })?;

            let agent_path = Path::new("/org/nocturned/agent").unwrap();

            let proxy = conn.with_proxy(
                "org.bluez",
                "/org/bluez",
                std::time::Duration::from_secs(10),
            );

            let result: std::result::Result<(), dbus::Error> = proxy.method_call(
                "org.bluez.AgentManager1",
                "RegisterAgent",
                (agent_path.clone(), "DisplayYesNo"),
            );

            match result {
                Ok(()) => {
                    let default_result: std::result::Result<(), dbus::Error> = proxy.method_call(
                        "org.bluez.AgentManager1",
                        "RequestDefaultAgent",
                        (agent_path,),
                    );

                    match default_result {
                        Ok(()) => {
                            info!("Successfully set as default Bluetooth agent");
                        }
                        Err(e) => {
                            warn!("Failed to set as default agent: {}", e);
                        }
                    }
                }
                Err(e) => {
                    error!("Failed to register Bluetooth agent: {}", e);
                }
            }

            Ok(())
        })
        .await;

        match result {
            Ok(inner_result) => inner_result,
            Err(e) => {
                warn!(
                    "Failed to spawn blocking task for agent registration: {}",
                    e
                );
                Ok(())
            }
        }
    }

    async fn establish_iap2_stream(
        transport_device: Address,
        stream: Stream,
        inputs: Iap2ConnectionInputs,
        cancel_reconnect: bool,
    ) -> Result<()> {
        let device = Self::canonical_address(&inputs.adapter, transport_device).await;

        if device != transport_device {
            info!(
                %transport_device,
                canonical_device = %device,
                "Resolved iAP2 transport address to the paired device identity"
            );
            let mut recent_pairings = inputs.recent_pairings.lock().await;
            promote_recent_pairing(&mut recent_pairings, transport_device, device);
        }

        let mut phone_slot = inputs.phone_slot.lock().await;
        if Self::must_yield(&inputs, &phone_slot, device).await {
            return Err(crate::error::NocturnedError::General(anyhow::anyhow!(
                "unsolicited iAP2 connection"
            )));
        }
        if Self::has_live_iap2_connection(&inputs.connections, device).await {
            info!(%device, "Ignoring duplicate iAP2 stream");
            return Ok(());
        }

        Self::handle_new_connection(device, stream, inputs.fork(), cancel_reconnect).await?;
        phone_slot.session_started(device);
        Self::disconnect_other_devices(&inputs, device).await;
        Ok(())
    }

    fn handle_new_connection(
        device: Address,
        stream: Stream,
        inputs: Iap2ConnectionInputs,
        cancel_reconnect: bool,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send>> {
        Box::pin(async move {
            info!("Establishing iAP2 connection with {}", device);

            // A connection right after a pairing is the setup flow: the user just
            // paired in Settings and expects the app to open, so RequestAppLaunch
            // must beat iOS's own background launch of the app.
            let fast_app_launch = inputs
                .recent_pairings
                .lock()
                .await
                .get(&device)
                .is_some_and(|paired_at| paired_at.elapsed() < FRESH_PAIR_WINDOW);
            if fast_app_launch {
                info!(
                    "Device {} paired recently; requesting immediate app launch",
                    device
                );
            }

            let websocket_server_clone = inputs.websocket_server.clone();
            let ancs_manager = inputs.ancs_manager.clone();
            let ancs_connection_id = uuid::Uuid::new_v4().to_string();
            let connections_for_task = inputs.connections.clone();
            let reconnect_inputs = inputs.fork();
            let connection = Iap2Connection::new(
                device,
                stream,
                Iap2ConnectionOptions {
                    websocket_server: inputs.websocket_server,
                    audio_event_rx: inputs.audio_event_rx,
                    audio_cmd_tx: inputs.audio_cmd_tx,
                    wakeword_pause_tx: inputs.wakeword_pause_tx,
                    ota_cmd_tx: inputs.ota_cmd_tx,
                    fast_app_launch,
                },
            )
            .await?;

            if cancel_reconnect {
                Self::cancel_iap2_reconnect(&inputs.reconnects, device).await;
            }

            if let Some(ws_server) = &websocket_server_clone {
                ws_server
                    .broadcast_event(
                        "bluetooth.connection".to_string(),
                        typed_json(BluetoothConnectionEvent {
                            event: "connection_established".to_string(),
                            device: device.to_string(),
                            connection_type: Some("iap2".to_string()),
                            device_type: Some("iphone".to_string()),
                            channel: Some(IAP2_RFCOMM_CHANNEL),
                            initiated_by: None,
                        }),
                    )
                    .await;
            }

            let conn_clone = connection.clone();
            let user_flag = conn_clone.user_disconnect_flag();
            let cleanup_complete = conn_clone.cleanup_complete_signal();
            if let Some(manager) = &ancs_manager {
                manager.attach(device, ancs_connection_id.clone()).await;
            }
            tokio::spawn(async move {
                let _cleanup_guard = cleanup_complete.drop_guard();
                if let Err(e) = conn_clone.run().await {
                    error!("iAP2 connection error: {}", e);
                }
                info!("iAP2 connection closed for {}", device);
                if let Some(manager) = &ancs_manager {
                    manager.detach(ancs_connection_id).await;
                }

                let user = *user_flag.lock().await;
                if let Some(ws_server) = &websocket_server_clone {
                    ws_server
                        .clear_app_ready_for_route(&format!("iap2:{device}"))
                        .await;
                    let payload = BluetoothConnectionEvent {
                        event: "connection_closed".to_string(),
                        device: device.to_string(),
                        connection_type: Some("rfcomm".to_string()),
                        device_type: None,
                        channel: None,
                        initiated_by: user.then(|| "user".to_string()),
                    };
                    ws_server
                        .broadcast_event("bluetooth.connection".to_string(), typed_json(payload))
                        .await;
                }

                // Drop this now-dead handle. Unless the user asked to disconnect,
                // recover the half-open state (iAP2 down while the ACL stays up) by
                // re-dialing the iPhone instead of waiting for a manual reconnect.
                Self::prune_dead_iap2_connections(&connections_for_task).await;
                if !user {
                    Self::arm_iap2_reconnect(reconnect_inputs, device, true).await;
                }
            });

            let mut conns = inputs.connections.lock().await;
            conns.push(connection);

            Ok(())
        })
    }

    async fn cancel_iap2_reconnect(
        reconnects: &Arc<Mutex<HashMap<Address, JoinHandle<()>>>>,
        address: Address,
    ) {
        if let Some(handle) = reconnects.lock().await.remove(&address) {
            handle.abort();
        }
    }

    async fn has_live_iap2_connection(
        connections: &Arc<Mutex<Vec<Iap2Connection>>>,
        address: Address,
    ) -> bool {
        let conns = connections.lock().await;
        for conn in conns.iter() {
            if conn.address() == address && conn.is_running().await {
                return true;
            }
        }
        false
    }

    async fn connected_peers(inputs: &Iap2ConnectionInputs) -> Vec<Address> {
        let mut peers: Vec<Address> = inputs
            .generic_connections
            .lock()
            .await
            .iter()
            .map(|connection| connection.device_address)
            .collect();
        for connection in inputs.connections.lock().await.iter() {
            if connection.is_running().await {
                peers.push(connection.address());
            }
        }
        peers
    }

    async fn must_yield(inputs: &Iap2ConnectionInputs, slot: &PhoneSlot, address: Address) -> bool {
        let paired_at = inputs.recent_pairings.lock().await.get(&address).copied();
        slot.must_yield(address, &Self::connected_peers(inputs).await, paired_at)
    }

    async fn disconnect_other_devices(inputs: &Iap2ConnectionInputs, address: Address) {
        let mut others = Self::connected_peers(inputs).await;
        others.retain(|peer| *peer != address);
        others.sort_by_key(ToString::to_string);
        others.dedup();
        for peer in others {
            info!(%peer, replaced_by = %address, "Disconnecting the previous device");
            let inputs = inputs.fork();
            tokio::spawn(async move {
                if let Err(error) = Self::disconnect_device(peer, &inputs).await {
                    warn!(%peer, %error, "Failed to disconnect the previous device");
                }
            });
        }
    }

    async fn prune_dead_iap2_connections(connections: &Arc<Mutex<Vec<Iap2Connection>>>) {
        let mut conns = connections.lock().await;
        let mut live = Vec::with_capacity(conns.len());
        for conn in conns.drain(..) {
            if conn.is_running().await {
                live.push(conn);
            }
        }
        *conns = live;
    }

    async fn finish_explicit_mac_probe(
        address: Address,
        phone_slot: &Mutex<PhoneSlot>,
        recent_pairings: &Mutex<HashMap<Address, Instant>>,
        connectors: &KnownMacOSConnectors,
    ) {
        let slot = phone_slot.lock().await;
        let paired = slot.startup_bonds.contains(&address)
            || recent_pairings.lock().await.contains_key(&address);
        if paired {
            connectors.remember(address).await;
        }
    }

    async fn finish_fresh_mac_probe(
        address: Address,
        phone_slot: &Mutex<PhoneSlot>,
        connectors: &KnownMacOSConnectors,
        cancel: &CancellationToken,
    ) -> Option<ConnectionOutcome> {
        let slot = phone_slot.lock().await;
        let pair = slot.fresh_pair.as_ref()?;
        if cancel.is_cancelled() || !pair.addresses.contains(&address) {
            return None;
        }
        connectors.remember(address).await;
        Some(if pair.established {
            ConnectionOutcome::Connected
        } else {
            ConnectionOutcome::WaitingForMacConnector
        })
    }

    async fn arm_fresh_pair_transport(
        inputs: Iap2ConnectionInputs,
        address: Address,
        cancel: CancellationToken,
    ) {
        let started = Instant::now();
        let mut macos = inputs.known_macos_connectors.contains(address).await;
        for attempt in 0..=FRESH_PAIR_RETRY_DELAYS.len() + 1 {
            if cancel.is_cancelled() {
                return;
            }
            let resolved = Self::resolve_bluez_device(&inputs.adapter, address).await;
            if !macos {
                if let Some(peer) = &resolved {
                    macos = Self::device_looks_like_computer(&peer.device, address).await;
                }
            }
            if macos {
                let Some(peer) = resolved else { return };
                let (paired, blocked) =
                    tokio::join!(peer.device.is_paired(), peer.device.is_blocked());
                if peer.canonical_address != address
                    || !matches!((paired, blocked), (Ok(true), Ok(false)))
                {
                    return;
                }
                {
                    let slot = inputs.phone_slot.lock().await;
                    if !slot.can_probe_fresh_mac(
                        address,
                        &Self::connected_peers(&inputs).await,
                        attempt,
                    ) {
                        return;
                    }
                }
                let result = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return,
                    result = tokio::time::timeout(
                        Self::MACOS_CONNECTOR_PROBE_TIMEOUT,
                        Self::probe_macos_connector(address, inputs.websocket_server.clone()),
                    ) => result,
                };
                match result {
                    Ok(Ok(())) => {
                        let outcome = Self::finish_fresh_mac_probe(
                            address,
                            &inputs.phone_slot,
                            &inputs.known_macos_connectors,
                            &cancel,
                        )
                        .await;
                        if outcome != Some(ConnectionOutcome::WaitingForMacConnector) {
                            return;
                        }
                        info!(%address, "Freshly paired macOS connector probed; waiting for channel 2 callback");
                    }
                    Ok(Err(error)) => {
                        warn!(%address, %error, "Fresh-pair macOS connector probe failed");
                    }
                    Err(_) => {
                        warn!(%address, "Fresh-pair macOS connector probe timed out");
                    }
                }
            } else {
                match Self::arm_iap2_reconnect(inputs.fork(), address, false).await {
                    ArmIap2ReconnectOutcome::Armed
                    | ArmIap2ReconnectOutcome::AlreadyActive
                    | ArmIap2ReconnectOutcome::NotPaired
                    | ArmIap2ReconnectOutcome::Blocked
                    | ArmIap2ReconnectOutcome::NotCandidate => return,
                    ArmIap2ReconnectOutcome::IncompleteMetadata
                    | ArmIap2ReconnectOutcome::Unavailable => {}
                }
            }

            let Some(delay) = fresh_pair_retry_delay(attempt, macos, started.elapsed()) else {
                debug!(%address, "Fresh-pair transport recovery exhausted its retries");
                return;
            };
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(delay) => {}
            }
        }
    }

    async fn arm_iap2_reconnect(
        inputs: Iap2ConnectionInputs,
        requested_address: Address,
        known_iap2_peer: bool,
    ) -> ArmIap2ReconnectOutcome {
        let resolved = Self::resolve_bluez_device(&inputs.adapter, requested_address).await;
        let address = resolved
            .as_ref()
            .map(|device| device.canonical_address)
            .unwrap_or(requested_address);
        let object_address = resolved
            .as_ref()
            .map(|device| device.object_address)
            .unwrap_or(requested_address);

        {
            let mut recent_pairings = inputs.recent_pairings.lock().await;
            promote_recent_pairing(&mut recent_pairings, requested_address, address);
            promote_recent_pairing(&mut recent_pairings, object_address, address);
        }

        if !known_iap2_peer {
            let Some(resolved) = resolved.as_ref() else {
                return ArmIap2ReconnectOutcome::Unavailable;
            };
            let paired = match resolved.device.is_paired().await {
                Ok(paired) => paired,
                Err(_) => return ArmIap2ReconnectOutcome::Unavailable,
            };
            let blocked = match resolved.device.is_blocked().await {
                Ok(blocked) => blocked,
                Err(_) => return ArmIap2ReconnectOutcome::Unavailable,
            };
            if !iap2_reconnect_allowed(paired, blocked) {
                return if blocked {
                    ArmIap2ReconnectOutcome::Blocked
                } else {
                    ArmIap2ReconnectOutcome::NotPaired
                };
            }
            match Self::classify_iap2_candidate(&resolved.device).await {
                Iap2CandidateClassification::Candidate => {}
                Iap2CandidateClassification::Other => {
                    return ArmIap2ReconnectOutcome::NotCandidate;
                }
                Iap2CandidateClassification::Incomplete => {
                    return ArmIap2ReconnectOutcome::IncompleteMetadata;
                }
            }
        } else if let Some(resolved) = resolved.as_ref() {
            if matches!(resolved.device.is_blocked().await, Ok(true)) {
                info!(%address, "Not arming iAP2 recovery for a blocked device");
                return ArmIap2ReconnectOutcome::Blocked;
            }
        }

        for candidate_address in [address, requested_address, object_address] {
            if Self::has_live_iap2_connection(&inputs.connections, candidate_address).await {
                return ArmIap2ReconnectOutcome::AlreadyActive;
            }
        }

        let slot = inputs.phone_slot.lock().await;
        if slot.disconnected.contains(&address) {
            return ArmIap2ReconnectOutcome::Blocked;
        }
        let task_inputs = inputs.fork();
        let mut guard = inputs.reconnects.lock().await;
        if [address, requested_address, object_address]
            .into_iter()
            .any(|candidate_address| {
                guard
                    .get(&candidate_address)
                    .is_some_and(|handle| !handle.is_finished())
            })
        {
            return ArmIap2ReconnectOutcome::AlreadyActive;
        }
        info!(%address, "Arming iAP2 reconnect (session down, recovering)");
        let task = tokio::spawn(Self::iap2_reconnect_loop(
            task_inputs,
            address,
            known_iap2_peer,
        ));
        guard.insert(address, task);
        ArmIap2ReconnectOutcome::Armed
    }

    async fn iap2_reconnect_loop(
        inputs: Iap2ConnectionInputs,
        mut address: Address,
        known_iap2_peer: bool,
    ) {
        let mut delay = IAP2_RECONNECT_INITIAL_DELAY;
        let mut repair = HalfOpenRepair::new(known_iap2_peer);
        loop {
            tokio::time::sleep(delay).await;

            if Self::has_live_iap2_connection(&inputs.connections, address).await {
                return;
            }

            let Some(resolved) = Self::resolve_bluez_device(&inputs.adapter, address).await else {
                debug!(%address, "iAP2 peer is temporarily absent from BlueZ; backing off");
                delay = (delay * 2).min(IAP2_RECONNECT_MAX_DELAY);
                continue;
            };
            let canonical_address = resolved.canonical_address;
            if canonical_address != address {
                {
                    let mut recent_pairings = inputs.recent_pairings.lock().await;
                    promote_recent_pairing(&mut recent_pairings, address, canonical_address);
                    promote_recent_pairing(
                        &mut recent_pairings,
                        resolved.object_address,
                        canonical_address,
                    );
                }
                let owns_reconnect = {
                    let mut reconnects = inputs.reconnects.lock().await;
                    if reconnects
                        .get(&canonical_address)
                        .is_some_and(JoinHandle::is_finished)
                    {
                        reconnects.remove(&canonical_address);
                    }
                    promote_map_key(&mut reconnects, address, canonical_address)
                };
                if !owns_reconnect {
                    debug!(
                        old_address = %address,
                        device = %canonical_address,
                        "Canonical iAP2 reconnect is already active; stopping duplicate task"
                    );
                    return;
                }
                info!(
                    old_address = %address,
                    device = %canonical_address,
                    "Promoted iAP2 reconnect to the stable device identity"
                );
                address = canonical_address;
                if Self::has_live_iap2_connection(&inputs.connections, address).await {
                    return;
                }
            }
            let paired = match resolved.device.is_paired().await {
                Ok(paired) => paired,
                Err(error) => {
                    debug!(%address, %error, "Failed to read iAP2 peer pairing state; backing off");
                    delay = (delay * 2).min(IAP2_RECONNECT_MAX_DELAY);
                    continue;
                }
            };
            let blocked = match resolved.device.is_blocked().await {
                Ok(blocked) => blocked,
                Err(error) => {
                    debug!(%address, %error, "Failed to read iAP2 peer blocked state; backing off");
                    delay = (delay * 2).min(IAP2_RECONNECT_MAX_DELAY);
                    continue;
                }
            };
            if !iap2_reconnect_allowed(paired, blocked) {
                if blocked {
                    info!(%address, "Stopping iAP2 recovery for a blocked device");
                }
                return;
            }

            {
                let slot = inputs.phone_slot.lock().await;
                if slot.disconnected.contains(&address) {
                    return;
                }
                if Self::must_yield(&inputs, &slot, address).await {
                    debug!(%address, "Another device is connected; holding iAP2 recovery");
                    delay = IAP2_RECONNECT_INITIAL_DELAY;
                    continue;
                }
            }

            info!(%address, ?delay, "Re-dialing iAP2 RFCOMM channel directly");
            match tokio::time::timeout(
                Self::IAP2_LINK_TIMEOUT,
                Stream::connect(SocketAddr::new(address, IAP2_RFCOMM_CHANNEL)),
            )
            .await
            {
                Ok(Ok(stream)) => {
                    info!(%address, "Direct iAP2 RFCOMM re-dial connected");
                    match Box::pin(Self::establish_iap2_stream(
                        address,
                        stream,
                        inputs.fork(),
                        false,
                    ))
                    .await
                    {
                        Ok(()) => return,
                        Err(error) => {
                            warn!(%address, %error, "Direct iAP2 stream setup failed; retrying")
                        }
                    }
                }
                Ok(Err(error)) => {
                    debug!(%address, %error, "Direct iAP2 RFCOMM re-dial failed")
                }
                Err(_) => debug!(%address, "Direct iAP2 RFCOMM re-dial timed out"),
            }

            if Self::must_yield(&inputs, &*inputs.phone_slot.lock().await, address).await {
                delay = IAP2_RECONNECT_INITIAL_DELAY;
                continue;
            }

            match tokio::time::timeout(
                Self::IAP2_LINK_TIMEOUT,
                resolved.device.connect_profile(&iap2_rs::IAP2_DEVICE_UUID),
            )
            .await
            {
                Ok(Ok(())) => {
                    info!(
                        %address,
                        object_address = %resolved.object_address,
                        "BlueZ iAP2 profile re-dial requested; awaiting NewConnection"
                    );
                    delay = (delay * 2).min(IAP2_RECONNECT_MAX_DELAY);
                    continue;
                }
                Ok(Err(error)) => {
                    debug!(%address, %error, "BlueZ iAP2 profile re-dial failed; backing off")
                }
                Err(_) => debug!(%address, "BlueZ iAP2 profile re-dial timed out; backing off"),
            }
            delay = (delay * 2).min(IAP2_RECONNECT_MAX_DELAY);
            if repair.armed {
                let slot = inputs.phone_slot.lock().await;
                let le_only =
                    hci::only_le_connected(&inputs.adapter, address, resolved.object_address)
                        .unwrap_or(false);
                if !slot.disconnected.contains(&address)
                    && repair.should_disconnect(
                        le_only,
                        !Self::connected_peers(&inputs).await.is_empty(),
                    )
                {
                    warn!(%address, "Cycling stalled LE-only link after repeated iAP2 dial failures");
                    match tokio::time::timeout(
                        Self::IAP2_LINK_TIMEOUT,
                        resolved.device.disconnect(),
                    )
                    .await
                    {
                        Ok(Ok(())) => delay = IAP2_RECONNECT_INITIAL_DELAY,
                        Ok(Err(error)) => {
                            warn!(%address, %error, "Failed to cycle stalled LE link")
                        }
                        Err(_) => warn!(%address, "Timed out cycling stalled LE link"),
                    }
                }
            }
        }
    }

    const IAP2_LINK_TIMEOUT: Duration = Duration::from_secs(5);
    pub const MACOS_CONNECTOR_PROBE_CHANNEL: u8 = 3;
    const MACOS_CONNECTOR_PROBE_TIMEOUT: Duration = Duration::from_secs(4);
    const MACOS_CONNECTOR_PROBE_HOLD: Duration = Duration::from_millis(750);

    async fn connect_to_device(
        requested_address: Address,
        channel: u8,
        device_type: &str,
        inputs: Iap2ConnectionInputs,
        android_wake_grant: Arc<Mutex<Option<DeviceGrant>>>,
    ) -> Result<ConnectionOutcome> {
        info!(
            "Connecting to device {} (auto-detecting protocol, requested_channel={}, device_type={:?})",
            requested_address, channel, device_type
        );

        let resolved = Self::resolve_bluez_device(&inputs.adapter, requested_address).await;
        let address = resolved
            .as_ref()
            .map(|device| device.canonical_address)
            .unwrap_or(requested_address);
        if let Some(resolved) = resolved.as_ref() {
            if resolved.object_address != address {
                debug!(
                    requested_address = %requested_address,
                    object_address = %resolved.object_address,
                    canonical_address = %address,
                    "Resolved Bluetooth identity to its live BlueZ object"
                );
            }
        }

        {
            let mut slot = inputs.phone_slot.lock().await;
            let peers = Self::connected_peers(&inputs).await;
            if peers.contains(&address) || peers.contains(&requested_address) {
                slot.select_peer(address);
                info!(%address, "Device already has an active session");
                return Ok(ConnectionOutcome::Connected);
            }
            slot.pick(address, !peers.is_empty());
        }

        let recovery_running = inputs
            .reconnects
            .lock()
            .await
            .get(&address)
            .is_some_and(|handle| !handle.is_finished());
        if recovery_running {
            info!(%address, "iAP2 recovery dial is already in progress");
            return Ok(ConnectionOutcome::WaitingForIos);
        }

        if let Some(ws_server) = &inputs.websocket_server {
            ws_server
                .broadcast_event(
                    "bluetooth.connection".to_string(),
                    typed_json(BluetoothConnectionEvent {
                        event: "connecting".to_string(),
                        device: address.to_string(),
                        connection_type: Some("auto".to_string()),
                        device_type: None,
                        channel: None,
                        initiated_by: None,
                    }),
                )
                .await;
        }

        let explicit_macos_connector = Self::is_macos_connector_hint(channel, device_type);
        if explicit_macos_connector
            || inputs.known_macos_connectors.contains(address).await
            || Self::looks_like_computer(&inputs.adapter, address).await
        {
            info!(
                "Attempting macOS connector probe on channel {} for {}",
                Self::MACOS_CONNECTOR_PROBE_CHANNEL,
                address
            );
            match tokio::time::timeout(
                Self::MACOS_CONNECTOR_PROBE_TIMEOUT,
                Self::probe_macos_connector(address, inputs.websocket_server.clone()),
            )
            .await
            {
                Ok(Ok(())) => {
                    Self::finish_explicit_mac_probe(
                        address,
                        &inputs.phone_slot,
                        &inputs.recent_pairings,
                        &inputs.known_macos_connectors,
                    )
                    .await;
                    info!(
                        "macOS connector probe sent to {}; waiting for channel 2 callback",
                        address
                    );
                    return Ok(ConnectionOutcome::WaitingForMacConnector);
                }
                Ok(Err(e)) => {
                    warn!("macOS connector probe failed for {}: {}", address, e);
                    return Err(e);
                }
                Err(_) => {
                    warn!("macOS connector probe timed out for {}", address);
                    return Err(crate::error::NocturnedError::General(anyhow::anyhow!(
                        "macOS connector probe timed out"
                    )));
                }
            }
        }

        let iap2_candidate = if device_type_identifies_ios(device_type) {
            true
        } else if let Some(resolved) = resolved.as_ref() {
            Self::device_is_iap2_candidate(&resolved.device).await
        } else {
            false
        };

        if iap2_candidate {
            info!(%address, "Opening iOS iAP2 RFCOMM channel directly");
            match tokio::time::timeout(
                Self::IAP2_LINK_TIMEOUT,
                Stream::connect(SocketAddr::new(address, IAP2_RFCOMM_CHANNEL)),
            )
            .await
            {
                Ok(Ok(stream)) => {
                    info!(%address, "Direct iAP2 RFCOMM connection established");
                    Self::establish_iap2_stream(address, stream, inputs.fork(), true).await?;
                    return Ok(ConnectionOutcome::Connected);
                }
                Ok(Err(error)) => {
                    info!(%address, %error, "Direct iAP2 RFCOMM connection failed; trying BlueZ profile")
                }
                Err(_) => {
                    info!(%address, "Direct iAP2 RFCOMM connection timed out; trying BlueZ profile")
                }
            }
        }

        if let Some(resolved) = resolved.as_ref() {
            info!(
                %address,
                object_address = %resolved.object_address,
                "Requesting iOS iAP2 profile connection via BlueZ ConnectProfile"
            );
            match tokio::time::timeout(
                Self::IAP2_LINK_TIMEOUT,
                resolved.device.connect_profile(&iap2_rs::IAP2_DEVICE_UUID),
            )
            .await
            {
                Ok(Ok(())) => {
                    info!(
                        %address,
                        "iAP2 ConnectProfile requested; waiting for BlueZ NewConnection"
                    );
                    return Ok(ConnectionOutcome::WaitingForIos);
                }
                Ok(Err(error)) => {
                    info!(%address, %error, "iAP2 ConnectProfile failed; falling back to Android SPP wake")
                }
                Err(_) => {
                    info!(%address, "iAP2 ConnectProfile timed out; falling back to Android SPP wake")
                }
            }
        } else {
            info!(
                %address,
                "Bluetooth device is not present in BlueZ; falling back to Android SPP wake"
            );
        }

        {
            let mut grant = android_wake_grant.lock().await;
            *grant = Some(DeviceGrant {
                address,
                expires_at: Instant::now() + ANDROID_WAKE_GRANT_TTL,
            });
        }

        info!(
            "Waiting up to {} seconds for Android {} to connect back over SPP",
            ANDROID_WAKE_GRANT_TTL.as_secs(),
            address
        );
        Ok(ConnectionOutcome::WaitingForAndroid)
    }

    fn is_macos_connector_hint(channel: u8, device_type: &str) -> bool {
        if channel == Self::MACOS_CONNECTOR_PROBE_CHANNEL {
            return true;
        }

        let normalized = device_type.trim().to_ascii_lowercase();
        matches!(
            normalized.as_str(),
            "computer" | "mac" | "macos" | "macos_connector" | "macos-connector"
        )
    }

    async fn looks_like_computer(adapter: &Adapter, address: Address) -> bool {
        let Some(resolved) = Self::resolve_bluez_device(adapter, address).await else {
            info!("Bluetooth device {} classification unavailable", address);
            return false;
        };
        Self::device_looks_like_computer(&resolved.device, address).await
    }

    async fn device_looks_like_computer(device: &Device, address: Address) -> bool {
        let icon = device.icon().await.ok().flatten();
        let class = device.class().await.ok().flatten();
        let alias = device.alias().await.ok();
        let name = device.name().await.ok().flatten();

        let looks_like_computer =
            metadata_identifies_computer(icon.as_deref(), class, alias.as_deref(), name.as_deref());

        info!(
            "Bluetooth device {} classification: icon={:?}, class={:?}, alias={:?}, name={:?}, computer={}",
            address, icon, class, alias, name, looks_like_computer
        );

        looks_like_computer
    }

    async fn probe_macos_connector(
        address: Address,
        websocket_server: Option<Arc<WebSocketServer>>,
    ) -> Result<()> {
        if let Some(ws_server) = &websocket_server {
            ws_server
                .broadcast_event(
                    "bluetooth.connection".to_string(),
                    typed_json(BluetoothConnectionEvent {
                        event: "connector_probe".to_string(),
                        device: address.to_string(),
                        connection_type: Some("macos_connector".to_string()),
                        device_type: None,
                        channel: Some(Self::MACOS_CONNECTOR_PROBE_CHANNEL),
                        initiated_by: Some("daemon".to_string()),
                    }),
                )
                .await;
        }

        let socket_addr = SocketAddr::new(address, Self::MACOS_CONNECTOR_PROBE_CHANNEL);
        let mut stream = Stream::connect(socket_addr).await?;
        info!(
            "macOS connector probe opened for {} on channel {}",
            address,
            Self::MACOS_CONNECTOR_PROBE_CHANNEL
        );
        tokio::time::sleep(Self::MACOS_CONNECTOR_PROBE_HOLD).await;
        let _ = stream.shutdown().await;
        Ok(())
    }

    async fn stop_iap2_for_disconnect(
        address: Address,
        connections: &Arc<Mutex<Vec<Iap2Connection>>>,
        reconnects: &Arc<Mutex<HashMap<Address, JoinHandle<()>>>>,
    ) -> bool {
        Self::cancel_iap2_reconnect(reconnects, address).await;
        let active_connections: Vec<_> = connections
            .lock()
            .await
            .iter()
            .filter(|connection| connection.address() == address)
            .cloned()
            .collect();
        for connection in &active_connections {
            connection.mark_user_initiated_disconnect().await;
            connection.close().await;
            connection.wait_for_cleanup().await;
        }

        !active_connections.is_empty()
    }

    async fn disconnect_requested_peer(
        address: Address,
        inputs: &Iap2ConnectionInputs,
    ) -> Result<()> {
        let peer = Self::canonical_address(&inputs.adapter, address).await;
        inputs.phone_slot.lock().await.disconnect(peer);
        if peer != address {
            Self::cancel_iap2_reconnect(&inputs.reconnects, address).await;
        }
        Self::disconnect_device(peer, inputs).await
    }

    async fn disconnect_device(address: Address, inputs: &Iap2ConnectionInputs) -> Result<()> {
        info!("Disconnecting device {}", address);
        let owned =
            Self::stop_iap2_for_disconnect(address, &inputs.connections, &inputs.reconnects).await;
        let resolved = Self::resolve_bluez_device(&inputs.adapter, address)
            .await
            .ok_or_else(|| anyhow::anyhow!("Device not found in BlueZ"))?;
        let device = resolved.device;
        let timeout = Duration::from_secs(4);
        match tokio::time::timeout(timeout, device.disconnect()).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                if !owned || device.is_connected().await? {
                    return Err(error.into());
                }
            }
            Err(error) => {
                if device.is_connected().await? {
                    let object_address = resolved.object_address;
                    let requested = inputs
                        .phone_slot
                        .lock()
                        .await
                        .disconnected
                        .contains(&address);
                    if !requested
                        || !hci::only_le_connected(&inputs.adapter, address, object_address)?
                    {
                        return Err(
                            anyhow::anyhow!("Bluetooth disconnect timed out: {error}").into()
                        );
                    }
                    info!(%address, "Retrying disconnect of remaining LE link");
                    tokio::time::timeout(timeout, device.disconnect())
                        .await
                        .map_err(|error| anyhow::anyhow!("LE disconnect timed out: {error}"))??;
                }
            }
        }

        if owned {
            return Ok(());
        }
        if let Some(server) = &inputs.websocket_server {
            server
                .clear_app_ready_for_route(&format!("iap2:{address}"))
                .await;
            server
                .broadcast_event(
                    "bluetooth.connection".to_string(),
                    typed_json(BluetoothConnectionEvent {
                        event: "connection_closed".to_string(),
                        device: address.to_string(),
                        connection_type: Some("rfcomm".to_string()),
                        device_type: None,
                        channel: None,
                        initiated_by: Some("user".to_string()),
                    }),
                )
                .await;
        }
        Ok(())
    }

    async fn unpair_device(requested: Address, inputs: &Iap2ConnectionInputs) -> Result<()> {
        let (object_address, address) = Self::resolve_bluez_device(&inputs.adapter, requested)
            .await
            .map(|device| (device.object_address, device.canonical_address))
            .unwrap_or((requested, requested));
        info!("Unpairing device {}", address);

        if let Err(error) = Self::disconnect_requested_peer(address, inputs).await {
            debug!(%address, %error, "Continuing unpair after disconnect failed");
        }

        let addr_str = address.to_string();
        let result = tokio::task::spawn_blocking(move || -> Result<()> {
            use dbus::blocking::stdintf::org_freedesktop_dbus::ObjectManager;
            use std::time::Duration;

            let conn = Connection::new_system().map_err(|e| {
                crate::error::NocturnedError::Config(format!("Failed to connect to D-Bus: {}", e))
            })?;
            let objmgr = conn.with_proxy("org.bluez", "/", Duration::from_secs(2));
            let objects = objmgr
                .get_managed_objects()
                .map_err(|e| crate::error::NocturnedError::General(anyhow::anyhow!(e)))?;

            let mut adapter_path: Option<dbus::Path<'static>> = None;
            let mut device_path: Option<dbus::Path<'static>> = None;

            for (path, ifaces) in &objects {
                if ifaces.contains_key("org.bluez.Adapter1") {
                    adapter_path = Some(path.clone());
                }
            }

            for (path, ifaces) in &objects {
                if let Some(props) = ifaces.get("org.bluez.Device1") {
                    if let Some(addr) = props
                        .get("Address")
                        .and_then(|v| v.0.as_str())
                        .map(|s| s.to_string())
                    {
                        if addr == addr_str {
                            device_path = Some(path.clone());
                            break;
                        }
                    }
                }
            }

            let adapter_path = adapter_path.ok_or_else(|| {
                crate::error::NocturnedError::General(anyhow::anyhow!("Adapter not found"))
            })?;
            let device_path = device_path.ok_or_else(|| {
                crate::error::NocturnedError::General(anyhow::anyhow!("Device not found in BlueZ"))
            })?;

            let adapter = conn.with_proxy("org.bluez", adapter_path, Duration::from_secs(5));
            let call_res: std::result::Result<(), dbus::Error> =
                adapter.method_call("org.bluez.Adapter1", "RemoveDevice", (device_path,));
            match call_res {
                Ok(()) => Ok(()),
                Err(e) => Err(crate::error::NocturnedError::General(anyhow::anyhow!(
                    e.to_string()
                ))),
            }
        })
        .await;

        match result {
            Ok(inner) => {
                Self::finish_unpair(
                    inner,
                    &[requested, object_address, address],
                    &inputs.phone_slot,
                    &inputs.recent_pairings,
                    &inputs.known_macos_connectors,
                )
                .await?;
                let mut conns = inputs.connections.lock().await;
                conns.retain(|c| c.address() != address);

                if let Some(ws_server) = &inputs.websocket_server {
                    ws_server
                        .broadcast_event(
                            "bluetooth.device".to_string(),
                            typed_json(BluetoothDeviceEvent {
                                event: "unpaired".to_string(),
                                device: address.to_string(),
                            }),
                        )
                        .await;
                }
                Ok(())
            }
            Err(e) => Err(crate::error::NocturnedError::General(anyhow::anyhow!(
                e.to_string()
            ))),
        }
    }

    async fn finish_unpair(
        removal: Result<()>,
        addresses: &[Address],
        phone_slot: &Mutex<PhoneSlot>,
        recent_pairings: &Mutex<HashMap<Address, Instant>>,
        known_macos_connectors: &KnownMacOSConnectors,
    ) -> Result<()> {
        removal?;
        {
            let mut slot = phone_slot.lock().await;
            let mut recent = recent_pairings.lock().await;
            for address in addresses {
                slot.cancel_fresh_pair(*address);
                slot.startup_bonds.remove(address);
                slot.disconnected.remove(address);
                recent.remove(address);
            }
        }
        known_macos_connectors.forget(addresses).await;
        Ok(())
    }

    async fn cleanup(&mut self) -> Result<()> {
        let mut conns = self.connections.lock().await;
        for conn in conns.iter_mut() {
            conn.close().await;
        }
        conns.clear();

        self.generic_connections.lock().await.clear();

        if let Some(accessory_setup) = self.accessory_setup.take() {
            accessory_setup.shutdown().await;
        }
        if let Some(ancs_monitor) = self.ancs_monitor.take() {
            ancs_monitor.shutdown().await;
        }
        self.ancs_manager = None;

        self.adapter.set_discoverable(false).await?;
        self.adapter.set_pairable(false).await?;

        info!("Bluetooth daemon cleaned up");
        Ok(())
    }
}

/// Base64 length of the largest message the msgpack handler accepts; longer lines can never decode.
const MAX_SPP_LINE_BYTES: usize = MAX_INBOUND_BUFFER.div_ceil(3) * 4;

/// Newline-framed SPP input that drops any line longer than `MAX_SPP_LINE_BYTES`.
#[derive(Default)]
struct SppLineBuffer {
    buffer: BytesMut,
    discarding_line: bool,
}

impl SppLineBuffer {
    fn push(&mut self, data: &[u8], device: impl std::fmt::Display) {
        let mut data = data;
        if self.discarding_line {
            let Some(newline_pos) = data.iter().position(|&b| b == b'\n') else {
                return;
            };
            self.discarding_line = false;
            data = &data[newline_pos + 1..];
        }
        self.buffer.extend_from_slice(data);
        let unterminated_start = self
            .buffer
            .iter()
            .rposition(|&b| b == b'\n')
            .map_or(0, |pos| pos + 1);
        if self.buffer.len() - unterminated_start > MAX_SPP_LINE_BYTES {
            warn!(
                "SPP line from {} exceeds {} bytes without a newline, discarding it",
                device, MAX_SPP_LINE_BYTES
            );
            self.buffer.truncate(unterminated_start);
            self.discarding_line = true;
        }
    }

    fn next_line(&mut self) -> Option<Vec<u8>> {
        let newline_pos = self.buffer.iter().position(|&b| b == b'\n')?;
        let line = self.buffer.split_to(newline_pos + 1);
        Some(line[..newline_pos].to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::phone_slot::{must_yield_to_connected_device, PHONE_SWITCH_GRANT_TTL};
    use super::*;

    #[test]
    fn spp_line_buffer_splits_lines_across_reads() {
        let mut lines = SppLineBuffer::default();
        lines.push(b"YWJj\nZG", "peer");
        lines.push(b"Vm\n", "peer");
        assert_eq!(lines.next_line(), Some(b"YWJj".to_vec()));
        assert_eq!(lines.next_line(), Some(b"ZGVm".to_vec()));
        assert_eq!(lines.next_line(), None);
    }

    #[test]
    fn spp_line_buffer_accepts_the_largest_decodable_line() {
        let mut lines = SppLineBuffer::default();
        let line = vec![b'A'; MAX_SPP_LINE_BYTES];
        for chunk in line.chunks(4096) {
            lines.push(chunk, "peer");
        }
        lines.push(b"\n", "peer");
        assert_eq!(lines.next_line(), Some(line));
    }

    #[test]
    fn spp_line_buffer_drops_an_unterminated_oversized_line() {
        let mut lines = SppLineBuffer::default();
        lines.push(b"YWJj\n", "peer");
        let junk = vec![b'A'; 4096];
        for _ in 0..=(MAX_SPP_LINE_BYTES / junk.len()) {
            lines.push(&junk, "peer");
        }
        assert!(lines.buffer.len() <= MAX_SPP_LINE_BYTES + junk.len());
        lines.push(b"AAAA\nZGVm\n", "peer");
        assert_eq!(lines.next_line(), Some(b"YWJj".to_vec()));
        assert_eq!(lines.next_line(), Some(b"ZGVm".to_vec()));
        assert_eq!(lines.next_line(), None);
    }

    #[test]
    fn adapter_identity_is_set_before_the_radio_is_powered() {
        let steps = adapter_configuration_steps("Nocturne (Q01S)");
        let alias_index = steps
            .iter()
            .position(|step| matches!(step, AdapterConfigurationStep::Alias(_)))
            .expect("adapter alias step");
        let powered_index = steps
            .iter()
            .position(|step| matches!(step, AdapterConfigurationStep::Powered(true)))
            .expect("adapter powered step");

        assert!(
            alias_index < powered_index,
            "the serialized adapter name must be set before the radio can advertise"
        );
    }

    fn address(value: &str) -> Address {
        Address::from_str(value).expect("valid Bluetooth address")
    }

    fn generic_connection(connection_id: &str, device_address: Address) -> GenericConnection {
        let (tx, _rx) = mpsc::unbounded_channel();
        GenericConnection {
            connection_id: connection_id.to_string(),
            device_address,
            tx,
        }
    }

    fn targeted_message(route: Option<&str>, peer: Option<Address>) -> AppMessage {
        let mut payload = serde_json::json!({
            "method": "spotify.auth.get_status",
            "params": {},
        });
        if let Some(route) = route {
            payload["_targetConnection"] = serde_json::json!(route);
        }
        if let Some(peer) = peer {
            payload["_targetPeer"] = serde_json::json!(peer.to_string());
        }
        AppMessage {
            id: "request".to_string(),
            protocol: "com.usenocturne.daemon".to_string(),
            session_id: 1,
            priority: AppMessagePriority::Normal,
            data: bytes::Bytes::from(serde_json::to_vec(&payload).expect("valid payload")),
        }
    }

    #[test]
    fn removing_duplicate_generic_connection_preserves_active_peer_state() {
        let peer = Address::from_str("D8:3A:DD:31:B0:49").expect("valid peer address");
        let other = Address::from_str("30:E3:D6:00:B5:5F").expect("valid other address");
        let mut connections = vec![
            generic_connection("stale", peer),
            generic_connection("active", peer),
            generic_connection("other", other),
        ];

        assert!(remove_generic_connection(&mut connections, "stale", peer));
        assert_eq!(connections.len(), 2);
        assert!(connections
            .iter()
            .any(|connection| connection.connection_id == "active"));
        assert!(connections
            .iter()
            .any(|connection| connection.connection_id == "other"));
    }

    #[test]
    fn removing_final_generic_connection_reports_peer_disconnected() {
        let peer = Address::from_str("D8:3A:DD:31:B0:49").expect("valid peer address");
        let mut connections = vec![generic_connection("final", peer)];

        assert!(!remove_generic_connection(&mut connections, "final", peer));
        assert!(connections.is_empty());
    }

    #[test]
    fn connection_target_routes_to_exactly_one_simultaneous_spp_session() {
        let pi = Address::from_str("D8:3A:DD:31:B0:49").expect("valid Pi address");
        let mac = Address::from_str("50:F2:65:EB:36:E1").expect("valid Mac address");
        let message = targeted_message(Some("spp:pi"), None);

        let matching_routes = [("spp:pi", pi), ("spp:mac", mac)]
            .into_iter()
            .filter(|(route, peer)| should_route_message(&message, route, *peer))
            .count();

        assert_eq!(matching_routes, 1);
        assert!(should_route_message(&message, "spp:pi", pi));
        assert!(!should_route_message(&message, "spp:mac", mac));
    }

    #[test]
    fn connection_target_selects_one_overlapping_route_for_the_same_peer() {
        let peer = Address::from_str("D8:3A:DD:31:B0:49").expect("valid peer address");
        let message = targeted_message(Some("spp:current"), None);

        let matching_routes = [("spp:stale", peer), ("spp:current", peer)]
            .into_iter()
            .filter(|(route, route_peer)| should_route_message(&message, route, *route_peer))
            .count();

        assert_eq!(matching_routes, 1);
        assert!(!should_route_message(&message, "spp:stale", peer));
        assert!(should_route_message(&message, "spp:current", peer));
    }

    #[test]
    fn connection_target_takes_precedence_over_peer_target() {
        let pi = Address::from_str("D8:3A:DD:31:B0:49").expect("valid Pi address");
        let mac = Address::from_str("50:F2:65:EB:36:E1").expect("valid Mac address");
        let message = targeted_message(Some("spp:mac"), Some(pi));

        assert!(!should_route_message(&message, "spp:pi", pi));
        assert!(should_route_message(&message, "spp:mac", mac));
    }

    fn bluez_candidate(
        object_address: Address,
        remote_address: Option<Address>,
        paired: bool,
        connected: bool,
    ) -> BluezDeviceCandidate {
        BluezDeviceCandidate {
            object_address,
            remote_address,
            paired,
            connected,
        }
    }

    #[test]
    fn bluez_bonded_private_object_supersedes_stale_identity_object() {
        let private = address("7E:95:20:98:9D:13");
        let identity = address("A8:AB:B5:AB:02:ED");
        let candidates = [
            bluez_candidate(identity, Some(identity), false, false),
            bluez_candidate(private, Some(identity), true, true),
        ];

        assert_eq!(
            select_device_address(identity, &candidates),
            Some((private, identity))
        );
        assert_eq!(
            select_device_address(private, &candidates),
            Some((private, identity))
        );
    }

    #[test]
    fn bluez_pairing_takes_priority_over_unpaired_connection() {
        let private = address("7E:95:20:98:9D:13");
        let identity = address("A8:AB:B5:AB:02:ED");
        let candidates = [
            bluez_candidate(identity, Some(identity), false, true),
            bluez_candidate(private, Some(identity), true, false),
        ];

        assert_eq!(
            select_device_address(identity, &candidates),
            Some((private, identity))
        );
    }

    #[test]
    fn bluez_connected_object_breaks_ties_between_paired_objects() {
        let private = address("7E:95:20:98:9D:13");
        let identity = address("A8:AB:B5:AB:02:ED");
        let candidates = [
            bluez_candidate(identity, Some(identity), true, false),
            bluez_candidate(private, Some(identity), true, true),
        ];

        assert_eq!(
            select_device_address(identity, &candidates),
            Some((private, identity))
        );
    }

    #[test]
    fn bluez_identity_address_resolves_to_live_private_object() {
        let private = address("61:B7:33:1C:77:95");
        let identity = address("A8:AB:B5:AB:02:ED");

        assert_eq!(
            select_device_address(
                identity,
                &[bluez_candidate(private, Some(identity), false, false)]
            ),
            Some((private, identity))
        );
    }

    #[test]
    fn bluez_private_object_address_canonicalizes_to_identity() {
        let private = address("61:B7:33:1C:77:95");
        let identity = address("A8:AB:B5:AB:02:ED");

        assert_eq!(
            select_device_address(
                private,
                &[bluez_candidate(private, Some(identity), false, false)]
            ),
            Some((private, identity))
        );
    }

    #[test]
    fn bluez_exact_object_address_takes_priority_over_remote_match() {
        let requested = address("61:B7:33:1C:77:95");
        let exact_identity = address("A8:AB:B5:AB:02:ED");
        let unrelated_object = address("D8:3A:DD:31:B0:49");

        assert_eq!(
            select_device_address(
                requested,
                &[
                    bluez_candidate(unrelated_object, Some(requested), true, true),
                    bluez_candidate(requested, Some(exact_identity), false, false),
                ],
            ),
            Some((requested, exact_identity))
        );
    }

    #[test]
    fn bluez_address_resolution_rejects_unrelated_device() {
        let requested = address("A8:AB:B5:AB:02:ED");
        let object = address("D8:3A:DD:31:B0:49");

        assert_eq!(
            select_device_address(requested, &[bluez_candidate(object, None, false, false)]),
            None
        );
    }

    #[test]
    fn only_a_lost_iap2_session_can_cycle_a_persistent_le_only_link_once() {
        let mut startup = HalfOpenRepair::new(false);
        let mut recovery = HalfOpenRepair::new(true);
        for _ in 0..5 {
            assert!(!startup.should_disconnect(true, false));
            assert!(!recovery.should_disconnect(true, true));
        }
        assert!(!recovery.should_disconnect(true, false));
        assert!(!recovery.should_disconnect(false, false));
        assert!(!recovery.should_disconnect(true, false));
        assert!(!recovery.should_disconnect(true, false));
        assert!(recovery.should_disconnect(true, false));
        for _ in 0..5 {
            assert!(!recovery.should_disconnect(true, false));
        }
    }

    #[test]
    fn picked_device_is_admitted_when_it_connects_from_its_private_address() {
        let iphone = address("A8:AB:B5:AB:02:ED");
        let picked = address("0C:C4:13:31:CB:4D");
        let transport = address("46:23:F0:B2:93:7D");
        let now = Instant::now();
        let grant = Some(DeviceGrant {
            address: picked,
            expires_at: now + PHONE_SWITCH_GRANT_TTL,
        });

        let candidates = [bluez_candidate(transport, Some(picked), true, true)];
        let (_, identity) = select_device_address(transport, &candidates).unwrap();

        assert!(!must_yield_to_connected_device(
            identity,
            &[iphone],
            None,
            grant,
            now
        ));
        assert!(!must_yield_to_connected_device(
            identity,
            &[identity],
            None,
            None,
            now
        ));
    }

    #[tokio::test]
    async fn device_monitors_include_snapshot_and_ignore_duplicate_adds() {
        let peer = address("AA:BB:CC:DD:EE:01");
        let live = futures::stream::iter([
            AdapterEvent::DeviceAdded(peer),
            AdapterEvent::DeviceRemoved(peer),
            AdapterEvent::DeviceAdded(peer),
        ]);
        let mut events = device_monitor_events(vec![peer], live);
        assert!(
            matches!(events.next().await, Some((AdapterEvent::DeviceAdded(a), true)) if a == peer)
        );
        assert!(
            matches!(events.next().await, Some((AdapterEvent::DeviceRemoved(a), false)) if a == peer)
        );
        assert!(
            matches!(events.next().await, Some((AdapterEvent::DeviceAdded(a), false)) if a == peer)
        );
        assert!(events.next().await.is_none());
    }

    #[tokio::test]
    async fn disconnect_cancels_recovery_without_a_live_session() {
        let peer = address("AA:BB:CC:DD:EE:01");
        let task = tokio::spawn(std::future::pending::<()>());
        let reconnects = Arc::new(Mutex::new(HashMap::from([(peer, task)])));
        let connections = Arc::new(Mutex::new(Vec::new()));

        assert!(!BluetoothDaemon::stop_iap2_for_disconnect(peer, &connections, &reconnects).await);
        assert!(reconnects.lock().await.is_empty());
    }

    #[test]
    fn reconnect_key_promotion_yields_to_an_existing_canonical_task() {
        let private = address("61:B7:33:1C:77:95");
        let identity = address("A8:AB:B5:AB:02:ED");
        let mut reconnects = HashMap::from([(private, "private"), (identity, "canonical")]);

        assert!(!promote_map_key(&mut reconnects, private, identity));
        assert_eq!(reconnects, HashMap::from([(identity, "canonical")]));
    }

    #[test]
    fn reconnect_key_follows_canonical_address_promotion() {
        let private = address("61:B7:33:1C:77:95");
        let identity = address("A8:AB:B5:AB:02:ED");
        let mut reconnects = HashMap::from([(private, "task")]);

        assert!(promote_map_key(&mut reconnects, private, identity));
        assert_eq!(reconnects, HashMap::from([(identity, "task")]));
    }

    #[test]
    fn iphone_metadata_recovers_from_stale_cached_uuids() {
        assert!(metadata_identifies_iap2_device(
            Some("Neel's iPhone"),
            Some("iPhone"),
            false
        ));
        assert!(metadata_identifies_iap2_device(None, None, true));
        assert_eq!(
            classify_iap2_metadata(None, Some("61:B7:33:1C:77:95"), false, false),
            Iap2CandidateClassification::Incomplete
        );
        assert!(!iap2_metadata_is_ready(None, None));
        assert!(!iap2_metadata_is_ready(None, Some(0)));
        assert!(iap2_metadata_is_ready(Some("Neel's iPhone"), Some(0)));
        assert!(iap2_metadata_is_ready(None, Some(1)));
    }

    #[test]
    fn android_metadata_does_not_trigger_direct_iap2_dial() {
        assert!(!metadata_identifies_iap2_device(
            Some("Pixel 10"),
            Some("Pixel 10"),
            false
        ));
        assert!(!device_type_identifies_ios("android"));
        assert!(device_type_identifies_ios("iphone"));
    }

    #[test]
    fn macos_metadata_does_not_trigger_direct_iap2_dial() {
        assert!(!metadata_identifies_iap2_device(
            Some("Neel's MacBook Pro"),
            Some("Nocturne Connector"),
            false
        ));
        assert!(!device_type_identifies_ios("macos_connector"));
    }

    #[test]
    fn macos_fresh_pair_retries_after_stalled_authentication() {
        let timeout = BluetoothDaemon::MACOS_CONNECTOR_PROBE_TIMEOUT;
        let released = Duration::from_millis(30_158);
        let mut starts = vec![Duration::ZERO];
        for (attempt, spent) in [timeout, timeout, timeout, Duration::ZERO]
            .into_iter()
            .enumerate()
        {
            let elapsed = starts[attempt] + spent;
            let Some(delay) = fresh_pair_retry_delay(attempt, true, elapsed) else {
                break;
            };
            starts.push(elapsed + delay);
        }
        assert!(
            starts.iter().any(|start| *start > released),
            "no probe after the pairing ACL was released at {released:?}, starts: {starts:?}"
        );
        assert_eq!(starts, [0, 6, 14, 26, 32].map(Duration::from_secs));
        assert_eq!(fresh_pair_retry_delay(4, true, starts[4]), None);
    }

    #[test]
    fn only_macos_gets_a_late_probe_even_when_every_dial_fails_immediately() {
        let mut elapsed = Duration::ZERO;
        for (attempt, expected) in [2, 4, 8].into_iter().enumerate() {
            let delay = Duration::from_secs(expected);
            assert_eq!(fresh_pair_retry_delay(attempt, false, elapsed), Some(delay));
            assert_eq!(fresh_pair_retry_delay(attempt, true, elapsed), Some(delay));
            elapsed += delay;
        }
        assert_eq!(fresh_pair_retry_delay(3, false, elapsed), None);
        elapsed += fresh_pair_retry_delay(3, true, elapsed).unwrap();
        assert_eq!(elapsed, Duration::from_secs(32));
        assert_eq!(fresh_pair_retry_delay(4, true, elapsed), None);
    }

    #[tokio::test]
    async fn mac_probe_without_callback_keeps_the_late_retry_armed() {
        let root = tempfile::tempdir().unwrap();
        let registry = KnownMacOSConnectors::load(root.path().join("connectors.json")).await;
        let mac = address("02:00:00:00:00:01");
        let slot = Mutex::new(PhoneSlot::default());
        let cancel = slot
            .lock()
            .await
            .observe_pairing(&mut HashMap::new(), mac, mac, true)
            .unwrap();

        let probe = || BluetoothDaemon::finish_fresh_mac_probe(mac, &slot, &registry, &cancel);
        assert_eq!(
            probe().await,
            Some(ConnectionOutcome::WaitingForMacConnector)
        );
        assert!(registry.contains(mac).await);
        assert!(slot.lock().await.can_probe_fresh_mac(mac, &[], 4));

        slot.lock().await.session_started(mac);
        assert_eq!(probe().await, Some(ConnectionOutcome::Connected));
        slot.lock().await.disconnect(mac);
        registry.forget(&[mac]).await;
        assert_eq!(probe().await, None);
        assert!(!registry.contains(mac).await);
    }

    #[tokio::test]
    async fn forget_without_a_pairing_event_cancels_the_pending_mac_probe() {
        let root = tempfile::tempdir().unwrap();
        let registry =
            KnownMacOSConnectors::load(root.path().join("known-macos-connectors.json")).await;
        let mac = address("02:00:00:00:00:01");
        let mut slot = PhoneSlot::default();
        let mut recent = HashMap::new();
        let cancel = slot.observe_pairing(&mut recent, mac, mac, true).unwrap();
        let slot = Mutex::new(slot);
        BluetoothDaemon::finish_unpair(Ok(()), &[mac], &slot, &Mutex::new(recent), &registry)
            .await
            .unwrap();
        assert!(cancel.is_cancelled());
        assert!(!slot.lock().await.can_probe_fresh_mac(mac, &[], 4));
    }

    #[test]
    fn macos_metadata_triggers_connector_transport_recovery() {
        assert!(metadata_identifies_computer(
            Some("computer"),
            None,
            None,
            None
        ));
        assert!(metadata_identifies_computer(None, Some(0x010c), None, None));
        assert!(metadata_identifies_computer(
            None,
            None,
            Some("Neel's MacBook Pro"),
            Some("Nocturne Connector")
        ));
        assert!(!metadata_identifies_computer(
            Some("phone"),
            Some(0x020c),
            Some("Pixel 10"),
            Some("Pixel 10")
        ));
    }

    #[test]
    fn custom_mac_name_still_uses_computer_identity() {
        assert!(metadata_identifies_computer(
            Some("computer"),
            None,
            Some("Astrid"),
            Some("Astrid")
        ));
        assert!(metadata_identifies_computer(
            None,
            Some(0x010c),
            Some("Astrid"),
            Some("Astrid")
        ));
    }

    #[tokio::test]
    async fn late_explicit_mac_probe_cannot_restore_a_forgotten_identity() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("connectors.json");
        let registry = KnownMacOSConnectors::load(path.clone()).await;
        let mac = address("02:00:00:00:00:01");
        let slot = Mutex::new(PhoneSlot::default());
        let recent = Mutex::new(HashMap::new());
        let complete =
            || BluetoothDaemon::finish_explicit_mac_probe(mac, &slot, &recent, &registry);

        slot.lock().await.startup_bonds.insert(mac);
        complete().await;
        assert!(registry.contains(mac).await);

        let in_flight = complete();
        BluetoothDaemon::finish_unpair(Ok(()), &[mac], &slot, &recent, &registry)
            .await
            .unwrap();
        in_flight.await;
        assert!(!registry.contains(mac).await);
        assert!(!KnownMacOSConnectors::load(path).await.contains(mac).await);

        assert!(slot
            .lock()
            .await
            .observe_pairing(&mut *recent.lock().await, mac, mac, true)
            .is_some());
        complete().await;
        assert!(registry.contains(mac).await);
    }

    #[tokio::test]
    async fn explicit_unpair_forgets_macos_aliases_without_a_pairing_event() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("known-macos-connectors.json");
        let registry = KnownMacOSConnectors::load(path.clone()).await;
        let requested = address("61:B7:33:1C:77:95");
        let object = address("7E:95:20:98:9D:13");
        let identity = address("50:F2:65:EB:36:E1");
        let other = address("D8:3A:DD:31:B0:49");
        for peer in [requested, object, identity, other] {
            registry.remember(peer).await;
        }

        BluetoothDaemon::finish_unpair(
            Ok(()),
            &[requested, object, identity],
            &Mutex::new(PhoneSlot::default()),
            &Mutex::new(HashMap::new()),
            &registry,
        )
        .await
        .unwrap();

        let reloaded = KnownMacOSConnectors::load(path).await;
        for state in [&reloaded, &registry] {
            assert_eq!(*state.peers.lock().await, HashSet::from([other]));
        }
    }

    #[tokio::test]
    async fn failed_unpair_preserves_macos_identity() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("known-macos-connectors.json");
        let registry = KnownMacOSConnectors::load(path.clone()).await;
        let peer = address("50:F2:65:EB:36:E1");
        registry.remember(peer).await;

        let result = BluetoothDaemon::finish_unpair(
            Err(anyhow::anyhow!("RemoveDevice failed").into()),
            &[peer],
            &Mutex::new(PhoneSlot::default()),
            &Mutex::new(HashMap::new()),
            &registry,
        )
        .await;

        assert!(result.is_err());
        assert!(registry.contains(peer).await);
        assert!(KnownMacOSConnectors::load(path).await.contains(peer).await);
    }

    #[tokio::test]
    async fn learned_macos_identity_survives_metadata_and_restart() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("known-macos-connectors.json");
        let astrid = address("50:F2:65:EB:36:E1");

        let registry = KnownMacOSConnectors::load(path.clone()).await;
        registry.remember(astrid).await;
        assert!(registry.contains(astrid).await);

        let reloaded = KnownMacOSConnectors::load(path).await;
        assert!(reloaded.contains(astrid).await);
        reloaded.forget(&[astrid]).await;
        assert!(!reloaded.contains(astrid).await);
    }

    #[test]
    fn iap2_recovery_requires_an_unblocked_pairing() {
        assert!(iap2_reconnect_allowed(true, false));
        assert!(!iap2_reconnect_allowed(true, true));
        assert!(!iap2_reconnect_allowed(false, false));
    }

    #[test]
    fn recognizes_transient_adapter_startup_errors() {
        let error = |kind| bluer::Error {
            kind,
            message: String::new(),
        };

        assert!(is_transient_adapter_startup_error(&error(
            ErrorKind::NotFound
        )));
        assert!(is_transient_adapter_startup_error(&error(
            ErrorKind::NotReady
        )));
        assert!(is_transient_adapter_startup_error(&error(
            ErrorKind::Internal(InternalErrorKind::DBus("org.bluez.Error.Busy".to_string()))
        )));
        assert!(is_transient_adapter_startup_error(&error(
            ErrorKind::Internal(InternalErrorKind::DBus(
                "org.freedesktop.DBus.Error.ServiceUnknown".to_string()
            ))
        )));
        assert!(is_transient_adapter_startup_error(&error(
            ErrorKind::Internal(InternalErrorKind::DBus(
                "org.freedesktop.DBus.Error.NameHasNoOwner".to_string()
            ))
        )));
        assert!(!is_transient_adapter_startup_error(&error(
            ErrorKind::Failed
        )));
    }
}
