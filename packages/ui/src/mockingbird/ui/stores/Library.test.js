import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as bridge from "../../../hooks/useNocturned";
import { captureTimers } from "../../../../test/timers";
import { HardwareEvents, HardwareEvent } from "../helpers/HardwareEvents";
import reactToDial from "../eventhandlers/DialHandler";
import ViewStore from "./ViewStore";
import TracklistStore from "./TracklistStore";
import ShelfStore from "./ShelfStore";

let root, list, request;
beforeEach(() => {
  root = { onboardingStore: {}, overlayController: { isShowing: () => false } };
  root.tracklistStore = new TracklistStore(root);
  list = root.tracklistStore.tracklistUiState;
  request = spyOn(bridge, "sendNocturneWsRequest").mockResolvedValue({});
});

afterEach(() => request.mockRestore());

const settle = () => new Promise((resolve) => setImmediate(resolve));
const album = { uri: "spotify:album:a", title: "First" };
const playlist = { uri: "spotify:playlist:p", title: "Second" };
const tracks = ["a", "b", "a", "c"].map((id) => ({
  uri: `spotify:track:${id}`,
  name: id,
}));

test("turning the dial and dragging each postpone the tracklist idle timeout", () => {
  const previous = { window: globalThis.window, document: globalThis.document };
  const timers = captureTimers();
  globalThis.window = { setTimeout, clearTimeout };
  globalThis.document = new EventTarget();
  try {
    root.setupStore = { hasStatusMessage: false };
    root.viewStore = new ViewStore(root);
    const input = new HardwareEvents();
    reactToDial(input, root);
    list.tracksData = tracks;
    list.updateSelectedItem(list.tracksList[0]);
    root.viewStore.showTracklist();
    const initial = root.viewStore.timeoutId;
    input.dispatch(HardwareEvent.DIAL_RIGHT);
    const dial = root.viewStore.timeoutId;
    timers.fire(initial);
    expect(root.viewStore.isTracklist).toBe(true);
    list.handleDraggedToIndex(0);
    timers.fire(dial);
    expect(root.viewStore.isTracklist).toBe(true);
    timers.fire(root.viewStore.timeoutId);
    expect(root.viewStore.isNpv).toBe(true);
    input.stopListening();
  } finally {
    Object.assign(globalThis, previous);
    timers.restore();
  }
});

test("repeated More presses expose all fetched playlists and remove the final tile", () => {
  root.sessionStateStore = { isLoggedIn: true };
  root.spotifyData = {
    initialDataLoaded: true,
    userPlaylists: Array.from({ length: 50 }, (_, id) => ({ id: String(id) })),
  };
  const shelf = new ShelfStore(root, {}).shelfController.swiperUiState;
  for (const visible of [5, 14, 23, 32, 41, 50]) {
    const rows = shelf.allShelfItems.filter(
      (item) => item.category === "playlists",
    );
    expect(rows.filter((item) => item.type === "CONTEXT_ITEM")).toHaveLength(
      visible,
    );
    const more = rows.find((item) => item.type === "MORE_ITEM");
    expect(!!more).toBe(visible < 50);
    if (more) shelf.handleMoreButtonClicked(more.category);
  }
});

test("late artist album metadata cannot replace a newly opened album", async () => {
  let finish;
  request.mockImplementation(async (method) => {
    switch (method) {
      case "spotify.artist.top_tracks":
        return [{ ...tracks[0], album: { uri: "spotify:album:old" } }];
      case "spotify.album.get":
        return new Promise((resolve) => {
          finish = resolve;
        });
      case "spotify.album.tracks":
        return [tracks[1]];
      default:
        return {};
    }
  });
  list.initializeTracklist({ uri: "spotify:artist:old", title: "Old artist" });
  await settle();
  list.initializeTracklist(album);
  await settle();
  finish({ name: "Late album" });
  await settle();
  expect(list.contextUri).toBe(album.uri);
  expect(list.tracksList.map((item) => item.title)).toEqual(["b"]);
});

test("reopening a failed playlist retries without duplicating active or completed loads", async () => {
  let attempts = 0;
  request.mockImplementation(async (method) => {
    if (method !== "spotify.playlist.tracks") return {};
    if (++attempts === 1) throw new Error("offline");
    return tracks;
  });
  list.initializeTracklist(playlist);
  list.initializeTracklist(playlist);
  await settle();
  expect(list.tracksList).toHaveLength(0);
  list.initializeTracklist(playlist);
  await settle();
  list.initializeTracklist(playlist);
  expect(attempts).toBe(2);
  expect(list.tracksList).toHaveLength(4);
});

test("the dial moves past a second copy of a playlist track", async () => {
  request.mockResolvedValue(tracks);
  list.initializeTracklist(playlist);
  await settle();
  list.updateSelectedItem(list.rightItem);
  list.updateSelectedItem(list.rightItem);
  expect(list.selectedItemIndex).toBe(2);
  expect(list.rightItem.title).toBe("c");
});

test("selecting repeated playlist tracks distinguishes the first and third rows", async () => {
  const calls = [];
  list.playTrack = (...args) => calls.push(args);
  request.mockResolvedValue({ items: tracks, offset: 0, limit: 30, total: 4 });
  list.initializeTracklist(playlist);
  await settle();
  list.handleItemSelected(list.tracksList[0]);
  list.handleItemSelected(list.tracksList[2]);
  expect(
    calls.map(([uri, context, , , position]) => [uri, context, position]),
  ).toEqual([
    [tracks[0].uri, playlist.uri, 0],
    [tracks[0].uri, playlist.uri, 2],
  ]);
});

test("playlist repeats survive page boundaries in their original order", async () => {
  const timers = captureTimers();
  try {
    const rows = Array.from({ length: 75 }, (_, i) => ({
      track: { uri: `spotify:track:${i % 30}`, name: String(i % 30) },
    }));
    request.mockImplementation(async (method, { offset, limit }) =>
      method === "spotify.playlist.tracks"
        ? {
            items: rows.slice(offset, offset + limit),
            offset,
            limit,
            total: rows.length,
          }
        : {},
    );
    list.initializeTracklist(playlist);
    await settle();
    const first = list.tracksList[0];
    timers.fire(timers.ids(300)[0]);
    await settle();
    expect(list.tracksList.map((item) => item.uri)).toEqual(
      rows.map(({ track }) => track.uri),
    );
    expect(list.tracksList[0]).toBe(first);
    expect(list.tracksList[60].playlistPosition).toBe(60);
    expect(list.isLoadingMore).toBe(false);
  } finally {
    timers.restore();
  }
});

test("playlist playback counts playable copies while requests use raw page offsets", async () => {
  const timers = captureTimers();
  try {
    const unavailable = new Set([7, 65, 95, 121, 122, 168, 169]);
    const rows = Array.from({ length: 238 }, (_, i) => ({
      track: {
        uri: `spotify:track:${i}`,
        is_playable: !unavailable.has(i),
      },
    }));
    rows[183] = rows[71];
    rows[180] = rows[152];
    const offsets = [];
    request.mockImplementation(async (method, { offset, limit }) => {
      if (method !== "spotify.playlist.tracks") return {};
      offsets.push(offset);
      return {
        items: rows.slice(offset, offset + limit),
        offset,
        limit,
        total: rows.length,
      };
    });
    const plays = [];
    list.playTrack = (uri, context, _uris, _device, position) =>
      plays.push([uri, context, position]);
    list.initializeTracklist(playlist);
    await settle();
    for (let i = 0; i < 5; i++) {
      timers.fire(timers.ids(300)[0]);
      await settle();
    }
    expect(offsets).toEqual([0, 30, 80, 130, 180, 230]);
    expect(list.isLoadingMore).toBe(false);
    expect(list.tracksList.map((item) => item.uri)).toEqual(
      rows.map(({ track }) => track.uri),
    );
    for (const index of [71, 183, 152, 180, 237]) {
      list.handleItemSelected(list.tracksList[index]);
    }
    expect(plays).toEqual([
      [rows[71].track.uri, playlist.uri, 69],
      [rows[71].track.uri, playlist.uri, 176],
      [rows[152].track.uri, playlist.uri, 147],
      [rows[152].track.uri, playlist.uri, 173],
      [rows[237].track.uri, playlist.uri, 230],
    ]);
  } finally {
    timers.restore();
  }
});

test("unavailable rows use the URI while the next playable copy starts at zero", async () => {
  const unavailable = { ...tracks[1], is_playable: false };
  const plays = [];
  list.playTrack = (uri, _context, _uris, _device, position) =>
    plays.push([uri, position]);
  request.mockResolvedValue([
    unavailable,
    { track: tracks[0] },
    { track: unavailable },
    { uri: "spotify:episode:e" },
    tracks[2],
  ]);
  list.initializeTracklist(playlist);
  await settle();
  expect(list.tracksList.map((item) => item.playlistPosition)).toEqual([
    undefined,
    0,
    undefined,
    1,
    2,
  ]);
  list.handleItemSelected(list.tracksList[0]);
  list.handleItemSelected(list.tracksList[1]);
  expect(plays).toEqual([
    [unavailable.uri, undefined],
    [tracks[0].uri, 0],
  ]);
});

test("a late page cannot carry another playlist's unavailable count forward", async () => {
  const timers = captureTimers();
  try {
    let finish;
    request.mockImplementation(async (method, { contentId, offset }) => {
      if (method !== "spotify.playlist.tracks") return {};
      if (contentId === "p" && offset > 0) {
        return new Promise((resolve) => {
          finish = resolve;
        });
      }
      const first = { ...tracks[0], is_playable: contentId !== "p" };
      return { items: [first], offset, limit: 1, total: 2 };
    });
    list.initializeTracklist(playlist);
    await settle();
    timers.fire(timers.ids(300)[0]);
    await settle();
    list.initializeTracklist({ uri: "spotify:playlist:new", title: "New" });
    await settle();
    finish({ items: [tracks[1]], offset: 1, limit: 1, total: 2 });
    await settle();
    expect(list.isLoadingMore).toBe(true);
    timers.fire(timers.ids(300)[0]);
    await settle();
    expect(list.isLoadingMore).toBe(false);
    expect(list.tracksList.map((item) => item.playlistPosition)).toEqual([
      0, 1,
    ]);
  } finally {
    timers.restore();
  }
});

async function loadThreePlaylistPages(timers) {
  list.initializeTracklist(playlist);
  await settle();
  for (let i = 0; i < 2; i++) {
    timers.fire(timers.ids(300)[0]);
    await settle();
  }
}

for (const omitted of [[], [2], [31], [2, 31]]) {
  test(`playlist selections follow playable order with raw rows [${omitted}] omitted`, async () => {
    const timers = captureTimers();
    try {
      const repeats = [1, 3, 32, 82];
      const rows = Array.from({ length: 84 }, (_, i) => ({
        track: {
          uri: `spotify:track:${repeats.includes(i) ? "repeat" : i}`,
          name: `Row ${i}`,
          is_playable: i !== 5,
        },
      }));
      const offsets = [];
      request.mockImplementation(async (method, { offset, limit }) => {
        if (method !== "spotify.playlist.tracks") return {};
        offsets.push(offset);
        return {
          items: rows
            .slice(offset, offset + limit)
            .filter((_, i) => !omitted.includes(offset + i)),
          offset,
          limit,
          total: rows.length,
        };
      });
      const plays = [];
      list.playTrack = (uri, context, _uris, _device, position) =>
        plays.push([uri, context, position]);
      await loadThreePlaylistPages(timers);
      const cached = list.tracksList;
      list.initializeTracklist(playlist);
      expect(offsets).toEqual([0, 30, 80]);
      expect(list.tracksList).toBe(cached);
      expect(list.isLoadingMore).toBe(false);
      const visible = rows.filter((_, i) => !omitted.includes(i));
      const playable = visible.filter(({ track }) => track.is_playable);
      expect(list.tracksList.map((item) => item.title)).toEqual(
        visible.map(({ track }) => track.name),
      );
      for (const item of list.tracksList) list.handleItemSelected(item);
      expect(plays).toEqual(
        visible.map((row) => [
          row.track.uri,
          playlist.uri,
          row.track.is_playable ? playable.indexOf(row) : undefined,
        ]),
      );
    } finally {
      timers.restore();
    }
  });
}

for (const [reason, fields] of [
  ["no offset", { offset: undefined }],
  ["no total", { total: undefined }],
  ["a changed total", { total: 82 }],
]) {
  test(`a short page with ${reason} keeps later selections on the track URI`, async () => {
    const timers = captureTimers();
    try {
      const offsets = [];
      request.mockImplementation(async (method, { offset, limit }) => {
        if (method !== "spotify.playlist.tracks") return {};
        offsets.push(offset);
        const page = { total: 81, offset, limit };
        if (offset === 30) return { ...page, items: [tracks[1]], ...fields };
        const items = offset === 0 ? Array(limit).fill(tracks[0]) : [tracks[3]];
        return { ...page, items };
      });
      const plays = [];
      list.playTrack = (uri, _context, _uris, _device, position) =>
        plays.push([uri, position]);
      await loadThreePlaylistPages(timers);
      expect(offsets).toEqual([0, 30, 80]);
      for (const item of list.tracksList.slice(-3)) {
        list.handleItemSelected(item);
      }
      expect(plays).toEqual([
        [tracks[0].uri, 29],
        [tracks[1].uri, undefined],
        [tracks[3].uri, undefined],
      ]);
    } finally {
      timers.restore();
    }
  });
}

test("a compacted page skips both omitted and explicitly unavailable rows", async () => {
  const timers = captureTimers();
  try {
    const unavailable = { track: { ...tracks[1], is_playable: false } };
    request.mockImplementation(async (method, { offset, limit }) => {
      if (method !== "spotify.playlist.tracks") return {};
      const items =
        offset === 0
          ? Array.from({ length: limit }, () => unavailable)
          : offset === 30
            ? [unavailable, tracks[0]]
            : [tracks[0], tracks[2]];
      return { items, total: 82, offset, limit };
    });
    await loadThreePlaylistPages(timers);
    expect(
      list.tracksList.slice(-4).map((row) => row.playlistPosition),
    ).toEqual([undefined, 0, 1, 2]);
  } finally {
    timers.restore();
  }
});

test("compacted and empty pages advance by raw spans and explicit gaps retain positions", async () => {
  const timers = captureTimers();
  try {
    const offsets = [];
    request.mockImplementation(async (method, { offset, limit }) => {
      if (method !== "spotify.playlist.tracks") return {};
      offsets.push(offset);
      const items =
        offset === 0
          ? tracks
          : offset === 80
            ? [null, { track: null }, { track: tracks[0] }]
            : [];
      return { items, total: 83, offset, limit };
    });
    await loadThreePlaylistPages(timers);
    expect(offsets).toEqual([0, 30, 80]);
    expect(list.tracksList.map((item) => item.playlistPosition)).toEqual([
      0, 1, 2, 3, 6,
    ]);
    expect(list.isLoadingMore).toBe(false);
  } finally {
    timers.restore();
  }
});

test("an entirely unavailable first page leaves the next playable row selected", async () => {
  const timers = captureTimers();
  try {
    request.mockImplementation(async (method, { offset, limit }) =>
      method === "spotify.playlist.tracks"
        ? { items: offset === 0 ? [] : tracks, offset, limit, total: 34 }
        : {},
    );
    list.initializeTracklist(playlist);
    await settle();
    timers.fire(timers.ids(300)[0]);
    await settle();
    expect(list.selectedItemIndex).toBe(0);
    expect(list.selectedItem.playlistPosition).toBe(0);
    expect(list.rightItem.playlistPosition).toBe(1);
    expect(list.tracksList.map((item) => item.uri)).toEqual(
      tracks.map((item) => item.uri),
    );
  } finally {
    timers.restore();
  }
});

test("Liked Songs keeps album and artwork on the first and subsequent pages", async () => {
  const timers = captureTimers();
  try {
    request.mockImplementation(async (method, { offset, mockingbird }) => {
      if (method !== "spotify.me.tracks") throw new Error(method);
      const album = mockingbird
        ? { name: `Album ${offset}`, image_url: `/art/${offset}` }
        : undefined;
      return { items: [{ track: { ...tracks[offset], album } }], total: 2 };
    });
    list.initializeTracklist({
      uri: "spotify:collection:your-music",
      title: "Liked Songs",
    });
    await settle();
    timers.fire(timers.ids(300)[0]);
    await settle();
    expect(
      list.tracksList.map(({ image_id, metadata }) => [
        image_id,
        metadata.album,
      ]),
    ).toEqual([
      ["/art/0", "Album 0"],
      ["/art/1", "Album 1"],
    ]);
  } finally {
    timers.restore();
  }
});

for (const uri of [
  "spotify:playlist:p",
  "spotify:artist:a",
  "spotify:album:a",
  "spotify:show:s",
]) {
  test(`tracklist heart reads, removes and saves ${uri}`, async () => {
    const calls = [];
    root.spotifyControls = {
      checkIsTrackLiked: async (key) => {
        calls.push(["check", key]);
        return true;
      },
      unlikeTrack: async (key) => {
        calls.push(["remove", key]);
        return true;
      },
      likeTrack: async (key) => {
        calls.push(["save", key]);
        return true;
      },
    };
    list.initializeTracklist({ uri, title: "Library item" });
    await settle();
    expect(list.shouldShowHeart).toBe(true);
    expect(list.isLiked).toBe(true);
    await list.setIsSaved(false);
    expect(list.isLiked).toBe(false);
    await list.setIsSaved(true);
    expect(list.isLiked).toBe(true);
    expect(calls).toEqual([
      ["check", uri],
      ["remove", uri],
      ["save", uri],
    ]);
  });
}

test("a failed save and a stale library check cannot overwrite a new context's heart", async () => {
  let finish;
  root.spotifyControls = {
    checkIsTrackLiked: async (key) =>
      key === album.uri
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : false,
    likeTrack: async () => false,
  };
  list.initializeTracklist(album);
  list.initializeTracklist(playlist);
  await settle();
  expect(list.isLiked).toBe(false);
  await list.setIsSaved(true);
  finish(true);
  await settle();
  expect(list.isLiked).toBe(false);
});

test("superseded initial and background loads leave the current tracklist loading", async () => {
  const timers = captureTimers();
  try {
    const requests = [];
    request.mockImplementation(
      () => new Promise((resolve) => requests.push(resolve)),
    );
    list.initializeTracklist(album);
    list.initializeTracklist({ uri: "spotify:album:b", title: "B" });
    requests.shift()([tracks[0]]);
    await settle();
    expect(list.isLoading).toBe(true);
    requests.shift()({ items: [tracks[1]], total: 2 });
    await settle();
    expect(list.isLoadingMore).toBe(true);
    const oldPage = timers.ids(300)[0];
    list.initializeTracklist(album);
    requests.shift()({ items: [tracks[0]], total: 2 });
    await settle();
    timers.fire(oldPage);
    await settle();
    expect(list.isLoadingMore).toBe(true);
    timers.fire(timers.ids(300)[0]);
    await settle();
    requests.shift()([tracks[1]]);
    await settle();
    expect(list.isLoadingMore).toBe(false);
  } finally {
    timers.restore();
  }
});
