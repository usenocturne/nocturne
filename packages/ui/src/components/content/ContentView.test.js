import { beforeEach, expect, mock, test } from "bun:test";
import { act, createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { componentTest } from "../../../test/component";
import ContentView from "./ContentView";
import * as controls from "../../hooks/useSpotifyPlayerControls";
import * as spotify from "../../hooks/useSpotifyWebSocket";
import * as mapping from "../../hooks/useButtonMapping";
import * as navigation from "../../hooks/useNavigation";

const openDeviceSwitcher = mock();
const { render, spy, find, fireTimers } = componentTest(ContentView, (screen) =>
  createElement(
    MemoryRouter,
    null,
    createElement(
      controls.DeviceSwitcherContext.Provider,
      { value: { openDeviceSwitcher } },
      screen,
    ),
  ),
);
const items = ["a", "b"].map((id) => ({
  track: { id, uri: "spotify:track:" + id },
}));
const playlist = { contentId: "test", contentType: "playlist" };
let socket, nav;
const select = (index) =>
  act(async () => {
    nav.mock.calls.at(-1)[0].onItemSelect(index);
  });

beforeEach(() => {
  openDeviceSwitcher.mockClear();
  socket = {
    isSpotifyReady: true,
    getPlaylist: mock().mockResolvedValue({
      name: "My list",
      tracks: { total: 2 },
    }),
    getPlaylistTracks: mock().mockResolvedValue({
      items,
      offset: 0,
      total: 2,
      limit: 20,
    }),
    getPlayerState: mock().mockResolvedValue({}),
    playTrack: mock().mockResolvedValue(true),
    playTrackAtPosition: mock().mockResolvedValue(true),
    toggleShuffle: mock().mockResolvedValue(true),
  };
  nav = spy(navigation, "useNavigation");
  nav.mockReturnValue({});
  spy(mapping, "useButtonMapping").mockReturnValue({ setTrackUris: mock() });
  spy(spotify, "useSpotifyWebSocket").mockReturnValue(socket);
});

test("dial selection follows the live playing track without refetching rows", async () => {
  const go = mock();
  await render({
    ...playlist,
    currentlyPlayingTrackUri: "spotify:track:a",
    currentPlayback: { is_playing: true },
    onNavigateToNowPlaying: go,
  });
  await render({ currentlyPlayingTrackUri: "spotify:track:b" });
  await select(1);
  expect(go).toHaveBeenCalledTimes(1);
  expect(socket.playTrackAtPosition).not.toHaveBeenCalled();
  await select(0);
  expect(socket.playTrackAtPosition).toHaveBeenCalledWith(
    "spotify:playlist:test",
    0,
  );
});

test("a successful fetch on reconnect replaces a previous error", async () => {
  spy(console, "error").mockImplementation(() => {});
  socket.getPlaylist.mockRejectedValueOnce(new Error("disconnected"));
  await render(playlist);
  expect(find(({ type }) => type === "h3").props.children).toBe(
    "Error Loading Content",
  );
  socket.isSpotifyReady = false;
  await render();
  socket.isSpotifyReady = true;
  await render();
  expect(socket.getPlaylist).toHaveBeenCalledTimes(2);
  expect(find(({ type }) => type === "h4")?.props.children).toBe("My list");
});

for (const message of [
  "NO_ACTIVE_DEVICE",
  "No playback devices available",
  "No active Spotify Connect device",
  "No active device",
]) {
  test(
    "a playlist tap opens the switcher with the selected track for " + message,
    async () => {
      spy(console, "error").mockImplementation(() => {});
      socket.playTrackAtPosition.mockRejectedValueOnce(new Error(message));
      await render(playlist);
      const { rows, onSelect } = find(({ props }) => props.rows).props;
      await act(async () => {
        onSelect(rows[1].track, 1, rows[1].rowKey);
      });
      expect(openDeviceSwitcher).toHaveBeenCalledWith({
        trackUriToPlay: "spotify:track:b",
        contextUriToPlay: "spotify:playlist:test",
        playlistPosition: 1,
      });
    },
  );
}

for (const kind of ["playlist", "liked-songs"]) {
  test("restores shuffle after failed " + kind + " playback", async () => {
    spy(console, "error").mockImplementation(() => {});
    socket.getPlayerState.mockResolvedValue({ shuffle_state: true });
    socket.playTrackAtPosition.mockRejectedValueOnce(new Error("disconnected"));
    socket.getUserTracks = mock().mockResolvedValue({
      items,
      offset: 0,
      total: 2,
      limit: 20,
    });
    socket.playTrack.mockRejectedValueOnce(new Error("disconnected"));
    await render({ ...playlist, contentType: kind });
    await select(0);
    expect(socket.toggleShuffle.mock.calls).toEqual([[false], [true]]);
  });
}

for (const kind of ["playlist", "liked-songs"]) {
  test(
    kind +
      " pagination consumes raw positions even when the companion compacts a page",
    async () => {
      const page = mock()
        .mockResolvedValueOnce({ items, offset: 0, limit: 3, total: 7 })
        .mockResolvedValueOnce({
          items: [{ track: null }, ...items],
          offset: 3,
          limit: 3,
          total: 7,
        })
        .mockResolvedValueOnce({
          items: [items[0]],
          offset: 6,
          limit: 3,
          total: 7,
        });
      socket.getPlaylist.mockResolvedValue({ tracks: { total: 7 } });
      socket.getPlaylistTracks = page;
      socket.getUserTracks = page;
      await render({ ...playlist, contentType: kind });
      await fireTimers(100);
      await fireTimers(100);
      await fireTimers(100);
      expect(page.mock.calls.map((args) => args.at(-1).offset)).toEqual([
        0, 3, 6,
      ]);
      if (kind === "playlist") {
        await select(2);
        expect(socket.playTrackAtPosition).toHaveBeenCalledWith(
          "spotify:playlist:test",
          4,
        );
        await select(4);
        expect(socket.playTrackAtPosition).toHaveBeenCalledWith(
          "spotify:playlist:test",
          6,
        );
      }
    },
  );
}

test("playlist playback uses the raw position after a null track", async () => {
  socket.getPlaylistTracks.mockResolvedValue({
    items: [{ track: null }, ...items],
    total: 3,
    offset: 0,
    limit: 20,
  });
  await render(playlist);
  await select(0);
  expect(socket.playTrackAtPosition).toHaveBeenCalledWith(
    "spotify:playlist:test",
    1,
  );
});

test("playlist playback uses the selected URI when a dropped item hid its exact position", async () => {
  socket.getPlaylist.mockResolvedValue({ tracks: { total: 3 } });
  socket.getPlaylistTracks.mockResolvedValue({
    items,
    total: 3,
    offset: 0,
    limit: 20,
  });
  await render(playlist);
  await select(1);
  expect(socket.playTrack).toHaveBeenCalledWith(
    "spotify:track:b",
    "spotify:playlist:test",
  );
  expect(socket.playTrackAtPosition).not.toHaveBeenCalled();
});

test("a compacted playlist still opens the switcher without a device", async () => {
  spy(console, "error").mockImplementation(() => {});
  socket.getPlaylistTracks.mockResolvedValue({
    items,
    total: 3,
    offset: 0,
    limit: 20,
  });
  socket.playTrack.mockRejectedValueOnce(
    new Error("No active Spotify Connect device"),
  );
  await render(playlist);
  await select(1);
  expect(openDeviceSwitcher).toHaveBeenCalledWith({
    trackUriToPlay: "spotify:track:b",
    contextUriToPlay: "spotify:playlist:test",
  });
});

test("a fully filtered first page still reaches the next page", async () => {
  socket.getUserTracks = mock()
    .mockResolvedValueOnce({ items: [], offset: 0, limit: 20, total: 21 })
    .mockResolvedValueOnce({
      items: [items[0]],
      offset: 20,
      limit: 20,
      total: 21,
    });
  await render({ ...playlist, contentType: "liked-songs" });
  await fireTimers(100);
  expect(socket.getUserTracks.mock.calls.map(([p]) => p.offset)).toEqual([
    0, 20,
  ]);
  expect(find(({ props }) => props.rows)?.props.rows[0].track.uri).toBe(
    "spotify:track:a",
  );
});
