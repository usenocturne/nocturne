import { beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { componentTest } from "../test/component";
import App from "./App";
import * as daemon from "./hooks/useNocturned";
import * as spotify from "./hooks/useSpotifyData";
import * as playerState from "./hooks/useSpotifyPlayerState";
import * as socket from "./hooks/useSpotifyWebSocket";
import * as images from "./hooks/useImageLoader";
import * as settings from "./contexts/SettingsContext";
import * as subscription from "./hooks/useSubscription";
import * as phone from "./hooks/usePhoneCalls";
import * as gradient from "./hooks/useGradientState";
import * as progress from "./hooks/usePlaybackProgress";

const { spy, render, fireTimers, find } = componentTest(
  App().props.children.type,
);
let connection, playback, preferences, data, request;
const section = () => data.mock.calls.at(-1)[0];

beforeEach(() => {
  localStorage.setItem("lastConnectedBluetoothDevice", "phone");
  localStorage.setItem("hasSeenTutorial", "true");
  preferences = {
    idleLockEnabled: true,
    idleDisplaySleepEnabled: true,
    startWithNowPlaying: false,
  };
  spy(settings, "useSettings").mockReturnValue({ settings: preferences });
  spy(subscription, "useSubscription").mockReturnValue({});
  spy(phone, "usePhoneCalls").mockReturnValue({});
  spy(gradient, "useGradientState").mockReturnValue([{}, mock()]);
  spy(progress, "usePlaybackProgress").mockReturnValue({});
  connection = {
    wsConnected: true,
    addMessageListener: mock(),
    removeMessageListener: mock(),
  };
  spy(daemon, "useNocturned").mockReturnValue(connection);
  spy(daemon, "useBluetooth").mockReturnValue({
    devices: [{ connected: true }],
  });
  spy(daemon, "useNocturneInfo").mockReturnValue({});
  spy(daemon, "useSystemUpdate").mockReturnValue({});
  spy(daemon, "subscribeAppReadyState").mockImplementation((listener) =>
    listener({ ready: true, platform: "ios" }),
  );
  spy(daemon, "subscribeSpotifySkippedState").mockReturnValue(undefined);
  request = spy(daemon, "sendNocturneWsRequest").mockResolvedValue({
    authenticated: true,
  });
  playback = {
    currentPlayback: null,
    recentAlbums: [],
    userPlaylists: [],
    refreshPlaybackState: mock(),
  };
  data = spy(spotify, "useSpotifyData").mockReturnValue(playback);
});

const lockKey = (type) =>
  act(async () => {
    window.dispatchEvent(
      new KeyboardEvent(type, { key: "m", cancelable: true }),
    );
  });

test("releasing a wake press inside the input block does not swallow the next lock press", async () => {
  let now = 1000;
  spy(Date, "now").mockImplementation(() => now);
  await render();
  await fireTimers(20 * 60 * 1000);
  await lockKey("keydown");
  await lockKey("keyup");
  expect(request.mock.calls.map(([name]) => name)).toContain(
    "device.display.wake",
  );
  now += 1000;
  await lockKey("keydown");
  await lockKey("keyup");
  await fireTimers(600);
  expect(section()).toBe("lock");
  expect(find(({ props }) => props.onShutdown && props.show)).toBeUndefined();
});

test("a remembered phone respects the startup preference", async () => {
  localStorage.setItem("startWithNowPlaying", "false");
  await render();
  expect(section()).toBe("recents");
});

test("Mockingbird retries the chosen playlist occurrence on the selected output", async () => {
  preferences.mockingbirdUiEnabled = true;
  data.mockRestore();
  const playTrackAtPosition = mock()
    .mockRejectedValueOnce(new Error("No active Spotify Connect device"))
    .mockResolvedValue(true);
  spy(playerState, "useSpotifyPlayerState").mockReturnValue(playback);
  spy(images, "useImageLoader").mockReturnValue({});
  spy(socket, "useSpotifyWebSocket").mockReturnValue({
    isSpotifyReady: true,
    playTrackAtPosition,
  });
  spy(console, "error").mockImplementation(() => {});
  await render();
  const shell = find(({ props }) => props.mockingbirdProps);
  const { playTrack } = shell.props.mockingbirdProps.playerControls;
  await act(async () => {
    await playTrack("spotify:track:a", "spotify:playlist:p", null, null, 30);
  });
  const picker = find(({ props }) => props.isOpen && "initialDevices" in props);
  expect(picker).toBeDefined();
  await act(async () => picker.props.onClose("desktop"));
  expect(playTrackAtPosition.mock.calls).toEqual([
    ["spotify:playlist:p", 30, null],
    ["spotify:playlist:p", 30, "desktop"],
  ]);
});

test("a reconnect preserves the lock screen even when Now Playing is the startup screen", async () => {
  preferences.startWithNowPlaying = true;
  localStorage.setItem("startWithNowPlaying", "true");
  await render();
  expect(section()).toBe("nowPlaying");
  await lockKey("keydown");
  await lockKey("keyup");
  expect(section()).toBe("lock");
  connection.wsConnected = false;
  await render();
  connection.wsConnected = true;
  await render();
  expect(section()).toBe("lock");
});

test("a progress update during playback leaves the idle lock in place", async () => {
  playback.currentPlayback = { is_playing: true };
  await render();
  await fireTimers(5 * 60 * 1000);
  expect(section()).toBe("lock");
  playback.currentPlayback = { is_playing: true, progress_ms: 5000 };
  await render();
  expect(section()).toBe("lock");
  playback.currentPlayback = { is_playing: false };
  await render();
  expect(section()).toBe("lock");
  playback.currentPlayback = { is_playing: true };
  await render();
  expect(section()).toBe("recents");
});
