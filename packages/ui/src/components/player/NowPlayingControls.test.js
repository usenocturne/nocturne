import { beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { componentTest } from "../../../test/component";
import NowPlaying from "./NowPlaying";
import { HeartIcon, HeartIconFilled } from "../common/icons";
import * as settings from "../../contexts/SettingsContext";
import * as spotify from "../../hooks/useSpotifyWebSocket";
import * as state from "../../hooks/useSpotifyPlayerState";
import * as lyrics from "../../hooks/useLyrics";
import * as gestures from "../../hooks/useGestureControls";
import * as mapping from "../../hooks/useButtonMapping";
import * as nav from "../../hooks/useNavigation";

const { render, spy, find, fireTimers } = componentTest(NowPlaying.type);
const player = {
  currentPlayback: {
    item: { id: "track", type: "track", name: "Track" },
    shuffle_state: false,
    repeat_state: "off",
  },
  playbackProgress: {},
};
let socket;
beforeEach(() => {
  socket = {
    isSpotifyReady: true,
    checkIsTrackSaved: mock().mockResolvedValue([true]),
    removeTrack: mock().mockResolvedValue({}),
    toggleShuffle: mock().mockResolvedValue({}),
    setRepeatMode: mock().mockResolvedValue({}),
  };
  spy(spotify, "useSpotifyWebSocket").mockReturnValue(socket);
  spy(settings, "useSettings").mockReturnValue({ settings: {} });
  spy(lyrics, "useLyrics").mockReturnValue({});
  spy(gestures, "useGestureControls").mockReturnValue({});
  spy(mapping, "useButtonMapping").mockReturnValue({});
  spy(nav, "useNavigation").mockReturnValue({});
});

const menuAction = (label) =>
  find(
    ({ props }) =>
      props.onClick && props.children?.[0]?.props?.children === label,
  );
const heart = () =>
  find(
    ({ props }) =>
      props.onClick &&
      [HeartIcon, HeartIconFilled].includes(props.children?.type),
  );

for (const [method, label, next] of [
  ["toggleShuffle", "Enable Shuffle", "Disable Shuffle"],
  ["setRepeatMode", "Enable Repeat", "Enable Repeat One"],
]) {
  test(
    method + " leaves the menu unchanged on failure and updates it on success",
    async () => {
      spy(console, "error").mockImplementation(() => {});
      socket[method].mockRejectedValueOnce(new Error("offline"));
      await render(player);
      await act(async () => menuAction(label).props.onClick());
      expect(socket[method]).toHaveBeenCalledTimes(1);
      expect(menuAction(label)).toBeDefined();
      await act(async () => menuAction(label).props.onClick());
      expect(menuAction(next)).toBeDefined();
    },
  );
}

test("a pending heart check interrupted by disconnect is retried and leaves the heart tappable", async () => {
  const pending = Promise.withResolvers();
  socket.checkIsTrackSaved.mockReturnValueOnce(pending.promise);
  await render(player);
  socket.isSpotifyReady = false;
  await render();
  socket.isSpotifyReady = true;
  await render();
  await act(async () => {
    pending.resolve([false]);
  });
  expect(socket.checkIsTrackSaved).toHaveBeenCalledTimes(2);
  expect(heart().props.children.type).toBe(HeartIconFilled);
  await act(async () => heart().props.onClick());
  expect(socket.removeTrack).toHaveBeenCalledWith("track");
});

test("a track first shown while offline gets its saved state on readiness", async () => {
  socket.isSpotifyReady = false;
  await render(player);
  socket.isSpotifyReady = true;
  await render();
  expect(heart().props.children.type).toBe(HeartIconFilled);
});

for (const duringFade of [false, true]) {
  test(
    "a device change lets the volume overlay finish hiding " +
      (duringFade ? "during fade" : "while visible"),
    async () => {
      let sync;
      spy(state, "subscribeToPhoneVolume").mockImplementation((listener) => {
        sync = listener;
        return () => {
          sync = null;
        };
      });
      const overlay = () =>
        find(({ props }) => props.displayVolume !== undefined).props;
      await render({
        ...player,
        currentPlayback: {
          ...player.currentPlayback,
          device: { type: "SMARTPHONE" },
        },
      });
      await act(async () => {
        sync(30);
        sync(40);
      });
      expect(overlay().visible).toBe(true);
      if (duringFade) await fireTimers(1500);
      await render(player);
      if (!duringFade) await fireTimers(1500);
      await fireTimers(300);
      expect(overlay().visible).toBe(false);
    },
  );
}
