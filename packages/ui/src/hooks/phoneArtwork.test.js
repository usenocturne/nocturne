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
const dealer = (paused = true) =>
  send("spotify.player.update", {
    payloads: [
      {
        cluster: {
          player_state: {
            is_paused: paused,
            track: { uri: "spotify:track:p", metadata: { title: "Desktop" } },
          },
        },
      },
    ],
  });
test("paused Dealer playback leaves the phone cover usable", async () => {
  await phone("First", "Artist");
  await artwork();
  const url = image();
  expect(url.startsWith("blob:")).toBe(true);
  const revoke = spy(URL, "revokeObjectURL");
  await dealer();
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

const privatePlayback = (status, position, media, app = "") =>
  send("media.now_playing.update", {
    media_item_attributes: media,
    playback_attributes: {
      PlaybackAppName: app,
      PlaybackStatus: status,
      PlaybackElapsedTimeInMilliseconds: position,
    },
  });

test("private iPhone playback takes the controls from paused desktop Spotify until stopped", async () => {
  poll = {
    item: { id: "a", uri: "spotify:track:a", name: "Old", type: "track" },
    is_playing: false,
    device: { type: "COMPUTER" },
  };
  await act(() => player.refreshPlaybackState());
  expect(player.currentPlayback.item.name).toBe("Old");
  await privatePlayback("playing", 0, {
    MediaItemPlaybackDurationInMilliseconds: 360045,
  });
  expect(player.currentPlayback).toMatchObject({
    is_playing: true,
    progress_ms: 0,
    item: { name: "Phone Audio", is_phone_media: true, duration_ms: 360045 },
  });
  expect(player.currentPlayback.device?.type).toBeUndefined();
  const uri = player.currentPlayback.item.uri;
  await dealer();
  await privatePlayback("paused", 5200);
  expect(player.currentPlayback).toMatchObject({
    is_playing: false,
    progress_ms: 5200,
    item: { uri, duration_ms: 360045 },
  });
  poll = {};
  await act(() => player.refreshPlaybackState(true));
  expect(player.currentPlayback).toMatchObject({
    is_playing: false,
    item: { uri, is_phone_media: true },
  });
  await privatePlayback("playing");
  expect(player.currentPlayback).toMatchObject({
    is_playing: true,
    item: { uri, is_phone_media: true },
  });
  await privatePlayback("stopped");
  expect(player.currentPlayback).toBeNull();
});

test("anonymous playback rejects unidentifiable artwork until track details arrive", async () => {
  await phone("Previous", "Artist");
  await artwork();
  expect(image().startsWith("blob:")).toBe(true);
  await privatePlayback("playing", 0);
  await artwork();
  expect(image()).toBe("/images/not-playing.webp");
  await privatePlayback("paused", 17000, {}, "Spotify");
  await artwork();
  expect(image()).toBe("/images/not-playing.webp");
  await dealer();
  await phone("Revealed", "Artist", "");
  expect(player.currentPlayback.item.name).toBe("Revealed");
  await artwork();
  expect(image().startsWith("blob:")).toBe(true);
});

test("dormant phone sessions and incomplete Spotify updates cannot claim the controls", async () => {
  await dealer();
  await privatePlayback("paused", 1200);
  await privatePlayback("loading", 0);
  await privatePlayback("playing", 0, {}, "Spotify");
  await privatePlayback("stopped");
  expect(player.currentPlayback.item.uri).toBe("spotify:track:p");
});

test("untitled playback keeps timing across pauses but not across apps or generations", async () => {
  await privatePlayback("playing", 1234, { MediaItemDuration: 45000 }, "Music");
  const firstUri = player.currentPlayback.item.uri;
  await privatePlayback("paused", 1400, {}, "Podcasts");
  expect(player.currentPlayback.is_playing).toBe(true);
  await privatePlayback("paused", 1500);
  expect(player.currentPlayback.item.uri).toBe(firstUri);
  expect(player.currentPlayback.item.duration_ms).toBe(45000);
  await privatePlayback("playing", 0, {}, "Podcasts");
  const secondUri = player.currentPlayback.item.uri;
  expect(secondUri).not.toBe(firstUri);
  expect(player.currentPlayback.item.duration_ms).toBe(0);
  await send("media.now_playing.update", {
    media_generation: 42,
    playback_attributes: {
      PlaybackAppName: "Podcasts",
      PlaybackStatus: "playing",
    },
  });
  expect(player.currentPlayback.item.uri).not.toBe(secondUri);
});

test("a paused Spotify handoff does not block a quick return to phone audio", async () => {
  await privatePlayback("playing", 0);
  await dealer(false);
  expect(player.currentPlayback.item.uri).toBe("spotify:track:p");
  await dealer();
  await privatePlayback("playing", 2270);
  expect(player.currentPlayback.item.is_phone_media).toBe(true);
  await privatePlayback("paused", 2430);
  expect(player.currentPlayback.is_playing).toBe(false);
  await phone("Revealed", "Artist", "");
  expect(player.currentPlayback.item.name).toBe("Revealed");
});

test("a playback-only start works when idle but cannot displace active Spotify", async () => {
  await privatePlayback("playing");
  expect(player.currentPlayback?.item.is_phone_media).toBe(true);
  await privatePlayback("stopped");
  await dealer(false);
  await privatePlayback("playing");
  expect(player.currentPlayback.item.uri).toBe("spotify:track:p");
});

test("a Spotify request already in flight cannot undo the phone takeover", async () => {
  const pending = Promise.withResolvers();
  poll = pending.promise;
  const request = player.refreshPlaybackState();
  await privatePlayback("playing", 0);
  pending.resolve({
    item: { id: "old", uri: "spotify:track:old", name: "Old", type: "track" },
    is_playing: true,
  });
  await act(() => request);
  expect(player.currentPlayback.item.is_phone_media).toBe(true);
});
