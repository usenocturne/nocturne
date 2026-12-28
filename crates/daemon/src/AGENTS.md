# NOCTURNED DAEMON — MODULE MAP

## OVERVIEW

Binary crate (`main.rs` entry). Domain modules under `src/` orchestrate Bluetooth, iAP2, WebSocket/HTTP, audio, wake word, hardware, system config, and OTA subsystems.

## STRUCTURE

```
src/
├── main.rs                 # Entry point: tracing, config, image cache, WS/HTTP servers, audio, wakeword, BT daemon
├── error.rs                # NocturnedError enum (thiserror)
├── bluetooth/
│   ├── mod.rs              # RFCOMM listener, SDP registration, connection dispatch
│   ├── accessory_setup.rs  # iOS 18+ AccessorySetupKit and Android pairing BLE bootstrap: connectable advertisement (service data `NOCT` followed by the 4-character serial suffix under c0afc129-0068-48df-a60e-d1fedffed3cd; the primary packet has 2 bytes left, so do not add TX power or other fields) + iOS encrypt-read identity characteristic (fffb2ace-8c85-4ca2-9096-77831dfc84a6). Explicit classic discoverability keeps the advertisement active even with an existing LE link so Android can pair while an iPhone is connected. Outside pairing, an LE link or active SPP session withdraws advertising. After Disconnect, keep it off until a user selection, fresh pairing or another iAP2 session needs LE for notifications. UUIDs are pinned by the iOS app's Info.plist/AccessorySetupService.swift and the Android app's BLE filter.
│   ├── ancs.rs             # iOS notification client over the bonded BLE ANCS service. Requires a live LE ACL, enumerates cached BlueZ GATT objects without trusting the transport-blind Connected flag, rebuilds stale GATT subscriptions when BlueZ removes the LE device, fetches attributes serially, and emits notification.show/remove to the UI.
│   ├── hci.rs              # Raw controller connection-list queries used to distinguish LE ACLs from simultaneous classic iAP2 ACLs and coordinate legacy advertising lifetime.
│   ├── pairing.rs          # D-Bus Bluetooth agent for pairing
│   └── phone_slot.rs       # Which device may hold the single connection: user picks, fresh pairings, explicit disconnects
├── iap2/
│   └── mod.rs              # Bridge to iap2-rs crate: config, events, EA session routing, MFi worker (iap2_rs::WorkerMfiAccess over /dev/i2c-3)
├── hardware/
│   ├── mod.rs              # Hardware re-exports
│   ├── brightness.rs       # Display brightness + ambient light sensor
│   └── image_cache.rs      # Disk-backed artwork cache; async reads preserve existing Spotify locale keys, treat empty entries as misses and delete them; writes are atomic and skip empty data; capped at 64 MiB by evicting the oldest entries down to 75% at startup and whenever a put exceeds the cap
├── audio/
│   ├── mod.rs              # Audio/wake word re-exports, ARecordPcmConverter (4-mic DSP front-end)
│   ├── dsp.rs              # Per-channel 100Hz HPF, wind-aware mic mixer, RNNoise denoiser, 165-tap FIR 48k→16k decimator
│   ├── capture.rs          # arecord capture, Opus encoding, broadcast channel
│   ├── direction.rs        # band-limited GCC-PHAT inter-mic delays per 60 ms capture frame
│   ├── endpoint.rs         # noise-floor, speaker-relative and direction-locked end-of-command detection, 12 s cap
│   ├── wakeword.rs         # ONNX-based wake word detector
│   └── wind.rs             # Wind level detector (UI reporting)
├── system/
│   ├── mod.rs              # System re-exports
│   ├── config.rs           # Config loading from /etc/nocturne/config.json and device metadata from /etc/superbird
│   ├── ab.rs               # A/B partition management via /dev/misc
│   └── factory_reset.rs    # Reset marker, runtime state clearing, and reboot coordination
├── http/
│   ├── mod.rs              # HTTP/WebSocket re-exports
│   ├── websocket.rs        # WebSocket server on port 5000, UI broadcast
│   └── webapp.rs           # Webapp HTTP server on localhost:8080
├── app/
│   ├── mod.rs              # AppCommunicationManager, AppMessage, session multiplexing
│   ├── msgpack.rs          # MsgPack RPC handler: chunking, CRC32, EA commands
│   └── websocket_handler.rs # WebSocket→iPhone command routing
└── ota/                    # OTA actors, slots, SWUpdate bindings, delta source, swap helpers
```

## DATA FLOW

The persisted companion launch preference in `system/app_launch.rs` defaults to foreground. WebSocket `device.appLaunch.get/set` reads or updates it and emits `device.appLaunch.state`; MessagePack exposes read-only `device.appLaunch.get` for Android's activity decision. Every iOS foreground CSM passes through the preference guard, including cold-start recovery and `device.launchApp`. Background mode retains normal accessory wake and all transport recovery. The `spotify` flag drives the once-per-link iOS Launch Spotify handoff in `iap2/mod.rs` (`start_spotify_handoff` / `advance_spotify_handoff`), which sends no launch request and only presses HID Play. It is gated on `app.ready.spotify_installed`, and the resume HID press is gated on Now Playing reporting `com.spotify.client` as not playing.

```
main.rs
  ├─ system::Config::load()
  ├─ hardware::init_brightness()
  ├─ hardware::ImageCache::new()
  ├─ http::WebSocketServer::new(port=5000)
  ├─ audio::AudioCapture::new() → broadcast channel
  ├─ audio::WakeWordDetector::new() → event channel
  └─ bluetooth::BluetoothDaemon::new() → .run()
       └─ per-connection: iap2::Iap2Connection::run()
            ├─ iap2-rs connect(stream, config)
            ├─ ConnectionEvent loop: Link → Auth → Identification → EA sessions
            ├─ AppCommunicationManager (app/mod.rs)
            │   ├─ MsgPackProtocolHandler (app/msgpack.rs) ← EA data
            │   └─ WebSocketProtocolHandler (app/websocket_handler.rs) ← WS data
            └─ NowPlaying state → WebSocket broadcast
```

## WHERE TO LOOK

| Task | File | Key Types/Functions |
|------|------|---------------------|
| Add Spotify command | `app/websocket_handler.rs` | `handle_message()` match arms |
| Add EA protocol handler | `app/mod.rs` | `AppProtocolHandlerEnum`, `register_handler()` |
| Modify chunking/CRC | `app/msgpack.rs` | `create_chunks()`, `parse_one_chunk_envelope()`, `process_inbound()` (per-session reassembly buffer), CHUNK_SIZE=2000 |
| iAP2 config (EA protocols, NowPlaying) | `iap2/mod.rs` | `Iap2Config` construction |
| MFi auth | `iap2/mod.rs` | `iap2_rs::MfiAuth::open_default()` + `iap2_rs::WorkerMfiAccess` (userspace i2c on `/dev/i2c-3` @ `0x10`) |
| Bluetooth SDP/advertising | `bluetooth/mod.rs` | `register_sdp_record()`, `set_advertising()`; startup derives one `Nocturne (XXXX)` identity, applies it to the BlueZ alias before powering the adapter, and passes the same retained name to the BLE AccessorySetupKit advertisement. This ordering prevents BR/EDR scanners from caching the default unsuffixed name. Startup recreates the BlueZ session and retries adapter initialization indefinitely with capped backoff while HTTP and WebSocket stay available. D-Bus ownership races, `NotFound`, `NotReady`, and BlueZ `Busy` must not exit the daemon. |
| Explicit pairing window | `bluetooth/mod.rs`, `http/websocket.rs` | Startup keeps `Discoverable` and `Pairable` off. `bluetooth.discoverable` serializes both properties for the first-run QR screen and later explicit pairing surfaces, rolls back partial opens, and attempts both closes. SPP accepts an inbound peer only when it is paired or is the exact target of a short-lived Android wake grant. |
| iAP2 half-open recovery | `bluetooth/mod.rs` | BlueZ can name a bonded iPhone object with its pre-pairing private address while `Device1.Address` exposes the stable identity. Always resolve either address to the live object, but key iAP2 sessions, recent pairing timestamps, UI events, and reconnect tasks by the stable identity. Subscribe before enumerating existing devices. Monitor each address once and never treat a startup bond as a fresh pairing. For new devices the paired snapshot and later `Paired` changes share one handler. Repeated bond reports keep the original pairing timestamp. Honor explicit Disconnect until a new selection, pairing or daemon restart. A lost iAP2 session can cycle its LE-only link once after three failed rounds with no live session. Disconnect and unpair cancel recovery even without a live session. Incomplete candidate metadata gets bounded retries without dialing an unclassified peer. A running reconnect promotes its pairing timestamp, task key, and RFCOMM target when BlueZ exposes the stable identity. `arm_iap2_reconnect` and `iap2_reconnect_loop` deduplicate private, object, and canonical addresses, stop when BlueZ marks the device blocked, dial fixed RFCOMM channel 1 with 2s to 30s backoff, then use `ConnectProfile(IAP2_DEVICE_UUID)` as a fallback. Known iAP2 peers reconnect after connection loss without rechecking classification. Android and macOS peers must not enter this direct iAP2 path. |
| EA stream lifetime | `app/msgpack.rs` | Closing the current stream clears the iAP2 route from the readiness registry and resets app flags. Ignore older session closes for ownership. |
| Audio pipeline | `audio/capture.rs`, `audio/mod.rs`, `audio/dsp.rs`, `audio/endpoint.rs`, `audio/direction.rs`, `audio/wind.rs` | `AudioCapture`, `AudioCommand::Start/Stop`, `ARecordPcmConverter`. Read [`../docs/audio.md`](../docs/audio.md) first. |
| Wake word | `audio/wakeword.rs`, `main.rs`, `http/websocket.rs` | `WakeWordDetector`, ONNX model loading from `/etc/nocturne/models`, per-keyword peak/support score gates, and the global candidate accept/reject handshake. Synchronous model parsing and optimization belong in `spawn_blocking`, outside Tokio worker threads. Playback state parsing accepts `PlaybackStatus`, `playback_status`, and `playbackStatus`. |
| WebSocket events to UI | `http/websocket.rs` | `broadcast_event()`, `WebSocketServer` |
| Factory reset | `system/factory_reset.rs`, `http/websocket.rs` | Stage a persistent reset marker, stop runtime services, clear resettable state, and reboot without the removed `uenv` utility |
| Display sleep | `hardware/brightness.rs`, `http/websocket.rs` | `sleep_display()`, `wake_display()`, `device.display.*`; transient backlight sleep, separate from UI lock, never persisted brightness |
| OTA updates | `ota/` + `app/msgpack.rs` | `OtaActor` owns stream, verify, write, and confirm. Read [`../docs/ota.md`](../docs/ota.md) first. |
| `media.control.*` routing | `app/hid_mapping.rs` (shared mapping), `iap2/mod.rs` (WebSocket source), `app/msgpack.rs` (phone EA source) | Both sources resolve via `method_to_hid_command`. Both end in the iAP2 session HID channel; see MEDIA CONTROL / HID below |
| Companion media artwork correlation | `app/msgpack.rs`, `iap2/mod.rs` | Preserve optional companion `media_generation` across camel-case or snake-case normalization for now-playing metadata and artwork. Native iAP2 leaves it absent. The UI requires equal generations or two absent generations before applying artwork. |
| Phone media progress | `iap2/mod.rs`, `app/msgpack.rs` | Native iAP2 merges sparse elapsed-position and speed deltas, then emits canonical duration, elapsed, and normalized-rate fields. Companion payload normalization must preserve the same nested timing values without unit or casing changes. |
| `notification.show` / `notification.remove` (UI alerts) | `bluetooth/ancs.rs`, `app/msgpack.rs` | Native iOS ANCS emits session-scoped `ancs:<uid>` notifications with app bundle/name metadata and removal events. Companion-emitted `notification.show` events still use the same UI path. Consumed by `packages/ui/src/components/common/notifications/NotificationBridge.tsx`. |
| Native phone calls | `iap2/telephony.rs`, `iap2/mod.rs`, `app/msgpack.rs`, `http/websocket.rs` | Merge sparse iAP2 updates into full `phone.call.*` snapshots and accept equivalent Android lifecycle events over SPP. Companion event `device` is replaced with the observed peer. `phone.call.accept`, `phone.call.decline`, and `phone.calls.get` target the exact active Android route only when `app.ready` platform and peer match; otherwise they use `iap2:<device>` without an app-ready gate. |
| Verified phone entitlements | `app/msgpack.rs`, `http/websocket.rs` | Normalize `app.ready` and `subscription.updated` from companion camel case to canonical snake case, including optional `is_admin` and `entitlements_verified`, then accept updates only from the active ready route. If it closes without a successor, revoke verification and admin access on existing kiosk sockets. |
| Phone reconnect / session repair | `bluetooth/mod.rs` (`connect_to_device`), `iap2/mod.rs` (RequestAppLaunch in `run_iap2_connection`) | Routine reconnect policy lives in the UI (`packages/ui/src/hooks/useNocturned.ts` watchdog), which dials `bluetooth.device.connect` when BlueZ reports connected but no `bluetooth.connection` session is live. The daemon also starts iAP2 recovery automatically for a newly paired iOS candidate and after a known iAP2 link closes. Daemon side: (1) `connect_to_device` is idempotent and returns `connected` immediately if an iAP2/SPP session already exists, so UI dials are always safe; (2) on a **cold start only**, when an iAP2 link is up but no EA session has *ever* arrived on this link within 2.5s (iOS app not running), the daemon sends `RequestAppLaunch` for `com.usenocturne.nocturne` only when the persisted foreground preference is enabled (retry every 15s, max 5). When the phone **paired within the last 2 minutes** (`recent_pairings` in `bluetooth/mod.rs`, fed by the device monitor's Paired events), the first attempt fires at 250ms instead. This is the Settings > Bluetooth setup flow, where the user expects the app to open. The window is tight because iOS ignores `RequestAppLaunch` for an already-running app and background-launches the app itself on accessory attach. A visible foreground launch only happens when this request beats the app's background EA connect in fresh install, reboot, or force-quit setup cases; a warm app reconnects in about 2s and wins, which is correct because it should stay in the background then. Gated by the per-`run_iap2_connection` `ea_session_ever_established` latch: once the app opens an EA session even once, the daemon will never force-foreground it again on that link, even if the user backgrounds the app and the EA session drops. This is intentional: foregrounding is "open once per drive, then leave the user alone". The latch resets only when the iAP2 link fully cycles through a fresh `run_iap2_connection`. It does not touch `app_ready_received`, the `daemon.ready` resend gate. The live foreground path is the UI's `device.launchApp` on `app.ready`, also gated by the same daemon preference; see `packages/ui/src/hooks/useNocturned.ts` (`appLaunchRequested` once-per-drive gate). This daemon latch is defense-in-depth. |
| macOS connector reconnect | `bluetooth/mod.rs` (`arm_fresh_pair_transport`, `connect_to_device`, `probe_macos_connector`) | Computer-class paired devices are treated as macOS connector targets before the iOS iAP2 ConnectProfile attempt: the daemon opens a short RFCOMM probe to the Mac's Bluetooth-Incoming-Port listener on channel `3`, then waits for the Mac app to dial back to the Car Thing SPP/RPC server on channel `2`. Channel `3` may open during stalled authentication. Only the channel `2` session counts as success for fresh-pair retry purposes. Do not move this into a Mac-side polling loop; the Mac connector must only dial channel `2` in response to the inbound probe. Android wake remains the fallback for non-computer targets. |

## CONVENTIONS

- All IO through tokio async — never block the runtime
- `tracing::{info, debug, warn, error}` for structured logging everywhere
- Error propagation: `Result<T>` with `NocturnedError` via `thiserror`
- Channel patterns: `mpsc::unbounded_channel` for command/event routing, `broadcast` for audio
- Module-level constants for hardware paths (not configurable — device-specific)

## MEDIA CONTROL / HID

`media.control.*` RPCs arrive from two sources. Both resolve through `method_to_hid_command` in `app/hid_mapping.rs` and end in the iAP2 session's bounded HID channel (`session_hid_tx` in `run_iap2_connection`):

- **UI WebSocket**: `iap2/mod.rs` rejects controls until the link emits `HidStarted` after queuing `StartHID`. Identification alone is too early. Closing EA leaves HID available on that link.
- **Phone RPC**: `MsgPackProtocolHandler` in `app/msgpack.rs` sends through the unbounded channel installed by `set_hid_tx`, which the connection loop drains into the session channel.

`method_to_hid_command` is the authoritative list of supported methods and aliases.

The WebSocket server uses the ready companion route first. When no companion is ready, only mapped HID commands may use the single live iAP2 link. Keep the link through EA closure and retire it on Bluetooth session closure.

## ANTI-PATTERNS

- **Don't add `lib.rs`**: This is intentionally a binary crate; shared types live in module files
- **Don't refactor hardcoded paths**: `/etc/nocturne/`, `/etc/superbird`, `/dev/i2c-3` (MFi @ `0x10`), `/dev/misc`, efuse nvmem cells, ALSA `hw:0,0` (shared wake and voice stream) / `hw:0,1` (voice fallback only), and Amlogic TODDR_A/B `IN 4` are Car Thing filesystem/audio constants
- **Don't block tokio**: Audio/wakeword use `tokio::spawn` with internal buffering
- **Chunk envelope format is fixed**: iOS app expects exact 36-char UUID message IDs, CRC32 checksums, 2000-byte chunks — changing breaks the wire protocol
- **Don't duplicate `media.control.*` strings in callers**: add methods to `app/hid_mapping.rs`.
- **The transport HID report is two bytes**: preserve the descriptor and report-mask ordering in `crates/iap2/src/csm/hid.rs`. Existing transport controls occupy bits 0 through 5, Shuffle and Repeat occupy bits 6 and 7, and Apple Promote and Demote occupy bits 8 and 9 for `media.control.like` and `media.control.unlike`. The remaining six bits are constant padding. A report press and its all-zero release must both contain two bytes.
