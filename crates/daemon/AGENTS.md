# NOCTURNED - PROJECT KNOWLEDGE BASE

This guide covers `crates/daemon` inside the Nocturne monorepo. See the root `AGENTS.md` for component boundaries and cross-component policies.

## OVERVIEW

Rust daemon (`nocturned`) running on the Spotify Car Thing (aarch64). Talks to iPhone over iAP2/Bluetooth RFCOMM (via the `iap2-rs` library), to the Car Thing UI over WebSocket port 5000, and to the mobile companion app over BT (iAP2 EA on iOS / RFCOMM SPP on Android). The daemon, UI, image recipes, shared schema, and iAP2 implementation live in this monorepo.

## BUILD

Full runtime validation requires Car Thing hardware (MFi coprocessor on `/dev/i2c-3`, ALSA `hw:0,0`). Native builds and tests require Linux because BlueZ imports Linux-only APIs; the `daemon-host` recipe does not make these dependencies portable to macOS. On macOS use the documented cross target and container runtime.

```bash
cargo check -p nocturned      # Linux host validation
cargo test -p nocturned       # Linux host tests
cross test -p nocturned --target=aarch64-unknown-linux-gnu --features device
just lint                    # Linux clippy or non-Linux cross clippy, then cargo fmt --check
just daemon-build            # cross build --target=aarch64-unknown-linux-gnu --release --features device
just daemon-copy             # build daemon via Yocto + install to nocturne.local
```

Release builds use LTO, strip symbols, and abort on panic. Systemd restarts the
daemon after a crash, so do not introduce panic-recovery code that requires
stack unwinding without revisiting this profile.

### Cross-Compilation
- Target: `aarch64-unknown-linux-gnu` (Car Thing: arm64 kernel + aarch64 userspace)
- Local: `just daemon-build` → `cross build --target=aarch64-unknown-linux-gnu --release --features device`
- Pre-build deps: `libdbus-1-dev`, `libopus-dev` (installed via Cross.toml)

## STRUCTURE

```
nocturne/
├── crates/
│   ├── daemon/             # Daemon binary crate (nocturned)
│   ├── shared/             # Shared wire types library
│   │   └── generated/      # Codegen outputs
│   │       ├── ts/
│   │       ├── swift/
│   │       ├── kotlin/
│   │       └── rust/
│   ├── iap2/               # iAP2 protocol stack (package: iap2-rs)
│   ├── iap2-macros/        # Proc macros for iAP2 control-session messages
│   ├── iap2-mfi/           # Apple MFi authentication coprocessor driver
│   └── swupdate-sys/       # SWUpdate FFI bindings
├── tools/
│   └── codegen/            # Schema emitter
├── Cargo.toml              # Workspace manifest
├── Cargo.lock
├── Cross.toml              # ARM cross-compilation config (libdbus-1-dev, libopus-dev pre-installed)
├── Justfile                # Build/lint/deploy commands
└── target/                 # Cargo build output (gitignored)
```

### Code generation surface

The protocol uses a code generation pipeline to ensure type safety across Rust, TypeScript, Swift, and Kotlin.

- **Canonical schema**: `crates/shared/src/` defines the wire types. `tools/codegen/src/dispatch/inventory.rs` inventories methods and events for dispatch generation.
- **Emitter modules**: `tools/codegen/src/dispatch/{rust,typescript,swift,kotlin}.rs` produce the target-specific bindings.
- **Output paths**: `crates/shared/generated/{rust,ts,swift,kotlin}/` for shared daemon/app/UI schemas; `crates/iap2/src/csm/generated.rs` for daemon-internal iAP2 CSM structs.
- **Regeneration**:
  - `just codegen`: Writes only into the local `crates/shared/generated/` directory.
  - `just codegen --mirror`: Also writes into mobile app trees at `nocturne-app/ios/Sources/Nocturne/Generated/` and `nocturne-app/android/app/src/main/kotlin/generated/`.
- **Hand-edit policy**: NEVER edit anything under `crates/shared/generated/`, `crates/iap2/src/csm/generated.rs`, or any `generated/` directory in consumer repos. Edit the inventory or emitter instead.
- **Determinism contract**: Emitters MUST be byte-stable. A second `just codegen` invocation must produce zero diffs. CI is expected to enforce this once the codegen track ships.
- **Casing convention**: Wire is `snake_case` (canonical). Emitters convert to `camelCase` for TS/Swift/Kotlin, while `snake_case` is kept in Rust.
- **Cross-link**: See `tools/codegen/src/dispatch/casing.rs` for transforms.

### iAP2 workspace crates

`crates/iap2`, `crates/iap2-macros`, and `crates/iap2-mfi` are now first-class workspace members. They originated as a GPL-3.0-only fork of Joey Eamigh's bridgething iAP2/MFi crates; attribution lives in the root `README.md`. The standalone `iap2-rs` repo is archived at commit `968eea0`, and future iAP2 work happens here alongside the daemon for Tier 1 codegen unification and Tier 2 observability evolution.

The production accessory link proposal uses an 8-packet send window and 2048-byte maximum link frame, with a 16 KiB receive buffer so one read can batch at least four maximum frames. The iPhone queues a whole window at once and starts its 6-second retransmission timers immediately, and iPhone links as slow as 6 KB/s have been measured, whether or not the phone is playing. The previous 128 KiB window could not drain in time, so the iPhone reset the link (`peer RST`) and repeated the same artwork transfer after every reconnect. Keep window times frame length small enough to drain well within the timeout at that rate. The established loop honors the peer `max_ack` threshold and ACK-delay timer, which hardware A/B testing found materially faster than immediate standalone ACKs for OTA traffic. The daemon logs the peer's negotiated LSP fields when the link becomes established so device tests can verify the effective limits rather than infer them from the accessory proposal.

**Wire boundaries** (consumers and producers of this daemon's APIs):

- `crates/iap2` — iAP2 protocol library package (`iap2-rs`) consumed by the daemon through the workspace dependency.
- `packages/ui` in this monorepo is the Car Thing web frontend. It connects to this daemon over WebSocket port 5000.
- `nocturne-app` — iOS/Android companion. Connects over Bluetooth (iAP2 EA on iOS, RFCOMM SPP on Android), both speaking MsgPack RPC handled by `crates/daemon/src/app/msgpack.rs`.
- `nocturne-connector` macOS companion: after a fresh pairing and on an explicit UI connect for a computer-class device, `crates/daemon/src/bluetooth/mod.rs` sends a short RFCOMM probe to the Mac's Bluetooth-Incoming-Port listener on channel `3`. Classification is shared with the WebSocket device inventory and primarily uses the standard BlueZ computer icon or Bluetooth major class, so custom host names do not affect routing; recognizable Mac names are fallback metadata only. A successful channel-3 probe persists the canonical peer address in `/var/lib/nocturne/known-macos-connectors.json`, making later routing independent of all display metadata until that peer is unpaired. A successful Forget must clear the requested, BlueZ object and canonical addresses from that registry even if BlueZ never sends `Paired(false)`. A failed removal leaves the registry intact. If a pending Connect finishes after Forget, it may only save the identity while the bond still exists. After the immediate probe, wait 2, 4 and 8 seconds between failures. Only the Mac gets one final probe at or after 32 seconds because a stalled pairing link can outlast 30 seconds. Opening channel `3` records the identity but leaves retries armed until the Mac responds on SPP/RPC channel `2`. Each retry requires the same unblocked bond and no live session. Keep this Car Thing-triggered; the Mac must not poll or sweep the Car Thing address.
- Raspberry Pi connectors identify `app.ready.platform` as `web`. At the final UI-to-companion boundary, keep canonical snake-case Spotify methods for native apps, but translate the six historical camel-case method names back for `web` companions. Released connector v2 builds require those names, so do not remove the adapter without an explicit compatibility cutoff.
- Mockingbird sends `mockingbird: true` with `spotify.artist.top_tracks` and every page of `spotify.me.tracks` for Liked Songs. Keep that optional field in the generated request schema because canonical request normalization reserializes typed payloads, and companion implementations use the flag to include album subtitles and artwork.
- Companion ownership is connection-scoped. Each `app.ready` snapshot is stored with the exact iAP2 or SPP route that emitted it; the most recently ready route owns UI RPCs and events. Every WebSocket request must target only that route, never broadcast to all connected companions. When the owner closes, promote the most recently ready surviving route and replay its `app.ready` snapshot so method adaptation and UI state change together.
- Close the active External Accessory stream by session ID. Retire its readiness, Spotify installation flag and pending artwork even when Bluetooth remains connected. A late close from an earlier session leaves the new one intact.
- Register and retire links by exact transport route through `bluetooth_connected` and `bluetooth_disconnected`. Only the final route for a peer publishes a close. Wait for the old iAP2 route's cleanup before reusing its address. Signal cleanup before recovery takes the phone slot.
- Send the owning peer's established link before live and cached `app.ready`. When a handoff fails before the new phone becomes ready, restore the surviving owner's link and current readiness. If no companion is ready, publish the sole remaining link without grants. Install the iAP2 media route before announcing the link and keep it available after the app stream closes. Exclude the iPhone from routing and replay as soon as its request loop shuts down, even if Bluetooth cleanup is still pending.
- Generic SPP peers can briefly create overlapping channels during reconnect. Each channel has its own connection identity; a stale channel closing must remove only itself and must not clear cached `app.ready` while another channel for that peer remains active.
- `app.ready` and `subscription.updated` entitlement fields are normalized from companion camel case to canonical snake case before WebSocket broadcast. Preserve optional `is_admin` and `entitlements_verified` through normalization and cached `app.ready` replay. Missing fields remain missing so UI consumers can fail closed with older or unverified companions.
- Accept subscription updates only from the active ready route. When its last app stream ends, revoke phone verification and admin access on the open kiosk socket. A surviving ready route supplies its own grants instead.
- Companion media updates and artwork may include optional `media_generation`. Normalize both camel case and snake case to canonical snake case without inventing a generation for legacy companions or native iAP2. A matching pair lets the UI reject cached artwork from an older media snapshot.
- `http/image_fetch.rs` tracks unanswered `spotify.image.fetch` requests by URL. Route results through `complete_image_fetch` after the disk cache write and errors through `fail_image_fetch`, so every joined request is answered. A closed app route or a newly opened EA stream fails that route's fetches so later requests never wait on a dead session.
- `image/` contains Yocto firmware recipes. The daemon recipe builds this workspace through `EXTERNALSRC`.
- `nocturne-ota` — OTA server. `crates/daemon/src/app/msgpack.rs::download_ota_chunks_task` fetches signed SWU packages from there. Server URL configured in `/etc/nocturne/config.json` (loaded by `crates/daemon/src/system/config.rs`).

## ARCHITECTURE

The daemon follows a layered protocol architecture:

```
main.rs
├── bluetooth/            RFCOMM listener, SDP registration, pairing agent
├── http/                 WebSocket + webapp HTTP servers
├── audio/                Audio capture, Opus encoding, wake word and wind detection
├── hardware/             Brightness, image cache, raw MFi chip driver
├── system/               Config loading and A/B slot helpers
├── app/                  Application layer
│   ├── mod.rs            App communication manager & message types
│   ├── msgpack.rs        MsgPack RPC handler (chunking, CRC32, EA commands)
│   └── websocket_handler.rs  WebSocket→iPhone command routing
├── iap2/                 Bridge to iap2-rs crate + MFi trait provider
├── ota/                  OTA actor, delta source, slots, swap helpers
└── crates/iap2/          Protocol implementation
    ├── link.rs           Link layer: packet framing, SYN/ACK, sequence numbers
    ├── packet.rs         Binary packet encode/decode, CRC-8 checksums
    ├── auth.rs           MFi certificate authentication
    └── session/          Control, EA, file transfer, now playing, HID sessions
```

### Key Patterns

1. **Async Connection Handling**: Each iPhone connection spawns a separate async task progressing through link negotiation → MFi auth → identification → EA sessions
2. **Stateful Protocol Layers**: Link state machine (Idle → DetectSent → SynSent → Established), auth flow, session management — all in iap2-rs
3. **MsgPack Wire Protocol**: EA sessions use MsgPack RPC with 2000-byte chunking and CRC32 checksums
4. **Dual Transport**: Messages flow over both iAP2 (iOS) and SPP (Android) paths
5. **Boot Confirmation**: The Yocto image uses U-Boot env slot keys (`slot_active`, `slot_a_tries`, `slot_b_tries`). `reset_boot_counter` must use `ota::slots`/`fw_setenv` and must not shell out to the old `phb` helper.
6. **iOS Notifications**: `bluetooth/ancs.rs` subscribes to ANCS over the paired iPhone LE link and forwards typed show/remove events to the UI. An explicit iAP2 session owns selection when present. Without iAP2, the daemon may subscribe autonomously only when exactly one paired, connected ANCS-capable iPhone exists; ambiguous multi-phone state must wait for explicit ownership. The AccessorySetupKit advertisement is normally withdrawn while an LE ACL is active and restored after disconnect so the legacy controller cannot retain a stale advertising instance across ANCS reconnects. Explicit classic discoverability is the exception: the advertisement remains available so Android can pair from the Car Thing Bluetooth screen while an iPhone is connected. ANCS sessions also watch BlueZ device removal because a fast reconnect can disappear between controller probes while invalidating every old GATT object.
7. **iPhone Address Identity**: A bonded iPhone's BlueZ object path may retain its private address while `Device1.Address` changes to the stable identity. Resolve both forms to the live object, preferring a paired object and then a connected object when stale and current paths share one identity. Exact path matches determine the identity before ranking, so unrelated peers never enter that selection. Use the stable identity for iAP2 ownership, recent pairing timestamps, UI events, and reconnect keys. Both the initial paired snapshot and later `Paired` property changes use one state handler, so a pairing event that races monitor startup still arms direct iAP2 recovery. Incomplete BlueZ metadata is retried without dialing an unclassified peer. A running recovery task promotes its timestamp, deduplication key, and RFCOMM target when the private address resolves to the stable identity. Explicit disconnect cancels and awaits the owned iAP2 transport plus route cleanup before acknowledging, even when BlueZ only owns the companion LE link. Link and session tasks abort on parent-task drop. Recovery uses RFCOMM channel 1 with 2s to 30s backoff, but never arms or continues for a device whose BlueZ `Blocked` property is true. While any other device has a live session it holds without dialing, because paging an absent phone roughly halves the connected phone's throughput; a phone paired within `FRESH_PAIR_WINDOW` and an explicit `bluetooth.device.connect` still dial. Android and macOS peers remain outside this path. Repeated snapshots of an existing bond never renew takeover permission. Respect explicit Disconnect for inbound sessions, notification links and retries until Connect, a new pairing or daemon restart. Only a lost iAP2 session may cycle its own LE-only link once after three failed recovery rounds with no live session.
8. **Native Phone Calls**: The iAP2 session advertises and subscribes to native telephony CSMs. `crates/daemon/src/iap2/telephony.rs` merges sparse call deltas per connection. Android companions emit the same complete lifecycle snapshots over SPP, and `app/msgpack.rs` replaces their `device` with the daemon-observed peer. Accept, decline, and snapshot requests target the exact active Android SPP route when its cached `app.ready` peer matches. All other requests route to `iap2:<device>`, preserving native iOS control without a companion app.
9. **Native Phone Media Timing**: The iAP2 Now Playing subscription requests elapsed position. Merge sparse position and playback-speed updates with retained metadata, clear stale timing on track changes, anchor each reported position to its capture instant and project it by playback speed while playing (clamped to duration, rebased before status or speed changes) whenever the merged state is rebroadcast, and broadcast `MediaItemPlaybackDurationInMilliseconds`, `PlaybackElapsedTimeInMilliseconds`, and multiplier-form `PlaybackRate`. Preserve `MediaItemDuration` as a compatibility alias. Phone media progress is display-only unless a separate user-action seek path is implemented and protocol-gated.
10. **Explicit Pairing Window**: Adapter startup pins classic discoverable and pairable timeouts to zero but starts with both properties disabled unless an early UI request has already opened the pairing window. Bluetooth initialization restores that requested state under the same transition lock so it cannot overwrite the first-run QR lease. The `bluetooth.discoverable` RPC serializes changes to both properties, rolls back a partial open, and attempts both close operations so failures do not silently leave pairing open. The UI opens that window on the first-run QR screen until a known phone or `app.ready` session exists. After setup, an explicit Bluetooth device list or Mockingbird Add Phone modal owns it. Incoming SPP is accepted only from an already-paired peer or the exact peer covered by a short-lived explicit Android wake grant. **Single connection**: `PhoneSlot` in `bluetooth/phone_slot.rs` is both the admission lock and the record of a device the user picked. `must_yield_to_connected_device` turns away an iAP2 or SPP connection from a device that connects on its own while another has a live session. `establish_iap2_stream` repeats that check while holding the lock until the session is registered, so two phones cannot both be admitted. `connect_to_device` stores a 45 second switch grant when another device is connected. Only the current pairing has a 120 second takeover window. A different selection or session retires pending probes and prevents late callbacks from using the old pairing to displace it. iAP2 recovery waits for as long as it would have to yield. Both transports resolve the incoming address with `canonical_address` first, because Android and iOS can connect from a private address that never matches the grant. The adapter answers incoming classic connections only while the pairing window is open, so that window is when another paired device can try to connect on its own.
11. **Boot-Parallel Bluetooth**: `nocturned.service` wants BlueZ but does not order after it. HTTP and WebSocket tasks become available while Bluetooth initialization recreates the BlueZ session and retries adapter configuration indefinitely with 250 ms to 5 s capped backoff. D-Bus ownership races and other initialization failures must not terminate the daemon or trigger image rollback.
12. **OTA**: `ota/` owns resumable transfers, version policy, writing, and activation. The peer, installer kind, and target version stay pinned for an update, and the on-disk offset is authoritative. Read [`docs/ota.md`](docs/ota.md) before changing it.
13. **Ambient and Wind Signals**: `ambient_light_update` emits the raw ALS value plus the stock-compatible normalized darkness value once per second after an 11-sample median. Mockingbird must consume only the normalized value. The four-channel 48 kHz capture path also measures low-frequency spatially incoherent turbulence and emits `wind_level` with levels 0 through 4. Level 3 is the stock UI alert threshold. The continuous wake-word reader exclusively owns wind analysis. Dedicated voice fallback never feeds an independent wind stream, including when the listener recovers during recording. Wind updates pause while the wake reader is unavailable; shared recording must never feed historical pre-roll into wind analysis a second time.
14. **Factory Reset**: `device.factoryreset` stages `/var/lib/nocturne/factory-reset.pending`, clears the artwork cache, paired Bluetooth state, Chromium kiosk state, daemon state, transfers, persisted OTA and macOS connector state, and installed webapps, then reboots. Preserve `/var/lib/bandaid/nocturne` and `/var/lib/superbird`. The runtime path must not call the removed `uenv` utility. The image helper consumes the marker before daemon startup as a retry-safe fallback.

### Subproject Relationships

```
nocturned (daemon)  ←── iAP2/BT/MsgPack ──→  nocturne-app (mobile, via EA/SPP)
       ↕ WebSocket (port 5000)
nocturne-ui (Car Thing display, served via Chromium kiosk)
```

## WHERE TO LOOK

| Task | Location | Notes |
|------|----------|-------|
| Daemon code | `crates/daemon/src/` | Binary crate; see `crates/daemon/src/AGENTS.md` |
| iAP2 protocol internals | `crates/iap2/` | link, packet, session, auth layers in this workspace |
| Car Thing UI internals | `packages/ui/` | Vite+React; WebSocket client to this daemon on port 5000 |
| Mobile-app internals | `nocturne-app` repo | iOS (Swift) + Android (Kotlin) apps; BT client to this daemon |
| iPhone notifications | `crates/daemon/src/bluetooth/ancs.rs` | ANCS discovery, subscription, attribute parsing, app display names, and UI event lifecycle |
| CI pipeline | `.github/workflows/` | Workspace build and verification workflows |

## CONVENTIONS

### Rust (daemon + iap2-rs)
- Async runtime: `tokio` with full features
- Error handling: `thiserror` for definitions, `anyhow` for propagation in daemon
- Logging: `tracing` — set `RUST_LOG=nocturned=debug,iap2_rs=debug` for protocol traces
- Serialization: `rmp-serde`/`rmpv` for MsgPack wire protocol, `serde_json` for WebSocket/config
- No `lib.rs` in daemon — binary crate only, all modules declared in `main.rs`
- Avoid comments unless genuinely helpful to readers
- Confirm changes will work before submitting — ask for context if unsure

### Frontend (nocturne-ui)
- React 19 + Vite + Tailwind CSS 3
- Formatting: Prettier (`.prettierrc`)
- Package manager: `bun`

### Protocol Status
- ✅ Bluetooth RFCOMM, iAP2 link negotiation, MFi auth, EA sessions, MsgPack RPC
- ✅ WebSocket server (port 5000), bidirectional UI↔iPhone routing
- ✅ Spotify command set and real-time events
- ✅ Audio streaming (16kHz Opus over iAP2 + SPP), wake word detection
- Media controls and companion app launch are implemented in `app/hid_mapping.rs` and `iap2/mod.rs`.

### Spotify Commands

`tools/codegen/src/dispatch/inventory.rs` is the authoritative method list. Use the canonical snake-case names; camel-case spellings exist only for older companions.

### Audio and wake word

Read [`docs/audio.md`](docs/audio.md) before changing `src/audio/`. The rules most often at risk:

- Wake word and voice capture share one frame-aligned `hw:0,0` stream. Never splice a second ALSA stream onto it.
- Both recorders keep `--fatal-errors`, and a stream reset, stall, or unexpected EOF cancels the recording instead of publishing a partial one.
- Only Sonora output reaches Opus. RNNoise is an endpointing sidechain, and wind analysis reads raw frames from the wake reader only.
- `audio.recording.started` carries `noise_suppressed`, which Android trusts to skip its own pass. Keep it accurate.
- Raw and PCM voice traces are opt-in and stay on the device.

### MFi Hardware
- Userspace i2c via the in-tree `iap2-mfi` crate: `iap2_rs::MfiAuth::open_default()` opens the coprocessor on `/dev/i2c-3` @ `0x10` (matches bridgething), driven on a dedicated thread by `iap2_rs::WorkerMfiAccess` (wired in `crates/daemon/src/iap2/mod.rs`)
- Certificate read + challenge-response (32-byte challenge → 64-byte ECDSA P-256 signature) happen inside the chip; the daemon just drives the i2c command set
- No kernel driver / `/dev/apple_mfi`; no host fallback — iAP2 only works on real Car Thing silicon

### Display Sleep

- **Companion launch preference**: daemon-local WebSocket `device.appLaunch.get` and `device.appLaunch.set` use `{foreground: boolean}` and default to `true`. Save under `/var/lib/nocturne/app-launch.json` before acknowledging changes, then broadcast `device.appLaunch.state`. Companions can read the same preference through MessagePack `device.appLaunch.get`. Both cold-start and UI-requested iOS `RequestAppLaunch` calls honor it. Background mode preserves the accessory session and native iOS accessory wake; `AppLaunchMethod::WithoutUserAlert` controls prompts, not foreground placement. Android keeps its headless companion service running and consults the preference before starting an activity. Do not disable Bluetooth reconnect or data sessions when foreground launch is disabled. The same file stores `spotify` (default `true`, including legacy files that lack it). `device.appLaunch.set` takes a partial `{foreground?, spotify?}` update applied under the store lock and rejects unknown fields.
- **Phone clock sync**: `system/clock.rs` steps `CLOCK_REALTIME` through `clock_settime`; never shell out to `date -s`. The UI's `device.time.get` result carries optional `timestamp_ms`, so the daemon records each request's send instant and sets the clock to `timestamp_ms + rtt/2`. Samples with a round trip over 1.5 s are ignored, and steps under 250 ms are skipped. Legacy companions that only return the second-precision `datetime` are read as mid-second and need a 1.5 s error before stepping. `app.ready` `timestamp` (or legacy `datetime`) is a stale handshake value and only corrects errors of 60 s or more, so it fixes a cold boot without fighting the precise sync. The result is still forwarded to the UI.
- **Launch Spotify handoff (iOS)**: `run_iap2_connection` keeps a once-per-link `SpotifyHandoff`. After `app.ready`, it proceeds only when that event carried `spotify_installed: true` and the preference has `spotify` enabled. It never sends `RequestAppLaunch` for Spotify, because iOS silently ignores it for apps that do not declare our EA protocol. The only action is the HID press below, which iOS routes to the last Now Playing app in the background. The resume is a single Play/Pause HID pulse sent only when tracked Now Playing `app_bundle` is Spotify with a known non-playing status. If Spotify never claims Now Playing within `SPOTIFY_RESUME_WINDOW` (15 s), the handoff gives up rather than toggling another player. Never retry the launch.
- UI lock/sleep uses WebSocket methods `device.display.get`, `device.display.sleep`, and `device.display.wake`; this is a daemon-local UI contract, not part of the phone MsgPack protocol.
- Display sleep is transient and separate from entering the UI lock screen. `crates/daemon/src/hardware/brightness.rs` stores the current saved brightness/auto config in memory, stops native auto brightness, writes the dimmest backlight value, and restores the saved manual value or restarts auto brightness on wake.
- Do not use `device.brightness.set` for sleep: that command intentionally persists a manual brightness value and disables auto brightness.
- Automatic brightness uses the calibrated TMD2772 settings from Bridgething: gain `16`, 100 ms integration, 200 ms sensor sampling, and an 11-sample median window. The raw sensor range above the dark knee is normalized before applying a square-root response, which keeps dark-room readings near the physical backlight floor of `16` without sacrificing the daylight range. Backlight movement uses Nocturne's smaller fixed 2% steps every 40 ms and change-only sysfs writes. Physical value `0` remains reserved for transient display sleep.

## ANTI-PATTERNS (THIS PROJECT)

- **Hardcoded paths are intentional**: `/etc/nocturne/`, `/etc/superbird`, `/dev/i2c-3` (MFi @ `0x10`), `/dev/misc`, ALSA `hw:0,0`, Amlogic TODDR_A/B `IN 4`, and efuse nvmem cells under `/sys/bus/nvmem/devices/efuse0/cells/` are Car Thing constants - don't refactor into config
- **`iap2-rs` is in-tree**: `Cargo.toml` resolves it from `crates/iap2`; keep daemon+iAP2 protocol evolution atomic inside this workspace.
- External mobile, Connector, and OTA repositories maintain their own conventions. UI and firmware changes belong in this monorepo under `packages/ui/` and `image/`.
- **Don't add `lib.rs` to `crates/daemon`**: the daemon binary crate stays binary-only; shared types live in `crates/shared/`
- **Don't change MsgPack chunk format silently**: the iOS app and Android app both expect 36-char UUID message IDs, CRC32 checksums, and 2000-byte chunks — this is part of the public BT wire contract.

## NOTES

- The workspace license is GPL-3.0-only. The Yocto image recipe builds the daemon from this checkout through `EXTERNALSRC`.
- Artwork cache reads perform the asynchronous read directly and treat `NotFound` as a cache miss. Keep existing Spotify locale-based cache filenames compatible; do not add a synchronous existence probe ahead of each read.

### Matching-code Bluetooth pairing

State lives in `bluetooth/pairing.rs`. The Car Thing advertises `DisplayYesNo` and displays the stack-generated six-digit comparison code. The peer owns user confirmation; neither Car Thing UI skin shows acceptance or rejection buttons. Never restore fixed PIN/passkey responses, PIN entry, or a legacy fallback: legacy PIN and passkey-entry callbacks are rejected. The Windows Connector requires authenticated numeric comparison. Pending display events carry `request_id`, recover through the local `bluetooth.pairing.pending` method, and clear on matching-device completion, disconnection/removal, cancellation, release, or timeout. Do not log pairing codes or clear a new display from an old unpaired snapshot.

### Slow WebSocket clients

Each UI connection has a 64-message FIFO. A full or closed queue disconnects that client instead of dropping individual messages or blocking other clients. Socket writes, including malformed-request errors, time out after five seconds; queue-overflow cancellation also interrupts a stalled write. Preserve ordering for clients that remain connected and keep overflow recovery explicit through a fresh connection.

Outbound MessagePack chunk creation rejects messages requiring more than 1,000 chunks before constructing or sending any envelope. Register pending RPCs only after serialization and chunk-bound validation succeed so rejected payloads cannot leak pending entries.

### Shared frame codec

- **Wire snapshots:** Keep the canonical `app.ready` timestamp in Unix milliseconds consistent with its datetime. Test datetime-only legacy senders separately. The Spotify wire fixture includes the existing nullable metadata-only lyrics fields. Fixture corrections must not change generated serialization.
- **Shared frame decoding:** A partial 16-byte header must remain pending without advancing decoder state. Validate advertised lengths with checked platform-sized arithmetic before consuming bytes. Keep the JSON/MessagePack fragmentation and invalid-header regressions in `crates/shared/tests/protocol_fragmentation_test.rs`.
- **Shared frame memory limit:** Encoded and decompressed shared gateway frame payloads are capped at 16 MiB, above the current 2 MB companion envelope ceiling. Both complete-buffer and incremental decoders reject larger advertised lengths before waiting for a body, and gzip reads stop after one byte beyond the cap. Oversize and gzip-integrity errors are fatal transport errors; normal JSON and MessagePack wire shapes are unchanged.
