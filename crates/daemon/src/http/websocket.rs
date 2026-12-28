use crate::app::hid_mapping::method_to_hid_command;
use crate::app::{AppMessage, AppMessagePriority};
use crate::audio::WakeWordCommand;
use crate::error::Result;
use crate::hardware::ImageCache;
use crate::http::image_fetch::PendingImageFetches;
use crate::ota::slots;
use crate::system::ab;
use bytes::Bytes;
use futures::{Sink, SinkExt, StreamExt};
use libnocturne::generated::bluetooth::*;
use libnocturne::generated::device::*;
use libnocturne::generated::media_control::MediaNowPlayingUpdateEvent;
use libnocturne::generated::spotify::*;
use libnocturne::generated::voice::VoiceWakewordStateEvent;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, Mutex, RwLock};
use tokio_tungstenite::{accept_async, tungstenite::Message, WebSocketStream};
use tokio_util::sync::CancellationToken;
use tracing::{debug, error, info, warn};
use uuid::Uuid;

const CLIENT_QUEUE_CAPACITY: usize = 64;
const SOCKET_WRITE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum WebSocketMessage {
    #[serde(rename = "request")]
    Request {
        id: String,
        method: String,
        params: serde_json::Value,
    },
    #[serde(rename = "response")]
    Response {
        id: String,
        result: serde_json::Value,
    },
    #[serde(rename = "error")]
    Error { id: String, error: String },
    #[serde(rename = "event")]
    Event {
        topic: String,
        data: serde_json::Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        server_timestamp_ms: Option<u128>,
    },
}

pub struct WebSocketConnection {
    id: String,
    addr: SocketAddr,
    tx: mpsc::Sender<WebSocketMessage>,
    disconnect: CancellationToken,
}

impl WebSocketConnection {
    fn enqueue(&self, message: WebSocketMessage) {
        if self.disconnect.is_cancelled() {
            return;
        }
        if let Err(error) = self.tx.try_send(message) {
            warn!(connection_id = %self.id, address = %self.addr, %error,
                "Disconnecting WebSocket client whose outbound queue cannot accept a message");
            self.disconnect.cancel();
        }
    }
}

async fn send_websocket_message<S>(
    sender: &mut S,
    message: Message,
    disconnect: &CancellationToken,
    write_timeout: Duration,
) -> Result<()>
where
    S: Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
{
    tokio::select! {
        biased;
        _ = disconnect.cancelled() => Err(std::io::Error::new(
            std::io::ErrorKind::ConnectionAborted, "WebSocket client disconnected after queue overflow"
        ).into()),
        result = tokio::time::timeout(write_timeout, sender.send(message)) => {
            result.map_err(|_| std::io::Error::new(
                std::io::ErrorKind::TimedOut, "WebSocket write timed out"
            ))??;
            Ok(())
        }
    }
}

fn playback_active_from_now_playing(data: &serde_json::Value) -> Option<bool> {
    let event = serde_json::from_value::<MediaNowPlayingUpdateEvent>(data.clone()).ok()?;
    let playback_attributes = event
        .playback_attributes
        .or_else(|| data.get("PlaybackAttributes").cloned())?;
    let status = playback_attributes
        .get("PlaybackStatus")
        .or_else(|| playback_attributes.get("playback_status"))
        .or_else(|| playback_attributes.get("playbackStatus"))?
        .as_str()?;
    Some(status.eq_ignore_ascii_case("playing"))
}

pub(crate) fn canonical_music_request(
    method: &str,
    params: serde_json::Value,
) -> std::result::Result<Option<(String, serde_json::Value)>, String> {
    let Some(canonical_method) = canonical_music_method(method) else {
        return Ok(None);
    };
    let params = normalize_music_params(canonical_method, params);
    let data = match canonical_method {
        "spotify.album.get" => typed::<SpotifyAlbumGetRequest>(params),
        "spotify.album.tracks" => typed::<SpotifyAlbumTracksRequest>(params),
        "spotify.artist.get" => typed::<SpotifyArtistGetRequest>(params),
        "spotify.artist.top_tracks" => typed::<SpotifyArtistTopTracksRequest>(params),
        "spotify.auth.get_status" => typed::<SpotifyAuthGetStatusRequest>(unit_params(params)),
        "spotify.devices" => typed::<SpotifyDevicesRequest>(unit_params(params)),
        "spotify.dj.signal" => typed::<SpotifyDjSignalRequest>(params),
        "spotify.dj.start" => typed::<SpotifyDjStartRequest>(unit_params(params)),
        "spotify.image.fetch" => typed::<SpotifyImageFetchRequest>(params),
        "spotify.me.playlists" => typed::<SpotifyMePlaylistsRequest>(params),
        "spotify.me.profile" => typed::<SpotifyMeProfileRequest>(unit_params(params)),
        "spotify.me.recently_played" => typed::<SpotifyMeRecentlyPlayedRequest>(params),
        "spotify.me.shows" => typed::<SpotifyMeShowsRequest>(params),
        "spotify.me.shows.contains" => typed::<SpotifyMeShowsContainsRequest>(params),
        "spotify.me.shows.remove" => typed::<SpotifyMeShowsRemoveRequest>(params),
        "spotify.me.shows.save" => typed::<SpotifyMeShowsSaveRequest>(params),
        "spotify.me.top_artists" => typed::<SpotifyMeTopArtistsRequest>(params),
        "spotify.me.top_tracks" => typed::<SpotifyMeTopTracksRequest>(params),
        "spotify.me.tracks" => typed::<SpotifyMeTracksRequest>(params),
        "spotify.me.tracks.contains" => typed::<SpotifyMeTracksContainsRequest>(params),
        "spotify.me.tracks.remove" => typed::<SpotifyMeTracksRemoveRequest>(params),
        "spotify.me.tracks.save" => typed::<SpotifyMeTracksSaveRequest>(params),
        "spotify.player.next" => typed::<SpotifyPlayerNextRequest>(object_params(params)),
        "spotify.player.pause" => typed::<SpotifyPlayerPauseRequest>(unit_params(params)),
        "spotify.player.play" => typed::<SpotifyPlayerPlayRequest>(params),
        "spotify.player.previous" => typed::<SpotifyPlayerPreviousRequest>(unit_params(params)),
        "spotify.player.queue" => typed::<SpotifyPlayerQueueRequest>(unit_params(params)),
        "spotify.player.queue.add" => typed::<SpotifyPlayerQueueAddRequest>(params),
        "spotify.player.repeat" => typed::<SpotifyPlayerRepeatRequest>(params),
        "spotify.player.seek" => typed::<SpotifyPlayerSeekRequest>(params),
        "spotify.player.shuffle" => typed::<SpotifyPlayerShuffleRequest>(params),
        "spotify.player.speed" => typed::<SpotifyPlayerSpeedRequest>(params),
        "spotify.player.state" => typed::<SpotifyPlayerStateRequest>(unit_params(params)),
        "spotify.player.transfer" => typed::<SpotifyPlayerTransferRequest>(params),
        "spotify.player.volume" => typed::<SpotifyPlayerVolumeRequest>(params),
        "spotify.playlist.get" => typed::<SpotifyPlaylistGetRequest>(params),
        "spotify.playlist.tracks" => typed::<SpotifyPlaylistTracksRequest>(params),
        "spotify.radio.discoveries" => typed::<SpotifyRadioDiscoveriesRequest>(unit_params(params)),
        "spotify.radio.mixes" => typed::<SpotifyRadioMixesRequest>(unit_params(params)),
        "spotify.radio.playlist" => typed::<SpotifyRadioPlaylistRequest>(params),
        "spotify.radio.top_mix" => typed::<SpotifyRadioTopMixRequest>(unit_params(params)),
        "spotify.show.episodes" => typed::<SpotifyShowEpisodesRequest>(params),
        "spotify.show.get" => typed::<SpotifyShowGetRequest>(params),
        "spotify.track.lyrics" => typed::<SpotifyTrackLyricsRequest>(params),
        _ => unreachable!("canonical music method table drifted"),
    }?;
    Ok(Some((canonical_method.to_string(), data)))
}

fn companion_music_request(
    method: &str,
    params: serde_json::Value,
    platform: Option<&str>,
) -> std::result::Result<Option<(String, serde_json::Value)>, String> {
    let Some((canonical_method, mut params)) = canonical_music_request(method, params)? else {
        return Ok(None);
    };

    if platform != Some("web") {
        return Ok(Some((canonical_method, params)));
    }

    if matches!(
        canonical_method.as_str(),
        "spotify.album.tracks" | "spotify.playlist.tracks"
    ) {
        if let serde_json::Value::Object(map) = &mut params {
            if let Some(content_id) = map.get("content_id").cloned() {
                map.entry("id".to_string()).or_insert(content_id);
            }
        }
    }

    let method = match canonical_method.as_str() {
        "spotify.artist.top_tracks" => "spotify.artist.topTracks",
        "spotify.auth.get_status" => "spotify.auth.getStatus",
        "spotify.me.recently_played" => "spotify.me.recentlyPlayed",
        "spotify.me.top_artists" => "spotify.me.topArtists",
        "spotify.me.top_tracks" => "spotify.me.topTracks",
        "spotify.radio.top_mix" => "spotify.radio.topMix",
        _ => canonical_method.as_str(),
    };

    Ok(Some((method.to_string(), params)))
}

fn typed<T>(params: serde_json::Value) -> std::result::Result<serde_json::Value, String>
where
    T: for<'de> Deserialize<'de> + Serialize,
{
    let decoded = serde_json::from_value::<T>(params)
        .map_err(|err| format!("invalid request payload: {err}"))?;
    serde_json::to_value(decoded).map_err(|err| format!("failed to encode request payload: {err}"))
}

fn object_params(params: serde_json::Value) -> serde_json::Value {
    match params {
        serde_json::Value::Null => serde_json::Value::Object(serde_json::Map::new()),
        value => value,
    }
}

fn unit_params(params: serde_json::Value) -> serde_json::Value {
    match params {
        serde_json::Value::Object(_) => serde_json::Value::Null,
        value => value,
    }
}

fn canonical_music_method(method: &str) -> Option<&'static str> {
    Some(match method {
        "spotify.album.get" => "spotify.album.get",
        "spotify.album.tracks" => "spotify.album.tracks",
        "spotify.artist.get" => "spotify.artist.get",
        "spotify.artist.topTracks" | "spotify.artist.top_tracks" => "spotify.artist.top_tracks",
        "spotify.auth.getStatus" | "spotify.auth.get_status" => "spotify.auth.get_status",
        "spotify.devices" => "spotify.devices",
        "spotify.dj.signal" => "spotify.dj.signal",
        "spotify.dj.start" => "spotify.dj.start",
        "spotify.image.fetch" => "spotify.image.fetch",
        "spotify.me.playlists" => "spotify.me.playlists",
        "spotify.me.profile" => "spotify.me.profile",
        "spotify.me.recentlyPlayed" | "spotify.me.recently_played" => "spotify.me.recently_played",
        "spotify.me.shows" => "spotify.me.shows",
        "spotify.me.shows.contains" => "spotify.me.shows.contains",
        "spotify.me.shows.remove" => "spotify.me.shows.remove",
        "spotify.me.shows.save" => "spotify.me.shows.save",
        "spotify.me.topArtists" | "spotify.me.top_artists" => "spotify.me.top_artists",
        "spotify.me.topTracks" | "spotify.me.top_tracks" => "spotify.me.top_tracks",
        "spotify.me.tracks" => "spotify.me.tracks",
        "spotify.me.tracks.contains" => "spotify.me.tracks.contains",
        "spotify.me.tracks.remove" => "spotify.me.tracks.remove",
        "spotify.me.tracks.save" => "spotify.me.tracks.save",
        "spotify.player.next" => "spotify.player.next",
        "spotify.player.pause" => "spotify.player.pause",
        "spotify.player.play" => "spotify.player.play",
        "spotify.player.previous" => "spotify.player.previous",
        "spotify.player.queue" => "spotify.player.queue",
        "spotify.player.queue.add" => "spotify.player.queue.add",
        "spotify.player.repeat" => "spotify.player.repeat",
        "spotify.player.seek" => "spotify.player.seek",
        "spotify.player.shuffle" => "spotify.player.shuffle",
        "spotify.player.speed" => "spotify.player.speed",
        "spotify.player.state" => "spotify.player.state",
        "spotify.player.transfer" => "spotify.player.transfer",
        "spotify.player.volume" => "spotify.player.volume",
        "spotify.playlist.get" => "spotify.playlist.get",
        "spotify.playlist.tracks" => "spotify.playlist.tracks",
        "spotify.radio.discoveries" => "spotify.radio.discoveries",
        "spotify.radio.mixes" => "spotify.radio.mixes",
        "spotify.radio.playlist" => "spotify.radio.playlist",
        "spotify.radio.topMix" | "spotify.radio.top_mix" => "spotify.radio.top_mix",
        "spotify.show.episodes" => "spotify.show.episodes",
        "spotify.show.get" => "spotify.show.get",
        "spotify.track.lyrics" => "spotify.track.lyrics",
        _ => return None,
    })
}

fn normalize_music_params(method: &str, params: serde_json::Value) -> serde_json::Value {
    let serde_json::Value::Object(mut map) = params else {
        return params;
    };

    for target in [
        "content_id",
        "context_uri",
        "device_id",
        "device_ids",
        "track_name",
        "artist_name",
        "album_name",
        "duration_ms",
        "position_ms",
        "time_range",
        "volume_percent",
    ] {
        normalize_alias(&mut map, target);
    }

    if matches!(
        method,
        "spotify.album.get"
            | "spotify.album.tracks"
            | "spotify.artist.get"
            | "spotify.artist.top_tracks"
            | "spotify.playlist.get"
            | "spotify.playlist.tracks"
            | "spotify.show.get"
            | "spotify.show.episodes"
            | "spotify.track.lyrics"
    ) {
        normalize_content_id(&mut map);
    }

    serde_json::Value::Object(map)
}

fn normalize_content_id(map: &mut serde_json::Map<String, serde_json::Value>) {
    if map.contains_key("content_id") {
        return;
    }
    for alias in ["contentId", "id"] {
        if let Some(value) = map.remove(alias) {
            map.insert("content_id".to_string(), value);
            return;
        }
    }
}

fn normalize_alias(map: &mut serde_json::Map<String, serde_json::Value>, target: &str) {
    if map.contains_key(target) {
        return;
    }
    let mut alias = String::new();
    let mut upper_next = false;
    for ch in target.chars() {
        if ch == '_' {
            upper_next = true;
        } else if upper_next {
            alias.extend(ch.to_uppercase());
            upper_next = false;
        } else {
            alias.push(ch);
        }
    }
    if let Some(value) = map.remove(&alias) {
        map.insert(target.to_string(), value);
    }
}

const UNSCOPED_APP_ROUTE: &str = "__unscoped__";

#[derive(Clone)]
struct AppReadyEntry {
    data: serde_json::Value,
    source_peer: Option<String>,
    generation: u64,
}

#[derive(Clone)]
struct ActiveAppReady {
    data: serde_json::Value,
    route: Option<String>,
    source_peer: Option<String>,
}

struct BluetoothLink {
    event: BluetoothConnectionEvent,
    closing: Option<CancellationToken>,
}

impl BluetoothLink {
    fn live(&self) -> Option<&BluetoothConnectionEvent> {
        if self
            .closing
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            return None;
        }
        Some(&self.event)
    }
}

#[derive(Default)]
struct AppReadyRegistry {
    entries: HashMap<String, AppReadyEntry>,
    active_route: Option<String>,
    next_generation: u64,
    links: HashMap<String, BluetoothLink>,
    handoff_pending: bool,
}

impl AppReadyRegistry {
    fn closing(&self, route: &str) -> bool {
        self.links
            .get(route)
            .is_some_and(|link| link.live().is_none())
    }

    fn live_links(&self) -> impl Iterator<Item = &BluetoothConnectionEvent> {
        self.links.values().filter_map(BluetoothLink::live)
    }

    fn has_link(&self, device: &str) -> bool {
        self.live_links().any(|link| link.device == device)
    }

    fn selected_link(&self) -> Option<&BluetoothConnectionEvent> {
        if let Some(route) = &self.active_route {
            let link = self.links.get(route)?.live()?;
            let peer = self.entries.get(route)?.source_peer.as_deref()?;
            return (link.device == peer).then_some(link);
        }
        let mut links = self.live_links();
        let first = links.next()?;
        links
            .all(|link| {
                link.device == first.device && link.connection_type == first.connection_type
            })
            .then_some(first)
    }

    fn native_media_route(&self, method: &str) -> Option<String> {
        method_to_hid_command(method)?;
        let link = self.selected_link()?;
        (link.connection_type.as_deref() == Some("iap2")).then(|| format!("iap2:{}", link.device))
    }

    fn register(
        &mut self,
        route: Option<&str>,
        source_peer: Option<&str>,
        data: serde_json::Value,
    ) {
        self.next_generation = self.next_generation.saturating_add(1);
        let route = route.unwrap_or(UNSCOPED_APP_ROUTE).to_string();
        self.entries.insert(
            route.clone(),
            AppReadyEntry {
                data,
                source_peer: source_peer.map(ToOwned::to_owned),
                generation: self.next_generation,
            },
        );
        self.active_route = Some(route);
        self.handoff_pending = false;
    }

    fn active(&self) -> Option<ActiveAppReady> {
        let route = self.active_route.as_ref()?;
        if self.closing(route) {
            return None;
        }
        let entry = self.entries.get(route)?;
        Some(ActiveAppReady {
            data: entry.data.clone(),
            route: (route != UNSCOPED_APP_ROUTE).then(|| route.clone()),
            source_peer: entry.source_peer.clone(),
        })
    }

    fn voice_locked(&self) -> bool {
        self.active_route
            .as_ref()
            .and_then(|route| self.entries.get(route))
            .is_some_and(|entry| {
                !matches!(entry.data["platform"].as_str(), Some("ios" | "android"))
                    || entry.data["subscribed"] != true
            })
    }

    fn is_active(&self, route: &str) -> bool {
        self.active_route.as_deref() == Some(route)
    }

    fn update_active(&mut self, update: &serde_json::Value) {
        let Some(route) = self.active_route.as_ref() else {
            return;
        };
        let Some(entry) = self.entries.get_mut(route) else {
            return;
        };
        if let Some(subscribed) = update.get("subscribed") {
            entry.data["subscribed"] = subscribed.clone();
        }
        update_compatible_field(
            &mut entry.data,
            update,
            "subscription_status",
            "subscriptionStatus",
        );
        update_compatible_field(&mut entry.data, update, "has_lifetime", "hasLifetime");
        update_compatible_field(&mut entry.data, update, "is_admin", "isAdmin");
        update_compatible_field(
            &mut entry.data,
            update,
            "entitlements_verified",
            "entitlementsVerified",
        );
    }

    fn remove(&mut self, route: &str) -> Option<ActiveAppReady> {
        self.entries.remove(route);
        if self.active_route.as_deref() != Some(route) {
            return None;
        }

        self.handoff_pending = false;
        self.active_route = self
            .entries
            .iter()
            .filter(|(route, _)| !self.closing(route))
            .max_by_key(|(_, entry)| entry.generation)
            .map(|(route, _)| route.clone());
        self.active()
    }
}

fn update_compatible_field(
    cached: &mut serde_json::Value,
    update: &serde_json::Value,
    canonical: &str,
    compatible: &str,
) {
    let Some(value) = update.get(canonical).or_else(|| update.get(compatible)) else {
        return;
    };

    if cached.get(canonical).is_some() || cached.get(compatible).is_none() {
        cached[canonical] = value.clone();
    }
    if cached.get(compatible).is_some() {
        cached[compatible] = value.clone();
    }
}

fn phone_request_route(device: &str, active_app: Option<&ActiveAppReady>) -> String {
    if let Some(active_app) = active_app {
        let is_android = active_app
            .data
            .get("platform")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|platform| platform.eq_ignore_ascii_case("android"));
        let peer_matches = active_app
            .source_peer
            .as_deref()
            .is_some_and(|peer| peer.eq_ignore_ascii_case(device));
        if is_android && peer_matches {
            if let Some(route) = active_app
                .route
                .as_deref()
                .filter(|route| route.starts_with("spp:"))
            {
                return route.to_string();
            }
        }
    }

    format!("iap2:{device}")
}

static APP_LAUNCH_PUBLICATION_LOCK: Mutex<()> = Mutex::const_new(());

pub struct WebSocketServer {
    connections: Arc<RwLock<HashMap<String, WebSocketConnection>>>,
    app_manager_tx: mpsc::UnboundedSender<AppMessage>,
    wakeword_tx: mpsc::UnboundedSender<WakeWordCommand>,
    port: u16,
    image_cache: Arc<Mutex<ImageCache>>,
    pending_image_fetches: Mutex<PendingImageFetches>,
    app_ready_registry: Arc<RwLock<AppReadyRegistry>>,
    last_wakeword_state: Arc<RwLock<Option<bool>>>,
    last_playback_active: Arc<AtomicBool>,
    pairing_window_lock: Arc<Mutex<()>>,
    pairing_window_requested: Arc<AtomicBool>,
}

async fn accept_with_retry<T, F: std::future::Future<Output = std::io::Result<T>>>(
    mut accept: impl FnMut() -> F,
) -> T {
    loop {
        match accept().await {
            Ok(client) => return client,
            Err(error) => {
                warn!(%error, "WebSocket accept failed, retrying");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }
}

impl WebSocketServer {
    async fn send_typed_response<T>(&self, request_id: String, result: T)
    where
        T: Serialize,
    {
        let result = serde_json::to_value(result).unwrap_or_else(|err| {
            serde_json::json!({
                "success": false,
                "error": format!("failed to encode response: {err}")
            })
        });
        self.send_response(request_id, result).await;
    }

    fn decode_params<T>(params: serde_json::Value) -> serde_json::Result<T>
    where
        T: for<'de> Deserialize<'de>,
    {
        serde_json::from_value(params)
    }

    fn ab_response<T>(info: &crate::system::ab::ABData) -> serde_json::Result<T>
    where
        T: for<'de> Deserialize<'de>,
    {
        serde_json::from_value(info.to_json_value())
    }

    pub fn new(
        app_manager_tx: mpsc::UnboundedSender<AppMessage>,
        wakeword_tx: mpsc::UnboundedSender<WakeWordCommand>,
        port: u16,
        image_cache: Arc<Mutex<ImageCache>>,
    ) -> Self {
        Self {
            connections: Arc::new(RwLock::new(HashMap::new())),
            app_manager_tx,
            wakeword_tx,
            port,
            image_cache,
            pending_image_fetches: Mutex::new(PendingImageFetches::default()),
            app_ready_registry: Arc::new(RwLock::new(AppReadyRegistry::default())),
            last_wakeword_state: Arc::new(RwLock::new(None)),
            last_playback_active: Arc::new(AtomicBool::new(false)),
            pairing_window_lock: Arc::new(Mutex::new(())),
            pairing_window_requested: Arc::new(AtomicBool::new(false)),
        }
    }

    async fn apply_pairing_window(
        adapter: &bluer::Adapter,
        discoverable: bool,
    ) -> bluer::Result<()> {
        if discoverable {
            adapter.set_pairable(true).await?;
            if let Err(error) = adapter.set_discoverable(true).await {
                if let Err(rollback_error) = adapter.set_pairable(false).await {
                    warn!(
                        "Failed to close Pairable after discovery failed: {}",
                        rollback_error
                    );
                }
                return Err(error);
            }
        } else {
            let discoverable_result = adapter.set_discoverable(false).await;
            let pairable_result = adapter.set_pairable(false).await;
            discoverable_result?;
            pairable_result?;
        }

        Ok(())
    }

    pub async fn restore_pairing_window(&self, adapter: &bluer::Adapter) -> bluer::Result<bool> {
        let _transition = self.pairing_window_lock.lock().await;
        let discoverable = self.pairing_window_requested.load(Ordering::SeqCst);
        Self::apply_pairing_window(adapter, discoverable).await?;
        Ok(discoverable)
    }

    pub fn image_cache(&self) -> Arc<Mutex<ImageCache>> {
        Arc::clone(&self.image_cache)
    }

    pub async fn update_last_wakeword_state(&self, muted: bool) {
        *self.last_wakeword_state.write().await = Some(muted);
        self.broadcast_event(
            "voice.wakeword.state".to_string(),
            serde_json::to_value(VoiceWakewordStateEvent { muted })
                .expect("generated voice wakeword state event should serialize"),
        )
        .await;
    }

    /// Answers every request waiting for `url` with the companion's result.
    pub async fn complete_image_fetch(
        &self,
        url: &str,
        request_id: &str,
        result: serde_json::Value,
    ) {
        let request_ids = self
            .pending_image_fetches
            .lock()
            .await
            .complete(url, request_id);
        for request_id in request_ids {
            self.send_response(request_id, result.clone()).await;
        }
    }

    pub async fn fail_image_fetch(&self, request_id: &str, error: String) {
        let request_ids = self.pending_image_fetches.lock().await.fail(request_id);
        for request_id in request_ids {
            self.send_error(request_id, error.clone()).await;
        }
    }

    /// Fails fetches whose app session is gone so a new session never waits on them.
    pub async fn fail_image_fetches_for_route(&self, route: &str) {
        let request_ids = self.pending_image_fetches.lock().await.fail_route(route);
        if request_ids.is_empty() {
            return;
        }
        info!(
            route,
            count = request_ids.len(),
            "Failing image fetches from a closed app session"
        );
        for request_id in request_ids {
            self.send_error(request_id, "Phone app session closed".to_string())
                .await;
        }
    }

    pub async fn start(self: Arc<Self>) -> Result<()> {
        let listener = TcpListener::bind(format!("127.0.0.1:{}", self.port)).await?;
        info!("WebSocket server listening on port {}", self.port);

        loop {
            let (stream, addr) = accept_with_retry(|| listener.accept()).await;
            let server = Arc::clone(&self);
            tokio::spawn(async move {
                if let Err(e) = server.handle_connection(stream, addr).await {
                    error!("WebSocket connection error from {}: {}", addr, e);
                }
            });
        }
    }

    async fn handle_connection(&self, stream: TcpStream, addr: SocketAddr) -> Result<()> {
        let ws_stream = accept_async(stream).await?;
        let connection_id = Uuid::new_v4().to_string();

        info!(
            "WebSocket connection {} established from {}",
            connection_id, addr
        );

        let (tx, rx) = mpsc::channel(CLIENT_QUEUE_CAPACITY);
        let disconnect = CancellationToken::new();

        let connection = WebSocketConnection {
            id: connection_id.clone(),
            addr,
            tx,
            disconnect: disconnect.clone(),
        };

        self.register_client(connection).await;

        if let Some(muted) = *self.last_wakeword_state.read().await {
            debug!(
                "Replaying cached voice.wakeword.state to new WebSocket client {}",
                connection_id
            );
            let connections = self.connections.read().await;
            if let Some(conn) = connections.get(&connection_id) {
                conn.enqueue(WebSocketMessage::Event {
                    topic: "voice.wakeword.state".to_string(),
                    data: serde_json::to_value(VoiceWakewordStateEvent { muted })
                        .expect("generated voice wakeword state event should serialize"),
                    server_timestamp_ms: None,
                });
            }
        }

        let result = self
            .handle_websocket_messages(ws_stream, connection_id.clone(), rx, disconnect)
            .await;

        {
            let mut connections = self.connections.write().await;
            connections.remove(&connection_id);
        }

        info!(
            "WebSocket connection {} from {} closed",
            connection_id, addr
        );
        result
    }

    async fn register_client(&self, connection: WebSocketConnection) {
        let registry = self.app_ready_registry.read().await;
        let mut connections = self.connections.write().await;
        if let Some(link) = registry.selected_link() {
            connection.enqueue(WebSocketMessage::Event {
                topic: "bluetooth.connection".into(),
                data: serde_json::json!(link),
                server_timestamp_ms: None,
            });
        }
        if let Some(active_app) = registry.active() {
            connection.enqueue(WebSocketMessage::Event {
                topic: "app.ready".into(),
                data: active_app.data,
                server_timestamp_ms: None,
            });
        }
        connections.insert(connection.id.clone(), connection);
    }

    async fn handle_websocket_messages(
        &self,
        ws_stream: WebSocketStream<TcpStream>,
        connection_id: String,
        mut outbound_rx: mpsc::Receiver<WebSocketMessage>,
        disconnect: CancellationToken,
    ) -> Result<()> {
        let (mut ws_sender, mut ws_receiver) = ws_stream.split();

        loop {
            tokio::select! {
                biased;
                _ = disconnect.cancelled() => break,
                msg = ws_receiver.next() => {
                    match msg {
                        Some(Ok(Message::Text(text))) => {
                            if let Err(e) = self.handle_incoming_message(&text).await {
                                error!("Error handling WebSocket message: {}", e);
                                let error_msg = WebSocketMessage::Error {
                                    id: "unknown".to_string(),
                                    error: e.to_string(),
                                };
                                let json = serde_json::to_string(&error_msg)?;
                                send_websocket_message(&mut ws_sender, Message::Text(json), &disconnect, SOCKET_WRITE_TIMEOUT).await?;
                            }
                        }
                        Some(Ok(Message::Close(_))) => {
                            debug!("WebSocket connection {} closed by client", connection_id);
                            break;
                        }
                        Some(Err(e)) => {
                            warn!("WebSocket error on connection {}: {}", connection_id, e);
                            break;
                        }
                        None => {
                            debug!("WebSocket connection {} ended", connection_id);
                            break;
                        }
                        _ => {}
                    }
                }
                outbound_msg = outbound_rx.recv() => {
                    match outbound_msg {
                        Some(msg) => {
                            let json = serde_json::to_string(&msg)?;
                            send_websocket_message(&mut ws_sender, Message::Text(json), &disconnect, SOCKET_WRITE_TIMEOUT).await?;
                        }
                        None => break,
                    }
                }
            }
        }

        Ok(())
    }

    async fn handle_incoming_message(&self, text: &str) -> Result<()> {
        let ws_msg: WebSocketMessage = serde_json::from_str(text)?;

        match ws_msg {
            WebSocketMessage::Request { id, method, params } => {
                debug!("WebSocket request: {} -> {}", id, method);

                if method == "device.appLaunch.get" || method == "device.appLaunch.set" {
                    // Keep snapshots, responses and state events in the same order as writes.
                    let _publication = APP_LAUNCH_PUBLICATION_LOCK.lock().await;
                    let result = if method == "device.appLaunch.set" {
                        match Self::decode_params(params) {
                            Ok(update) => crate::system::app_launch::update(update).await,
                            Err(error) => {
                                self.send_error(
                                    id,
                                    format!("invalid app launch preference: {error}"),
                                )
                                .await;
                                return Ok(());
                            }
                        }
                    } else {
                        crate::system::app_launch::get().await
                    };
                    match result {
                        Ok(settings) => {
                            self.send_typed_response(id, settings).await;
                            if method == "device.appLaunch.set" {
                                self.broadcast_event(
                                    "device.appLaunch.state".to_string(),
                                    serde_json::to_value(settings)?,
                                )
                                .await;
                            }
                        }
                        Err(error) => self.send_error(id, error.to_string()).await,
                    }
                    return Ok(());
                }

                if method.starts_with("device.ab.") {
                    match method.as_str() {
                        "device.ab.get" => {
                            match ab::open_and_load_ab_data() {
                                Ok(info) => {
                                    let response: DeviceAbGetResponse = Self::ab_response(&info)?;
                                    self.send_typed_response(id, response).await;
                                }
                                Err(e) => {
                                    self.send_error(id, e.to_string()).await;
                                }
                            }
                            return Ok(());
                        }
                        "device.ab.reset" => {
                            match ab::open_and_load_ab_data() {
                                Ok(mut info) => {
                                    info.reset();
                                    match ab::save_ab_data(info.clone()) {
                                        Ok(()) => {
                                            let response: DeviceAbResetResponse =
                                                Self::ab_response(&info)?;
                                            self.send_typed_response(id, response).await;
                                        }
                                        Err(e) => {
                                            self.send_error(id, e.to_string()).await;
                                        }
                                    }
                                }
                                Err(e) => {
                                    self.send_error(id, e.to_string()).await;
                                }
                            }
                            return Ok(());
                        }
                        "device.ab.setSlot" | "device.ab.set_slot" => {
                            let request: DeviceAbSetSlotRequest = match Self::decode_params(params)
                            {
                                Ok(request) => request,
                                Err(error) => {
                                    self.send_error(id, format!("invalid params: {error}"))
                                        .await;
                                    return Ok(());
                                }
                            };
                            if request.slot > 1 {
                                self.send_error(
                                    id,
                                    "invalid slot number: must be 0 or 1".to_string(),
                                )
                                .await;
                                return Ok(());
                            }
                            match ab::open_and_load_ab_data() {
                                Ok(mut info) => {
                                    info.set_active_slot(request.slot as usize);
                                    match ab::save_ab_data(info.clone()) {
                                        Ok(()) => {
                                            let response: DeviceAbSetSlotResponse =
                                                Self::ab_response(&info)?;
                                            self.send_typed_response(id, response).await;
                                        }
                                        Err(e) => {
                                            self.send_error(id, e.to_string()).await;
                                        }
                                    }
                                }
                                Err(e) => {
                                    self.send_error(id, e.to_string()).await;
                                }
                            }
                            return Ok(());
                        }
                        "device.ab.setBootResult" | "device.ab.set_boot_result" => {
                            let request: DeviceAbSetBootResultRequest =
                                match Self::decode_params(params) {
                                    Ok(request) => request,
                                    Err(error) => {
                                        self.send_error(id, format!("invalid params: {error}"))
                                            .await;
                                        return Ok(());
                                    }
                                };
                            if request.result != 0 && request.result != 1 {
                                self.send_error(
                                    id,
                                    "invalid boot result: must be 0 or 1".to_string(),
                                )
                                .await;
                                return Ok(());
                            }
                            match ab::open_and_load_ab_data() {
                                Ok(mut info) => {
                                    if request.result == 0 {
                                        info.failover();
                                    } else {
                                        let active = info.get_active_slot();
                                        info.set_successful_boot(active);
                                    }
                                    match ab::save_ab_data(info.clone()) {
                                        Ok(()) => {
                                            let response: DeviceAbSetBootResultResponse =
                                                Self::ab_response(&info)?;
                                            self.send_typed_response(id, response).await;
                                        }
                                        Err(e) => {
                                            self.send_error(id, e.to_string()).await;
                                        }
                                    }
                                }
                                Err(e) => {
                                    self.send_error(id, e.to_string()).await;
                                }
                            }
                            return Ok(());
                        }
                        "device.ab.failover" => {
                            match ab::open_and_load_ab_data() {
                                Ok(mut info) => {
                                    info.failover();
                                    match ab::save_ab_data(info.clone()) {
                                        Ok(()) => {
                                            let response: DeviceAbFailoverResponse =
                                                Self::ab_response(&info)?;
                                            self.send_typed_response(id, response).await;
                                        }
                                        Err(e) => {
                                            self.send_error(id, e.to_string()).await;
                                        }
                                    }
                                }
                                Err(e) => {
                                    self.send_error(id, e.to_string()).await;
                                }
                            }
                            return Ok(());
                        }
                        _ => {}
                    }
                }

                if method.starts_with("device.brightness.") {
                    match method.as_str() {
                        "device.brightness.get" => {
                            match crate::hardware::get_brightness_config().await {
                                Ok(config) => {
                                    self.send_typed_response(
                                        id,
                                        DeviceBrightnessGetResponse {
                                            auto: config.auto,
                                            brightness: config.brightness,
                                        },
                                    )
                                    .await;
                                }
                                Err(e) => {
                                    self.send_error(id, e.to_string()).await;
                                }
                            }
                            return Ok(());
                        }
                        "device.brightness.set" => {
                            let request: DeviceBrightnessSetRequest =
                                match Self::decode_params(params) {
                                    Ok(request) => request,
                                    Err(error) => {
                                        self.send_error(id, format!("invalid params: {error}"))
                                            .await;
                                        return Ok(());
                                    }
                                };

                            match crate::hardware::set_brightness(request.brightness).await {
                                Ok(()) => match crate::hardware::get_brightness_config().await {
                                    Ok(config) => {
                                        self.send_typed_response(
                                            id,
                                            DeviceBrightnessSetResponse {
                                                auto: config.auto,
                                                brightness: config.brightness,
                                            },
                                        )
                                        .await;
                                    }
                                    Err(e) => {
                                        self.send_error(id, e.to_string()).await;
                                    }
                                },
                                Err(e) => {
                                    self.send_error(id, e.to_string()).await;
                                }
                            }
                            return Ok(());
                        }
                        "device.brightness.auto" => {
                            let request: DeviceBrightnessAutoRequest =
                                match Self::decode_params(params) {
                                    Ok(request) => request,
                                    Err(error) => {
                                        self.send_error(id, format!("invalid params: {error}"))
                                            .await;
                                        return Ok(());
                                    }
                                };

                            match crate::hardware::set_auto_brightness(request.enabled).await {
                                Ok(()) => match crate::hardware::get_brightness_config().await {
                                    Ok(config) => {
                                        self.send_typed_response(
                                            id,
                                            DeviceBrightnessAutoResponse {
                                                auto: config.auto,
                                                brightness: config.brightness,
                                            },
                                        )
                                        .await;
                                    }
                                    Err(e) => {
                                        self.send_error(id, e.to_string()).await;
                                    }
                                },
                                Err(e) => {
                                    self.send_error(id, e.to_string()).await;
                                }
                            }
                            return Ok(());
                        }
                        _ => {}
                    }
                }

                if method.starts_with("device.display.") {
                    match method.as_str() {
                        "device.display.get" => {
                            match crate::hardware::get_display_config().await {
                                Ok(config) => {
                                    self.send_typed_response(
                                        id,
                                        DeviceDisplayGetResponse {
                                            auto: config.auto,
                                            brightness: config.brightness,
                                            sleeping: crate::hardware::is_display_sleeping(),
                                        },
                                    )
                                    .await;
                                }
                                Err(e) => {
                                    self.send_error(id, e.to_string()).await;
                                }
                            }
                            return Ok(());
                        }
                        "device.display.sleep" => {
                            match crate::hardware::sleep_display().await {
                                Ok(config) => {
                                    self.send_typed_response(
                                        id,
                                        DeviceDisplaySleepResponse {
                                            auto: config.auto,
                                            brightness: config.brightness,
                                            sleeping: crate::hardware::is_display_sleeping(),
                                        },
                                    )
                                    .await;
                                }
                                Err(e) => {
                                    self.send_error(id, e.to_string()).await;
                                }
                            }
                            return Ok(());
                        }
                        "device.display.wake" => {
                            match crate::hardware::wake_display().await {
                                Ok(config) => {
                                    self.send_typed_response(
                                        id,
                                        DeviceDisplayWakeResponse {
                                            auto: config.auto,
                                            brightness: config.brightness,
                                            sleeping: crate::hardware::is_display_sleeping(),
                                        },
                                    )
                                    .await;
                                }
                                Err(e) => {
                                    self.send_error(id, e.to_string()).await;
                                }
                            }
                            return Ok(());
                        }
                        _ => {}
                    }
                }

                if method == "bluetooth.pairing.pending" {
                    let request = crate::bluetooth::pairing::pending_request()
                        .map(serde_json::to_value)
                        .transpose()?;
                    self.send_typed_response(id, BluetoothPairingPendingResponse { request })
                        .await;
                    return Ok(());
                }
                if method == "bluetooth.discoverable" {
                    let request = Self::decode_params::<BluetoothDiscoverableRequest>(params)
                        .unwrap_or(BluetoothDiscoverableRequest { discoverable: true });
                    let discoverable = request.discoverable;

                    info!("Setting Bluetooth pairing window to: {}", discoverable);

                    let transition_result = async {
                        let _transition = self.pairing_window_lock.lock().await;
                        self.pairing_window_requested
                            .store(discoverable, Ordering::SeqCst);
                        let session = bluer::Session::new().await?;
                        let adapter = session.default_adapter().await?;
                        Self::apply_pairing_window(&adapter, discoverable).await
                    }
                    .await;

                    if let Err(error) = transition_result {
                        warn!("Failed to set Bluetooth pairing window: {}", error);
                        self.send_error(id, error.to_string()).await;
                        return Ok(());
                    }

                    info!("Bluetooth pairing window set to: {}", discoverable);

                    self.send_typed_response(
                        id,
                        BluetoothDiscoverableResponse {
                            discoverable,
                            status: "requested".to_string(),
                        },
                    )
                    .await;

                    self.broadcast_event(
                        "bluetooth.discoverable".to_string(),
                        serde_json::to_value(BluetoothDiscoverableEvent { discoverable })?,
                    )
                    .await;

                    return Ok(());
                }

                if method == "bluetooth.devices.list" {
                    use dbus::arg::RefArg;
                    use dbus::blocking::stdintf::org_freedesktop_dbus::ObjectManager;
                    use dbus::blocking::Connection;
                    use std::time::Duration;

                    let read_devices =
                        || -> std::result::Result<BluetoothDevicesListResponse, String> {
                            let conn = Connection::new_system().map_err(|e| e.to_string())?;
                            let proxy = conn.with_proxy("org.bluez", "/", Duration::from_secs(1));
                            let objects = proxy.get_managed_objects().map_err(|e| e.to_string())?;

                            let mut devices = Vec::new();

                            for (_path, interfaces) in objects {
                                if let Some(device_props) = interfaces.get("org.bluez.Device1") {
                                    let address = device_props
                                        .get("Address")
                                        .and_then(|v| v.0.as_str())
                                        .unwrap_or("unknown")
                                        .to_string();

                                    let name = device_props
                                        .get("Name")
                                        .and_then(|v| v.0.as_str())
                                        .or_else(|| {
                                            device_props.get("Alias").and_then(|v| v.0.as_str())
                                        })
                                        .unwrap_or("Unknown Device")
                                        .to_string();

                                    let icon = device_props
                                        .get("Icon")
                                        .and_then(|v| v.0.as_str())
                                        .map(|value| value.to_string());

                                    let class =
                                        device_props.get("Class").and_then(|v| v.0.as_u64());

                                    let looks_like_macos_connector =
                                        crate::bluetooth::metadata_identifies_computer(
                                            icon.as_deref(),
                                            class.and_then(|value| u32::try_from(value).ok()),
                                            Some(&name),
                                            Some(&name),
                                        );

                                    let paired = device_props
                                        .get("Paired")
                                        .and_then(|v| v.0.as_u64())
                                        .map(|v| v != 0)
                                        .unwrap_or(false);

                                    let blocked = device_props
                                        .get("Blocked")
                                        .and_then(|v| v.0.as_u64())
                                        .map(|v| v != 0)
                                        .unwrap_or(false);

                                    let connected = device_props
                                        .get("Connected")
                                        .and_then(|v| v.0.as_u64())
                                        .map(|v| v != 0)
                                        .unwrap_or(false);

                                    let trusted = device_props
                                        .get("Trusted")
                                        .and_then(|v| v.0.as_u64())
                                        .map(|v| v != 0)
                                        .unwrap_or(false);

                                    if paired {
                                        let mut payload = serde_json::json!({
                                            "address": address,
                                            "blocked": blocked,
                                            "default": trusted,
                                            "connected": connected,
                                            "device_info": {
                                                "name": name,
                                                "icon": icon,
                                                "class": class
                                            }
                                        });

                                        if looks_like_macos_connector {
                                            if let Some(object) = payload.as_object_mut() {
                                                object.insert(
                                                    "device_type".to_string(),
                                                    serde_json::json!("macos_connector"),
                                                );
                                                object.insert(
                                                    "connection_type".to_string(),
                                                    serde_json::json!("macos_connector"),
                                                );
                                                object.insert(
                                                    "channel".to_string(),
                                                    serde_json::json!(
                                                        crate::bluetooth::BluetoothDaemon::MACOS_CONNECTOR_PROBE_CHANNEL
                                                    ),
                                                );
                                            }
                                        }

                                        devices.push(payload);
                                    }
                                }
                            }

                            Ok(BluetoothDevicesListResponse {
                                payload: devices,
                                r#type: "bluetooth_device_list".to_string(),
                            })
                        };
                    let devices_result = tokio::task::spawn_blocking(read_devices)
                        .await
                        .unwrap_or_else(|error| {
                            Err(format!("Bluetooth device listing failed: {error}"))
                        });

                    match devices_result {
                        Ok(response) => self.send_typed_response(id, response).await,
                        Err(e) => {
                            let msg = WebSocketMessage::Error { id, error: e };
                            let connections = self.connections.read().await;
                            for connection in connections.values() {
                                connection.enqueue(msg.clone());
                            }
                        }
                    }
                    return Ok(());
                }

                if method == "bluetooth.device.connect" {
                    info!("Received bluetooth.device.connect request");
                    let params = match Self::decode_params::<BluetoothDeviceConnectRequest>(params)
                    {
                        Ok(request) => serde_json::to_value(request)?,
                        Err(e) => {
                            self.send_error(
                                id,
                                format!("invalid bluetooth.device.connect params: {e}"),
                            )
                            .await;
                            return Ok(());
                        }
                    };

                    let app_msg = AppMessage {
                        id,
                        protocol: "bluetooth.control".to_string(),
                        session_id: 1,
                        priority: AppMessagePriority::Normal,
                        data: Bytes::from(serde_json::to_vec(&serde_json::json!({
                            "method": method,
                            "params": params
                        }))?),
                    };

                    if let Err(e) = self.app_manager_tx.send(app_msg) {
                        error!(
                            "Failed to send bluetooth control message to app manager: {}",
                            e
                        );
                    }

                    return Ok(());
                }

                if method == "bluetooth.device.disconnect" {
                    info!("Received bluetooth.device.disconnect request");
                    let params =
                        match Self::decode_params::<BluetoothDeviceDisconnectRequest>(params) {
                            Ok(request) => serde_json::to_value(request)?,
                            Err(e) => {
                                self.send_error(
                                    id,
                                    format!("invalid bluetooth.device.disconnect params: {e}"),
                                )
                                .await;
                                return Ok(());
                            }
                        };

                    let app_msg = AppMessage {
                        id,
                        protocol: "bluetooth.control".to_string(),
                        session_id: 1,
                        priority: AppMessagePriority::Normal,
                        data: Bytes::from(serde_json::to_vec(&serde_json::json!({
                            "method": method,
                            "params": params
                        }))?),
                    };

                    if let Err(e) = self.app_manager_tx.send(app_msg) {
                        error!(
                            "Failed to send bluetooth control message to app manager: {}",
                            e
                        );
                    }

                    return Ok(());
                }

                if method == "bluetooth.device.unpair" || method == "bluetooth.device.forget" {
                    info!("Received {} request", method);
                    let params = match Self::decode_params::<BluetoothDeviceUnpairRequest>(params) {
                        Ok(request) => serde_json::to_value(request)?,
                        Err(e) => {
                            self.send_error(id, format!("invalid {method} params: {e}"))
                                .await;
                            return Ok(());
                        }
                    };

                    let app_msg = AppMessage {
                        id,
                        protocol: "bluetooth.control".to_string(),
                        session_id: 1,
                        priority: AppMessagePriority::Normal,
                        data: Bytes::from(serde_json::to_vec(&serde_json::json!({
                            "method": method,
                            "params": params
                        }))?),
                    };

                    if let Err(e) = self.app_manager_tx.send(app_msg) {
                        error!(
                            "Failed to send bluetooth control message to app manager: {}",
                            e
                        );
                    }

                    return Ok(());
                }

                if method == "device.version" {
                    match tokio::task::spawn_blocking(
                        crate::system::config::collect_device_version_metadata,
                    )
                    .await
                    {
                        Ok(metadata) => self.send_typed_response(id, metadata).await,
                        Err(err) => {
                            warn!(%err, "device.version metadata task failed");
                            self.send_error(id, err.to_string()).await;
                        }
                    }
                    return Ok(());
                }

                if method == "device.info" {
                    self.send_typed_response(
                        id,
                        crate::system::config::collect_device_info_metadata(),
                    )
                    .await;
                    return Ok(());
                }

                // The UI drives OTA in two explicit steps: `ota.request_check`
                // asks the companion to check the server (it replies with an
                // `ota.check_result` event and does NOT download), and
                // `ota.request_install` tells it to download + stream the update.
                // Both forward as events, the same `{topic, data}` shape the
                // companion already decodes, rather than `{method, params}` calls:
                // the phone's RPC client drops messages with no message `type`,
                // and the gateway tags a topic payload as an event.
                if method == "ota.request_check" || method == "ota.request_install" {
                    info!("{method} from UI; forwarding to companion over existing app path");
                    let app_msg = AppMessage {
                        id,
                        protocol: "com.usenocturne.daemon".to_string(),
                        session_id: 1,
                        priority: AppMessagePriority::Normal,
                        data: Bytes::from(serde_json::to_vec(&serde_json::json!({
                            "topic": method.as_str(),
                            "data": params
                        }))?),
                    };
                    if let Err(e) = self.app_manager_tx.send(app_msg) {
                        error!("Failed to forward {method} to app manager: {}", e);
                    }
                    return Ok(());
                }

                if method == "ota.activate" {
                    info!("Received explicit OTA activation request from UI");
                    match crate::ota::schedule_daemon_activation().await {
                        Ok(()) => {
                            self.send_typed_response(
                                id,
                                libnocturne::generated::ota::OtaActivateResponse {
                                    success: true,
                                    error: None,
                                },
                            )
                            .await;
                        }
                        Err(err) => {
                            warn!(error = %err, "Failed to schedule explicit OTA activation");
                            self.send_error(id, err).await;
                        }
                    }
                    return Ok(());
                }

                if method == "reset_boot_counter" {
                    info!("Received reset_boot_counter command, marking active slot successful");

                    let result = match slots::active_slot().and_then(slots::mark_slot_ok) {
                        Ok(()) => serde_json::json!({ "success": true }),
                        Err(e) => {
                            warn!("Failed to mark active slot successful: {}", e);
                            serde_json::json!({
                                "success": false,
                                "error": e.to_string()
                            })
                        }
                    };

                    let response = WebSocketMessage::Response { id, result };

                    let connections = self.connections.read().await;
                    for connection in connections.values() {
                        connection.enqueue(response.clone());
                    }

                    return Ok(());
                }

                if method == "device.power.reboot" {
                    info!("Received device.power.reboot command, executing reboot");

                    let _ = tokio::process::Command::new("sync").output().await;

                    let output = tokio::process::Command::new("reboot").output().await;

                    let result = match output {
                        Ok(result) => {
                            if result.status.success() {
                                info!("reboot executed successfully");
                                DevicePowerRebootResponse {
                                    success: true,
                                    error: None,
                                }
                            } else {
                                let stderr = String::from_utf8_lossy(&result.stderr).to_string();
                                warn!("reboot failed: {}", stderr);
                                DevicePowerRebootResponse {
                                    success: false,
                                    error: Some(stderr),
                                }
                            }
                        }
                        Err(e) => {
                            warn!("Failed to execute reboot: {}", e);
                            DevicePowerRebootResponse {
                                success: false,
                                error: Some(e.to_string()),
                            }
                        }
                    };

                    self.send_typed_response(id, result).await;

                    return Ok(());
                }

                if method == "device.power.off" {
                    info!("Received device.power.off command, executing halt");

                    let _ = tokio::process::Command::new("sync").output().await;

                    let output = tokio::process::Command::new("halt").output().await;

                    let result = match output {
                        Ok(result) => {
                            if result.status.success() {
                                info!("halt executed successfully");
                                DevicePowerOffResponse {
                                    success: true,
                                    error: None,
                                }
                            } else {
                                let stderr = String::from_utf8_lossy(&result.stderr).to_string();
                                warn!("halt failed: {}", stderr);
                                DevicePowerOffResponse {
                                    success: false,
                                    error: Some(stderr),
                                }
                            }
                        }
                        Err(e) => {
                            warn!("Failed to execute halt: {}", e);
                            DevicePowerOffResponse {
                                success: false,
                                error: Some(e.to_string()),
                            }
                        }
                    };

                    self.send_typed_response(id, result).await;

                    return Ok(());
                }

                if method == "device.power.shutdown" {
                    info!("Received device.power.shutdown command, executing halt");

                    let _ = tokio::process::Command::new("sync").output().await;

                    let output = tokio::process::Command::new("halt").output().await;

                    let result = match output {
                        Ok(result) => {
                            if result.status.success() {
                                info!("halt executed successfully");
                                DevicePowerShutdownResponse {
                                    success: true,
                                    error: None,
                                }
                            } else {
                                let stderr = String::from_utf8_lossy(&result.stderr).to_string();
                                warn!("halt failed: {}", stderr);
                                DevicePowerShutdownResponse {
                                    success: false,
                                    error: Some(stderr),
                                }
                            }
                        }
                        Err(e) => {
                            warn!("Failed to execute halt: {}", e);
                            DevicePowerShutdownResponse {
                                success: false,
                                error: Some(e.to_string()),
                            }
                        }
                    };

                    self.send_typed_response(id, result).await;

                    return Ok(());
                }

                if method == "device.factoryreset" || method == "device.factory_reset" {
                    info!("Received device.factoryreset command, executing factory reset sequence");

                    info!("Step 1/3: Staging the factory reset marker");
                    if let Err(e) = crate::system::factory_reset::stage().await {
                        warn!("Failed to stage the factory reset marker: {}", e);
                        self.send_typed_response(
                            id,
                            DeviceFactoryResetResponse {
                                success: false,
                                error: Some(format!("Failed to stage factory reset: {}", e)),
                            },
                        )
                        .await;
                        return Ok(());
                    }
                    info!("Factory reset marker staged successfully");

                    self.send_typed_response(
                        id,
                        DeviceFactoryResetResponse {
                            success: true,
                            error: None,
                        },
                    )
                    .await;

                    tokio::spawn(async {
                        tokio::time::sleep(std::time::Duration::from_millis(250)).await;

                        info!("Step 2/3: Clearing factory-resettable state");
                        if let Err(e) = crate::system::factory_reset::apply().await {
                            warn!("Failed to apply factory reset before reboot: {}", e);
                        } else {
                            info!("Factory-resettable state cleared successfully");
                        }

                        info!("Step 3/3: Syncing filesystem and rebooting");
                        match tokio::process::Command::new("sync").output().await {
                            Ok(result) if result.status.success() => {
                                info!("sync executed successfully");
                            }
                            Ok(result) => {
                                warn!(
                                    "sync failed: {}",
                                    String::from_utf8_lossy(&result.stderr).trim()
                                );
                            }
                            Err(e) => warn!("Failed to execute sync: {}", e),
                        }

                        match tokio::process::Command::new("shutdown")
                            .arg("-r")
                            .arg("now")
                            .output()
                            .await
                        {
                            Ok(result) if result.status.success() => {
                                info!("shutdown -r now executed successfully");
                            }
                            Ok(result) => {
                                warn!(
                                    "shutdown -r now failed: {}",
                                    String::from_utf8_lossy(&result.stderr).trim()
                                );
                            }
                            Err(e) => warn!("Failed to execute shutdown: {}", e),
                        }
                    });

                    return Ok(());
                }

                if matches!(
                    method.as_str(),
                    "phone.calls.get" | "phone.call.accept" | "phone.call.decline"
                ) {
                    let device = params
                        .get("device")
                        .and_then(serde_json::Value::as_str)
                        .filter(|device| !device.is_empty());
                    let Some(device) = device else {
                        self.send_error(id, "Missing phone device".to_string())
                            .await;
                        return Ok(());
                    };
                    let registry = self.app_ready_registry.read().await;
                    let active_app = registry.active();
                    let target_connection = phone_request_route(device, active_app.as_ref());
                    if registry.closing(&target_connection) {
                        drop(registry);
                        self.send_error(id, "Phone is disconnecting".into()).await;
                        return Ok(());
                    }
                    return self.forward_request(id, method, params, Some(&target_connection));
                }

                let registry = self.app_ready_registry.read().await;
                let Some(active_app) = registry.active() else {
                    if let Some(route) = registry.native_media_route(&method) {
                        return self.forward_request(id, method, params, Some(&route));
                    }
                    drop(registry);
                    self.send_error(id, "No active app session".to_string())
                        .await;
                    return Ok(());
                };
                drop(registry);
                let companion_platform = active_app
                    .data
                    .get("platform")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned);
                let (method, params) = match companion_music_request(
                    &method,
                    params.clone(),
                    companion_platform.as_deref(),
                ) {
                    Ok(Some(request)) => request,
                    Ok(None) => (method, params),
                    Err(error) => {
                        self.send_error(id, error).await;
                        return Ok(());
                    }
                };

                let is_image_fetch = method == "spotify.image.fetch";
                if is_image_fetch {
                    let request: SpotifyImageFetchRequest = Self::decode_params(params.clone())?;
                    debug!("Image fetch request for URL: {}", request.url);
                    // Held across the lookup: results are cached before they clear the
                    // pending entry, so a request always finds one or the other.
                    let mut pending_fetches = self.pending_image_fetches.lock().await;
                    let cached = self.image_cache.lock().await.get(&request.url).await;

                    if let Some(base64_data) = cached {
                        drop(pending_fetches);
                        debug!(
                            "CACHE HIT - Returning cached image for URL: {}",
                            request.url
                        );
                        self.send_typed_response(
                            id,
                            SpotifyImageFetchResponse {
                                url: request.url,
                                data: base64_data,
                                content_type: "image/jpeg".to_string(),
                            },
                        )
                        .await;

                        return Ok(());
                    }

                    if !pending_fetches.register(
                        &request.url,
                        &id,
                        active_app.route.as_deref(),
                        Instant::now(),
                    ) {
                        debug!("Joining in-flight image fetch for URL: {}", request.url);
                        return Ok(());
                    }
                    drop(pending_fetches);

                    info!(
                        "CACHE MISS - Forwarding image fetch to phone for URL: {}",
                        request.url
                    );
                }

                return self.forward_request(id, method, params, active_app.route.as_deref());
            }
            _ => {
                warn!("Unexpected WebSocket message type: {:?}", ws_msg);
            }
        }

        Ok(())
    }

    fn forward_request(
        &self,
        id: String,
        method: String,
        params: serde_json::Value,
        route: Option<&str>,
    ) -> Result<()> {
        let mut request = serde_json::json!({ "method": method, "params": params });
        if let Some(route) = route {
            request["_targetConnection"] = serde_json::json!(route);
        }
        let message = AppMessage {
            id,
            protocol: "com.usenocturne.daemon".to_string(),
            session_id: 1,
            priority: AppMessagePriority::Normal,
            data: Bytes::from(serde_json::to_vec(&request)?),
        };
        if let Err(error) = self.app_manager_tx.send(message) {
            error!(%error, "Failed to route app request");
        }
        Ok(())
    }

    pub(crate) async fn bluetooth_connected(&self, route: String, event: BluetoothConnectionEvent) {
        self.register_bluetooth_link(route, event, None).await;
    }

    pub(crate) async fn register_bluetooth_link(
        &self,
        route: String,
        event: BluetoothConnectionEvent,
        closing: Option<CancellationToken>,
    ) {
        let mut registry = self.app_ready_registry.write().await;
        let link = BluetoothLink {
            event: event.clone(),
            closing,
        };
        if link.live().is_none() {
            return;
        }
        if registry.active_route.is_some()
            && registry
                .selected_link()
                .is_some_and(|link| link.device != event.device)
        {
            registry.handoff_pending = true;
        }
        registry.links.insert(route, link);
        self.broadcast_bluetooth_connection(event).await;
    }

    pub(crate) async fn bluetooth_disconnected(
        &self,
        route: &str,
        event: BluetoothConnectionEvent,
    ) {
        self.fail_image_fetches_for_route(route).await;
        let mut registry = self.app_ready_registry.write().await;
        registry.links.remove(route);
        self.retire_app_route(&mut registry, route).await;
        if registry.has_link(&event.device) {
            return;
        }
        self.broadcast_bluetooth_connection(event).await;
        if registry.active_route.is_none() {
            if let Some(link) = registry.selected_link() {
                self.broadcast_bluetooth_connection(link.clone()).await;
            }
        } else if registry.handoff_pending
            && registry.selected_link().is_some_and(|owner| {
                registry
                    .live_links()
                    .all(|link| link.device == owner.device)
            })
        {
            registry.handoff_pending = false;
            if let Some(active) = registry.active() {
                self.publish_ready(&registry, active.data).await;
            }
        }
    }

    pub(crate) async fn broadcast_unowned_disconnect(&self, event: BluetoothConnectionEvent) {
        let registry = self.app_ready_registry.read().await;
        if !registry.has_link(&event.device) {
            self.broadcast_bluetooth_connection(event).await;
        }
    }

    pub(crate) async fn broadcast_bluetooth_connection(&self, event: BluetoothConnectionEvent) {
        self.send_event_to_clients("bluetooth.connection".into(), serde_json::json!(event))
            .await;
    }

    pub async fn clear_app_ready_for_route(&self, route: &str) {
        self.fail_image_fetches_for_route(route).await;
        let mut registry = self.app_ready_registry.write().await;
        self.retire_app_route(&mut registry, route).await;
    }

    async fn retire_app_route(&self, registry: &mut AppReadyRegistry, route: &str) {
        let was_active = registry.is_active(route);
        let promoted = registry.remove(route);
        if !was_active {
            return;
        }
        self.sync_voice_lock(registry);
        self.last_playback_active.store(false, Ordering::Relaxed);

        if let Some(active_app) = promoted {
            info!(
                route = active_app.route.as_deref().unwrap_or("unscoped"),
                "Promoted surviving app connection after active route closed"
            );
            self.publish_ready(registry, active_app.data).await;
        } else {
            self.send_event_to_clients(
                "subscription.updated".into(),
                serde_json::json!({ "entitlements_verified": false, "is_admin": false }),
            )
            .await;
        }
    }

    async fn publish_ready(&self, registry: &AppReadyRegistry, data: serde_json::Value) {
        if let Some(link) = registry.selected_link() {
            self.broadcast_bluetooth_connection(link.clone()).await;
        }
        self.send_event_to_clients("app.ready".into(), data).await;
    }

    fn sync_voice_lock(&self, registry: &AppReadyRegistry) {
        if self
            .wakeword_tx
            .send(WakeWordCommand::SessionLocked(registry.voice_locked()))
            .is_err()
        {
            warn!("Wake word listener unavailable during app session change");
        }
    }

    pub async fn has_voice_session(&self) -> bool {
        let registry = self.app_ready_registry.read().await;
        registry
            .active_route
            .as_deref()
            .is_some_and(|route| !registry.closing(route))
            && !registry.voice_locked()
    }

    pub fn playback_active_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.last_playback_active)
    }

    pub async fn broadcast_event(&self, topic: String, data: serde_json::Value) {
        self.broadcast_event_from_route(topic, data, None, None)
            .await;
    }

    pub async fn broadcast_event_from_route(
        &self,
        topic: String,
        data: serde_json::Value,
        route: Option<&str>,
        source_peer: Option<&str>,
    ) {
        if topic == "app.ready" || topic == "subscription.updated" {
            let mut registry = self.app_ready_registry.write().await;
            if route.is_some_and(|route| registry.closing(route)) {
                return;
            }
            if topic == "app.ready" {
                registry.register(route, source_peer, data.clone());
                self.sync_voice_lock(&registry);
                self.publish_ready(&registry, data).await;
            } else if registry.is_active(route.unwrap_or(UNSCOPED_APP_ROUTE)) {
                registry.update_active(&data);
                self.sync_voice_lock(&registry);
                self.send_event_to_clients(topic, data).await;
            }
            return;
        }
        if let Some(route) = route {
            let registry = self.app_ready_registry.read().await;
            if registry.active_route.is_some() && !registry.is_active(route) {
                debug!(route, %topic, "Ignoring event from inactive app connection");
                return;
            }
        }

        if topic == "media.now_playing.update" || topic == "media.nowPlaying.update" {
            if let Some(active) = playback_active_from_now_playing(&data) {
                self.last_playback_active.store(active, Ordering::Relaxed);
            }
        }

        self.send_event_to_clients(topic, data).await;
    }

    async fn send_event_to_clients(&self, topic: String, data: serde_json::Value) {
        let event = WebSocketMessage::Event {
            topic,
            data,
            server_timestamp_ms: None,
        };
        let connections = self.connections.read().await;

        for conn in connections.values() {
            conn.enqueue(event.clone());
        }
    }

    pub async fn send_response(&self, request_id: String, result: serde_json::Value) {
        let response = WebSocketMessage::Response {
            id: request_id,
            result,
        };

        let connections = self.connections.read().await;
        for conn in connections.values() {
            conn.enqueue(response.clone());
        }
    }

    pub async fn send_error(&self, request_id: String, error: String) {
        let error_msg = WebSocketMessage::Error {
            id: request_id,
            error,
        };

        let connections = self.connections.read().await;
        for conn in connections.values() {
            conn.enqueue(error_msg.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session_server() -> (WebSocketServer, mpsc::UnboundedReceiver<AppMessage>) {
        let (app_tx, app_rx) = mpsc::unbounded_channel();
        let server = WebSocketServer::new(
            app_tx,
            mpsc::unbounded_channel().0,
            0,
            Arc::new(Mutex::new(ImageCache::with_dir(std::env::temp_dir()))),
        );
        (server, app_rx)
    }

    async fn attach_kiosk(server: &WebSocketServer) -> mpsc::Receiver<WebSocketMessage> {
        let (tx, rx) = mpsc::channel(8);
        server
            .register_client(WebSocketConnection {
                id: Uuid::new_v4().to_string(),
                addr: "127.0.0.1:1234".parse().unwrap(),
                tx,
                disconnect: CancellationToken::new(),
            })
            .await;
        rx
    }

    fn link(device: &str, connection_type: &str) -> BluetoothConnectionEvent {
        BluetoothConnectionEvent {
            event: "connection_established".into(),
            device: device.into(),
            connection_type: Some(connection_type.into()),
            device_type: None,
            channel: None,
            initiated_by: None,
        }
    }

    async fn request(server: &WebSocketServer, method: &str) {
        server
            .handle_incoming_message(
                &serde_json::json!({
                    "type": "request", "id": method, "method": method, "params": {}
                })
                .to_string(),
            )
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn kiosk_replays_the_owning_phone_before_app_ready() {
        let (server, mut app_rx) = session_server();
        let owner = link("phone", "generic");
        server
            .bluetooth_connected("spp:owner".into(), owner.clone())
            .await;
        server
            .bluetooth_connected("iap2:other".into(), link("other", "iap2"))
            .await;
        let mut during_handoff = attach_kiosk(&server).await;
        assert!(during_handoff.try_recv().is_err(), "no owner yet");
        let ready = serde_json::json!({"platform": "android"});
        server
            .broadcast_event_from_route(
                "app.ready".into(),
                ready.clone(),
                Some("spp:owner"),
                Some("phone"),
            )
            .await;
        for mut rx in [during_handoff, attach_kiosk(&server).await] {
            assert!(
                matches!(rx.try_recv(), Ok(WebSocketMessage::Event { topic, data, .. })
                if topic == "bluetooth.connection" && data == serde_json::json!(owner))
            );
            assert!(
                matches!(rx.try_recv(), Ok(WebSocketMessage::Event { topic, data, .. })
                if topic == "app.ready" && data == ready)
            );
            assert!(rx.try_recv().is_err());
        }

        request(&server, "media.control.play").await;
        let payload: serde_json::Value =
            serde_json::from_slice(&app_rx.try_recv().unwrap().data).unwrap();
        assert_eq!(payload["_targetConnection"], "spp:owner");
        server.clear_app_ready_for_route("spp:owner").await;
        request(&server, "media.control.play").await;
        assert!(
            app_rx.try_recv().is_err(),
            "ambiguous links must not receive HID"
        );
    }

    fn next_event(rx: &mut mpsc::Receiver<WebSocketMessage>, expected: &str) -> serde_json::Value {
        let WebSocketMessage::Event { topic, data, .. } = rx.try_recv().unwrap() else {
            panic!("expected event {expected}");
        };
        assert_eq!(topic, expected);
        data
    }

    async fn android_ready(server: &WebSocketServer, route: &str, peer: &str) {
        server
            .broadcast_event_from_route(
                "app.ready".into(),
                serde_json::json!({"platform": "android"}),
                Some(route),
                Some(peer),
            )
            .await;
    }

    async fn close_spp(server: &WebSocketServer, route: &str, peer: &str) {
        server
            .bluetooth_disconnected(
                route,
                BluetoothConnectionEvent {
                    event: "connection_closed".into(),
                    ..link(peer, "android")
                },
            )
            .await;
    }

    #[tokio::test]
    async fn failed_handoff_restores_the_owner_with_current_grants() {
        let (server, _) = session_server();
        server
            .bluetooth_connected("spp:a".into(), link("A", "generic"))
            .await;
        android_ready(&server, "spp:a", "A").await;
        let mut rx = attach_kiosk(&server).await;
        next_event(&mut rx, "bluetooth.connection");
        next_event(&mut rx, "app.ready");
        server
            .bluetooth_connected("spp:b".into(), link("B", "generic"))
            .await;
        assert_eq!(next_event(&mut rx, "bluetooth.connection")["device"], "B");
        server
            .broadcast_event_from_route(
                "subscription.updated".into(),
                serde_json::json!({"entitlements_verified": false}),
                Some("spp:a"),
                Some("A"),
            )
            .await;
        next_event(&mut rx, "subscription.updated");

        close_spp(&server, "spp:b", "B").await;
        let closed = next_event(&mut rx, "bluetooth.connection");
        assert_eq!(closed["device"], "B");
        assert_eq!(closed["event"], "connection_closed");
        assert_eq!(
            next_event(&mut rx, "bluetooth.connection"),
            serde_json::json!(link("A", "generic"))
        );
        let restored = next_event(&mut rx, "app.ready");
        assert_eq!(restored["platform"], "android");
        assert_eq!(restored["entitlements_verified"], false);
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn failed_handoff_does_not_restore_an_iphone_that_is_shutting_down() {
        let (server, mut app_rx) = session_server();
        let closing = CancellationToken::new();
        server
            .register_bluetooth_link("iap2:A".into(), link("A", "iap2"), Some(closing.clone()))
            .await;
        let ready = serde_json::json!({"platform": "ios", "subscribed": true});
        server
            .broadcast_event_from_route(
                "app.ready".into(),
                ready.clone(),
                Some("iap2:A"),
                Some("A"),
            )
            .await;
        let mut rx = attach_kiosk(&server).await;
        next_event(&mut rx, "bluetooth.connection");
        next_event(&mut rx, "app.ready");
        assert!(server.has_voice_session().await);
        server
            .bluetooth_connected("spp:b".into(), link("B", "generic"))
            .await;
        assert_eq!(next_event(&mut rx, "bluetooth.connection")["device"], "B");
        closing.cancel();
        close_spp(&server, "spp:b", "B").await;
        assert_eq!(
            next_event(&mut rx, "bluetooth.connection")["event"],
            "connection_closed"
        );
        server
            .broadcast_event_from_route("app.ready".into(), ready, Some("iap2:A"), Some("A"))
            .await;
        assert!(rx.try_recv().is_err());
        assert!(attach_kiosk(&server).await.try_recv().is_err());
        assert!(!server.has_voice_session().await);
        request(&server, "media.control.play").await;
        assert!(matches!(rx.try_recv(), Ok(WebSocketMessage::Error { .. })));
        assert!(app_rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn completed_handoff_does_not_replay_readiness_on_old_peer_close() {
        let (server, _) = session_server();
        for (route, peer) in [("spp:a", "A"), ("spp:b", "B")] {
            server
                .bluetooth_connected(route.into(), link(peer, "generic"))
                .await;
            android_ready(&server, route, peer).await;
        }
        let mut rx = attach_kiosk(&server).await;
        assert_eq!(next_event(&mut rx, "bluetooth.connection")["device"], "B");
        next_event(&mut rx, "app.ready");
        close_spp(&server, "spp:a", "A").await;
        assert_eq!(next_event(&mut rx, "bluetooth.connection")["device"], "A");
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn kiosk_joining_mid_handoff_learns_the_survivor_before_it_becomes_ready() {
        let (server, _) = session_server();
        server
            .bluetooth_connected("spp:a".into(), link("A", "generic"))
            .await;
        android_ready(&server, "spp:a", "A").await;
        server
            .bluetooth_connected("spp:b".into(), link("B", "generic"))
            .await;
        let mut rx = attach_kiosk(&server).await;
        assert_eq!(next_event(&mut rx, "bluetooth.connection")["device"], "A");
        next_event(&mut rx, "app.ready");
        close_spp(&server, "spp:a", "A").await;
        assert_eq!(
            next_event(&mut rx, "subscription.updated")["entitlements_verified"],
            false
        );
        let closed = next_event(&mut rx, "bluetooth.connection");
        assert_eq!(closed["device"], "A");
        assert_eq!(closed["event"], "connection_closed");
        assert_eq!(
            next_event(&mut rx, "bluetooth.connection"),
            serde_json::json!(link("B", "generic"))
        );
        assert!(rx.try_recv().is_err());
        android_ready(&server, "spp:b", "B").await;
        assert_eq!(next_event(&mut rx, "bluetooth.connection")["device"], "B");
        assert_eq!(next_event(&mut rx, "app.ready")["platform"], "android");
    }

    #[tokio::test]
    async fn surviving_iphone_is_visible_without_an_app_stream() {
        let (server, mut app_rx) = session_server();
        server
            .bluetooth_connected("spp:a".into(), link("A", "generic"))
            .await;
        server
            .bluetooth_connected("iap2:B".into(), link("B", "iap2"))
            .await;
        let mut rx = attach_kiosk(&server).await;
        assert!(rx.try_recv().is_err());
        close_spp(&server, "spp:a", "A").await;
        assert_eq!(
            next_event(&mut rx, "bluetooth.connection")["event"],
            "connection_closed"
        );
        assert_eq!(
            next_event(&mut rx, "bluetooth.connection"),
            serde_json::json!(link("B", "iap2"))
        );
        server
            .broadcast_unowned_disconnect(BluetoothConnectionEvent {
                event: "connection_closed".into(),
                ..link("B", "rfcomm")
            })
            .await;
        assert!(rx.try_recv().is_err());
        request(&server, "media.control.next").await;
        let payload: serde_json::Value =
            serde_json::from_slice(&app_rx.try_recv().unwrap().data).unwrap();
        assert_eq!(payload["_targetConnection"], "iap2:B");
    }

    #[tokio::test]
    async fn late_spp_close_cannot_erase_a_replacement_on_the_same_peer() {
        let (server, mut app_rx) = session_server();
        for route in ["spp:old", "spp:new"] {
            server
                .bluetooth_connected(route.into(), link("phone", "generic"))
                .await;
            android_ready(&server, route, "phone").await;
        }
        let mut rx = attach_kiosk(&server).await;
        next_event(&mut rx, "bluetooth.connection");
        next_event(&mut rx, "app.ready");
        close_spp(&server, "spp:old", "phone").await;
        assert!(rx.try_recv().is_err(), "stale close reached the kiosk");
        let mut fresh = attach_kiosk(&server).await;
        assert_eq!(
            next_event(&mut fresh, "bluetooth.connection")["device"],
            "phone"
        );
        next_event(&mut fresh, "app.ready");
        request(&server, "media.control.play").await;
        let payload: serde_json::Value =
            serde_json::from_slice(&app_rx.try_recv().unwrap().data).unwrap();
        assert_eq!(payload["_targetConnection"], "spp:new");
        close_spp(&server, "spp:new", "phone").await;
        next_event(&mut rx, "subscription.updated");
        assert_eq!(
            next_event(&mut rx, "bluetooth.connection")["event"],
            "connection_closed"
        );
        assert!(attach_kiosk(&server).await.try_recv().is_err());
    }

    #[tokio::test]
    async fn closing_ea_preserves_only_native_controls_until_the_iphone_disconnects() {
        let (server, mut app_rx) = session_server();
        let iphone = link("phone", "iap2");
        server
            .bluetooth_connected("iap2:phone".into(), iphone.clone())
            .await;
        server
            .broadcast_event_from_route(
                "app.ready".into(),
                serde_json::json!({"platform":"ios", "subscribed":true}),
                Some("iap2:phone"),
                Some("phone"),
            )
            .await;
        server.clear_app_ready_for_route("iap2:phone").await;
        let mut rx = attach_kiosk(&server).await;
        assert!(
            matches!(rx.try_recv(), Ok(WebSocketMessage::Event { topic, data, .. })
            if topic == "bluetooth.connection" && data == serde_json::json!(iphone))
        );
        assert!(
            rx.try_recv().is_err(),
            "retired grants must not be replayed"
        );

        for method in [
            "media.control.play",
            "media.control.pause",
            "media.control.next",
            "media.control.volumeUp",
        ] {
            request(&server, method).await;
            let payload: serde_json::Value =
                serde_json::from_slice(&app_rx.try_recv().unwrap().data).unwrap();
            assert_eq!(payload["_targetConnection"], "iap2:phone");
            assert_eq!(payload["method"], method);
        }
        for method in ["media.control.unknown", "spotify.player.play"] {
            request(&server, method).await;
            assert!(
                matches!(rx.try_recv(), Ok(WebSocketMessage::Error { id, .. }) if id == method)
            );
        }
        server
            .bluetooth_disconnected(
                "iap2:phone",
                BluetoothConnectionEvent {
                    event: "connection_closed".into(),
                    connection_type: Some("rfcomm".into()),
                    ..iphone
                },
            )
            .await;
        assert!(attach_kiosk(&server).await.try_recv().is_err());
        request(&server, "media.control.next").await;
        assert!(app_rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn accept_retries_after_aborted_connection() {
        let mut attempts = [Err(std::io::ErrorKind::ConnectionAborted.into()), Ok(42)].into_iter();
        let client = accept_with_retry(|| std::future::ready(attempts.next().unwrap())).await;
        assert_eq!(client, 42);
    }

    #[tokio::test]
    async fn wake_word_follows_the_active_phone_and_subscription() {
        let (app_tx, _app_rx) = mpsc::unbounded_channel();
        let (voice_tx, mut voice_rx) = mpsc::unbounded_channel();
        let server = WebSocketServer::new(
            app_tx,
            voice_tx,
            0,
            Arc::new(Mutex::new(ImageCache::with_dir(std::env::temp_dir()))),
        );
        let ready = |platform: &str| serde_json::json!({"platform": platform, "subscribed": true});
        server
            .broadcast_event_from_route("app.ready".into(), ready("ios"), Some("phone"), None)
            .await;
        assert!(server.has_voice_session().await);
        server
            .broadcast_event_from_route("app.ready".into(), ready("web"), Some("pi"), None)
            .await;
        assert!(!server.has_voice_session().await);
        server.clear_app_ready_for_route("pi").await;
        assert!(server.has_voice_session().await);
        for subscribed in [false, true] {
            server
                .broadcast_event_from_route(
                    "subscription.updated".into(),
                    serde_json::json!({"subscribed": subscribed}),
                    Some("phone"),
                    None,
                )
                .await;
            assert_eq!(server.has_voice_session().await, subscribed);
        }
        for expected in [false, true, false, true, false] {
            assert!(
                matches!(voice_rx.try_recv(), Ok(WakeWordCommand::SessionLocked(locked)) if locked == expected)
            );
        }
    }

    #[tokio::test]
    async fn only_a_ready_route_can_grant_phone_permissions() {
        let server = WebSocketServer::new(
            mpsc::unbounded_channel().0,
            mpsc::unbounded_channel().0,
            0,
            Arc::new(Mutex::new(ImageCache::with_dir(std::env::temp_dir()))),
        );
        let (tx, mut rx) = mpsc::channel(8);
        server.connections.write().await.insert(
            "kiosk".into(),
            WebSocketConnection {
                id: "kiosk".into(),
                addr: "127.0.0.1:1234".parse().unwrap(),
                tx,
                disconnect: CancellationToken::new(),
            },
        );
        let grant = serde_json::json!({"is_admin": true, "entitlements_verified": true});
        let publish = |topic: &str, route: &'static str| {
            server.broadcast_event_from_route(topic.into(), grant.clone(), Some(route), None)
        };
        publish("subscription.updated", "phone").await;
        assert!(rx.try_recv().is_err(), "update before app.ready");
        publish("app.ready", "phone").await;
        publish("app.ready", "other").await;
        publish("subscription.updated", "phone").await;
        server.clear_app_ready_for_route("other").await;
        for _ in 0..3 {
            assert!(
                matches!(rx.try_recv(), Ok(WebSocketMessage::Event { topic, data, .. })
                if topic == "app.ready" && data == grant)
            );
        }
        server.clear_app_ready_for_route("other").await;
        assert!(
            rx.try_recv().is_err(),
            "a late close displaced the surviving phone"
        );

        server.clear_app_ready_for_route("phone").await;
        let Ok(WebSocketMessage::Event { topic, data, .. }) = rx.try_recv() else {
            panic!("the last app session ended without revoking phone permissions");
        };
        assert_eq!(topic, "subscription.updated");
        assert_eq!(data["entitlements_verified"], false);
        assert_eq!(data["is_admin"], false);
        publish("subscription.updated", "phone").await;
        assert!(
            rx.try_recv().is_err(),
            "the retired route restored its grants"
        );
    }

    #[tokio::test]
    async fn full_client_queue_disconnects_only_the_slow_client_and_preserves_order() {
        let (app_tx, _app_rx) = mpsc::unbounded_channel();
        let server = WebSocketServer::new(
            app_tx,
            mpsc::unbounded_channel().0,
            0,
            Arc::new(Mutex::new(ImageCache::with_dir(std::env::temp_dir()))),
        );
        let (slow_tx, mut slow_rx) = mpsc::channel(2);
        let (fast_tx, mut fast_rx) = mpsc::channel(2);
        let slow_disconnect = CancellationToken::new();
        let fast_disconnect = CancellationToken::new();
        for (id, tx, disconnect) in [
            ("slow", slow_tx, slow_disconnect.clone()),
            ("fast", fast_tx, fast_disconnect.clone()),
        ] {
            server.connections.write().await.insert(
                id.into(),
                WebSocketConnection {
                    id: id.into(),
                    addr: "127.0.0.1:1234".parse().unwrap(),
                    tx,
                    disconnect,
                },
            );
        }
        for id in 0..4 {
            server
                .send_response(id.to_string(), serde_json::json!({"sequence": id}))
                .await;
            let WebSocketMessage::Response { id: received, .. } = fast_rx.recv().await.unwrap()
            else {
                panic!("expected ordered response");
            };
            assert_eq!(received, id.to_string());
        }
        assert!(slow_disconnect.is_cancelled());
        assert!(!fast_disconnect.is_cancelled());
        for expected in ["0", "1"] {
            let WebSocketMessage::Response { id, .. } = slow_rx.try_recv().unwrap() else {
                panic!("expected queued response");
            };
            assert_eq!(id, expected);
        }
        assert!(slow_rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn repeated_image_requests_share_one_companion_fetch() {
        let (app_tx, mut app_rx) = mpsc::unbounded_channel();
        let cache_dir = std::env::temp_dir().join(format!("nocturne-images-{}", Uuid::new_v4()));
        let server = WebSocketServer::new(
            app_tx,
            mpsc::unbounded_channel().0,
            0,
            Arc::new(Mutex::new(ImageCache::with_dir(cache_dir))),
        );
        let (tx, mut rx) = mpsc::channel(8);
        server.connections.write().await.insert(
            "client".into(),
            WebSocketConnection {
                id: "client".into(),
                addr: "127.0.0.1:1234".parse().unwrap(),
                tx,
                disconnect: CancellationToken::new(),
            },
        );
        server.app_ready_registry.write().await.register(
            Some("iap2:phone"),
            None,
            serde_json::json!({ "platform": "ios" }),
        );

        let url = "https://i.scdn.co/image/cover";
        for id in ["first", "second"] {
            server
                .handle_incoming_message(
                    &serde_json::json!({
                        "type": "request",
                        "id": id,
                        "method": "spotify.image.fetch",
                        "params": { "url": url },
                    })
                    .to_string(),
                )
                .await
                .unwrap();
        }
        assert_eq!(app_rx.try_recv().unwrap().id, "first");
        assert!(app_rx.try_recv().is_err());

        server
            .complete_image_fetch(url, "first", serde_json::json!({ "data": "cover" }))
            .await;
        for expected in ["first", "second"] {
            let WebSocketMessage::Response { id, result } = rx.try_recv().unwrap() else {
                panic!("expected image response");
            };
            assert_eq!(id, expected);
            assert_eq!(result["data"], "cover");
        }
    }

    #[tokio::test]
    async fn malformed_request_params_answer_the_request_id() {
        let (app_tx, _app_rx) = mpsc::unbounded_channel();
        let server = WebSocketServer::new(
            app_tx,
            mpsc::unbounded_channel().0,
            0,
            Arc::new(Mutex::new(ImageCache::with_dir(std::env::temp_dir()))),
        );
        let (tx, mut rx) = mpsc::channel(8);
        server.connections.write().await.insert(
            "client".into(),
            WebSocketConnection {
                id: "client".into(),
                addr: "127.0.0.1:1234".parse().unwrap(),
                tx,
                disconnect: CancellationToken::new(),
            },
        );

        for (id, method, params) in [
            (
                "set-slot",
                "device.ab.setSlot",
                serde_json::json!({ "slot": "a" }),
            ),
            (
                "boot-result",
                "device.ab.setBootResult",
                serde_json::json!({}),
            ),
            (
                "brightness",
                "device.brightness.set",
                serde_json::json!({ "brightness": "x" }),
            ),
            (
                "auto",
                "device.brightness.auto",
                serde_json::json!({ "enabled": 1 }),
            ),
        ] {
            let request = serde_json::json!({
                "type": "request",
                "id": id,
                "method": method,
                "params": params,
            });
            server
                .handle_incoming_message(&request.to_string())
                .await
                .expect("malformed params must be answered, not bubbled");
            let WebSocketMessage::Error { id: received, .. } = rx.try_recv().unwrap() else {
                panic!("expected an error reply for {method}");
            };
            assert_eq!(received, id);
        }
    }

    #[tokio::test]
    async fn stalled_socket_write_times_out() {
        let (transport, _unread_peer) = tokio::io::duplex(64);
        let mut socket = WebSocketStream::from_raw_socket(
            transport,
            tokio_tungstenite::tungstenite::protocol::Role::Server,
            None,
        )
        .await;
        let error = send_websocket_message(
            &mut socket,
            Message::Text("x".repeat(16 * 1024)),
            &CancellationToken::new(),
            Duration::from_millis(20),
        )
        .await
        .unwrap_err();
        assert!(matches!(error, crate::error::NocturnedError::Io(error)
            if error.kind() == std::io::ErrorKind::TimedOut));
    }

    #[tokio::test]
    async fn queue_disconnect_interrupts_a_stalled_socket_write() {
        let (transport, _unread_peer) = tokio::io::duplex(64);
        let mut socket = WebSocketStream::from_raw_socket(
            transport,
            tokio_tungstenite::tungstenite::protocol::Role::Server,
            None,
        )
        .await;
        let disconnect = CancellationToken::new();
        let cancel = disconnect.clone();
        let cancel_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(5)).await;
            cancel.cancel();
        });
        let error = send_websocket_message(
            &mut socket,
            Message::Text("x".repeat(16 * 1024)),
            &disconnect,
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
        cancel_task.await.unwrap();
        assert!(matches!(error, crate::error::NocturnedError::Io(error)
            if error.kind() == std::io::ErrorKind::ConnectionAborted));
    }

    const LEGACY_CONNECTOR_METHODS: [(&str, &str); 6] = [
        ("spotify.artist.topTracks", "spotify.artist.top_tracks"),
        ("spotify.auth.getStatus", "spotify.auth.get_status"),
        ("spotify.me.recentlyPlayed", "spotify.me.recently_played"),
        ("spotify.me.topArtists", "spotify.me.top_artists"),
        ("spotify.me.topTracks", "spotify.me.top_tracks"),
        ("spotify.radio.topMix", "spotify.radio.top_mix"),
    ];

    fn valid_music_params(method: &str) -> serde_json::Value {
        if matches!(
            method,
            "spotify.artist.topTracks" | "spotify.artist.top_tracks"
        ) {
            serde_json::json!({ "content_id": "artist-id" })
        } else {
            serde_json::json!({})
        }
    }

    #[test]
    fn canonical_music_request_normalizes_legacy_connector_methods() {
        for (legacy, canonical) in LEGACY_CONNECTOR_METHODS {
            let (method, _) = canonical_music_request(legacy, valid_music_params(legacy))
                .expect("legacy method should decode")
                .expect("legacy method should be recognized");

            assert_eq!(method, canonical);
        }
    }

    #[test]
    fn canonical_music_request_forwards_queue_skip_target() {
        let (_, params) = canonical_music_request(
            "spotify.player.next",
            serde_json::json!({
                "uid": "6a96ae9c0f3b46f8",
                "contextUri": "spotify:playlist:abc",
            }),
        )
        .expect("queue skip should decode")
        .expect("queue skip should be recognized");

        assert_eq!(params["uid"], "6a96ae9c0f3b46f8");
        assert_eq!(params["context_uri"], "spotify:playlist:abc");
    }

    #[test]
    fn canonical_music_request_keeps_plain_skip_without_target() {
        for params in [serde_json::Value::Null, serde_json::json!({})] {
            let (_, params) = canonical_music_request("spotify.player.next", params)
                .expect("plain skip should decode")
                .expect("plain skip should be recognized");

            assert!(params["uid"].is_null());
            assert!(params["context_uri"].is_null());
        }
    }

    #[test]
    fn saved_tracks_preserve_mockingbird_artwork_opt_in_and_legacy_payload() {
        for platform in [Some("ios"), Some("macos"), Some("android"), Some("web")] {
            for params in [
                serde_json::json!({"limit": 20, "offset": 0}),
                serde_json::json!({"limit": 20, "offset": 20, "mockingbird": true}),
            ] {
                let (_, forwarded) =
                    companion_music_request("spotify.me.tracks", params.clone(), platform)
                        .unwrap()
                        .unwrap();
                assert_eq!(forwarded, params);
            }
        }
    }

    #[test]
    fn companion_music_request_preserves_mockingbird_artist_metadata_flag() {
        for platform in [None, Some("ios"), Some("android"), Some("web")] {
            let (_, params) = companion_music_request(
                "spotify.artist.top_tracks",
                serde_json::json!({
                    "contentId": "artist-id",
                    "mockingbird": true,
                }),
                platform,
            )
            .expect("artist top tracks request should decode")
            .expect("artist top tracks request should be recognized");

            assert_eq!(params["content_id"], "artist-id");
            assert_eq!(params["mockingbird"], true);
        }
    }

    #[test]
    fn companion_music_request_preserves_canonical_methods_for_native_apps() {
        for (_, canonical) in LEGACY_CONNECTOR_METHODS {
            for platform in [None, Some("ios"), Some("android")] {
                let (method, _) =
                    companion_music_request(canonical, valid_music_params(canonical), platform)
                        .expect("canonical method should decode")
                        .expect("canonical method should be recognized");

                assert_eq!(method, canonical);
            }
        }
    }

    #[test]
    fn companion_music_request_uses_legacy_methods_for_web_connector() {
        for (legacy, canonical) in LEGACY_CONNECTOR_METHODS {
            let (method, _) =
                companion_music_request(canonical, valid_music_params(canonical), Some("web"))
                    .expect("canonical method should decode")
                    .expect("canonical method should be recognized");

            assert_eq!(method, legacy);
        }
    }

    #[test]
    fn companion_music_request_adds_legacy_content_id_for_connector_track_lists() {
        for method in ["spotify.album.tracks", "spotify.playlist.tracks"] {
            let (_, params) = companion_music_request(
                method,
                serde_json::json!({ "contentId": "spotify-id" }),
                Some("web"),
            )
            .expect("track-list method should decode")
            .expect("track-list method should be recognized");

            assert_eq!(params["content_id"], "spotify-id");
            assert_eq!(params["id"], "spotify-id");
        }
    }

    #[test]
    fn companion_music_request_preserves_legacy_lyrics_metadata() {
        for platform in [None, Some("ios"), Some("android"), Some("web")] {
            let (_, params) = companion_music_request(
                "spotify.track.lyrics",
                serde_json::json!({
                    "trackName": "Song",
                    "artistName": "Artist",
                    "albumName": "Album",
                    "durationMs": 203_250,
                }),
                platform,
            )
            .expect("metadata lyrics request should decode")
            .expect("metadata lyrics request should be recognized");

            assert!(params["content_id"].is_null());
            assert_eq!(params["track_name"], "Song");
            assert_eq!(params["artist_name"], "Artist");
            assert_eq!(params["album_name"], "Album");
            assert_eq!(params["duration_ms"], 203_250);
        }
    }

    #[test]
    fn app_ready_registry_applies_canonical_subscription_update_to_replay() {
        let mut registry = AppReadyRegistry::default();
        registry.register(
            Some("spp:phone"),
            Some("D8:3A:DD:31:B0:49"),
            serde_json::json!({
                "platform": "android",
                "subscribed": false,
                "subscription_status": "none",
                "has_lifetime": true,
                "is_admin": false,
                "entitlements_verified": false,
            }),
        );

        registry.update_active(&serde_json::json!({
            "subscribed": true,
            "subscription_status": "active",
            "has_lifetime": false,
            "is_admin": true,
            "entitlements_verified": true,
        }));

        let replay = registry.active().expect("active phone route").data;
        assert_eq!(replay["subscribed"], true);
        assert_eq!(replay["subscription_status"], "active");
        assert_eq!(replay["has_lifetime"], false);
        assert_eq!(replay["is_admin"], true);
        assert_eq!(replay["entitlements_verified"], true);
        assert_eq!(replay["platform"], "android");
        assert!(replay.get("subscriptionStatus").is_none());
        assert!(replay.get("hasLifetime").is_none());
        assert!(replay.get("isAdmin").is_none());
        assert!(replay.get("entitlementsVerified").is_none());
    }

    #[test]
    fn app_ready_registry_preserves_camel_case_subscription_compatibility() {
        let mut registry = AppReadyRegistry::default();
        registry.register(
            Some("iap2:phone"),
            Some("A8:AB:B5:AB:02:ED"),
            serde_json::json!({
                "platform": "ios",
                "subscribed": false,
                "subscriptionStatus": "none",
                "hasLifetime": true,
                "isAdmin": false,
                "entitlementsVerified": false,
            }),
        );

        registry.update_active(&serde_json::json!({
            "subscribed": true,
            "subscriptionStatus": "trialing",
            "hasLifetime": false,
            "isAdmin": true,
            "entitlementsVerified": true,
        }));

        let replay = registry.active().expect("active phone route").data;
        assert_eq!(replay["subscribed"], true);
        assert_eq!(replay["subscriptionStatus"], "trialing");
        assert_eq!(replay["hasLifetime"], false);
        assert_eq!(replay["isAdmin"], true);
        assert_eq!(replay["entitlementsVerified"], true);
        assert_eq!(replay["platform"], "ios");
        assert!(replay.get("subscription_status").is_none());
        assert!(replay.get("has_lifetime").is_none());
        assert!(replay.get("is_admin").is_none());
        assert!(replay.get("entitlements_verified").is_none());
    }

    #[test]
    fn app_ready_registry_promotes_most_recent_surviving_route() {
        let mut registry = AppReadyRegistry::default();
        registry.register(
            Some("spp:pi"),
            Some("D8:3A:DD:31:B0:49"),
            serde_json::json!({ "platform": "web" }),
        );
        registry.register(
            Some("spp:mac"),
            Some("50:F2:65:EB:36:E1"),
            serde_json::json!({ "platform": "ios" }),
        );

        let active = registry.active().expect("active Mac route");
        assert_eq!(active.route.as_deref(), Some("spp:mac"));
        assert_eq!(active.source_peer.as_deref(), Some("50:F2:65:EB:36:E1"));
        assert_eq!(active.data["platform"], "ios");

        let promoted = registry
            .remove("spp:mac")
            .expect("Pi route should be promoted");
        assert_eq!(promoted.route.as_deref(), Some("spp:pi"));
        assert_eq!(promoted.source_peer.as_deref(), Some("D8:3A:DD:31:B0:49"));
        assert_eq!(promoted.data["platform"], "web");
    }

    #[test]
    fn app_ready_registry_ignores_non_owner_close() {
        let mut registry = AppReadyRegistry::default();
        registry.register(
            Some("spp:pi"),
            Some("D8:3A:DD:31:B0:49"),
            serde_json::json!({ "platform": "web" }),
        );
        registry.register(
            Some("spp:mac"),
            Some("50:F2:65:EB:36:E1"),
            serde_json::json!({ "platform": "ios" }),
        );

        assert!(registry.remove("spp:pi").is_none());
        let active = registry.active().expect("Mac route should remain active");
        assert_eq!(active.route.as_deref(), Some("spp:mac"));
        assert_eq!(active.data["platform"], "ios");
    }

    #[test]
    fn active_route_platform_drives_matching_method_adapter() {
        let mut registry = AppReadyRegistry::default();
        registry.register(
            Some("spp:pi"),
            Some("D8:3A:DD:31:B0:49"),
            serde_json::json!({ "platform": "web" }),
        );
        registry.register(
            Some("spp:mac"),
            Some("50:F2:65:EB:36:E1"),
            serde_json::json!({ "platform": "ios" }),
        );

        let active = registry.active().expect("active Mac route");
        let platform = active.data["platform"].as_str();
        let (native_method, _) =
            companion_music_request("spotify.auth.getStatus", serde_json::json!({}), platform)
                .expect("native request should decode")
                .expect("native request should be recognized");
        assert_eq!(native_method, "spotify.auth.get_status");

        let promoted = registry
            .remove("spp:mac")
            .expect("Pi route should be promoted");
        let platform = promoted.data["platform"].as_str();
        let (connector_method, _) =
            companion_music_request("spotify.auth.getStatus", serde_json::json!({}), platform)
                .expect("connector request should decode")
                .expect("connector request should be recognized");
        assert_eq!(connector_method, "spotify.auth.getStatus");
    }

    #[test]
    fn android_phone_request_targets_latest_exact_spp_route() {
        let peer = "D8:3A:DD:31:B0:49";
        let mut registry = AppReadyRegistry::default();
        registry.register(
            Some("spp:stale"),
            Some(peer),
            serde_json::json!({ "platform": "android" }),
        );
        registry.register(
            Some("spp:current"),
            Some(peer),
            serde_json::json!({ "platform": "android" }),
        );

        let active = registry.active().expect("active Android route");
        assert_eq!(phone_request_route(peer, Some(&active)), "spp:current");

        assert!(registry.remove("spp:stale").is_none());
        let active = registry.active().expect("current route remains active");
        assert_eq!(phone_request_route(peer, Some(&active)), "spp:current");
    }

    #[test]
    fn phone_request_preserves_iap2_routing_for_ios_and_other_peers() {
        let android = ActiveAppReady {
            data: serde_json::json!({ "platform": "android" }),
            route: Some("spp:android".to_string()),
            source_peer: Some("D8:3A:DD:31:B0:49".to_string()),
        };
        assert_eq!(
            phone_request_route("A8:AB:B5:AB:02:ED", Some(&android)),
            "iap2:A8:AB:B5:AB:02:ED"
        );

        let ios = ActiveAppReady {
            data: serde_json::json!({ "platform": "ios" }),
            route: Some("iap2:A8:AB:B5:AB:02:ED".to_string()),
            source_peer: Some("A8:AB:B5:AB:02:ED".to_string()),
        };
        assert_eq!(
            phone_request_route("A8:AB:B5:AB:02:ED", Some(&ios)),
            "iap2:A8:AB:B5:AB:02:ED"
        );
    }

    #[test]
    fn playback_active_from_now_playing_detects_playing_case_insensitively() {
        let data = serde_json::json!({
            "playback_attributes": {
                "PlaybackStatus": "Playing"
            }
        });

        assert_eq!(playback_active_from_now_playing(&data), Some(true));
    }

    #[test]
    fn playback_active_from_now_playing_detects_paused() {
        let data = serde_json::json!({
            "playback_attributes": {
                "PlaybackStatus": "paused"
            }
        });

        assert_eq!(playback_active_from_now_playing(&data), Some(false));
    }

    #[test]
    fn playback_active_from_now_playing_accepts_canonical_status_casing() {
        let data = serde_json::json!({
            "playback_attributes": {
                "playback_status": "playing"
            }
        });

        assert_eq!(playback_active_from_now_playing(&data), Some(true));
    }

    #[test]
    fn playback_active_from_now_playing_accepts_companion_status_casing() {
        let data = serde_json::json!({
            "playback_attributes": {
                "playbackStatus": "playing"
            }
        });

        assert_eq!(playback_active_from_now_playing(&data), Some(true));
    }
}
