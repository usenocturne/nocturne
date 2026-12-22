# Nocturne monorepo — agent guide

Everything that ships inside a Nocturne SWU lives here. The mobile app, Connector, marketing site, OTA distribution server, and HTTP API live in separate repos with their own history, so commit there separately. Companion-facing changes must also land in `nocturne-app` (iOS and Android) and `nocturne-connector`.

## Layout

| Path | Component | When to touch | Per-component agent guide |
|---|---|---|---|
| `image/` | Yocto / Buildroot recipes for the SWU firmware image (kernel, rootfs, partition layout, OTA recipes). | Anything that changes what's on the disk that isn't the daemon binary or the UI bundle. | [`image/AGENTS.md`](image/AGENTS.md) |
| `crates/daemon/` | The `nocturned` Rust daemon binary. iAP2 / RFCOMM, OTA orchestration, embedded HTTP server, WS to UI. | Daemon code, OTA flow, mobile-app wire protocol. | [`crates/daemon/AGENTS.md`](crates/daemon/AGENTS.md) |
| `crates/shared/` | The canonical wire schema and the codegen consumers (ts-rs + typeshare). | Any wire-protocol change. Refresh bindings with `just codegen`. | (see daemon AGENTS) |
| `crates/iap2/`, `crates/iap2-macros/`, `crates/iap2-mfi/` | iAP2 link/session layer + Identification CSM derive + MFi chip driver. Vendored fork of bridgething's iAP2. | iAP2 protocol changes only. | (see daemon AGENTS) |
| `crates/swupdate-sys/` | Vendored libswupdate IPC client sources (LGPL-2.1-or-later, sbabic/swupdate@2024.12). Built into a static lib by `cc::Build`. | Bumping the vendored swupdate version, or adding extern wrappers in `crates/daemon/src/ota/swupdate/ffi.rs`. | (see daemon AGENTS) |
| `tools/codegen/` | Wire-schema codegen for TS/Swift/Kotlin. Reads `crates/shared/src/`, writes `crates/shared/generated/`. | When you change the inventory of methods/events/markers. | (see daemon AGENTS) |
| `packages/ui/` | The React 19 + Vite kiosk app served by Chromium on the Car Thing (480x800). The static bundle is NOT embedded in the daemon binary; the daemon serves it at runtime from `/opt/nocturne/webapps/ui` (override via `NOCTURNE_WEBAPPS_DIR`), installed onto the rootfs by the `nocturne-ui` image recipe. Deploy a fresh local build to a device with `just -f image/Justfile push-webapp ../packages/ui/dist ui`. | UI work. | [`packages/ui/AGENTS.md`](packages/ui/AGENTS.md) |

## Cross-cutting changes

These are the rules that are easy to break from another component. Read the linked guide before changing that area; it has the exact behavior and the reasons.

### Build and wire

- **Wire schema change**: edit `crates/shared/src/`, run `just codegen`, then verify the changes propagated to all consumers (the daemon's `crates/daemon/`, the UI's `packages/ui/`, the external [Nocturne Connector](https://github.com/usenocturne/nocturne-connector) if it consumes them, and the external mobile app via released bindings artifacts).
- **OTA flow change**: the SWU writer (`crates/daemon/src/ota/swupdate/`), the partition layout (`image/`), the manifest format (`crates/daemon/src/ota/manifest.rs`), and the UI's OTA screens (`packages/ui/src/contexts/OTAContext.tsx` and friends) often need to move together. Touch all of them in one PR.
- **Daemon binary in the image**: `image/` references the daemon via Yocto `EXTERNALSRC`. Bumping the daemon doesn't require a Yocto recipe edit — the image build picks up `crates/daemon/` directly.
- **Shared frames**: payloads are capped at 16 MiB. Oversize or corrupt gzip frames are fatal, while a partial header stays pending. See the frame codec section in [`crates/daemon/AGENTS.md`](crates/daemon/AGENTS.md).

### OTA, boot and reset: [`crates/daemon/docs/ota.md`](crates/daemon/docs/ota.md)

- **Image updates** stage the inactive slot and wait. Only the user's Restart action boots it, and `swupdate-progress.service` must run without its reboot flag.
- **`daemon` and `bandaid` updates** activate on the user's Reload action (`ota.activate`) or the next reboot. `builtinWebapp` Reload only reloads the kiosk.
- **Version lanes**: image and bandaid versions are separate. Delta `from_versions` always matches the image lane.
- **Route recovery**: once writing starts, only the pinned peer with matching kind, size, and hash may rebind a route, and that never starts a second primary pull.
- **Data partition**: full packages are staged on `/var`. Keep only the active update's files and check free space before accepting a transfer.
- **Factory reset** preserves `/var/lib/bandaid/nocturne` and `/var/lib/superbird`, never calls the removed `uenv` utility, and the daemon owns the reboot. Full rule: [daemon guide](crates/daemon/AGENTS.md).
- **Boot order**: `nocturned.service` must not order after `bluetooth.service`, and Bluetooth startup must retry without a deadline. Full rule: [daemon guide](crates/daemon/AGENTS.md).

### Spotify: [`docs/spotify.md`](docs/spotify.md)

- **Covers**: request the 300 px cover, with the 64 px preview first on Now Playing. Never cancel pending fetches when native iAP2 artwork arrives.
- **Metadata**: companions fill in missing track and episode fields, never overwrite existing ones, and drop results older than a snapshot already forwarded.
- **Queue jump**: `spotify.player.next` must keep `uid` and `context_uri` through the daemon, or every queue selection becomes a plain next.
- **Lyrics** for local files and phone media use only title and artist through LRCLIB, without Spotify authentication or content ids. Do not add them to Mockingbird.
- **Phone wins**: while Spotify plays on the connected phone, its now-playing updates outrank Spotify Connect state.
- **Device list**: device wake and LAN speaker discovery are best effort and must never fail the list.
- **Launch Spotify**: on iOS, one HID Play/Pause press per iAP2 link and never a launch request. Never resume through Spotify Connect.

### Phone, media and pairing: [`docs/phone.md`](docs/phone.md)

- **Calls and notifications** fail closed until entitlements are verified. Lifetime access alone does not unlock them. Full rule: [hooks guide](packages/ui/src/hooks/AGENTS.md).
- **Call requests** target the exact Android route only when its `app.ready` peer matches; otherwise they use `iap2:<device>`. Full rule: [daemon guide](crates/daemon/AGENTS.md).
- **Artwork** applies only when metadata and artwork carry the same `media_generation` or both omit it.
- **Phone media** is never seekable. The main UI always keeps the heart visible for it.
- **One phone at a time**: never dial a remembered phone while another device has a live session. The connected device wins unless the user picks or pairs another.
- **Pairing**: one UI surface owns the pairing window at a time, and a PIN overlay must not unmount it. The peer confirms the matching code; never add Car Thing buttons, code entry, or a fixed PIN.
- **Clock**: companions send Unix milliseconds and the daemon steps the system clock. Full rule: [daemon guide](crates/daemon/AGENTS.md).
- **App launch settings** live in the daemon, and the UI changes them only after acknowledgement. Full rule: [daemon guide](crates/daemon/AGENTS.md).

### Audio and sensors: [`crates/daemon/docs/audio.md`](crates/daemon/docs/audio.md)

- **Wake word**: a candidate needs two consecutive passing scores and stays pending until the main loop accepts or rejects it.
- **Mockingbird sensors**: Night Mode reads the normalized darkness field, never the raw ALS value. Air Vent Interference alerts at wind level 3. Full rule: [Mockingbird guide](packages/ui/src/mockingbird/AGENTS.md).

## Build / lint commands

From the repo root:

```bash
just daemon-host            # cargo build the daemon for the dev host
just daemon-build           # cross-compile the daemon for aarch64 + --features device
just daemon-copy            # build daemon via Yocto + install to nocturne.local (alias of daemon-deploy)
just ui-dev                 # vite dev server for the device UI
just ui-build               # static bundle the device UI ships with
just image-build            # bitbake the SWU firmware image
just release-image <version-core> <signing-key> [delta-from-versions] [variant] [target] # stamp, build, and publish full/zchunk OTA
just release-bandaid <version-core> <minimum-image-version> [channel] # export bandaid OTA + replaceable bandaid.ext4
just codegen                # regenerate wire-protocol bindings
just test                   # cargo test --workspace
just lint                   # Linux host clippy, non-Linux aarch64 cross clippy, plus cargo fmt --check
```

- **Workspace verification:** UI CI also watches the root package manifest, lockfile, and generated TypeScript contracts; it runs formatting and behavioral tests before building with the pinned Bun runtime. Connector builds belong to the separate Connector repository. Host daemon builds require Linux; use `cross` on macOS.
- **Portable workspace tests:** `just test` and `just test-emulator` run through `tools/test-workspace`. Linux tests the workspace natively; other hosts test shared/codegen natively and runtime crates through aarch64 cross testing. The runner redirects ts-rs test exports to a fresh temporary directory, passed through Cross, so tests never reformat checked-in bindings. This does not change `just codegen` output.

## Conventions

- **No type suppression** anywhere: never `as any`, `@ts-ignore`, `@ts-expect-error`, or Rust `#[allow(dead_code)]` to silence real issues.
- **No empty catch blocks**: always handle or log.
- **No shotgun debugging**: fix root causes, not symptoms.
- **Generated files are never hand-edited**: `crates/shared/generated/**` is `just codegen` output. If output is wrong, fix the source in `crates/shared/src/` or the emitter in `tools/codegen/`.
- **Bun over Node**: TS packages use `bun install`, `bun run`, `bunx`.
- **No emdashes or endashes** in prose for files I (the agent) author.
- **Keep per-component AGENTS.md up to date** when you change a component.

## What's not here

| Repo | Where | Why it stays out |
|---|---|---|
| `nocturne-connector` | [github.com/usenocturne/nocturne-connector](https://github.com/usenocturne/nocturne-connector) | Standalone Raspberry Pi and macOS companion software; ships independently and does not affect Car Thing firmware. |
| `nocturne-app` | private, separate | iOS + Android distribution, fastlane state, code signing - heavyweight + private. Consumes a versioned bindings artifact published from this monorepo's codegen. |
| `nocturne-site` | private, separate | Marketing site; ships independently to Cloudflare Pages. Does not affect device firmware. |
| `nocturne-api` | private, separate | Cloudflare Workers; ships independently. Remote service the device talks to over HTTPS. |
| `nocturne-ota` | private, separate | OTA distribution server / R2 bucket. Remote service the device fetches SWUs from. |
