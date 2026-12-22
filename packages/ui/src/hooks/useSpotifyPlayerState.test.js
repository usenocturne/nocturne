import { describe, expect, it } from "bun:test";
import {
  assignPausedDeviceStateToPhone,
  acceptsPhoneMediaArtworkEvent,
  applyPhoneTimingToSpotifyState,
  attachPushedArtwork,
  classifySpotifyStateAgainstPhone,
  createPhoneSpotifySnapshot,
  projectPhoneSpotifyPosition,
  rememberPhoneSpotifyTitle,
  estimatePhoneVolumeStep,
  estimateCompanionClockOffset,
  localizeSpotifyTimestamp,
  recordCompanionClockSample,
  shouldAwaitPhoneCatchUp,
  canUsePhonePushedArtwork,
  createMediaGenerationCorrelator,
  createWithheldPhoneArtwork,
  fetchPlaybackStateAfterAppReady,
  hasCompleteSpotifyMediaMetadata,
  getPendingSpotifyArtworkKeys,
  getPushedArtworkTargetUri,
  getPhoneMediaTrackId,
  getDealerArtists,
  hasUsableDealerArtwork,
  isCanonicalSpotifyItem,
  isPendingSpotifyItem,
  isPendingSpotifyTrackChange,
  isResolvedSpotifyItem,
  isSpotifyLocalItem,
  isSpotifyPlaybackApp,
  isEmptyPhoneMediaUpdate,
  mediaGenerationsCorrelate,
  normalizeImageUrl,
  normalizeMediaGeneration,
  normalizePhoneMediaLikeState,
  normalizePhoneMediaTiming,
  normalizeSpotifyDeviceType,
  reconcilePlaybackDevice,
  reconcilePlaybackItem,
  reconcilePolledPlaybackTiming,
  reconcileSpotifyLocalMediaTiming,
  replaceDiscardedPendingArtwork,
  shouldClearDisplayedMediaForEmptyUpdate,
  shouldIgnoreInactiveForeignMedia,
  shouldIgnoreSpotifyPhoneMediaUpdate,
  shouldPhoneReplacePausedDevice,
  shouldPreserveDealerBlobArtwork,
  shouldPreservePushedArtwork,
} from "./useSpotifyPlayerState";

describe("Spotify phone media source precedence", () => {
  const canonicalPcPlayback = {
    is_playing: true,
    progress_ms: 42_000,
    timestamp: 100_000,
    device: { id: "pc", type: "Computer" },
    item: {
      uri: "spotify:track:casual",
      name: "Casual",
      artists: [{ name: "Chappell Roan" }],
    },
  };

  it("ignores connected-phone Spotify mirrors while a PC owns playback", () => {
    expect(normalizeSpotifyDeviceType(" computer ")).toBe("COMPUTER");
    expect(
      shouldIgnoreSpotifyPhoneMediaUpdate(canonicalPcPlayback, "Spotify"),
    ).toBe(true);
    expect(
      shouldIgnoreSpotifyPhoneMediaUpdate(
        {
          ...canonicalPcPlayback,
          item: { uri: "spotify:local:Artist:Album:Track:180" },
        },
        "Spotify",
      ),
    ).toBe(true);
  });

  it("keeps smartphone and unresolved cold-start metadata eligible", () => {
    expect(
      shouldIgnoreSpotifyPhoneMediaUpdate(
        {
          ...canonicalPcPlayback,
          device: { id: "phone", type: "Smartphone" },
        },
        "Spotify",
      ),
    ).toBe(false);
    expect(
      shouldIgnoreSpotifyPhoneMediaUpdate(
        {
          ...canonicalPcPlayback,
          device: { id: "unknown", type: "UNKNOWN" },
        },
        "Spotify",
      ),
    ).toBe(false);
    expect(
      shouldIgnoreSpotifyPhoneMediaUpdate(
        {
          ...canonicalPcPlayback,
          device: null,
          item: { uri: "spotify:pending:Casual", is_spotify_pending: true },
        },
        "Spotify",
      ),
    ).toBe(false);
    expect(
      shouldIgnoreSpotifyPhoneMediaUpdate(canonicalPcPlayback, "YouTube"),
    ).toBe(false);
  });

  it("lets a playing phone replace a device that was already paused", () => {
    const pausedPc = { ...canonicalPcPlayback, is_playing: false };
    const ignores = (playback, status, nowMs) =>
      shouldIgnoreSpotifyPhoneMediaUpdate(playback, "Spotify", status, nowMs);

    expect(ignores(pausedPc, "playing", 200_000)).toBe(false);
    expect(ignores(pausedPc, "paused", 200_000)).toBe(true);
    expect(ignores(pausedPc, "playing", 101_000)).toBe(true);
    expect(ignores(canonicalPcPlayback, "playing", 200_000)).toBe(true);
    for (const type of ["Speaker", "TV", "AVR", "CAST_VIDEO"]) {
      const device = { id: type, type };
      expect(ignores({ ...pausedPc, device }, "playing", 200_000)).toBe(false);
      expect(
        ignores({ ...canonicalPcPlayback, device }, "playing", 200_000),
      ).toBe(true);
    }
    expect(shouldPhoneReplacePausedDevice(null, "playing", 200_000)).toBe(
      false,
    );
  });

  it("does not treat sparse Spotify callbacks as playable metadata", () => {
    expect(isSpotifyPlaybackApp(" spotify ")).toBe(true);
    expect(
      hasCompleteSpotifyMediaMetadata({
        MediaItemTitle: "Song",
        MediaItemArtist: "Artist",
      }),
    ).toBe(true);
    expect(hasCompleteSpotifyMediaMetadata({ MediaItemTitle: "Song" })).toBe(
      false,
    );
    expect(isEmptyPhoneMediaUpdate({}, { PlaybackStatus: "playing" })).toBe(
      false,
    );
    expect(
      isEmptyPhoneMediaUpdate(
        { MediaItemTitle: null, MediaItemArtist: null },
        { PlaybackStatus: "Stopped" },
      ),
    ).toBe(true);
    expect(isEmptyPhoneMediaUpdate(null, { PlaybackStatus: "stopped" })).toBe(
      true,
    );
  });

  it("keeps startup recovery alive for a sparse Dealer snapshot", () => {
    expect(
      hasUsableDealerArtwork({
        track: { metadata: { title: "Song", image_url: "" } },
      }),
    ).toBe(false);
    expect(
      hasUsableDealerArtwork({
        track: { metadata: { image_url: "i.scdn.co/image/cover" } },
      }),
    ).toBe(true);
  });

  it("preserves known PC ownership across a sparse same-track poll", () => {
    const sparsePoll = {
      ...canonicalPcPlayback,
      device: null,
    };
    const reconciled = reconcilePlaybackDevice(sparsePoll, canonicalPcPlayback);

    expect(reconciled.device).toEqual(canonicalPcPlayback.device);
    expect(shouldIgnoreSpotifyPhoneMediaUpdate(reconciled, "Spotify")).toBe(
      true,
    );

    const transferred = {
      ...sparsePoll,
      device: { id: "phone", type: "SMARTPHONE" },
    };
    expect(
      reconcilePlaybackDevice(transferred, canonicalPcPlayback).device,
    ).toEqual(transferred.device);
  });

  it("rejects tagged and legacy artwork paired with an ignored PC update", () => {
    const tagged = createMediaGenerationCorrelator();
    tagged.recordMetadata({ mediaGeneration: 41 });
    expect(tagged.acceptsFailure()).toBe(true);
    expect(
      acceptsPhoneMediaArtworkEvent(tagged, { mediaGeneration: 40 }, false),
    ).toBe(false);
    expect(acceptsPhoneMediaArtworkEvent(tagged, {}, true)).toBe(true);
    tagged.rejectCurrentArtwork();
    expect(tagged.acceptsArtwork({ mediaGeneration: 41 })).toBe(false);
    expect(tagged.acceptsFailure()).toBe(false);

    const legacy = createMediaGenerationCorrelator();
    legacy.recordMetadata({});
    expect(legacy.acceptsFailure()).toBe(true);
    legacy.rejectCurrentArtwork();
    expect(legacy.acceptsArtwork({})).toBe(false);
    expect(legacy.acceptsFailure()).toBe(false);
  });

  it("drops every pending cover when its phone context is rejected", () => {
    const pendingKeys = getPendingSpotifyArtworkKeys([
      "spotify:pending:Casual",
      "spotify:track:canonical",
      "spotify:pending:Another Track",
    ]);
    expect(pendingKeys).toEqual([
      "spotify:pending:Casual",
      "spotify:pending:Another Track",
    ]);

    const pendingPlayback = {
      ...canonicalPcPlayback,
      item: {
        ...canonicalPcPlayback.item,
        uri: "spotify:pending:Casual",
        album: { images: [{ url: "blob:old-cover" }] },
      },
    };
    const pendingAlbum = {
      id: "pending-album",
      images: [{ url: "blob:old-cover" }],
    };
    const replaced = replaceDiscardedPendingArtwork(
      pendingPlayback,
      pendingAlbum,
      pendingKeys,
    );
    expect(replaced.playback.item.album.images[0].url).toBe(
      "/images/not-playing.webp",
    );
    expect(replaced.album.images[0].url).toBe("/images/not-playing.webp");

    const canonical = replaceDiscardedPendingArtwork(
      canonicalPcPlayback,
      pendingAlbum,
      pendingKeys,
    );
    expect(canonical.playback).toBe(canonicalPcPlayback);
    expect(canonical.album).toBe(pendingAlbum);
  });

  it("does not let a sparse same-track poll reset advancing progress", () => {
    const incoming = {
      ...canonicalPcPlayback,
      progress_ms: 0,
      timestamp: 105_000,
    };

    const reconciled = reconcilePolledPlaybackTiming(
      incoming,
      canonicalPcPlayback,
      105_000,
    );

    expect(reconciled.progress_ms).toBe(47_000);
    expect(reconciled.timestamp).toBe(105_000);
  });

  it("accepts real restarts, pauses, and track changes from polling", () => {
    const nearEnd = {
      ...canonicalPcPlayback,
      progress_ms: 98_000,
      timestamp: 100_000,
      item: { ...canonicalPcPlayback.item, duration_ms: 100_000 },
    };
    const restarted = {
      ...nearEnd,
      progress_ms: 0,
      timestamp: 102_000,
    };
    expect(reconcilePolledPlaybackTiming(restarted, nearEnd, 102_000)).toBe(
      restarted,
    );

    const paused = { ...restarted, is_playing: false };
    expect(reconcilePolledPlaybackTiming(paused, nearEnd, 102_000)).toBe(
      paused,
    );

    const changed = {
      ...restarted,
      item: { ...restarted.item, uri: "spotify:track:next" },
    };
    expect(reconcilePolledPlaybackTiming(changed, nearEnd, 102_000)).toBe(
      changed,
    );
  });

  it("does not refresh a stale local-file anchor from same-track iAP2 metadata", () => {
    const localPlayback = {
      is_playing: true,
      progress_ms: 13_000,
      timestamp: 100_000,
      playback_speed: 1,
      item: {
        uri: "spotify:local:Artist:Album:Track:180",
        name: "Track",
        duration_ms: 180_000,
        is_local: true,
      },
    };

    expect(
      reconcileSpotifyLocalMediaTiming(localPlayback, true, 107_000),
    ).toEqual({
      is_playing: true,
      progress_ms: 13_000,
      timestamp: 100_000,
    });
  });

  it("reanchors local-file timing at the live position when playback changes", () => {
    const playing = {
      is_playing: true,
      progress_ms: 13_000,
      timestamp: 100_000,
      playback_speed: 1,
      item: {
        uri: "spotify:local:Artist:Album:Track:180",
        name: "Track",
        duration_ms: 180_000,
        is_local: true,
      },
    };

    const paused = reconcileSpotifyLocalMediaTiming(playing, false, 107_000);
    expect(paused).toEqual({
      is_playing: false,
      progress_ms: 20_000,
      timestamp: 107_000,
    });

    expect(
      reconcileSpotifyLocalMediaTiming(
        { ...playing, ...paused },
        true,
        110_000,
      ),
    ).toEqual({
      is_playing: true,
      progress_ms: 20_000,
      timestamp: 110_000,
    });
  });

  it("binds pushed Spotify artwork to its active smartphone device", () => {
    const canonicalItem = { uri: "spotify:track:casual" };
    const localItem = { uri: "spotify:local:Artist:Album:Track:180" };

    expect(
      canUsePhonePushedArtwork(
        canonicalItem,
        { id: "pc", type: "COMPUTER" },
        "phone",
      ),
    ).toBe(false);
    expect(
      canUsePhonePushedArtwork(
        localItem,
        { id: "pc", type: "COMPUTER" },
        "phone",
      ),
    ).toBe(false);
    expect(
      canUsePhonePushedArtwork(
        canonicalItem,
        { id: "phone", type: "SMARTPHONE" },
        "phone",
      ),
    ).toBe(true);
    expect(
      canUsePhonePushedArtwork(
        canonicalItem,
        { id: "other-phone", type: "SMARTPHONE" },
        "phone",
      ),
    ).toBe(false);
    expect(
      canUsePhonePushedArtwork(
        canonicalItem,
        { id: "unknown-route", type: "UNKNOWN" },
        "unknown-route",
      ),
    ).toBe(true);
    expect(
      canUsePhonePushedArtwork(
        localItem,
        { id: "unknown-route", type: " UNKNOWN " },
        "unknown-route",
      ),
    ).toBe(true);
    expect(
      canUsePhonePushedArtwork(
        localItem,
        { id: "other-route", type: "UNKNOWN" },
        "unknown-route",
      ),
    ).toBe(false);
  });
});

describe("phone media timing normalization", () => {
  it("accepts native iAP2 duration and elapsed-time fields", () => {
    expect(
      normalizePhoneMediaTiming(
        { MediaItemDuration: 180_000 },
        {
          PlaybackElapsedTimeInMilliseconds: 42_500,
          PlaybackRate: 1.25,
        },
        123_456,
      ),
    ).toEqual({
      durationMs: 180_000,
      progressMs: 42_500,
      playbackRate: 1.25,
      timestamp: 123_456,
    });
  });

  it("preserves an exact zero Android position", () => {
    const timing = normalizePhoneMediaTiming(
      { MediaItemPlaybackDurationInMilliseconds: 60_000 },
      { PlaybackElapsedTimeInMilliseconds: 0, PlaybackRate: 1 },
      123_456,
    );

    expect(timing.progressMs).toBe(0);
    expect(timing.durationMs).toBe(60_000);
  });

  it("normalizes MFi playback speed hundredths", () => {
    expect(
      normalizePhoneMediaTiming(
        { MediaItemDuration: 60_000 },
        { PlaybackElapsedTime: 1_000, PlaybackSpeed: 150 },
        123_456,
      ).playbackRate,
    ).toBe(1.5);
  });

  it("does not manufacture progress for an unknown timeline", () => {
    const timing = normalizePhoneMediaTiming({}, {}, 123_456);

    expect(timing.durationMs).toBe(0);
    expect(timing.progressMs).toBeNull();
    expect(timing.playbackRate).toBe(1);
  });

  it("gives same-title media from different apps distinct progress identities", () => {
    const youtubeId = getPhoneMediaTrackId(
      "YouTube",
      "Episode",
      "Creator",
      "Episode",
    );
    const musicId = getPhoneMediaTrackId(
      "YouTube Music",
      "Episode",
      "Creator",
      "Episode",
    );

    expect(youtubeId).not.toBe(musicId);
  });
});

describe("phone media like-state normalization", () => {
  it("normalizes canonical like capability and state", () => {
    expect(
      normalizePhoneMediaLikeState({
        MediaItemLikeSupported: true,
        MediaItemLiked: true,
      }),
    ).toEqual({ liked: true, likeSupported: true });
  });

  it("accepts companion camel case and resets missing liked state", () => {
    expect(
      normalizePhoneMediaLikeState({ mediaItemLikeSupported: false }),
    ).toEqual({ liked: false, likeSupported: false });
  });
});

describe("player state startup recovery", () => {
  it("retries empty cold-start responses until playback is available", async () => {
    const responses = [{}, {}, { item: { name: "Ready" } }];
    const delays = [];

    const playback = await fetchPlaybackStateAfterAppReady(
      async () => responses.shift(),
      {
        signal: new AbortController().signal,
        wait: async (delayMs) => {
          delays.push(delayMs);
          return true;
        },
        retryDelays: [0, 500, 1000, 2000, 4000],
      },
    );

    expect(playback).toEqual({ item: { name: "Ready" } });
    expect(delays).toEqual([0, 500, 1000]);
  });

  it("stops retrying after the first populated response", async () => {
    let attempts = 0;

    const playback = await fetchPlaybackStateAfterAppReady(
      async () => {
        attempts += 1;
        return { item: { name: "Ready" } };
      },
      {
        signal: new AbortController().signal,
        wait: async () => true,
        retryDelays: [0, 500, 1000],
      },
    );

    expect(playback).toEqual({ item: { name: "Ready" } });
    expect(attempts).toBe(1);
  });

  it("does not fetch after startup recovery is cancelled", async () => {
    let attempts = 0;
    const controller = new AbortController();
    controller.abort();

    const playback = await fetchPlaybackStateAfterAppReady(
      async () => {
        attempts += 1;
        return { item: { name: "Too late" } };
      },
      {
        signal: controller.signal,
        wait: async () => true,
        retryDelays: [0],
      },
    );

    expect(playback).toBeNull();
    expect(attempts).toBe(0);
  });

  it("ignores a response when a newer dealer event wins", async () => {
    let dealerWon = false;

    const playback = await fetchPlaybackStateAfterAppReady(
      async () => {
        dealerWon = true;
        return { item: { name: "Stale" } };
      },
      {
        signal: new AbortController().signal,
        wait: async () => true,
        retryDelays: [0],
        shouldStop: () => dealerWon,
      },
    );

    expect(playback).toBeNull();
  });

  it("exhausts empty responses without inventing a playback state", async () => {
    let attempts = 0;

    const playback = await fetchPlaybackStateAfterAppReady(
      async () => {
        attempts += 1;
        return {};
      },
      {
        signal: new AbortController().signal,
        wait: async () => true,
        retryDelays: [0, 500, 1000],
      },
    );

    expect(playback).toBeNull();
    expect(attempts).toBe(3);
  });

  it("aborts a stalled request and continues to the next attempt", async () => {
    let attempts = 0;

    const playback = await fetchPlaybackStateAfterAppReady(
      async (signal) => {
        attempts += 1;
        if (attempts === 1) {
          return await new Promise((_, reject) => {
            signal.addEventListener(
              "abort",
              () => reject(new Error("Request cancelled")),
              { once: true },
            );
          });
        }
        return { item: { name: "Recovered" } };
      },
      {
        signal: new AbortController().signal,
        wait: async () => true,
        retryDelays: [0, 0],
        requestTimeoutMs: 1,
      },
    );

    expect(playback).toEqual({ item: { name: "Recovered" } });
    expect(attempts).toBe(2);
  });
});

describe("artwork for phone metadata that is accepted late", () => {
  const generation = (value) => ({ media_generation: value });

  it("returns artwork once when the same track is accepted", () => {
    const withheld = createWithheldPhoneArtwork();
    withheld.withhold(generation(24), "download");
    withheld.capture(generation(24), "cover");
    withheld.withhold(generation(24), "download");
    expect(withheld.release(generation(24), "download")).toBe("cover");
    expect(withheld.release(generation(24), "download")).toBeNull();
  });

  it("never pairs artwork with another track or generation", () => {
    const withheld = createWithheldPhoneArtwork();
    withheld.withhold(generation(24), "download");
    withheld.capture(generation(23), "previous cover");
    expect(withheld.release(generation(24), "download")).toBeNull();

    withheld.withhold(generation(24), "download");
    withheld.capture(generation(24), "cover");
    withheld.withhold(generation(25), "next");
    expect(withheld.release(generation(25), "next")).toBeNull();
  });

  it("matches untagged artwork by title and keeps it through sparse updates", () => {
    const withheld = createWithheldPhoneArtwork();
    withheld.withhold({}, "download");
    withheld.capture({}, "cover");
    withheld.withhold({}, null);
    expect(withheld.release({}, "download")).toBe("cover");

    withheld.withhold({}, "download");
    withheld.capture({}, "cover");
    expect(withheld.release({}, "next")).toBeNull();

    withheld.withhold({}, "download");
    withheld.clear();
    withheld.capture({}, "other app cover");
    expect(withheld.release({}, "download")).toBeNull();
  });

  it("recognizes a transitional item as pending", () => {
    expect(isPendingSpotifyItem({ uri: "spotify:pending:Next" })).toBe(true);
    expect(isPendingSpotifyItem({ is_spotify_pending: true })).toBe(true);
    expect(isPendingSpotifyItem({ uri: "spotify:track:next" })).toBe(false);
    expect(isPendingSpotifyItem(null)).toBe(false);
  });
});

describe("pushed artwork targeting", () => {
  it("never targets a canonical Spotify item", () => {
    const item = { uri: "spotify:track:old" };

    expect(isCanonicalSpotifyItem(item)).toBe(true);
    expect(getPushedArtworkTargetUri(item)).toBeNull();
  });

  it("targets a same-title canonical item for phone artwork", () => {
    const item = {
      uri: "spotify:track:current",
      name: "Current Track",
    };

    expect(getPushedArtworkTargetUri(item, " current track ")).toBe(item.uri);
    expect(isPendingSpotifyTrackChange(item, " current track ")).toBe(false);
  });

  it("parks transition artwork under the pending Spotify identity", () => {
    const item = { uri: "spotify:track:old", name: "Old Track" };

    expect(getPushedArtworkTargetUri(item, "Next Track")).toBe(
      "spotify:pending:Next Track",
    );
    expect(isPendingSpotifyTrackChange(item, "Next Track")).toBe(true);
    expect(isPendingSpotifyTrackChange(item, " old track ")).toBe(false);
  });

  it("parks cold-start artwork before a canonical item exists", () => {
    expect(getPushedArtworkTargetUri(undefined, "First Track")).toBe(
      "spotify:pending:First Track",
    );
  });

  it("allows pending, phone media, and local files to own pushed artwork", () => {
    const pending = {
      uri: "spotify:pending:Next Track",
      is_spotify_pending: true,
    };
    const phoneMedia = {
      uri: "local:media:Next Track",
      is_phone_media: true,
    };
    const localFile = {
      uri: "spotify:local:Artist:Album:Track",
      is_local: true,
    };

    expect(isCanonicalSpotifyItem(pending)).toBe(false);
    expect(getPushedArtworkTargetUri(pending)).toBe(pending.uri);
    expect(isCanonicalSpotifyItem(phoneMedia)).toBe(false);
    expect(getPushedArtworkTargetUri(phoneMedia)).toBe(phoneMedia.uri);
    expect(isCanonicalSpotifyItem(localFile)).toBe(false);
    expect(getPushedArtworkTargetUri(localFile)).toBe(localFile.uri);
  });

  it("targets same-title local artwork at the real local URI", () => {
    const localFile = {
      uri: "spotify:local:glaive:album:tiziana:201",
      name: "tiziana",
    };

    expect(isSpotifyLocalItem(localFile)).toBe(true);
    expect(isCanonicalSpotifyItem(localFile)).toBe(false);
    expect(isResolvedSpotifyItem(localFile)).toBe(true);
    expect(getPushedArtworkTargetUri(localFile, " Tiziana ")).toBe(
      localFile.uri,
    );
  });
});

describe("local file playback normalization", () => {
  it("turns raw JPEG metadata artwork into a browser-safe data URL", () => {
    const rawArtwork = "/9j/4AAQSkZJRgABAQEAYABgAAD/2Q==";

    expect(normalizeImageUrl(rawArtwork)).toBe(
      `data:image/jpeg;base64,${rawArtwork}`,
    );
  });

  const localImage = "spotify:localfileimage:%2Fvar%2Fmobile%2Ftrack.mp3";

  it("uses the not-playing asset instead of fetching a local image URI", () => {
    expect(normalizeImageUrl(localImage)).toBe("/images/not-playing.webp");
    expect(normalizeImageUrl(`https://${localImage}`)).toBe(
      "/images/not-playing.webp",
    );
  });

  it("derives an artist from the local URI when the response name is blank", () => {
    const item = reconcilePlaybackItem(
      {
        uri: "spotify:local:Tyler%2C+The+Creator:album:track:123",
        artists: [{ id: "", name: "", uri: "" }],
      },
      null,
    );

    expect(item.is_local).toBe(true);
    expect(item.artists[0].name).toBe("Tyler, The Creator");
  });

  it("preserves richer artists from the same track across sparse polls", () => {
    const previous = {
      uri: "spotify:local:glaive:album:tiziana:201",
      artists: [{ name: "glaive" }],
    };
    const item = reconcilePlaybackItem(
      {
        uri: previous.uri,
        artists: [{ id: "glaive", name: "", uri: "spotify:local:glaive" }],
      },
      previous,
    );

    expect(item.artists).toEqual(previous.artists);
  });

  it("preserves pending phone metadata when the local URI resolves", () => {
    const previous = {
      uri: "spotify:pending:tiziana",
      name: "tiziana",
      artists: [{ name: "glaive" }],
      is_spotify_pending: true,
    };
    const item = reconcilePlaybackItem(
      {
        uri: "spotify:local:glaive:album:tiziana:201",
        name: "tiziana",
        artists: [{ name: "" }],
      },
      previous,
    );

    expect(item.artists).toEqual(previous.artists);
  });

  it("does not leak artists across local track changes", () => {
    const item = reconcilePlaybackItem(
      {
        uri: "spotify:local:new+artist:album:new+track:456",
        artists: [{ name: "" }],
      },
      {
        uri: "spotify:local:old+artist:album:old+track:123",
        artists: [{ name: "Old Artist" }],
      },
    );

    expect(item.artists[0].name).toBe("new artist");
  });

  it("keeps a populated incoming artist list", () => {
    const artists = [{ id: "new", name: "New Artist" }];
    const item = reconcilePlaybackItem(
      { uri: "spotify:local:new:album:track:456", artists },
      {
        uri: "spotify:local:new:album:track:456",
        artists: [{ name: "Old Artist" }],
      },
    );

    expect(item.artists).toEqual(artists);
  });

  it("keeps a more complete same-track artist list", () => {
    const previous = {
      uri: "spotify:local:one+and+two:album:track:456",
      artists: [{ name: "Artist One" }, { name: "Artist Two" }],
    };
    const item = reconcilePlaybackItem(
      {
        uri: previous.uri,
        artists: [{ name: "Artist One" }, { name: "" }],
      },
      previous,
    );

    expect(item.artists).toEqual(previous.artists);
  });

  it("preserves pushed artwork for sparse same-URI local polls", () => {
    expect(
      shouldPreservePushedArtwork(
        {
          uri: "spotify:local:glaive:album:tiziana:201",
          name: "tiziana",
          album: { images: [{ url: "blob:phone-artwork" }] },
        },
        {
          uri: "spotify:local:glaive:album:tiziana:201",
          name: "",
        },
      ),
    ).toBe(true);
  });

  it("preserves pushed artwork for sparse same-URI Spotify polls", () => {
    expect(
      shouldPreservePushedArtwork(
        {
          uri: "spotify:track:current",
          album: { images: [{ url: "blob:phone-artwork" }] },
        },
        { uri: "spotify:track:current", name: "" },
      ),
    ).toBe(true);
  });

  it("does not preserve pushed artwork across local URI changes", () => {
    expect(
      shouldPreservePushedArtwork(
        { uri: "spotify:local:old:album:track:1", name: "track" },
        { uri: "spotify:local:new:album:track:2", name: "track" },
      ),
    ).toBe(false);
  });

  it("does not promote local artwork into a canonical track with the same transitional title", () => {
    expect(
      shouldPreserveDealerBlobArtwork(
        {
          uri: "spotify:local:artist:album:local-track:1",
          name: "Canonical Track",
          is_local: true,
          album: { images: [{ url: "blob:local-artwork" }] },
        },
        {
          uri: "spotify:track:canonical-track",
          name: "Canonical Track",
        },
      ),
    ).toBe(false);
  });

  it("keeps correlated artwork for the same resolved local URI", () => {
    const localUri = "spotify:local:artist:album:local-track:1";
    expect(
      shouldPreserveDealerBlobArtwork(
        {
          uri: localUri,
          name: "Local Track",
          is_local: true,
          album: { images: [{ url: "blob:local-artwork" }] },
        },
        { uri: localUri, name: "Local Track" },
      ),
    ).toBe(true);
  });

  it("attaches pushed artwork when the local item has no album metadata", () => {
    expect(
      attachPushedArtwork(
        { uri: "spotify:local:glaive:album:tiziana:201" },
        "blob:phone-artwork",
      ).album.images,
    ).toEqual([{ url: "blob:phone-artwork" }]);
  });

  it("uses scalar Dealer metadata when its artist array is blank", () => {
    expect(
      getDealerArtists({
        artists: [{ id: "glaive", name: "", uri: "spotify:local:glaive" }],
        artist_name: "glaive",
      }),
    ).toEqual([
      {
        id: undefined,
        uri: undefined,
        name: "glaive",
        type: "artist",
      },
    ]);
  });
});

describe("periodic artist reconciliation", () => {
  it("preserves named artists when a same-URI poll returns no names", () => {
    const previous = {
      uri: "spotify:track:current",
      artists: [
        { id: "one", name: "Artist One" },
        { id: "two", name: "Artist Two" },
      ],
    };
    const item = reconcilePlaybackItem(
      {
        uri: previous.uri,
        artists: [{ id: "one", name: "" }],
      },
      previous,
    );

    expect(item.artists).toEqual(previous.artists);
  });

  it("never carries canonical artists into a different URI", () => {
    const item = reconcilePlaybackItem(
      { uri: "spotify:track:new", artists: [] },
      {
        uri: "spotify:track:old",
        artists: [{ name: "Old Artist" }],
      },
    );

    expect(item.artists).toEqual([]);
  });
});

describe("pushed artwork generation correlation", () => {
  it("accepts matching tagged events", () => {
    const metadataGeneration = normalizeMediaGeneration({
      media_generation: 12,
    });
    const artworkGeneration = normalizeMediaGeneration({
      mediaGeneration: 12,
    });

    expect(
      mediaGenerationsCorrelate(metadataGeneration, artworkGeneration),
    ).toBe(true);
  });

  it("rejects stale and partially tagged artwork", () => {
    expect(mediaGenerationsCorrelate(12, 11)).toBe(false);
    expect(mediaGenerationsCorrelate(12, null)).toBe(false);
    expect(mediaGenerationsCorrelate(null, 12)).toBe(false);
  });

  it("keeps untagged legacy media events compatible", () => {
    expect(mediaGenerationsCorrelate(null, null)).toBe(true);
    expect(normalizeMediaGeneration({ media_generation: null })).toBeNull();
    expect(normalizeMediaGeneration({ mediaGeneration: -1 })).toBeNull();
  });

  it("rejects tagged artwork until its metadata arrives", () => {
    const correlator = createMediaGenerationCorrelator();

    expect(correlator.acceptsArtwork({ mediaGeneration: 21 })).toBe(false);
    correlator.recordMetadata({ mediaGeneration: 21 });
    expect(correlator.acceptsArtwork({ mediaGeneration: 21 })).toBe(true);
  });

  it("invalidates older artwork synchronously on the next metadata event", () => {
    const correlator = createMediaGenerationCorrelator();
    correlator.recordMetadata({ mediaGeneration: 21 });
    expect(correlator.acceptsArtwork({ mediaGeneration: 21 })).toBe(true);

    correlator.recordMetadata({ mediaGeneration: 22 });
    expect(correlator.current()).toBe(22);
    expect(correlator.acceptsArtwork({ mediaGeneration: 21 })).toBe(false);
    expect(correlator.acceptsArtwork({ mediaGeneration: 22 })).toBe(true);
  });

  it("switches back to legacy pairing only after untagged metadata", () => {
    const correlator = createMediaGenerationCorrelator();
    correlator.recordMetadata({ mediaGeneration: 21 });
    expect(correlator.acceptsArtwork({})).toBe(false);

    correlator.recordMetadata({});
    expect(correlator.current()).toBeNull();
    expect(correlator.acceptsArtwork({})).toBe(true);
    expect(correlator.acceptsArtwork({ mediaGeneration: 21 })).toBe(false);
  });

  it("suppresses artwork for rejected metadata until the next update", () => {
    const correlator = createMediaGenerationCorrelator();
    correlator.recordMetadata({ mediaGeneration: 21 });
    correlator.rejectCurrentArtwork();

    expect(correlator.acceptsArtwork({ mediaGeneration: 21 })).toBe(false);

    correlator.recordMetadata({ mediaGeneration: 22 });
    expect(correlator.acceptsArtwork({ mediaGeneration: 22 })).toBe(true);
  });

  it("suppresses the next legacy artwork after legacy metadata is rejected", () => {
    const correlator = createMediaGenerationCorrelator();
    correlator.recordMetadata({});
    correlator.rejectCurrentArtwork();

    expect(correlator.acceptsArtwork({})).toBe(false);
  });
});

describe("inactive phone media precedence", () => {
  const playingSpotify = {
    is_playing: true,
    item: { uri: "spotify:track:current" },
  };

  it("does not let dormant foreign sessions replace playing Spotify", () => {
    expect(
      shouldIgnoreInactiveForeignMedia(playingSpotify, "YouTube", "stopped"),
    ).toBe(true);
    expect(
      shouldIgnoreInactiveForeignMedia(playingSpotify, "YouTube", "paused"),
    ).toBe(true);
  });

  it("protects playing local files and rejects their ignored legacy artwork", () => {
    const playingLocalFile = {
      is_playing: true,
      item: { uri: "spotify:local:Artist:Album:Track:180" },
    };
    const correlator = createMediaGenerationCorrelator();

    expect(
      shouldIgnoreInactiveForeignMedia(playingLocalFile, "YouTube", "stopped"),
    ).toBe(true);

    correlator.rejectCurrentArtwork();
    expect(correlator.acceptsArtwork({})).toBe(false);

    correlator.recordMetadata({});
    expect(correlator.acceptsArtwork({})).toBe(true);
  });

  it("still accepts actively playing or loading foreign media", () => {
    expect(
      shouldIgnoreInactiveForeignMedia(playingSpotify, "YouTube", "playing"),
    ).toBe(false);
    expect(
      shouldIgnoreInactiveForeignMedia(playingSpotify, "YouTube", "loading"),
    ).toBe(false);
  });

  it("does not suppress legacy, Spotify, or existing phone-media state", () => {
    expect(
      shouldIgnoreInactiveForeignMedia(playingSpotify, null, "stopped"),
    ).toBe(false);
    expect(
      shouldIgnoreInactiveForeignMedia(playingSpotify, "Spotify", "paused"),
    ).toBe(false);
    expect(
      shouldIgnoreInactiveForeignMedia(playingSpotify, " spotify ", "paused"),
    ).toBe(false);
    expect(
      shouldIgnoreInactiveForeignMedia(
        {
          is_playing: true,
          item: {
            uri: "local:media:current",
            is_phone_media: true,
          },
        },
        "YouTube",
        "paused",
      ),
    ).toBe(false);
  });
});

describe("cleared phone media updates", () => {
  it("clears displayed phone media when the phone's media slot empties", () => {
    expect(
      shouldClearDisplayedMediaForEmptyUpdate(
        { uri: "local:media:Old Video", is_phone_media: true },
        true,
      ),
    ).toBe(true);
  });

  it("clears a pending Spotify placeholder when the phone's media slot empties", () => {
    expect(
      shouldClearDisplayedMediaForEmptyUpdate(
        { uri: "spotify:pending:Song", is_spotify_pending: true },
        true,
      ),
    ).toBe(true);
  });

  it("never clears canonical Spotify playback", () => {
    expect(
      shouldClearDisplayedMediaForEmptyUpdate(
        { uri: "spotify:track:current" },
        true,
      ),
    ).toBe(false);
  });

  it("ignores non-empty updates and missing items", () => {
    expect(
      shouldClearDisplayedMediaForEmptyUpdate(
        { uri: "local:media:Old Video", is_phone_media: true },
        false,
      ),
    ).toBe(false);
    expect(shouldClearDisplayedMediaForEmptyUpdate(null, true)).toBe(false);
  });
});

describe("phone-authoritative Spotify playback", () => {
  const timing = (progressMs, durationMs = 200_000, timestamp = 1_000) => ({
    durationMs,
    progressMs,
    playbackRate: 1,
    timestamp,
  });
  const spotifyState = (name, deviceType = "SMARTPHONE") => ({
    is_playing: false,
    progress_ms: 5_000,
    timestamp: 10,
    device: { id: "phone", type: deviceType },
    item: { id: name, uri: `spotify:track:${name}`, name, duration_ms: 0 },
  });
  const snapshotFor = (title, nowMs = 1_000) =>
    createPhoneSpotifySnapshot(
      null,
      title,
      timing(30_000, 200_000, nowMs),
      true,
      nowMs,
    );

  it("rejects a delayed Spotify state for a track the phone already left", () => {
    const history = rememberPhoneSpotifyTitle(
      rememberPhoneSpotifyTitle([], "first", "second"),
      "second",
      "third",
    );
    expect(history).toEqual(["first", "second"]);
    expect(
      classifySpotifyStateAgainstPhone(
        spotifyState("First"),
        snapshotFor("third"),
        history,
        600_000,
      ),
    ).toBe("reject");
  });

  it("keeps Android playback through repeated offline Spotify polls", () => {
    let snapshot = snapshotFor("download");
    const stale = { ...spotifyState("Last online track"), is_playing: true };
    const reportInterval = 5_600;
    for (const pollAt of [15_000, 30_000, 45_000, 60_000]) {
      while (snapshot.receivedAt + reportInterval < pollAt) {
        const receivedAt = snapshot.receivedAt + reportInterval;
        snapshot = createPhoneSpotifySnapshot(
          snapshot,
          "download",
          timing(snapshot.progressMs + reportInterval, 200_000, receivedAt),
          true,
          receivedAt,
        );
      }
      for (const device of [stale.device, { type: "UNKNOWN" }, null]) {
        expect(
          classifySpotifyStateAgainstPhone(
            { ...stale, device, timestamp: pollAt },
            snapshot,
            [],
            pollAt,
          ),
        ).toBe("defer");
      }
    }
    expect(
      classifySpotifyStateAgainstPhone(
        spotifyState("Download"),
        snapshot,
        [],
        61_000,
      ),
    ).toBe("accept");
  });

  it("does not let an incomplete Connect push clear active phone playback", () => {
    const snapshot = snapshotFor("download");
    for (const item of [null, { uri: "spotify:track:old", name: "" }]) {
      expect(
        classifySpotifyStateAgainstPhone({ item }, snapshot, [], 30_000),
      ).toBe("reject");
    }
  });

  it("keeps a paused phone track until Spotify reports newer playback", () => {
    const snapshot = createPhoneSpotifySnapshot(
      snapshotFor("download"),
      "download",
      timing(45_000, 200_000, 12_000),
      false,
      20_000,
    );
    const admit = (overrides, nowMs) =>
      classifySpotifyStateAgainstPhone(
        { ...spotifyState("Next"), ...overrides },
        snapshot,
        [],
        nowMs,
      );
    expect(admit({}, 600_000)).toBe("defer");
    expect(admit({ is_playing: true, timestamp: 15_000 }, 600_000)).toBe(
      "defer",
    );
    expect(admit({ item: null }, 600_000)).toBe("reject");
    expect(admit({ is_playing: true, timestamp: 25_000 }, 30_000)).toBe(
      "defer",
    );
    expect(admit({ is_playing: true, timestamp: 25_000 }, 36_000)).toBe(
      "accept",
    );
  });

  it.each(["COMPUTER", "SPEAKER", "TV", "AVR"])(
    "keeps a paused %s from reclaiming playback the phone took over",
    (type) => {
      const pausedRemote = spotifyState("Remote", type);
      const playing = snapshotFor("download");
      const pausedAt = (previous) =>
        createPhoneSpotifySnapshot(
          previous,
          "download",
          timing(40_000, 200_000, 20_000),
          false,
          20_000,
        );
      const paused = pausedAt(playing);
      const deviceType = (incoming, snapshot, nowMs) =>
        assignPausedDeviceStateToPhone(incoming, snapshot, nowMs).device.type;

      expect(deviceType(pausedRemote, playing, 90_000)).toBe("SMARTPHONE");
      expect(deviceType(pausedRemote, paused, 600_000)).toBe("SMARTPHONE");
      expect(
        classifySpotifyStateAgainstPhone(
          assignPausedDeviceStateToPhone(pausedRemote, paused, 600_000),
          paused,
          [],
          600_000,
        ),
      ).toBe("defer");

      const usedLater = { ...pausedRemote, timestamp: 30_000 };
      expect(deviceType(usedLater, paused, 600_000)).toBe(type);
      expect(deviceType(pausedRemote, playing, 172_000)).toBe(type);
      expect(deviceType(pausedRemote, pausedAt(null), 21_000)).toBe(type);
      expect(deviceType(pausedRemote, null, 21_000)).toBe(type);
      const active = { ...pausedRemote, is_playing: true };
      expect(deviceType(active, playing, 2_000)).toBe(type);
    },
  );

  it("protects a sparse iOS timeline from old Connect state until track end", () => {
    const snapshot = snapshotFor("download");
    const stale = spotifyState("Last online track");
    expect(classifySpotifyStateAgainstPhone(stale, snapshot, [], 90_000)).toBe(
      "defer",
    );
    expect(
      classifySpotifyStateAgainstPhone(
        { ...stale, is_playing: true },
        snapshot,
        [],
        90_000,
      ),
    ).toBe("defer");
    expect(classifySpotifyStateAgainstPhone(stale, snapshot, [], 172_000)).toBe(
      "accept",
    );
    expect(classifySpotifyStateAgainstPhone(stale, null, [], 90_000)).toBe(
      "accept",
    );
  });

  it("defers an unconfirmed track briefly, then trusts newer Spotify playback after silence", () => {
    const snapshot = snapshotFor("current", 1_000);
    const next = {
      ...spotifyState("Next"),
      is_playing: true,
      timestamp: 4_000,
    };
    expect(classifySpotifyStateAgainstPhone(next, snapshot, [], 5_000)).toBe(
      "defer",
    );
    expect(classifySpotifyStateAgainstPhone(next, snapshot, [], 20_000)).toBe(
      "accept",
    );
  });

  it("accepts matching titles and playback owned by another device", () => {
    const snapshot = snapshotFor("current");
    expect(
      classifySpotifyStateAgainstPhone(
        spotifyState(" Current "),
        snapshot,
        [],
        2_000,
      ),
    ).toBe("accept");
    expect(
      classifySpotifyStateAgainstPhone(
        spotifyState("Old", "COMPUTER"),
        snapshot,
        ["old"],
        2_000,
      ),
    ).toBe("accept");
    expect(
      classifySpotifyStateAgainstPhone(
        { ...spotifyState("Transfer", "SPEAKER"), is_playing: true },
        snapshot,
        [],
        2_000,
      ),
    ).toBe("accept");
  });

  it("applies the phone's elapsed time, status, and duration to Spotify state", () => {
    const snapshot = snapshotFor("song", 50_000);
    expect(
      applyPhoneTimingToSpotifyState(spotifyState("Song"), snapshot),
    ).toMatchObject({
      is_playing: true,
      progress_ms: 30_000,
      timestamp: 50_000,
      item: { duration_ms: 200_000 },
    });
    expect(
      applyPhoneTimingToSpotifyState(spotifyState("Other"), snapshot),
    ).toEqual(spotifyState("Other"));
  });

  it("projects past a repeated stale elapsed anchor instead of jumping back", () => {
    const first = createPhoneSpotifySnapshot(
      null,
      "song",
      timing(30_000),
      true,
      1_000,
    );
    const repeated = createPhoneSpotifySnapshot(
      first,
      "song",
      timing(30_000, 200_000, 21_000),
      false,
      21_000,
    );
    expect(repeated.progressMs).toBe(50_000);
    expect(repeated.timestamp).toBe(21_000);
    expect(projectPhoneSpotifyPosition(repeated, 99_000)).toBe(50_000);
  });

  it("accepts fresh elapsed anchors and keeps duration across sparse updates", () => {
    const first = createPhoneSpotifySnapshot(
      null,
      "song",
      timing(30_000),
      true,
      1_000,
    );
    const seeked = createPhoneSpotifySnapshot(
      first,
      "song",
      timing(10_000, 0, 5_000),
      true,
      5_000,
    );
    expect(seeked.progressMs).toBe(10_000);
    expect(seeked.durationMs).toBe(200_000);
    expect(projectPhoneSpotifyPosition(seeked, 500_000)).toBe(200_000);
  });

  it("ignores next-track timing that iOS sends under the old title", () => {
    const current = createPhoneSpotifySnapshot(
      null,
      "song",
      timing(100_000, 138_919),
      true,
      1_000,
    );
    const lagging = createPhoneSpotifySnapshot(
      current,
      "song",
      timing(636, 134_000, 3_000),
      true,
      3_000,
    );
    expect(lagging.durationMs).toBe(138_919);
    expect(lagging.progressMs).toBe(102_000);
  });

  it("keeps newer Spotify state while the phone briefly lags behind it", () => {
    const lagging = {
      displayTitleDiffers: true,
      phoneTitleChanged: false,
      spotifyAheadSince: 10_000,
    };
    expect(shouldAwaitPhoneCatchUp({ ...lagging, nowMs: 11_500 })).toBe(true);
    expect(shouldAwaitPhoneCatchUp({ ...lagging, nowMs: 16_000 })).toBe(false);
    expect(
      shouldAwaitPhoneCatchUp({
        ...lagging,
        phoneTitleChanged: true,
        nowMs: 11_500,
      }),
    ).toBe(false);
    expect(
      shouldAwaitPhoneCatchUp({
        ...lagging,
        spotifyAheadSince: null,
        nowMs: 11_500,
      }),
    ).toBe(false);
  });

  it("starts a new title from its own timeline", () => {
    const first = createPhoneSpotifySnapshot(
      null,
      "first",
      timing(30_000),
      true,
      1_000,
    );
    const next = createPhoneSpotifySnapshot(
      first,
      "second",
      timing(30_000, 180_000, 9_000),
      true,
      9_000,
    );
    expect(next.progressMs).toBe(30_000);
    expect(next.receivedAt).toBe(9_000);
  });
});

describe("companion clock offset", () => {
  it("maps Spotify server time onto a lagging Car Thing clock", () => {
    const samples = recordCompanionClockSample([], 1_007_240, 1_000_000, 50);
    const offset = estimateCompanionClockOffset(samples);
    expect(offset).toBe(7_240);
    expect(localizeSpotifyTimestamp(2_007_240, offset)).toBe(2_000_000);
  });

  it("prefers the least delayed recent sample", () => {
    let samples = recordCompanionClockSample([], 1_007_200, 1_000_000, 0);
    samples = recordCompanionClockSample(samples, 1_010_000, 1_005_000, 1_000);
    expect(estimateCompanionClockOffset(samples)).toBe(7_200);
  });

  it("forgets old samples so a clock resync takes effect", () => {
    let samples = recordCompanionClockSample([], 1_007_200, 1_000_000, 0);
    samples = recordCompanionClockSample(samples, 2_000_050, 2_000_000, 20_000);
    expect(estimateCompanionClockOffset(samples)).toBe(50);
  });

  it("leaves timing untouched without a phone timestamp", () => {
    expect(recordCompanionClockSample([], undefined, 1_000, 0)).toEqual([]);
    expect(estimateCompanionClockOffset([])).toBe(0);
    expect(localizeSpotifyTimestamp(undefined, 7_000)).toBeNull();
  });
});

describe("phone volume knob estimate", () => {
  it("steps along the 16-step phone volume grid", () => {
    expect(estimatePhoneVolumeStep(50, 1)).toBe(56.25);
    expect(estimatePhoneVolumeStep(56.25, -1)).toBe(50);
    expect(estimatePhoneVolumeStep(15, 1)).toBe(18.75);
  });

  it("clamps at both ends and waits for a known starting volume", () => {
    expect(estimatePhoneVolumeStep(0, -1)).toBe(0);
    expect(estimatePhoneVolumeStep(100, 1)).toBe(100);
    expect(estimatePhoneVolumeStep(null, 1)).toBeNull();
  });
});
