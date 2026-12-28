# Phone, media and pairing across the daemon, UI and companions

Read this before changing phone media, connection or pairing behavior.

## Artwork correlation

Protocol-v2 companions may attach the same optional `media_generation` to `media.now_playing.update` and `media.now_playing.artwork`. The daemon accepts companion camel case and broadcasts canonical snake case. The UI accepts artwork only when both events carry the same generation or both omit it, preserving legacy and native iAP2 media while rejecting stale mixed pairs. When a companion's bound media session dies with no replacement it sends an empty cleared update (no title/artist, `stopped`, fresh generation); the UI clears displayed phone-media/pending items on it but never canonical Spotify. The UI additionally never lets a previous item's artwork outlive a source/track switch beyond a short grace window (`SpotifyImage`), so stale foreign thumbnails cannot ride on Spotify tracks while remote artwork loads.

## Media progress

Native iAP2 subscriptions include elapsed position, and Android companions emit a current MediaSession position anchor. The daemon stores the iAP2 position with its capture instant and projects it forward on every rebroadcast, so a later sparse update never resends a stale elapsed value. Both paths use `PlaybackElapsedTimeInMilliseconds` plus normalized `PlaybackRate`; duration uses `MediaItemPlaybackDurationInMilliseconds`, with the UI accepting the legacy native `MediaItemDuration` alias. The main Now Playing screen keeps the bar mounted while a new track's timeline is incomplete, interpolates only known anchors, rejects a briefly stale pause anchor, and keeps phone seeking disabled. Mockingbird other-media presentation intentionally remains without a progress bar.

## Media feedback controls

The main UI keeps the heart visible for Spotify local files and phone media. Mockingbird keeps its Spotify heart behavior but uses a spacer for other media. Canonical Spotify uses track ids, local files use their complete `spotify:local:` URI through collection-v2, and main-UI other media uses `media.control.like` and `media.control.unlike`. iOS maps those calls to the two-byte iAP2 Consumer report's Promote and Demote usages; Android uses `MediaController.TransportControls.setRating` only when the focused session advertises `ACTION_SET_RATING`. Source capability never hides the main-UI heart.

## One phone at a time

Neither the UI reconnect singleton nor the daemon's iAP2 recovery dials a remembered phone while another device has a live session. Only a manual connect or a fresh pairing may do so. The daemon also rejects iAP2 and SPP connections that another paired device opens on its own, so the connected device always wins. A device picked on the Car Thing or newly paired can replace the connected one. The two-minute pairing exception ends when another device is picked, paired or admitted. Computers running a connector count as that one device.

If only the Bluetooth link remains, the UI targets that phone for recovery. A pending handoff or a BLE device list does not replace the remembered phone. Closing the current External Accessory stream retires its cached app readiness even when Bluetooth stays connected.

The daemon sends the active companion's Bluetooth session before each live or cached `app.ready`. A kiosk that starts during a phone switch can then direct calls to the right phone. If the switch fails, the daemon restores the surviving phone's address and current readiness. When one phone remains, the kiosk learns its address even if the app never opens. A late close from an older SPP session leaves the replacement session intact. Reconnecting the kiosk WebSocket during a drive does not launch the iPhone app again.

Native iPhone media buttons become available once the link has queued `StartHID`. If the app stream closes and a single iAP2 link remains, those buttons continue to work without restoring app permissions.

The kiosk retires phone permissions when the owning device disconnects or a different device establishes a session. Until the new companion sends `app.ready`, a subscription update cannot grant access. A late clock or call response from the previous session is ignored. If only the app stream ends, the daemon sends a `subscription.updated` event revoking verification and admin access, or replays a surviving companion's own readiness.

Startup bonds and repeated paired snapshots do not renew the two-minute pairing window. Outside an explicit pairing window, SPP ownership pauses reconnect advertising. A Car Thing Disconnect pauses that broadcast until another phone needs it and suppresses inbound sessions, automatic reconnects and notification-only links from that phone until Connect, a new pairing or a daemon restart. For a lost iAP2 session with only its BLE link left, the daemon may cycle that link once after three unsuccessful recovery rounds while no other session is active.

## AccessorySetupKit pairing

The first-run QR screen owns the Discoverable and Pairable window until a known phone or `app.ready` session exists. After setup, an explicit Bluetooth device list or Mockingbird Add Phone modal owns it. A shared UI lease coordinator serializes overlapping owners and restores the desired state after WebSocket reconnects. A PIN overlay must not unmount the active owner while iOS bridges the paired LE accessory to classic iAP2. Pairing PIN parsing must ignore null aliases so a legacy `pincode` remains visible when canonical `pin` is null. Treat canonical `bluetooth.pairing` success as visual pairing state only, and treat `bluetooth.connection` with an iAP2 session or `app.ready` as connection readiness. The daemon arms direct iAP2 recovery for newly paired iOS candidates, and the iOS app requests classic transport bridging on every app-initiated CoreBluetooth connection.

## Matching-code pairing

Car Thing displays the Bluetooth stack's six-digit comparison code; confirmation happens on the peer, with no Car Thing accept/decline buttons or code entry. Windows accepts only authenticated `ConfirmPinMatch`. Legacy PIN/passkey entry fails explicitly instead of using `0000`. Pending display events use an optional `request_id` and the local `bluetooth.pairing.pending` recovery method.
