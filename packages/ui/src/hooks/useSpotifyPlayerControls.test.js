import { beforeEach, describe, expect, it, mock } from "bun:test";
import { act, createElement } from "react";
import { componentTest } from "../../test/component";
import * as spotify from "./useSpotifyWebSocket";
import * as playerState from "./useSpotifyPlayerState";
import {
  DeviceSwitcherContext,
  getPlaybackLikeTarget,
  shouldUsePhoneHidControls,
  useSpotifyPlayerControls,
} from "./useSpotifyPlayerControls";

describe("playlist playback", () => {
  let controls;
  const openDeviceSwitcher = mock();
  const { render, spy } = componentTest(
    () => {
      controls = useSpotifyPlayerControls();
      return null;
    },
    (screen) =>
      createElement(
        DeviceSwitcherContext.Provider,
        { value: { openDeviceSwitcher } },
        screen,
      ),
  );
  const uri = "spotify:track:a";
  const context = "spotify:playlist:p";

  it("sends known positions including zero and falls back to a URI for compacted rows", async () => {
    const playTrackAtPosition = mock().mockResolvedValue(true);
    const playTrack = mock().mockResolvedValue(true);
    spy(spotify, "useSpotifyWebSocket").mockReturnValue({
      isSpotifyReady: true,
      playTrackAtPosition,
      playTrack,
    });
    await render();
    await controls.playTrack(uri, context, null, null, 0);
    await controls.playTrack(uri, context, null, "output", 2);
    await controls.playTrack(uri, context);
    expect(playTrackAtPosition.mock.calls).toEqual([
      [context, 0, null],
      [context, 2, "output"],
    ]);
    expect(playTrack.mock.calls).toEqual([[uri, context, null, null]]);
  });

  it("keeps the requested occurrence when an output must be selected", async () => {
    const unavailable = mock().mockRejectedValue(new Error("NO_ACTIVE_DEVICE"));
    spy(spotify, "useSpotifyWebSocket").mockReturnValue({
      isSpotifyReady: true,
      playTrack: unavailable,
      playTrackAtPosition: unavailable,
    });
    spy(console, "error").mockImplementation(() => {});
    await render();
    expect(await controls.playTrack(uri, context, null, null, 60)).toBe(false);
    expect(openDeviceSwitcher).toHaveBeenCalledWith({
      trackUriToPlay: uri,
      contextUriToPlay: context,
      urisToPlay: null,
      playlistPosition: 60,
    });
  });
});

describe("Connect dial steps", () => {
  let controls;
  const { render, spy, fireTimers } = componentTest(() => {
    controls = useSpotifyPlayerControls({ device: { id: "desktop" } });
    return null;
  });
  beforeEach(() => {
    spy(playerState, "getActiveDeviceType").mockReturnValue("COMPUTER");
  });

  it("accepts a new mute during the echo guard without replaying old zeroes", async () => {
    const setVolume = mock().mockResolvedValue({});
    spy(spotify, "useSpotifyWebSocket").mockReturnValue({
      isSpotifyReady: true,
      setVolume,
    });
    const clock = spy(Date, "now").mockReturnValue(100000);
    await render();
    await act(() => controls.updateVolumeFromDevice(75));
    await act(async () => controls.adjustVolumeByDelta(5));
    expect(setVolume).toHaveBeenLastCalledWith(80);
    clock.mockReturnValue(100200);
    await fireTimers(100);
    await act(() => controls.updateVolumeFromDevice(0));
    expect(controls.volume).toBe(0);
    await act(async () => controls.adjustVolumeByDelta(5));
    expect(setVolume).toHaveBeenLastCalledWith(5);
    clock.mockReturnValue(100400);
    await fireTimers(100);
    await act(() => controls.updateVolumeFromDevice(0));
    await act(async () => controls.adjustVolumeByDelta(5));
    expect(setVolume).toHaveBeenLastCalledWith(10);
  });

  it("cancels a throttled high volume when the output is muted", async () => {
    const clock = spy(Date, "now").mockReturnValue(100000);
    const setVolume = mock().mockImplementationOnce(async () => {
      clock.mockReturnValue(100080);
    });
    spy(spotify, "useSpotifyWebSocket").mockReturnValue({
      isSpotifyReady: true,
      setVolume,
    });
    await render();
    await act(() => controls.updateVolumeFromDevice(75));
    await act(async () => controls.adjustVolumeByDelta(5));
    await act(async () => controls.adjustVolumeByDelta(5));
    clock.mockReturnValue(100100);
    await fireTimers(20);
    expect(setVolume).toHaveBeenCalledTimes(1);
    await act(() => controls.updateVolumeFromDevice(0));
    clock.mockReturnValue(100180);
    await fireTimers(80);
    expect(setVolume).toHaveBeenCalledTimes(1);
    expect(controls.volume).toBe(0);
  });
});

describe("offline Spotify phone controls", () => {
  const phonePlayback = {
    device: { type: " smartphone " },
  };

  it("uses HID controls when the active Spotify device is an offline phone", () => {
    expect(shouldUsePhoneHidControls(phonePlayback, "disconnected")).toBe(true);
  });

  it("waits for an explicit disconnected state", () => {
    expect(shouldUsePhoneHidControls(phonePlayback, "unknown")).toBe(false);
    expect(shouldUsePhoneHidControls(phonePlayback, "connected")).toBe(false);
  });

  it("accepts a cached smartphone device for sparse playback state", () => {
    expect(
      shouldUsePhoneHidControls({ device: null }, "disconnected", "SMARTPHONE"),
    ).toBe(true);
  });

  it("does not route non-phone Spotify devices through HID", () => {
    expect(
      shouldUsePhoneHidControls(
        { device: { type: "COMPUTER" } },
        "disconnected",
      ),
    ).toBe(false);
    expect(
      shouldUsePhoneHidControls(
        { device: { type: "COMPUTER" } },
        "disconnected",
        "SMARTPHONE",
      ),
    ).toBe(false);
  });
});

describe("playback like targets", () => {
  it("uses the complete Spotify local URI", () => {
    const uri = "spotify:local:Artist:Album:Song:200";
    expect(
      getPlaybackLikeTarget({
        item: { id: "Artist", uri },
      }),
    ).toEqual({ source: "spotify_local", reference: uri, liked: false });
  });

  it("routes phone media independently of Spotify IDs", () => {
    expect(
      getPlaybackLikeTarget({
        item: {
          id: "local-media-youtube-track",
          is_phone_media: true,
          is_liked: true,
        },
      }),
    ).toEqual({
      source: "phone_media",
      reference: "local-media-youtube-track",
      liked: true,
    });
  });

  it("preserves canonical Spotify track IDs", () => {
    expect(getPlaybackLikeTarget({ item: { id: "abc123" } })).toEqual({
      source: "spotify",
      reference: "abc123",
      liked: false,
    });
  });
});
