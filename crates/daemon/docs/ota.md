# OTA

Read this before changing `crates/daemon/src/ota/`, the OTA paths in `app/msgpack.rs`, or the UI's OTA screens. Image-side rules are in [`image/AGENTS.md`](../../../image/AGENTS.md) and UI rules in [`packages/ui/AGENTS.md`](../../../packages/ui/AGENTS.md).

## Transfer flow

`OtaActor` owns stream, verify, write and confirm.

- UI triggers `ota.request_check` and `ota.request_install`; the daemon forwards both to the companion, receives `ota.package_ready`, then pulls negotiated `device.ota.transfer` windows through `Command::PulledChunk`.
- Updated companions advertise checksum-envelope support, `msgpack_binary` transfer data, and a maximum window capped at 256 KiB; missing capability falls back to 1800 bytes.
- The daemon keeps one request in flight, waits for the actor write acknowledgment before advancing, yields between windows, and pauses briefly every 16 windows.
- OTA responses use native MessagePack binary inside checksum envelopes on the bulk lane, while player/control traffic and exact-route retransmit requests use normal priority. The daemon selectively normalizes only binary `Result.result.data`, avoiding global binary conversion changes for asset-range events.
- Asset-range/image-delta and legacy push messages still route through the matching OTA commands.
- Cap a compatible pull window at 256 KiB. MessagePack receive and reassembly limits are 512 KiB, including the aggregate pending-message payload cap, so a full binary or base64-compatible response fits while one sequential request remains in flight.

## Ownership and recovery

- OTA partials, metadata, and the active manifest survive daemon restarts and transient companion route loss. The peer remains pinned across recovery, while a new `ota.begin` from that same peer may bind the replacement iAP2 or SPP route and resume from the on-disk byte count.
- The installer kind and authorized target version are immutable for an update ID. Package-ready metadata must match the active begin; installer kind, target version, durable device resume offset, and the last negotiated window are persisted through reconnects.
- A companion may repeat a stale `ota.package_ready` resume offset after reconnect, so the actor must return and use the current durable on-disk offset.
- Pull window size is renegotiated from the current companion on each compatible `ota.package_ready`, allowing an upgraded companion to increase throughput without changing the durable offset or artifact identity.
- Every chunk, progress update, cancellation, and delta response must match the active source; outbound delta range requests and abandons target the exact connection route as well as its peer.
- Accepted companion abandonment before writing clears transfer state, then emits one terminal `ota.error` with code `cancelled` and the update ID in its message. Duplicate, unknown, or stale-source abandonment must not terminate another transfer; writing retains its existing non-cancellable rejection.

## Writing

- Writing is non-cancellable once started, and background write results must include both update ID and write ID so stale tasks cannot advance current state.
- Image target selection uses `superbird.slot` from the running kernel command line, not U-Boot's next-boot `slot_active`, because SWUpdate changes the latter before reboot. Otherwise a second staged update could overwrite the mounted rootfs.
- Full image OTA keeps the delta source active until SWUpdate reports terminal success or failure through the control-status path; progress socket closure alone is not completion.
- During zchunk fetches SWUpdate connects to nocturned's Unix socket delta source, which forwards exact `ota.asset_range` requests to the pinned peer and connection route and emits asset-scoped `OtaProgress` (`asset`, `transferredBytes`, `totalBytes`) so the UI can distinguish boot and system image delta transfers.
- A delta range that receives no chunk for 60 seconds must fail and unwind rather than pinning the actor forever.
- Delta range progress reporting must never await space in the broker mailbox: the broker may already be waiting for the reporting consumer to drain its bounded chunk queue. Drop an intermediate progress update under saturation while preserving all payload chunks and terminal OTA events.
- A standalone webapp package is validated before the active UI is rotated.

### Route recovery while writing

A matching `ota.begin` from the pinned peer may rebind a replacement companion route while the writer remains active only when kind, size, and hash match. The rebound `ota.package_ready` must not start a second primary pull; it returns the complete durable offset. For image writes it reactivates the delta broker on the new route and replays the retained in-flight range request; replayed range prefixes are discarded so SWUpdate receives each requested byte once. Different peers, updates, target versions, and metadata remain rejected. Apple companions reverify or redownload every cached asset before attempting the rebind.

## Version policy

- The daemon rejects reinstall and downgrade targets before transfer, using SemVer core and prerelease ordering followed by the numeric `+build` timestamp as Nocturne's tie-break. Image targets are compared with the exact running rootfs image version; daemon, builtin webapp, and bandaid targets are compared with the active bandaid version. Recovery applies the same kind-specific policy.
- Update checks retain legacy `from` and also carry exact `image_from` and `bandaid_from` versions. Hot component manifests declare `minimum_image_version`. The OTA server offers a compatible hot update directly, or first routes an old base through an eligible image package. Delta `from_versions` always matches the image lane. Published artifacts use `images/<version>/<kind>/` so image and bandaid releases can share a product version.

## Completion and activation

- Successful writes remove the transfer payload, metadata, and persisted manifest before broadcasting `ota.complete`, so an explicit activation or image restart cannot race cleanup.
- Successful daemon, builtin webapp, and bandaid promotions atomically replace `/var/lib/bandaid/nocturne/.floor-version`; device version responses expose the rootfs image and active bandaid versions separately while preserving the effective legacy version.
- Completion never restarts the daemon.
- **Full image restart policy**: a successful image OTA stages the inactive slot and stops after `ota.complete`. `swupdate-progress.service` must run without its reboot flag. The settings UI owns the explicit Restart action, and only that user action boots the staged slot. `ota.complete` carries the daemon's target `version`, and `device.version` reports `image_restart_pending` from `slot_active` versus the running `superbird.slot`. A restored completed image prompt is dropped on boot when no slot is staged, so a Restart whose localStorage removal never reached disk cannot resurrect it.
- **Hot component activation policy**: successful `daemon` and combined `bandaid` updates stop after `ota.complete` with the promoted payload staged for activation. Only the update UI's explicit Reload action may call `ota.activate`, which schedules a transient `nocturned.service` restart; without that action, the promoted daemon activates on the next reboot. The daemon keeps an in-process `component_activation_pending` flag, reported by `device.version`, that is set after a daemon or bandaid write and resets when `nocturned` restarts. A restored completed daemon or bandaid prompt is dropped when the flag is false, and a restored `builtinWebapp` prompt is always dropped because the fresh page already serves the swapped bundle. `builtinWebapp` Reload only reloads the kiosk. Keep the explicit activation timer at a three-second monotonic delay with `AccuracySec=100ms`, otherwise systemd's one-minute default timer accuracy can defer the user-requested activation unpredictably.

## Data partition

`/var` is the data partition, and full image OTAs stage the whole package under `/var/lib/nocturne/transfers` before writing.

- OTA transfer cleanup scans once immediately at startup, then once every 24 hours.
- The OTA actor deletes every transfer file except the recovered update's at startup, and `ChunkedTransfer::begin` deletes every file except the requested update's, because only one update streams at a time and a leftover full package otherwise starves the data partition.
- `begin` also rejects a transfer when `statvfs` reports less free space than the remaining bytes plus a 16 MiB reserve, so the companion receives a readable storage error instead of `os error 28` partway through.
