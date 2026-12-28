use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use bluer::{rfcomm::Stream, Address};
use bytes::Bytes;
use iap2_rs::session::TelephonyCommand;
use iap2_rs::{
    csm::{
        external_accessory::{AppLaunchMethod, RequestAppLaunch},
        identification::{
            CarthingIdentification, EaProtocol, EaProtocolMatchAction, HidComponentFunction,
            IdentificationConfig,
        },
        now_playing::{NowPlayingUpdate, PlaybackState, RepeatMode, ShuffleMode},
        telephony::{AcceptCall, EndCall},
        CsmFrame,
    },
    EaPriority, EaStreamSender, FileTransferCommand, HidCommand, Iap2Command, Iap2Session, Link,
    LinkConfig, Lsp, SessionEvent,
};
use libnocturne::generated::bt_only::{AudioRecordingStartedEvent, AudioRecordingStoppedEvent};
use libnocturne::generated::device::{DeviceLaunchAppRequest, DeviceLaunchAppResponse};
use libnocturne::generated::iap2 as nocturne_iap2;
use libnocturne::generated::media_control::{
    MediaControlLikeResponse, MediaControlNextResponse, MediaControlPauseResponse,
    MediaControlPlayResponse, MediaControlPreviousResponse, MediaControlRepeatResponse,
    MediaControlShuffleResponse, MediaControlUnlikeResponse, MediaControlVolumeDownResponse,
    MediaControlVolumeUpResponse, MediaNowPlayingArtworkEvent, MediaNowPlayingUpdateEvent,
};
use libnocturne::generated::phone::{
    PhoneCallAcceptResponse, PhoneCallDeclineResponse, PhoneCallsGetResponse,
};
use tokio::sync::{broadcast, mpsc, Mutex};
use tokio_util::{sync::CancellationToken, task::AbortOnDropHandle};
use tracing::{debug, error, info, trace, warn};

use crate::app::{
    msgpack::{
        create_audio_data_event, create_audio_recording_started_event,
        create_audio_recording_stopped_event, create_daemon_heartbeat_event,
        create_daemon_ready_event, MsgPackProtocolHandler,
    },
    websocket_handler::WebSocketProtocolHandler,
    AppCommunicationManager, AppMessage, AppMessagePriority, AppProtocolHandlerEnum,
};
use crate::audio;
use crate::error::{NocturnedError, Result};
use crate::http::WebSocketServer;
use audio::{AudioCommand, AudioEvent, WakeWordCommand};

mod telephony;

use telephony::{CallLifecycleEvent, CallTracker};

const NOCTURNE_EA_PROTOCOL: &str = "com.usenocturne.daemon";
const DEFAULT_APP_BUNDLE_ID: &str = "com.usenocturne.nocturne";
const APP_LAUNCH_INITIAL_DELAY: Duration = Duration::from_millis(2_500);
const APP_LAUNCH_FRESH_PAIR_DELAY: Duration = Duration::from_millis(250);
const APP_LAUNCH_RETRY_INTERVAL: Duration = Duration::from_secs(15);
const APP_LAUNCH_MAX_ATTEMPTS: u32 = 5;
const SPOTIFY_BUNDLE_ID: &str = "com.spotify.client";
/// Longest a single cover fetch may hold back the phone's own artwork.
const ARTWORK_HOLD_LIMIT: Duration = Duration::from_secs(10);
const SPOTIFY_RESUME_WINDOW: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Copy, PartialEq)]
struct ElapsedAnchor {
    position_ms: u64,
    captured_at: Instant,
}

#[derive(Default, Clone)]
struct NowPlayingState {
    persistent_id: Option<u64>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    duration_ms: Option<u64>,
    like_supported: Option<bool>,
    liked: Option<bool>,
    status: Option<String>,
    elapsed: Option<ElapsedAnchor>,
    playback_speed_hundredths: Option<u16>,
    playback_rate: Option<f64>,
    shuffle_mode: Option<String>,
    repeat_mode: Option<String>,
    app_name: Option<String>,
    app_bundle: Option<String>,
}

impl NowPlayingState {
    fn elapsed_ms_at(&self, now: Instant) -> Option<u64> {
        let anchor = self.elapsed?;
        if self.status.as_deref() != Some("playing") {
            return Some(anchor.position_ms);
        }
        let rate = self
            .playback_speed_hundredths
            .map_or(1.0, |speed| f64::from(speed) / 100.0);
        let advanced_ms = now
            .saturating_duration_since(anchor.captured_at)
            .as_secs_f64()
            * 1000.0
            * rate;
        let projected = anchor.position_ms.saturating_add(advanced_ms as u64);
        Some(
            self.duration_ms
                .filter(|duration| *duration > 0)
                .map_or(projected, |duration| projected.min(duration)),
        )
    }

    fn to_event(&self, now: Instant) -> MediaNowPlayingUpdateEvent {
        let mut json = serde_json::json!({});
        let mut media_json = serde_json::json!({});
        let mut has_media = false;

        if let Some(ref title) = self.title {
            media_json["MediaItemTitle"] = serde_json::json!(title);
            has_media = true;
        }
        if let Some(ref artist) = self.artist {
            let cleaned = crate::app::artist_without_badges(artist);
            media_json["MediaItemArtist"] = serde_json::json!(cleaned);
            has_media = true;
        }
        if let Some(ref album) = self.album {
            media_json["MediaItemAlbum"] = serde_json::json!(album);
            has_media = true;
        }
        if let Some(duration) = self.duration_ms {
            media_json["MediaItemPlaybackDurationInMilliseconds"] = serde_json::json!(duration);
            media_json["MediaItemDuration"] = serde_json::json!(duration);
            has_media = true;
        }
        if let Some(like_supported) = self.like_supported {
            media_json["MediaItemLikeSupported"] = serde_json::json!(like_supported);
            has_media = true;
        }
        if let Some(liked) = self.liked {
            media_json["MediaItemLiked"] = serde_json::json!(liked);
            has_media = true;
        }
        if has_media {
            json["MediaItemAttributes"] = media_json;
        }

        let mut playback_json = serde_json::json!({});
        let mut has_playback = false;
        if let Some(ref status) = self.status {
            playback_json["PlaybackStatus"] = serde_json::json!(status);
            has_playback = true;
        }
        if let Some(elapsed) = self.elapsed_ms_at(now) {
            playback_json["PlaybackElapsedTimeInMilliseconds"] = serde_json::json!(elapsed);
            has_playback = true;
        }
        if let Some(rate) = self.playback_rate {
            playback_json["PlaybackRate"] = serde_json::json!(rate);
            has_playback = true;
        }
        if let Some(ref shuffle) = self.shuffle_mode {
            playback_json["PlaybackShuffleMode"] = serde_json::json!(shuffle);
            has_playback = true;
        }
        if let Some(ref repeat) = self.repeat_mode {
            playback_json["PlaybackRepeatMode"] = serde_json::json!(repeat);
            has_playback = true;
        }
        if let Some(ref app) = self.app_name {
            playback_json["PlaybackAppName"] = serde_json::json!(app);
            has_playback = true;
        }
        if has_playback {
            json["PlaybackAttributes"] = playback_json;
        }

        MediaNowPlayingUpdateEvent {
            media_item_attributes: json.get("MediaItemAttributes").cloned(),
            playback_attributes: json.get("PlaybackAttributes").cloned(),
            media_generation: None,
        }
    }

    fn clear(&mut self) {
        *self = Self::default();
    }

    fn apply_update(&mut self, update: NowPlayingUpdate, now: Instant) {
        if let Some(position_ms) = self.elapsed_ms_at(now) {
            self.elapsed = Some(ElapsedAnchor {
                position_ms,
                captured_at: now,
            });
        }

        if update
            .playback
            .as_ref()
            .and_then(|playback| playback.state)
            .is_some_and(|status| matches!(status, PlaybackState::Stopped))
        {
            self.clear();
        }

        let incoming_persistent_id = update
            .media_item
            .as_ref()
            .and_then(|media| media.persistent_id);
        let incoming_title = update
            .media_item
            .as_ref()
            .and_then(|media| media.title.as_ref())
            .map(|title| title.trim().to_string());
        let persistent_id_changed = matches!(
            (incoming_persistent_id, self.persistent_id),
            (Some(incoming), Some(current)) if incoming != current
        );
        let title_changed = match (&incoming_title, &self.title) {
            (Some(new_title), Some(old_title)) => {
                !new_title.is_empty()
                    && !old_title.trim().is_empty()
                    && new_title != old_title.trim()
            }
            _ => false,
        };
        if persistent_id_changed || title_changed {
            self.persistent_id = None;
            self.title = None;
            self.artist = None;
            self.album = None;
            self.duration_ms = None;
            self.like_supported = None;
            self.liked = None;
            self.elapsed = None;
        }

        if let Some(media) = update.media_item {
            if let Some(persistent_id) = media.persistent_id {
                self.persistent_id = Some(persistent_id);
            }
            if let Some(title) = media.title {
                self.title = Some(title);
            }
            if let Some(artist) = media.artist {
                self.artist = Some(artist);
            }
            if let Some(album) = media.album {
                self.album = Some(album);
            }
            if let Some(duration) = media.duration_ms {
                self.duration_ms = Some(u64::from(duration));
            }
            if let Some(like_supported) = media.like_supported {
                self.like_supported = Some(like_supported);
            }
            if let Some(liked) = media.liked {
                self.liked = Some(liked);
            }
        }

        if let Some(playback) = update.playback {
            if let Some(status) = playback.state {
                self.status = Some(playback_status(status).to_string());
            }
            if let Some(position) = playback.position_ms {
                self.elapsed = Some(ElapsedAnchor {
                    position_ms: u64::from(position),
                    captured_at: now,
                });
            }
            if let Some(speed) = playback.playback_speed_hundredths {
                self.playback_speed_hundredths = Some(speed);
                self.playback_rate = (speed > 0).then_some(f64::from(speed) / 100.0);
            }
            if let Some(shuffle) = playback.shuffle_mode {
                self.shuffle_mode = Some(shuffle_mode(shuffle).to_string());
            }
            if let Some(repeat) = playback.repeat {
                self.repeat_mode = Some(repeat_mode(repeat).to_string());
            }
            if let Some(app) = playback.app_display_name {
                self.app_name = Some(app);
            }
            if let Some(bundle) = playback.app_bundle {
                self.app_bundle = Some(bundle);
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SpotifyHandoff {
    Idle,
    AwaitingNowPlaying { deadline: Instant },
    Finished,
}

#[derive(Debug, PartialEq, Eq)]
enum SpotifyResume {
    Wait,
    Play,
    AlreadyPlaying,
}

fn spotify_resume_action(state: &NowPlayingState) -> SpotifyResume {
    if state.app_bundle.as_deref() != Some(SPOTIFY_BUNDLE_ID) {
        return SpotifyResume::Wait;
    }
    match state.status.as_deref() {
        Some("playing") => SpotifyResume::AlreadyPlaying,
        Some(_) => SpotifyResume::Play,
        None => SpotifyResume::Wait,
    }
}

#[derive(Clone)]
pub struct Iap2Connection {
    device_address: Address,
    user_initiated_disconnect: Arc<Mutex<bool>>,
    disconnect: CancellationToken,
    stopped: CancellationToken,
    cleanup_complete: CancellationToken,
    websocket_tx: mpsc::UnboundedSender<AppMessage>,
}

pub struct Iap2ConnectionOptions {
    pub websocket_server: Option<Arc<WebSocketServer>>,
    pub audio_event_rx: broadcast::Receiver<AudioEvent>,
    pub audio_cmd_tx: mpsc::UnboundedSender<AudioCommand>,
    pub wakeword_pause_tx: mpsc::UnboundedSender<WakeWordCommand>,
    pub ota_cmd_tx: Option<mpsc::Sender<crate::ota::Command>>,
    pub fast_app_launch: bool,
}

struct Iap2TaskInputs {
    websocket_server: Option<Arc<WebSocketServer>>,
    websocket_rx: mpsc::UnboundedReceiver<AppMessage>,
    hid_tx: mpsc::UnboundedSender<HidCommand>,
    hid_rx: mpsc::UnboundedReceiver<HidCommand>,
    ready_tx: tokio::sync::oneshot::Sender<Result<()>>,
    disconnect: CancellationToken,
    audio_event_rx: broadcast::Receiver<AudioEvent>,
    audio_cmd_tx: mpsc::UnboundedSender<AudioCommand>,
    wakeword_pause_tx: mpsc::UnboundedSender<WakeWordCommand>,
    ota_cmd_tx: Option<mpsc::Sender<crate::ota::Command>>,
    fast_app_launch: bool,
}

struct ActiveEaStream {
    local_session_id: u8,
    stream_id: u16,
    outbound: EaStreamSender,
}

fn ea_priority(priority: AppMessagePriority) -> EaPriority {
    match priority {
        AppMessagePriority::Normal => EaPriority::Normal,
        AppMessagePriority::Bulk => EaPriority::Bulk,
    }
}

struct SessionEventContext<'a> {
    websocket_server: &'a Option<Arc<WebSocketServer>>,
    device_address: &'a Address,
    hid_started: &'a mut bool,
    now_playing_state: &'a mut NowPlayingState,
    call_tracker: &'a mut CallTracker,
    app_manager: &'a mut AppCommunicationManager,
    active_ea: &'a mut Option<ActiveEaStream>,
    ea_inbound_rx: &'a mut Option<mpsc::Receiver<Bytes>>,
    next_local_session_id: &'a mut u8,
}

struct WebSocketMessageContext<'a> {
    app_manager: &'a mut AppCommunicationManager,
    active_ea: Option<&'a ActiveEaStream>,
    websocket_server: &'a Option<Arc<WebSocketServer>>,
    hid_tx: Option<&'a mpsc::Sender<HidCommand>>,
    telephony_tx: &'a mpsc::Sender<TelephonyCommand>,
    call_tracker: &'a CallTracker,
    link_command_tx: &'a mpsc::Sender<Iap2Command>,
}

impl Iap2Connection {
    pub fn address(&self) -> Address {
        self.device_address
    }

    pub fn route_id(&self) -> String {
        format!("iap2:{}", self.device_address)
    }

    pub fn closing_signal(&self) -> CancellationToken {
        self.disconnect.child_token()
    }

    pub fn user_disconnect_flag(&self) -> Arc<Mutex<bool>> {
        self.user_initiated_disconnect.clone()
    }

    pub async fn new(
        device_address: Address,
        stream: Stream,
        options: Iap2ConnectionOptions,
    ) -> Result<Self> {
        let Iap2ConnectionOptions {
            websocket_server,
            audio_event_rx,
            audio_cmd_tx,
            wakeword_pause_tx,
            ota_cmd_tx,
            fast_app_launch,
        } = options;
        let (websocket_tx, websocket_rx) = mpsc::unbounded_channel();
        let (hid_tx, hid_rx) = mpsc::unbounded_channel();
        let user_initiated_disconnect = Arc::new(Mutex::new(false));

        let conn = Iap2Connection {
            device_address,
            user_initiated_disconnect,
            disconnect: CancellationToken::new(),
            stopped: CancellationToken::new(),
            cleanup_complete: CancellationToken::new(),
            websocket_tx,
        };

        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let disconnect = conn.disconnect.clone();
        let stopped = conn.stopped.clone();
        tokio::spawn(async move {
            let _stopped_guard = stopped.drop_guard();
            let result = run_iap2_connection(
                device_address,
                stream,
                Iap2TaskInputs {
                    websocket_server,
                    websocket_rx,
                    hid_tx,
                    hid_rx,
                    ready_tx,
                    disconnect,
                    audio_event_rx,
                    audio_cmd_tx,
                    wakeword_pause_tx,
                    ota_cmd_tx,
                    fast_app_launch,
                },
            )
            .await;

            if let Err(err) = result {
                error!(%device_address, %err, "iAP2 connection error");
            }
        });

        match ready_rx.await {
            Ok(Ok(())) => Ok(conn),
            Ok(Err(err)) => Err(err),
            Err(_) => Err(NocturnedError::Iap2Protocol(
                "Connection task terminated unexpectedly".to_string(),
            )),
        }
    }

    pub async fn run(self) -> Result<()> {
        self.stopped.cancelled().await;
        Ok(())
    }

    pub async fn send_websocket_message(&self, message: AppMessage) -> Result<()> {
        self.websocket_tx.send(message).map_err(|err| {
            NocturnedError::Iap2Protocol(format!("Failed to send WebSocket message: {err}"))
        })
    }

    pub fn device_address(&self) -> Address {
        self.device_address
    }

    pub async fn is_running(&self) -> bool {
        !self.stopped.is_cancelled()
    }

    pub async fn close(&self) {
        info!(%self.device_address, "Closing iAP2 connection");
        self.disconnect.cancel();
        self.stopped.cancelled().await;
    }

    pub fn cleanup_complete_signal(&self) -> CancellationToken {
        self.cleanup_complete.clone()
    }

    pub async fn wait_for_cleanup(&self) {
        self.cleanup_complete.cancelled().await;
    }

    pub async fn can_replace(&self) -> bool {
        if self.is_running().await {
            return false;
        }
        self.wait_for_cleanup().await;
        true
    }

    pub async fn mark_user_initiated_disconnect(&self) {
        *self.user_initiated_disconnect.lock().await = true;
    }
}

async fn run_iap2_connection(
    device_address: Address,
    stream: Stream,
    inputs: Iap2TaskInputs,
) -> Result<()> {
    info!(%device_address, "Starting iAP2 connection handler");

    let Iap2TaskInputs {
        websocket_server,
        mut websocket_rx,
        hid_tx,
        mut hid_rx,
        ready_tx,
        disconnect,
        mut audio_event_rx,
        audio_cmd_tx,
        wakeword_pause_tx,
        ota_cmd_tx,
        fast_app_launch,
    } = inputs;

    let identification = build_identification_config()?;
    let mfi_auth = tokio::task::spawn_blocking(iap2_rs::MfiAuth::open_default)
        .await
        .map_err(|err| NocturnedError::MfiDevice(format!("MFi open task panicked: {err}")))?
        .map_err(|err| {
            NocturnedError::MfiDevice(format!("Cannot open MFi coprocessor on /dev/i2c-3: {err}"))
        })?;
    let mfi_worker = iap2_rs::WorkerMfiAccess::spawn(mfi_auth);
    let mfi = mfi_worker.handle();
    let (link_command_tx, link_command_rx) = mpsc::channel(64);
    let (link_event_tx, link_event_rx) = mpsc::channel(64);
    let (session_event_tx, mut session_event_rx) = mpsc::channel(64);
    let (session_hid_tx, session_hid_rx) = mpsc::channel(16);
    let (_now_playing_tx, now_playing_rx) = mpsc::channel(16);
    let (telephony_tx, telephony_rx) = mpsc::channel(16);
    let (file_transfer_tx, file_transfer_rx) = mpsc::channel(4);

    let link_config = LinkConfig::new(Lsp::accessory_default());
    // Follow-up: when `debug-iap2-frame-tap` is enabled, construct an iap2_rs::FrameTap,
    // pass it through Link::run_with_frame_tap, and drain/forward events on a debug WS channel.
    let link_handle = AbortOnDropHandle::new(tokio::spawn(Link::run(
        stream,
        link_config,
        link_event_tx,
        link_command_rx,
    )));
    let session = Iap2Session::new(
        identification,
        mfi,
        link_command_tx.clone(),
        link_event_rx,
        session_event_tx,
        session_hid_rx,
        now_playing_rx,
        telephony_rx,
    )
    .with_file_transfer_commands(file_transfer_rx);
    let session_handle = AbortOnDropHandle::new(tokio::spawn(session.run()));

    let _ = ready_tx.send(Ok(()));

    let (ea_data_tx, mut ea_data_rx) = mpsc::unbounded_channel();
    let mut app_manager = AppCommunicationManager::new(ea_data_tx);

    if let Some(ref ws_server) = websocket_server {
        let image_cache = ws_server.image_cache();
        let mut ws_handler = WebSocketProtocolHandler::new_with_cache(
            Some(Arc::clone(ws_server)),
            Arc::clone(&image_cache),
        );
        ws_handler.set_audio_cmd_tx(audio_cmd_tx);
        ws_handler.set_wakeword_pause_tx(wakeword_pause_tx.clone());
        app_manager.register_handler(AppProtocolHandlerEnum::WebSocket(ws_handler));

        let mut mp_handler = MsgPackProtocolHandler::with_image_cache(
            Some(Arc::clone(ws_server)),
            Arc::clone(&image_cache),
        );
        mp_handler.set_hid_tx(hid_tx.clone());
        if let Some(ota_cmd_tx) = ota_cmd_tx.clone() {
            mp_handler.set_ota_cmd_tx(ota_cmd_tx);
        }
        mp_handler.set_connection_peer(device_address);
        mp_handler.set_connection_route(format!("iap2:{device_address}"));
        app_manager.register_handler(AppProtocolHandlerEnum::MsgPack(Box::new(mp_handler)));
    }

    let app_ready_received = app_manager
        .app_ready_flag()
        .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    let spotify_installed = app_manager
        .spotify_installed_flag()
        .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
    let mut spotify_handoff = SpotifyHandoff::Idle;
    let mut hid_started = false;
    let mut now_playing_state = NowPlayingState::default();
    let mut call_tracker = CallTracker::new(device_address.to_string());
    let mut active_ea: Option<ActiveEaStream> = None;
    let mut ea_inbound_rx: Option<mpsc::Receiver<Bytes>> = None;
    let mut next_local_session_id: u8 = 1;

    let heartbeat_interval = Duration::from_secs(10);
    let daemon_ready_interval = Duration::from_secs(3);
    let mut last_heartbeat = Instant::now();
    let mut last_daemon_ready = Instant::now();
    let mut maintenance = tokio::time::interval(Duration::from_millis(500));
    maintenance.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut audio_events_closed = false;
    let mut artwork_held = false;

    let mut ea_session_waiting_since = Instant::now();
    let mut app_launch_attempts: u32 = 0;
    let mut last_app_launch_attempt: Option<Instant> = None;
    let mut ea_session_ever_established = false;
    let app_launch_initial_delay = if fast_app_launch {
        APP_LAUNCH_FRESH_PAIR_DELAY
    } else {
        APP_LAUNCH_INITIAL_DELAY
    };

    let connection_loop = async {
        loop {
            // The UI shows the companion's cover for Spotify tracks, so give it the
            // link before the phone's own artwork, which is several times larger.
            let hold_artwork = now_playing_state.app_bundle.as_deref() == Some(SPOTIFY_BUNDLE_ID)
                && app_manager
                    .get_handler_mut(NOCTURNE_EA_PROTOCOL)
                    .and_then(|handler| handler.as_msgpack_mut())
                    .is_some_and(|handler| handler.is_awaiting_image(ARTWORK_HOLD_LIMIT));
            if hold_artwork != artwork_held {
                let command = if hold_artwork {
                    FileTransferCommand::PauseArtwork
                } else {
                    FileTransferCommand::ResumeArtwork
                };
                match file_transfer_tx.try_send(command) {
                    Ok(()) => artwork_held = hold_artwork,
                    Err(err) => debug!(%err, "Could not queue artwork transfer command"),
                }
            }

            let ea_inbound = async {
                match &mut ea_inbound_rx {
                    Some(rx) => rx.recv().await,
                    None => std::future::pending::<Option<Bytes>>().await,
                }
            };

            tokio::select! {
                session_event = session_event_rx.recv() => {
                    match session_event {
                        Some(event) => {
                            match &event {
                                SessionEvent::EaStreamOpened { .. } => {
                                    app_launch_attempts = 0;
                                    last_app_launch_attempt = None;
                                    ea_session_ever_established = true;
                                    app_ready_received.store(false, Ordering::Release);
                                    last_daemon_ready = Instant::now();
                                }
                                SessionEvent::EaStreamClosed { .. } => {
                                    ea_session_waiting_since = Instant::now();
                                    app_launch_attempts = 0;
                                    last_app_launch_attempt = None;
                                }
                                _ => {}
                            }
                            let context = SessionEventContext {
                                websocket_server: &websocket_server,
                                device_address: &device_address,
                                hid_started: &mut hid_started,
                                now_playing_state: &mut now_playing_state,
                                call_tracker: &mut call_tracker,
                                app_manager: &mut app_manager,
                                active_ea: &mut active_ea,
                                ea_inbound_rx: &mut ea_inbound_rx,
                                next_local_session_id: &mut next_local_session_id,
                            };
                            if handle_session_event(event, context).await? {
                                break;
                            }
                            advance_spotify_handoff(&mut spotify_handoff, &now_playing_state, &session_hid_tx).await;
                        }
                        None => break,
                    }
                }

                ea_data = ea_inbound => {
                    if let Some(data) = ea_data {
                        if let Some(active) = active_ea.as_ref() {
                            trace!(bytes = data.len(), session = active.local_session_id, "FROM_IPHONE: Received EA data");
                            if let Err(err) = app_manager.handle_incoming_data(active.local_session_id, data).await {
                                error!(%err, "Failed to handle EA data");
                            }
                        }
                    } else if ea_inbound_rx.is_some() {
                        info!("EA stream channel closed");
                        ea_inbound_rx = None;
                        if let Some(active) = active_ea.take() {
                            app_manager.close_session(active.local_session_id).await;
                        }
                    }
                }

                ea_out = ea_data_rx.recv() => {
                    if let Some((session_id, priority, data)) = ea_out {
                        if let Some(active) = active_ea.as_ref().filter(|active| active.local_session_id == session_id) {
                            trace!(bytes = data.len(), session = session_id, stream = active.stream_id, ?priority, "TO_IPHONE: Sending EA data");
                            if let Err(err) = active.outbound.send(ea_priority(priority), data).await {
                                error!(%err, "Failed to send EA data");
                            }
                        } else {
                            warn!(session = session_id, "No active EA stream to send data to");
                        }
                    }
                }

                ws_msg = websocket_rx.recv() => {
                    if let Some(message) = ws_msg {
                        info!(id = %message.id, "WebSocket message received");
                        if let Err(err) = handle_websocket_message_new(
                            &message,
                            WebSocketMessageContext {
                                app_manager: &mut app_manager,
                                active_ea: active_ea.as_ref(),
                                websocket_server: &websocket_server,
                                hid_tx: hid_started.then_some(&session_hid_tx),
                                telephony_tx: &telephony_tx,
                                call_tracker: &call_tracker,
                                link_command_tx: &link_command_tx,
                            },
                        ).await {
                            error!(%err, "Failed to handle WebSocket message");
                        }
                    }
                }

                hid_cmd = hid_rx.recv() => {
                    if let Some(cmd) = hid_cmd {
                        info!(?cmd, "Sending HID command");
                        if let Err(err) = session_hid_tx.send(cmd).await {
                            error!(%err, "Failed to queue HID command");
                        }
                    }
                }

                audio_event = audio_event_rx.recv(), if !audio_events_closed => {
                    match audio_event {
                        Ok(event) => {
                            if let Some(active) = active_ea.as_ref() {
                                send_audio_event(active.local_session_id, &active.outbound, &event).await;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(n)) => warn!(messages = n, "iAP2 audio event receiver lagged"),
                        Err(broadcast::error::RecvError::Closed) => {
                            debug!("Audio event channel closed for iAP2 handler");
                            audio_events_closed = true;
                        }
                    }
                }

                _ = maintenance.tick() => {
                    if spotify_handoff == SpotifyHandoff::Idle
                        && app_ready_received.load(Ordering::Acquire)
                    {
                        spotify_handoff =
                            start_spotify_handoff(spotify_installed.load(Ordering::Relaxed)).await;
                    }
                    advance_spotify_handoff(&mut spotify_handoff, &now_playing_state, &session_hid_tx).await;
                    if let Some(active) = active_ea.as_ref() {
                        if !app_ready_received.load(Ordering::Relaxed)
                            && last_daemon_ready.elapsed() >= daemon_ready_interval
                        {
                            send_daemon_ready(active.local_session_id, Some(&active.outbound)).await;
                            last_daemon_ready = Instant::now();
                        }
                        if last_heartbeat.elapsed() >= heartbeat_interval {
                            send_heartbeat(active.local_session_id, &active.outbound).await;
                            last_heartbeat = Instant::now();
                        }
                    } else if !ea_session_ever_established
                        && app_launch_attempts < APP_LAUNCH_MAX_ATTEMPTS
                        && ea_session_waiting_since.elapsed() >= app_launch_initial_delay
                        && last_app_launch_attempt
                            .map(|at| at.elapsed() >= APP_LAUNCH_RETRY_INTERVAL)
                            .unwrap_or(true)
                    {
                        app_launch_attempts += 1;
                        last_app_launch_attempt = Some(Instant::now());
                        info!(
                            "No EA session with {} yet, checking app launch preference for {} (attempt {}/{})",
                            device_address,
                            DEFAULT_APP_BUNDLE_ID,
                            app_launch_attempts,
                            APP_LAUNCH_MAX_ATTEMPTS
                        );
                        if let Err(e) = send_app_launch(&link_command_tx, DEFAULT_APP_BUNDLE_ID).await {
                            warn!("Failed to send RequestAppLaunch: {}", e);
                        }
                    }
                }
            }
        }

        Ok::<(), NocturnedError>(())
    };
    let result = tokio::select! {
        biased;
        _ = disconnect.cancelled() => Ok(()),
        result = connection_loop => result,
    };

    disconnect.cancel();
    broadcast_phone_call_events(&websocket_server, call_tracker.drain("connection_lost")).await;
    session_handle.abort();
    disconnect_link(&link_command_tx, link_handle).await;
    let _ = session_handle.await;
    info!(%device_address, "iAP2 connection handler stopped");
    result
}

async fn disconnect_link<T>(commands: &mpsc::Sender<Iap2Command>, mut link: AbortOnDropHandle<T>) {
    let shutdown = async {
        let _ = commands.send(Iap2Command::Disconnect).await;
        let _ = (&mut link).await;
    };
    if tokio::time::timeout(Duration::from_millis(500), shutdown)
        .await
        .is_err()
    {
        warn!("Timed out waiting for iAP2 link shutdown");
        link.abort();
        let _ = link.await;
    }
}

async fn handle_session_event(
    event: SessionEvent,
    context: SessionEventContext<'_>,
) -> Result<bool> {
    let SessionEventContext {
        websocket_server,
        device_address,
        hid_started,
        now_playing_state,
        call_tracker,
        app_manager,
        active_ea,
        ea_inbound_rx,
        next_local_session_id,
    } = context;
    match event {
        SessionEvent::LinkEstablished(lsp) => info!(
            %device_address,
            version = lsp.version,
            max_outgoing = lsp.max_outgoing,
            max_len = lsp.max_len,
            retransmission_timeout_ms = lsp.retransmission_timeout_ms,
            ack_timeout_ms = lsp.ack_timeout_ms,
            max_retransmissions = lsp.max_retransmissions,
            max_ack = lsp.max_ack,
            sessions = ?lsp.sessions,
            "Link established"
        ),
        SessionEvent::Authenticated => {
            info!(%device_address, "Authentication succeeded");
            broadcast_mfi(
                websocket_server,
                device_address,
                "authentication_succeeded",
                None,
            )
            .await;
        }
        SessionEvent::AuthFailed => {
            error!(%device_address, "Authentication failed");
            broadcast_mfi(
                websocket_server,
                device_address,
                "authentication_failed",
                Some("iPhone rejected authentication"),
            )
            .await;
        }
        SessionEvent::Identified => info!(%device_address, "Identification accepted"),
        SessionEvent::HidStarted => *hid_started = true,
        SessionEvent::IdentificationRejected { rejected_params } => {
            warn!(?rejected_params, %device_address, "Identification rejected");
        }
        SessionEvent::NowPlayingUpdate(update) => {
            handle_now_playing_update(update, websocket_server, now_playing_state).await;
        }
        SessionEvent::EaStreamOpened {
            stream_id,
            protocol_id,
            inbound_rx,
            outbound,
        } => {
            let local_session_id = allocate_local_session_id(next_local_session_id);
            info!(stream_id, protocol_id, local_session_id, "EA stream opened");
            if let Some(ws_server) = websocket_server {
                ws_server
                    .fail_image_fetches_for_route(&format!("iap2:{device_address}"))
                    .await;
            }
            if let Some(previous) = active_ea.take() {
                app_manager.close_session(previous.local_session_id).await;
            }
            app_manager.create_session(local_session_id, NOCTURNE_EA_PROTOCOL.to_string())?;
            send_daemon_ready(local_session_id, Some(&outbound)).await;
            *active_ea = Some(ActiveEaStream {
                local_session_id,
                stream_id,
                outbound,
            });
            *ea_inbound_rx = Some(inbound_rx);
        }
        SessionEvent::EaStreamClosed { stream_id } => {
            info!(stream_id, "EA stream closed");
            if let Some(active) = active_ea.take_if(|active| active.stream_id == stream_id) {
                app_manager.close_session(active.local_session_id).await;
                *ea_inbound_rx = None;
            }
        }
        SessionEvent::ArtworkBytes { transfer_id, bytes } => {
            info!(
                transfer_id,
                bytes = bytes.len(),
                "Artwork transfer complete"
            );
            if let Some(ws_server) = websocket_server {
                let event = MediaNowPlayingArtworkEvent {
                    data: base64::engine::general_purpose::STANDARD.encode(bytes),
                    content_type: "image/jpeg".to_string(),
                    media_generation: None,
                };
                ws_server
                    .broadcast_event(
                        "media.now_playing.artwork".to_string(),
                        media_control_payload(event),
                    )
                    .await;
            }
        }
        SessionEvent::QueueSnapshotBytes { transfer_id, bytes } => {
            debug!(
                transfer_id,
                bytes = bytes.len(),
                "Queue snapshot transfer complete"
            );
        }
        SessionEvent::CallStateUpdate(update) => {
            debug!(?update, "Telephony call state update");
            let events = call_tracker.apply(update);
            broadcast_phone_call_events(websocket_server, events).await;
        }
        SessionEvent::CommunicationsUpdate(update) => {
            debug!(?update, "Telephony communications update")
        }
        SessionEvent::DeviceName(update) => debug!(
            update = ?nocturne_iap2::DeviceInformationUpdate::from(update),
            "Device name update"
        ),
        SessionEvent::DeviceLanguage(update) => debug!(
            update = ?nocturne_iap2::DeviceLanguageUpdate::from(update),
            "Device language update"
        ),
        SessionEvent::DeviceTime(update) => debug!(
            update = ?nocturne_iap2::DeviceTimeUpdate::from(update),
            "Device time update"
        ),
        SessionEvent::DeviceUuid(update) => debug!(
            update = ?nocturne_iap2::DeviceUUIDUpdate::from(update),
            "Device UUID update"
        ),
        SessionEvent::LinkDown(reason) => {
            info!(%device_address, %reason, "Disconnected");
            return Ok(true);
        }
    }
    Ok(false)
}

async fn handle_now_playing_update(
    update: NowPlayingUpdate,
    websocket_server: &Option<Arc<WebSocketServer>>,
    state: &mut NowPlayingState,
) {
    debug!("Now Playing update received");
    let now = Instant::now();
    state.apply_update(update, now);

    if let Some(ws_server) = websocket_server {
        ws_server
            .broadcast_event(
                "media.now_playing.update".to_string(),
                media_control_payload(state.to_event(now)),
            )
            .await;
    }
}

async fn send_websocket_hid(
    hid_tx: Option<&mpsc::Sender<HidCommand>>,
    command: HidCommand,
) -> Result<()> {
    let tx = hid_tx.ok_or_else(|| {
        NocturnedError::Iap2Protocol("iPhone media controls are not ready".into())
    })?;
    tx.send(command)
        .await
        .map_err(|err| NocturnedError::Iap2Protocol(err.to_string()))
}

async fn handle_websocket_message_new(
    message: &AppMessage,
    context: WebSocketMessageContext<'_>,
) -> Result<()> {
    let WebSocketMessageContext {
        app_manager,
        active_ea,
        websocket_server,
        hid_tx,
        telephony_tx,
        call_tracker,
        link_command_tx,
    } = context;
    info!(id = %message.id, "Routing WebSocket message");
    let ws_data: serde_json::Value = serde_json::from_slice(&message.data)?;
    if ws_data
        .get("topic")
        .and_then(|topic| topic.as_str())
        .is_some()
    {
        if let Some(active) = active_ea {
            let msgpack_message =
                MsgPackProtocolHandler::outbound_app_message(message.id.clone(), &message.data)?;
            send_msgpack_chunks(
                active.local_session_id,
                Some(&active.outbound),
                msgpack_message,
                "app.event",
            )
            .await;
        } else if let Some(ws_server) = websocket_server {
            warn!("No active EA stream to route event message");
            ws_server
                .send_error(message.id.clone(), "No active EA session".to_string())
                .await;
        }
        return Ok(());
    }
    let method = ws_data
        .get("method")
        .and_then(|method| method.as_str())
        .unwrap_or("unknown");
    let params = ws_data
        .get("params")
        .cloned()
        .unwrap_or(serde_json::Value::Null);

    if method == "phone.calls.get" {
        if let Some(ws_server) = websocket_server {
            ws_server
                .send_response(
                    message.id.clone(),
                    phone_payload(PhoneCallsGetResponse {
                        calls: call_tracker.snapshot(),
                    }),
                )
                .await;
        }
        return Ok(());
    }

    if method == "phone.call.accept" || method == "phone.call.decline" {
        let call_id = params
            .get("call_id")
            .or_else(|| params.get("callId"))
            .and_then(serde_json::Value::as_str)
            .filter(|call_id| !call_id.is_empty());
        let Some(call_id) = call_id else {
            if let Some(ws_server) = websocket_server {
                ws_server
                    .send_error(message.id.clone(), "Missing call_id".to_string())
                    .await;
            }
            return Ok(());
        };
        if !call_tracker.is_ringing_incoming(call_id) {
            if let Some(ws_server) = websocket_server {
                ws_server
                    .send_error(message.id.clone(), "Call is no longer ringing".to_string())
                    .await;
            }
            return Ok(());
        }

        let command = if method == "phone.call.accept" {
            TelephonyCommand::Accept(AcceptCall {
                accept_action: 0,
                call_uuid: Some(call_id.to_string()),
            })
        } else {
            TelephonyCommand::End(EndCall {
                end_action: 0,
                call_uuid: Some(call_id.to_string()),
            })
        };
        match telephony_tx.send(command).await {
            Ok(()) => {
                if let Some(ws_server) = websocket_server {
                    let response = if method == "phone.call.accept" {
                        phone_payload(PhoneCallAcceptResponse {
                            status: "ok".to_string(),
                        })
                    } else {
                        phone_payload(PhoneCallDeclineResponse {
                            status: "ok".to_string(),
                        })
                    };
                    ws_server.send_response(message.id.clone(), response).await;
                }
            }
            Err(err) => {
                if let Some(ws_server) = websocket_server {
                    ws_server
                        .send_error(message.id.clone(), err.to_string())
                        .await;
                }
            }
        }
        return Ok(());
    }

    if method.starts_with("media.control.") {
        if let Some(cmd) = crate::app::hid_mapping::method_to_hid_command(method) {
            match send_websocket_hid(hid_tx, cmd).await {
                Ok(()) => {
                    if let Some(ws_server) = websocket_server {
                        let result = media_control_response_payload(method)
                            .unwrap_or_else(|| serde_json::json!({ "status": "ok" }));
                        ws_server.send_response(message.id.clone(), result).await;
                    }
                }
                Err(err) => {
                    if let Some(ws_server) = websocket_server {
                        ws_server
                            .send_error(message.id.clone(), err.to_string())
                            .await;
                    }
                }
            }
            return Ok(());
        }
    }

    if method == "device.launchApp" || method == "device.launch_app" {
        let request = DeviceLaunchAppRequest {
            bundle_id: params
                .get("bundle_id")
                .or_else(|| params.get("bundleId"))
                .and_then(|value| value.as_str())
                .map(ToOwned::to_owned),
        };
        let bundle_id = request
            .bundle_id
            .as_deref()
            .unwrap_or(DEFAULT_APP_BUNDLE_ID);
        match send_app_launch(link_command_tx, bundle_id).await {
            Ok(launched) => {
                info!(bundle_id, launched, "Handled RequestAppLaunch");
                if let Some(ws_server) = websocket_server {
                    ws_server
                        .send_response(
                            message.id.clone(),
                            serde_json::to_value(DeviceLaunchAppResponse {
                                status: if launched { "ok" } else { "background" }.to_string(),
                            })?,
                        )
                        .await;
                }
            }
            Err(err) => {
                if let Some(ws_server) = websocket_server {
                    ws_server
                        .send_error(message.id.clone(), err.to_string())
                        .await;
                }
            }
        }
        return Ok(());
    }

    let error = match active_ea {
        Some(active) => match send_ea_request(
            app_manager
                .get_handler_mut(NOCTURNE_EA_PROTOCOL)
                .and_then(AppProtocolHandlerEnum::as_msgpack_mut),
            &message.id,
            method,
            params,
            |chunk| active.outbound.send(EaPriority::Normal, chunk),
        )
        .await
        {
            Ok(()) => return Ok(()),
            Err(error) => error.to_string(),
        },
        None => "No active EA session".to_owned(),
    };
    warn!(method, %error, "Failed to forward WebSocket request");
    if let Some(ws_server) = websocket_server {
        if method == "spotify.image.fetch" {
            ws_server.fail_image_fetch(&message.id, error).await;
        } else {
            ws_server.send_error(message.id.clone(), error).await;
        }
    }
    Ok(())
}

async fn send_ea_request<F, E>(
    handler: Option<&mut MsgPackProtocolHandler>,
    id: &str,
    method: &str,
    params: serde_json::Value,
    mut send: impl FnMut(Bytes) -> F,
) -> Result<()>
where
    F: std::future::Future<Output = std::result::Result<(), E>>,
    E: std::fmt::Display,
{
    let image_url = (method == "spotify.image.fetch")
        .then(|| params.get("url")?.as_str().map(str::to_owned))
        .flatten();
    let request = crate::app::msgpack::MsgPackMessage::Call {
        id: id.to_owned(),
        method: method.to_owned(),
        params,
    };
    let msgpack_data = rmp_serde::to_vec_named(&request)?;
    let chunks = MsgPackProtocolHandler::create_chunks(&msgpack_data)?;
    info!(
        method,
        id,
        chunks = chunks.len(),
        "TO_IPHONE: Sending request via EA stream"
    );
    for chunk in chunks {
        send(chunk)
            .await
            .map_err(|err| NocturnedError::Iap2Protocol(err.to_string()))?;
    }
    if let Some(handler) = handler {
        handler.mark_as_websocket_message(id.to_owned());
        if let Some(url) = image_url {
            handler.mark_as_image_request(id.to_owned(), url);
        }
        if method == "device.time.get" {
            handler.mark_method_for_message(id.to_owned(), method.to_owned());
        }
    }
    Ok(())
}

async fn send_app_launch(
    link_command_tx: &mpsc::Sender<Iap2Command>,
    bundle_id: &str,
) -> Result<bool> {
    let settings = crate::system::app_launch::get().await?;
    send_app_launch_with_settings(link_command_tx, bundle_id, settings).await
}

async fn send_app_launch_with_settings(
    link_command_tx: &mpsc::Sender<Iap2Command>,
    bundle_id: &str,
    settings: crate::system::app_launch::AppLaunchSettings,
) -> Result<bool> {
    if !settings.foreground {
        return Ok(false);
    }
    send_request_app_launch(link_command_tx, bundle_id).await?;
    Ok(true)
}

async fn send_request_app_launch(
    link_command_tx: &mpsc::Sender<Iap2Command>,
    bundle_id: &str,
) -> Result<()> {
    let frame: CsmFrame = RequestAppLaunch {
        bundle_id: bundle_id.to_string(),
        launch_method: AppLaunchMethod::WithoutUserAlert,
    }
    .into();
    link_command_tx
        .send(Iap2Command::Send {
            session_id: 1,
            payload: frame.into_bytes(),
        })
        .await
        .map_err(|err| NocturnedError::Iap2Protocol(err.to_string()))?;
    Ok(())
}

async fn start_spotify_handoff(spotify_installed: bool) -> SpotifyHandoff {
    if !spotify_installed {
        return SpotifyHandoff::Finished;
    }
    let settings = match crate::system::app_launch::get().await {
        Ok(settings) => settings,
        Err(err) => {
            warn!(%err, "Skipping Spotify handoff, app launch preference unavailable");
            return SpotifyHandoff::Finished;
        }
    };
    if !settings.spotify {
        return SpotifyHandoff::Finished;
    }
    info!("Waiting for Spotify to claim Now Playing before resuming it");
    SpotifyHandoff::AwaitingNowPlaying {
        deadline: Instant::now() + SPOTIFY_RESUME_WINDOW,
    }
}

async fn advance_spotify_handoff(
    handoff: &mut SpotifyHandoff,
    now_playing_state: &NowPlayingState,
    hid_tx: &mpsc::Sender<HidCommand>,
) {
    let SpotifyHandoff::AwaitingNowPlaying { deadline } = *handoff else {
        return;
    };
    match spotify_resume_action(now_playing_state) {
        SpotifyResume::Play => {
            *handoff = SpotifyHandoff::Finished;
            info!("Resuming Spotify playback on the phone");
            if let Err(err) = hid_tx
                .send(HidCommand::Pulse(iap2_rs::csm::hid::report_bit::PLAY_PAUSE))
                .await
            {
                warn!(%err, "Failed to queue Spotify resume");
            }
        }
        SpotifyResume::AlreadyPlaying => *handoff = SpotifyHandoff::Finished,
        SpotifyResume::Wait if Instant::now() >= deadline => {
            *handoff = SpotifyHandoff::Finished;
            info!("Spotify never became the Now Playing app, skipping resume");
        }
        SpotifyResume::Wait => {}
    }
}

async fn send_daemon_ready(session_id: u8, outbound: Option<&EaStreamSender>) {
    let event = create_daemon_ready_event();
    send_msgpack_chunks(session_id, outbound, event, "daemon.ready").await;
}

async fn send_heartbeat(session_id: u8, outbound: &EaStreamSender) {
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0);
    let event = create_daemon_heartbeat_event(timestamp);
    send_msgpack_chunks(session_id, Some(outbound), event, "daemon.heartbeat").await;
}

async fn send_audio_event(session_id: u8, outbound: &EaStreamSender, event: &AudioEvent) {
    match event {
        AudioEvent::Data {
            seq,
            opus_data,
            timestamp_ms,
        } => {
            send_msgpack_chunks(
                session_id,
                Some(outbound),
                create_audio_data_event(*seq, opus_data, *timestamp_ms),
                "audio.data",
            )
            .await;
        }
        AudioEvent::Started {
            sample_rate,
            channels,
            frame_ms,
        } => {
            send_msgpack_chunks(
                session_id,
                Some(outbound),
                create_audio_recording_started_event(AudioRecordingStartedEvent {
                    sample_rate: *sample_rate,
                    channels: *channels,
                    frame_ms: *frame_ms,
                    noise_suppressed: Some(true),
                }),
                "audio.recording.started",
            )
            .await;
        }
        AudioEvent::Stopped {
            reason,
            total_frames,
        } => {
            send_msgpack_chunks(
                session_id,
                Some(outbound),
                create_audio_recording_stopped_event(AudioRecordingStoppedEvent {
                    reason: reason.clone(),
                    total_frames: *total_frames,
                }),
                "audio.recording.stopped",
            )
            .await;
        }
        AudioEvent::MicLevel { .. } => {}
    }
}

async fn send_msgpack_chunks<T: serde::Serialize>(
    session_id: u8,
    outbound: Option<&EaStreamSender>,
    event: T,
    label: &str,
) {
    let Some(outbound) = outbound else {
        return;
    };
    let Ok(serialized) = rmp_serde::to_vec_named(&event) else {
        return;
    };
    let Ok(chunks) = MsgPackProtocolHandler::create_chunks(&serialized) else {
        return;
    };
    for chunk in chunks {
        if let Err(err) = outbound.send(EaPriority::Normal, chunk).await {
            warn!(%err, session_id, label, "Failed to send msgpack chunk over EA");
            return;
        }
    }
    debug!(session_id, label, "Sent msgpack event to phone");
}

fn build_identification_config() -> Result<IdentificationConfig> {
    let serial_number = crate::system::config::get_serial_number()?;
    let last_four = if serial_number.len() >= 4 {
        &serial_number[serial_number.len() - 4..]
    } else {
        &serial_number
    };
    let name = format!("Nocturne ({last_four})");
    let firmware_version = crate::system::config::get_firmware_version()?;
    let bt_mac = crate::system::config::get_bluetooth_mac()?;

    let mut config = IdentificationConfig::for_carthing(CarthingIdentification {
        serial_number,
        firmware_version,
        bt_mac,
    });
    config.name = name;
    config.model_identifier = "YX5H6679".to_string();
    config.manufacturer = "Vanta Labs".to_string();
    config.hardware_version = "1".to_string();
    config.app_match_team_id = Some("A8CCNQDH4A".to_string());
    config.supported_external_accessory_protocols = vec![EaProtocol {
        id: 1,
        name: NOCTURNE_EA_PROTOCOL.to_string(),
        match_action: EaProtocolMatchAction::NoAlertAction,
        native_transport_component_identifier: None,
    }];
    for component in &mut config.bluetooth_transport_components {
        component.name = "Nocturne BT".to_string();
    }
    for component in &mut config.hid_components {
        component.name = "Nocturne".to_string();
        component.function = HidComponentFunction::MediaPlaybackRemote;
    }
    Ok(config)
}

async fn broadcast_mfi(
    websocket_server: &Option<Arc<WebSocketServer>>,
    device_address: &Address,
    event: &str,
    reason: Option<&str>,
) {
    if let Some(ws_server) = websocket_server {
        let mut payload = serde_json::json!({
            "event": event,
            "device": device_address.to_string(),
        });
        if let Some(reason) = reason {
            payload["reason"] = serde_json::json!(reason);
        }
        ws_server
            .broadcast_event("bluetooth.mfi".to_string(), payload)
            .await;
    }
}

fn allocate_local_session_id(next: &mut u8) -> u8 {
    let id = (*next).max(1);
    *next = next.wrapping_add(1).max(1);
    id
}

fn playback_status(status: PlaybackState) -> &'static str {
    match status {
        PlaybackState::Stopped => "stopped",
        PlaybackState::Playing => "playing",
        PlaybackState::Paused => "paused",
    }
}

fn shuffle_mode(mode: ShuffleMode) -> &'static str {
    match mode {
        ShuffleMode::Off => "off",
        ShuffleMode::Songs => "songs",
        ShuffleMode::Albums => "albums",
    }
}

fn repeat_mode(mode: RepeatMode) -> &'static str {
    match mode {
        RepeatMode::Off => "off",
        RepeatMode::Track => "track",
        RepeatMode::All => "all",
    }
}

fn media_control_payload<T: serde::Serialize>(payload: T) -> serde_json::Value {
    let mut value =
        serde_json::to_value(payload).expect("generated media_control payload must serialize");
    if value
        .get("media_generation")
        .is_some_and(serde_json::Value::is_null)
    {
        value
            .as_object_mut()
            .expect("generated media_control payload must be an object")
            .remove("media_generation");
    }
    value
}

fn phone_payload<T: serde::Serialize>(payload: T) -> serde_json::Value {
    serde_json::to_value(payload).expect("generated phone payload must serialize")
}

async fn broadcast_phone_call_events(
    websocket_server: &Option<Arc<WebSocketServer>>,
    events: Vec<CallLifecycleEvent>,
) {
    let Some(websocket_server) = websocket_server else {
        return;
    };
    for event in events {
        let (topic, payload) = match event {
            CallLifecycleEvent::Started(event) => ("phone.call.started", phone_payload(event)),
            CallLifecycleEvent::Updated(event) => ("phone.call.updated", phone_payload(event)),
            CallLifecycleEvent::Ended(event) => ("phone.call.ended", phone_payload(event)),
        };
        websocket_server
            .broadcast_event(topic.to_string(), payload)
            .await;
    }
}

fn media_control_response_payload(method: &str) -> Option<serde_json::Value> {
    let status = "ok".to_string();
    match method {
        "media.control.play" => Some(media_control_payload(MediaControlPlayResponse { status })),
        "media.control.pause" => Some(media_control_payload(MediaControlPauseResponse { status })),
        "media.control.next" => Some(media_control_payload(MediaControlNextResponse { status })),
        "media.control.previous" | "media.control.prev" => {
            Some(media_control_payload(MediaControlPreviousResponse {
                status,
            }))
        }
        "media.control.shuffle" => Some(media_control_payload(MediaControlShuffleResponse {
            status,
        })),
        "media.control.repeat" => {
            Some(media_control_payload(MediaControlRepeatResponse { status }))
        }
        "media.control.like" => Some(media_control_payload(MediaControlLikeResponse { status })),
        "media.control.unlike" => {
            Some(media_control_payload(MediaControlUnlikeResponse { status }))
        }
        "media.control.volumeUp" | "media.control.volume_up" => {
            Some(media_control_payload(MediaControlVolumeUpResponse {
                status,
            }))
        }
        "media.control.volumeDown" | "media.control.volume_down" => {
            Some(media_control_payload(MediaControlVolumeDownResponse {
                status,
            }))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use iap2_rs::csm::now_playing::{MediaItemAttributes, PlaybackAttributes};

    use super::*;

    fn test_connection() -> Iap2Connection {
        let (websocket_tx, _) = mpsc::unbounded_channel();
        Iap2Connection {
            device_address: "A8:AB:B5:AB:02:ED".parse().unwrap(),
            user_initiated_disconnect: Arc::new(Mutex::new(false)),
            disconnect: CancellationToken::new(),
            stopped: CancellationToken::new(),
            cleanup_complete: CancellationToken::new(),
            websocket_tx,
        }
    }

    #[tokio::test]
    async fn websocket_media_waits_for_hid_and_survives_ea_close() {
        let (tx, mut rx) = mpsc::channel(1);
        let command = HidCommand::Pulse(iap2_rs::csm::hid::report_bit::NEXT);
        let mut started = false;
        for (event, ready) in [
            (
                SessionEvent::LinkEstablished(Lsp::accessory_default()),
                false,
            ),
            (SessionEvent::Identified, false),
            (SessionEvent::HidStarted, true),
            (SessionEvent::EaStreamClosed { stream_id: 7 }, true),
        ] {
            handle_session_event(
                event,
                SessionEventContext {
                    websocket_server: &None,
                    device_address: &test_connection().device_address,
                    hid_started: &mut started,
                    now_playing_state: &mut NowPlayingState::default(),
                    call_tracker: &mut CallTracker::new("phone"),
                    app_manager: &mut AppCommunicationManager::new(mpsc::unbounded_channel().0),
                    active_ea: &mut None,
                    ea_inbound_rx: &mut None,
                    next_local_session_id: &mut 1,
                },
            )
            .await
            .unwrap();
            let result = send_websocket_hid(started.then_some(&tx), command).await;
            if ready {
                result.unwrap();
                assert_eq!(rx.try_recv(), Ok(command));
            } else {
                assert!(result.unwrap_err().to_string().contains("not ready"));
                assert_eq!(rx.try_recv(), Err(mpsc::error::TryRecvError::Empty));
            }
        }
        drop(rx);
        assert!(send_websocket_hid(Some(&tx), command).await.is_err());
    }

    #[tokio::test]
    async fn failed_ea_send_never_leaves_artwork_pending() {
        let mut handler = MsgPackProtocolHandler::new(None);
        for (params, expected_error) in [
            (serde_json::json!({"url":"cover"}), "closed"),
            (
                serde_json::json!({"url":"cover","padding":"x".repeat(2_100_000)}),
                "maximum is 1000",
            ),
        ] {
            let result = send_ea_request(
                Some(&mut handler),
                "request",
                "spotify.image.fetch",
                params,
                |_| std::future::ready(Err("closed")),
            )
            .await;
            assert!(result.unwrap_err().to_string().contains(expected_error));
            assert!(!handler.is_awaiting_image(ARTWORK_HOLD_LIMIT));
        }
    }

    #[tokio::test]
    async fn local_disconnect_gives_link_time_to_send_reset() {
        let (commands, mut rx) = mpsc::channel(1);
        let (sent, received) = tokio::sync::oneshot::channel();
        let link = AbortOnDropHandle::new(tokio::spawn(async move {
            assert!(matches!(rx.recv().await, Some(Iap2Command::Disconnect)));
            tokio::task::yield_now().await;
            sent.send(()).unwrap();
        }));
        disconnect_link(&commands, link).await;
        received.await.expect("link could not finish disconnect");
    }

    #[tokio::test]
    async fn close_waits_for_transport_shutdown_before_reporting_stopped() {
        let connection = test_connection();
        let disconnect = connection.disconnect.clone();
        let stopped = connection.stopped.clone();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let worker = tokio::spawn(async move {
            let _stopped_guard = stopped.drop_guard();
            disconnect.cancelled().await;
            release_rx.await.unwrap();
        });
        let closing = connection.clone();
        let close_task = tokio::spawn(async move { closing.close().await });
        connection.disconnect.cancelled().await;
        assert!(connection.is_running().await);
        assert!(!close_task.is_finished());
        release_tx.send(()).unwrap();
        close_task.await.unwrap();
        worker.await.unwrap();
        assert!(!connection.is_running().await);
        connection.run().await.unwrap();
    }

    #[tokio::test]
    async fn replacement_waits_for_cleanup_of_the_stopped_iphone() {
        let connection = test_connection();
        assert!(!connection.can_replace().await);
        connection.stopped.cancel();
        let replacement = connection.can_replace();
        tokio::pin!(replacement);
        assert!(futures::poll!(&mut replacement).is_pending());
        connection.cleanup_complete_signal().cancel();
        assert!(replacement.await);
    }

    #[tokio::test]
    async fn aborted_connection_task_wakes_close_and_connection_monitor() {
        let connection = test_connection();
        let stopped = connection.stopped.clone();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let worker = tokio::spawn(async move {
            let _stopped_guard = stopped.drop_guard();
            started_tx.send(()).unwrap();
            std::future::pending::<()>().await;
        });
        started_rx.await.unwrap();
        worker.abort();
        assert!(worker.await.unwrap_err().is_cancelled());
        tokio::time::timeout(Duration::from_secs(1), connection.close())
            .await
            .unwrap();
        assert!(!connection.is_running().await);
        tokio::time::timeout(Duration::from_secs(1), connection.run())
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn background_preference_suppresses_foreground_csm_but_default_sends_it() -> Result<()> {
        let (sender, mut receiver) = mpsc::channel(1);
        let launched = send_app_launch_with_settings(
            &sender,
            DEFAULT_APP_BUNDLE_ID,
            crate::system::app_launch::AppLaunchSettings {
                foreground: false,
                spotify: true,
            },
        )
        .await?;
        assert!(!launched);
        assert!(matches!(
            receiver.try_recv(),
            Err(mpsc::error::TryRecvError::Empty)
        ));
        assert!(
            send_app_launch_with_settings(
                &sender,
                DEFAULT_APP_BUNDLE_ID,
                crate::system::app_launch::AppLaunchSettings::default(),
            )
            .await?
        );
        assert!(matches!(
            receiver.try_recv(),
            Ok(Iap2Command::Send { session_id: 1, .. })
        ));
        Ok(())
    }

    fn now_playing(bundle: Option<&str>, status: Option<&str>) -> NowPlayingState {
        NowPlayingState {
            app_bundle: bundle.map(ToOwned::to_owned),
            status: status.map(ToOwned::to_owned),
            ..NowPlayingState::default()
        }
    }

    #[test]
    fn spotify_resume_waits_for_spotify_to_own_now_playing() {
        assert_eq!(
            spotify_resume_action(&now_playing(Some("com.apple.Music"), Some("paused"))),
            SpotifyResume::Wait
        );
        assert_eq!(
            spotify_resume_action(&now_playing(None, Some("paused"))),
            SpotifyResume::Wait
        );
        assert_eq!(
            spotify_resume_action(&now_playing(Some(SPOTIFY_BUNDLE_ID), None)),
            SpotifyResume::Wait
        );
        assert_eq!(
            spotify_resume_action(&now_playing(Some(SPOTIFY_BUNDLE_ID), Some("paused"))),
            SpotifyResume::Play
        );
        assert_eq!(
            spotify_resume_action(&now_playing(Some(SPOTIFY_BUNDLE_ID), Some("playing"))),
            SpotifyResume::AlreadyPlaying
        );
    }

    #[tokio::test]
    async fn spotify_handoff_presses_play_once_then_finishes() {
        let (hid_tx, mut hid_rx) = mpsc::channel(4);
        let mut handoff = SpotifyHandoff::AwaitingNowPlaying {
            deadline: Instant::now() + SPOTIFY_RESUME_WINDOW,
        };
        let other = now_playing(Some("com.apple.Music"), Some("paused"));
        advance_spotify_handoff(&mut handoff, &other, &hid_tx).await;
        assert!(hid_rx.try_recv().is_err());
        let spotify = now_playing(Some(SPOTIFY_BUNDLE_ID), Some("paused"));
        advance_spotify_handoff(&mut handoff, &spotify, &hid_tx).await;
        advance_spotify_handoff(&mut handoff, &spotify, &hid_tx).await;
        assert!(matches!(hid_rx.try_recv(), Ok(HidCommand::Pulse(_))));
        assert!(hid_rx.try_recv().is_err());
        assert_eq!(handoff, SpotifyHandoff::Finished);
    }

    #[tokio::test]
    async fn spotify_handoff_gives_up_after_resume_window() {
        let (hid_tx, mut hid_rx) = mpsc::channel(4);
        let mut handoff = SpotifyHandoff::AwaitingNowPlaying {
            deadline: Instant::now(),
        };
        advance_spotify_handoff(&mut handoff, &NowPlayingState::default(), &hid_tx).await;
        assert_eq!(handoff, SpotifyHandoff::Finished);
        let spotify = now_playing(Some(SPOTIFY_BUNDLE_ID), Some("paused"));
        advance_spotify_handoff(&mut handoff, &spotify, &hid_tx).await;
        assert!(hid_rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn spotify_handoff_never_starts_when_spotify_is_missing() {
        assert_eq!(start_spotify_handoff(false).await, SpotifyHandoff::Finished);
    }

    fn media_update(
        persistent_id: u64,
        title: &str,
        duration_ms: u32,
        position_ms: u32,
        state: PlaybackState,
        speed_hundredths: u16,
    ) -> NowPlayingUpdate {
        NowPlayingUpdate {
            media_item: Some(MediaItemAttributes {
                persistent_id: Some(persistent_id),
                title: Some(title.to_string()),
                duration_ms: Some(duration_ms),
                ..Default::default()
            }),
            playback: Some(PlaybackAttributes {
                state: Some(state),
                position_ms: Some(position_ms),
                playback_speed_hundredths: Some(speed_hundredths),
                ..Default::default()
            }),
        }
    }

    #[test]
    fn now_playing_preserves_artist_names_and_strips_separate_badges() {
        for (artist, expected) in [
            ("Lossless", "Lossless"),
            ("The Lossless Band", "The Lossless Band"),
            ("Video Available Soon", "Video Available Soon"),
            ("Artist • Lossless", "Artist"),
            ("Video Available • Artist • Lossless", "Artist"),
        ] {
            let state = NowPlayingState {
                artist: Some(artist.into()),
                ..Default::default()
            };
            let event = media_control_payload(state.to_event(Instant::now()));
            assert_eq!(event["media_item_attributes"]["MediaItemArtist"], expected);
        }
    }

    #[test]
    fn now_playing_state_emits_spec_timing_fields() {
        let now = Instant::now();
        let mut state = NowPlayingState::default();
        state.apply_update(
            media_update(1, "Video", 180_000, 42_500, PlaybackState::Playing, 125),
            now,
        );

        let event = media_control_payload(state.to_event(now));
        assert_eq!(
            event["media_item_attributes"]["MediaItemPlaybackDurationInMilliseconds"],
            180_000
        );
        assert_eq!(
            event["playback_attributes"]["PlaybackElapsedTimeInMilliseconds"],
            42_500
        );
        assert_eq!(event["playback_attributes"]["PlaybackRate"], 1.25);
        assert_eq!(event["playback_attributes"]["PlaybackStatus"], "playing");
    }

    #[test]
    fn now_playing_state_emits_and_resets_like_metadata() {
        let now = Instant::now();
        let mut state = NowPlayingState::default();
        let mut first = media_update(1, "Liked", 180_000, 42_500, PlaybackState::Playing, 100);
        let first_media = first.media_item.as_mut().expect("media item");
        first_media.like_supported = Some(true);
        first_media.liked = Some(true);
        state.apply_update(first, now);

        let event = media_control_payload(state.to_event(now));
        assert_eq!(
            event["media_item_attributes"]["MediaItemLikeSupported"],
            true
        );
        assert_eq!(event["media_item_attributes"]["MediaItemLiked"], true);

        state.apply_update(
            NowPlayingUpdate {
                media_item: Some(MediaItemAttributes {
                    persistent_id: Some(2),
                    title: Some("Next".to_string()),
                    ..Default::default()
                }),
                playback: None,
            },
            now,
        );
        assert_eq!(state.like_supported, None);
        assert_eq!(state.liked, None);
    }

    #[test]
    fn position_delta_preserves_media_and_updates_pause_anchor() {
        let now = Instant::now();
        let mut state = NowPlayingState::default();
        state.apply_update(
            media_update(1, "Video", 180_000, 42_500, PlaybackState::Playing, 100),
            now,
        );
        state.apply_update(
            NowPlayingUpdate {
                media_item: None,
                playback: Some(PlaybackAttributes {
                    state: Some(PlaybackState::Paused),
                    position_ms: Some(47_250),
                    ..Default::default()
                }),
            },
            now,
        );

        assert_eq!(state.title.as_deref(), Some("Video"));
        assert_eq!(state.duration_ms, Some(180_000));
        assert_eq!(state.elapsed_ms_at(now), Some(47_250));
        assert_eq!(state.status.as_deref(), Some("paused"));
    }

    #[test]
    fn track_change_drops_stale_timing_until_fresh_values_arrive() {
        let now = Instant::now();
        let mut state = NowPlayingState::default();
        state.apply_update(
            media_update(1, "First", 180_000, 42_500, PlaybackState::Playing, 100),
            now,
        );
        state.apply_update(
            NowPlayingUpdate {
                media_item: Some(MediaItemAttributes {
                    persistent_id: Some(2),
                    title: Some("Second".to_string()),
                    ..Default::default()
                }),
                playback: None,
            },
            now,
        );

        assert_eq!(state.title.as_deref(), Some("Second"));
        assert_eq!(state.duration_ms, None);
        assert_eq!(state.elapsed, None);
    }

    #[test]
    fn stopped_update_clears_media_and_keeps_terminal_status() {
        let now = Instant::now();
        let mut state = NowPlayingState::default();
        state.apply_update(
            media_update(1, "Video", 180_000, 42_500, PlaybackState::Playing, 100),
            now,
        );
        state.apply_update(
            NowPlayingUpdate {
                media_item: None,
                playback: Some(PlaybackAttributes {
                    state: Some(PlaybackState::Stopped),
                    ..Default::default()
                }),
            },
            now,
        );

        assert_eq!(state.title, None);
        assert_eq!(state.elapsed, None);
        assert_eq!(state.status.as_deref(), Some("stopped"));
    }

    #[test]
    fn persistent_id_change_clears_same_title_timing() {
        let now = Instant::now();
        let mut state = NowPlayingState::default();
        state.apply_update(
            media_update(1, "Episode", 180_000, 42_500, PlaybackState::Playing, 100),
            now,
        );
        state.apply_update(
            NowPlayingUpdate {
                media_item: Some(MediaItemAttributes {
                    persistent_id: Some(2),
                    title: Some("Episode".to_string()),
                    ..Default::default()
                }),
                playback: None,
            },
            now,
        );

        assert_eq!(state.persistent_id, Some(2));
        assert_eq!(state.title.as_deref(), Some("Episode"));
        assert_eq!(state.duration_ms, None);
        assert_eq!(state.elapsed, None);
    }

    #[test]
    fn provisional_empty_title_completion_preserves_timing() {
        let now = Instant::now();
        let mut state = NowPlayingState::default();
        state.apply_update(
            media_update(1, "", 1_122_901, 15_301, PlaybackState::Playing, 100),
            now,
        );
        state.apply_update(
            NowPlayingUpdate {
                media_item: Some(MediaItemAttributes {
                    title: Some("Video".to_string()),
                    artist: Some("Creator".to_string()),
                    ..Default::default()
                }),
                playback: None,
            },
            now,
        );

        assert_eq!(state.title.as_deref(), Some("Video"));
        assert_eq!(state.artist.as_deref(), Some("Creator"));
        assert_eq!(state.duration_ms, Some(1_122_901));
        assert_eq!(state.elapsed_ms_at(now), Some(15_301));
    }

    #[test]
    fn rebroadcast_projects_retained_elapsed_while_playing() {
        let start = Instant::now();
        let mut state = NowPlayingState::default();
        state.apply_update(
            media_update(1, "Song", 180_000, 42_500, PlaybackState::Playing, 100),
            start,
        );
        let later = start + Duration::from_secs(30);
        state.apply_update(
            NowPlayingUpdate {
                media_item: Some(MediaItemAttributes {
                    liked: Some(true),
                    ..Default::default()
                }),
                playback: None,
            },
            later,
        );

        let event = media_control_payload(state.to_event(later));
        assert_eq!(
            event["playback_attributes"]["PlaybackElapsedTimeInMilliseconds"],
            72_500
        );
    }

    #[test]
    fn status_only_pause_freezes_at_projected_position() {
        let start = Instant::now();
        let mut state = NowPlayingState::default();
        state.apply_update(
            media_update(1, "Song", 180_000, 10_000, PlaybackState::Playing, 150),
            start,
        );
        let paused_at = start + Duration::from_secs(4);
        state.apply_update(
            NowPlayingUpdate {
                media_item: None,
                playback: Some(PlaybackAttributes {
                    state: Some(PlaybackState::Paused),
                    ..Default::default()
                }),
            },
            paused_at,
        );

        assert_eq!(state.elapsed_ms_at(paused_at), Some(16_000));
        assert_eq!(
            state.elapsed_ms_at(paused_at + Duration::from_secs(60)),
            Some(16_000)
        );
    }

    #[test]
    fn projected_elapsed_respects_zero_speed_and_duration() {
        let start = Instant::now();
        let mut state = NowPlayingState::default();
        state.apply_update(
            media_update(1, "Song", 20_000, 5_000, PlaybackState::Playing, 0),
            start,
        );
        assert_eq!(
            state.elapsed_ms_at(start + Duration::from_secs(10)),
            Some(5_000)
        );

        state.apply_update(
            NowPlayingUpdate {
                media_item: None,
                playback: Some(PlaybackAttributes {
                    playback_speed_hundredths: Some(100),
                    ..Default::default()
                }),
            },
            start,
        );
        assert_eq!(
            state.elapsed_ms_at(start + Duration::from_secs(60)),
            Some(20_000)
        );
    }
}
