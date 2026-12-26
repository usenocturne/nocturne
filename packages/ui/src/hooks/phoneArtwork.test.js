import { beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { componentTest } from "../../test/component";
import * as daemon from "./useNocturned";
import * as spotify from "./useSpotifyWebSocket";
import { useSpotifyPlayerState } from "./useSpotifyPlayerState";

let player, listeners, poll;
let now = Date.now();
const { render, spy, fireTimers } = componentTest(() => {
  player = useSpotifyPlayerState();
});

beforeEach(async () => {
  spy(Date, "now").mockReturnValue((now += 6000));
  listeners = [];
  poll = {};
  spy(daemon, "addGlobalWsListener").mockImplementation((_, listener) => {
    listeners.push(listener.onMessage);
    return () => {
      listeners = listeners.filter((fn) => fn !== listener.onMessage);
    };
  });
  spy(daemon, "getSpotifySkippedState").mockReturnValue(false);
  spy(spotify, "useSpotifyWebSocket").mockReturnValue({
    appReady: true,
    isSpotifyReady: true,
    wsConnected: false,
    getPlayerState: async () => poll,
  });
  await render();
});

const send = (topic, data) =>
  act(async () => {
    for (const fn of listeners) fn({ type: "event", topic, data });
  });
const phone = (title, artist, app = "Music") =>
  send("media.now_playing.update", {
    media_item_attributes: { MediaItemTitle: title, MediaItemArtist: artist },
    playback_attributes: { PlaybackAppName: app, PlaybackStatus: "playing" },
  });
const artwork = () =>
  send("media.now_playing.artwork", {
    data: "YWJj",
    content_type: "image/png",
  });
const image = () => player.currentPlayback.item.album.images[0].url;
test("an empty poll releases the previous Spotify identity for the phone fallback", async () => {
  poll = {
    item: { id: "a", uri: "spotify:track:a", name: "Old", type: "track" },
    is_playing: true,
    device: { type: "SMARTPHONE" },
  };
  await act(() => player.refreshPlaybackState());
  expect(player.currentPlayback.item.name).toBe("Old");
  poll = {};
  await act(() => player.refreshPlaybackState());
  expect(player.currentPlayback).toBeNull();
  await phone("Fresh", "Artist", "Spotify");
  await fireTimers(10000);
  expect(player.currentPlayback?.item.name).toBe("Fresh");
});
test("paused Dealer playback leaves the phone cover usable", async () => {
  await phone("First", "Artist");
  await artwork();
  const url = image();
  expect(url.startsWith("blob:")).toBe(true);
  const revoke = spy(URL, "revokeObjectURL");
  await send("spotify.player.update", {
    payloads: [
      {
        cluster: {
          player_state: {
            is_paused: true,
            track: { uri: "spotify:track:p", metadata: { title: "Paused" } },
          },
        },
      },
    ],
  });
  expect(image()).toBe(url);
  expect(revoke).not.toHaveBeenCalledWith(url);
});
test("different artists with matching titles keep separate phone covers", async () => {
  await phone("Same", "First");
  await artwork();
  const url = image();
  expect(url.startsWith("blob:")).toBe(true);
  await phone("Same", "Second");
  expect(image()).not.toBe(url);
  await phone("Same", "First");
  expect(image()).toBe(url);
});
