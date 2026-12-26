import { beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { componentTest } from "../../test/component";
import * as playback from "./usePlaybackProgress";
import * as socket from "./useSpotifyWebSocket";
import { useLyrics } from "./useLyrics";

let ready, player, calls, progress;
const lines = [
  { startTimeMs: "600", words: "one" },
  { startTimeMs: "900", words: "two" },
];
const request = async (_, params) => {
  calls.push(params.contentId);
  return { lyrics: { lines } };
};
const { spy, render } = componentTest(({ id = "first" }) => {
  player = useLyrics({
    item: {
      id,
      uri: "spotify:track:" + id,
      type: "track",
      name: id,
      artists: [{ name: "artist" }],
    },
  });
});
const toggle = () =>
  act(async () => {
    player.toggleLyrics();
  });

beforeEach(async () => {
  ready = true;
  calls = [];
  progress = undefined;
  spy(playback, "useProgressValue").mockImplementation(() => ({
    progressMs: progress,
  }));
  spy(socket, "useSpotifyWebSocket").mockImplementation(() => ({
    isSpotifyReady: ready,
    appReady: ready,
    wsConnected: ready,
    sendSpotifyCommand: request,
  }));
  await render();
});

test("reopening after a manual scroll follows playback again", async () => {
  const el = Object.assign(new EventTarget(), { scrollTo: mock() });
  player.lyricsContainerRef.current = el;
  await toggle();
  await act(async () => {
    el.dispatchEvent(new Event("touchstart"));
    el.dispatchEvent(new Event("scroll"));
  });
  await toggle();
  await toggle();
  el.scrollTo.mockClear();
  progress = 100;
  await render();
  expect(el.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
});
for (const change of [false, true])
  test(
    change
      ? "a new offline track loads on reconnect"
      : "lyrics opened offline load when ready",
    async () => {
      ready = change;
      await render();
      await toggle();
      ready = false;
      await render({ id: change ? "next" : "first" });
      ready = true;
      await render();
      expect(calls).toEqual(change ? ["first", "next"] : ["first"]);
      expect(player.hasLyrics).toBe(true);
    },
  );
