import { beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { componentTest } from "../../test/component";
import * as daemon from "./useNocturned";
import * as state from "./useSpotifyPlayerState";
import * as images from "./useImageLoader";
import * as socket from "./useSpotifyWebSocket";
import { useSpotifyData } from "./useSpotifyData";

let data, fail, offsets;
const { spy, render, fireTimers } = componentTest(
  ({ section = "nowPlaying" }) => {
    data = useSpotifyData(section, true);
  },
);
const page =
  (key) =>
  async ({ offset, limit }) => {
    if (fail) throw Error("offline");
    offsets[key].push(offset);
    return {
      items: Array.from({ length: limit }, (_, i) => ({
        id: String(offset + i),
        name: "page",
        tracks: { total: 1 },
      })),
      total: 30,
      next: offset + limit < 30 ? "more" : null,
    };
  };
const empty = async () => ({ items: [], total: 0 });

beforeEach(async () => {
  fail = false;
  offsets = { library: [], podcasts: [] };
  spy(daemon, "getAppReadyState").mockReturnValue({
    ready: true,
    generation: 1,
  });
  spy(daemon, "getSpotifySkippedState").mockReturnValue(true);
  spy(state, "useSpotifyPlayerState").mockReturnValue({});
  spy(images, "useImageLoader").mockReturnValue({});
  spy(socket, "useSpotifyWebSocket").mockReturnValue({
    appReady: true,
    appReadyGeneration: 1,
    isSpotifyReady: true,
    getUserPlaylists: page("library"),
    getUserShows: page("podcasts"),
    getUserTopArtists: empty,
    getUserTracks: empty,
    sendSpotifyCommand: async () => ({ sections: [] }),
  });
  await render();
  await act(async () => {
    await data.refreshData();
  });
});

for (const section of ["library", "podcasts"]) {
  test(section + " requests each next page once", async () => {
    await render({ section });
    await fireTimers(3000);
    await fireTimers(3000);
    expect(offsets[section]).toEqual([0, 5, 10]);
  });
  test(section + " cancels on leaving", async () => {
    await render({ section });
    await fireTimers(3000);
    await render({ section: "nowPlaying" });
    await fireTimers(3000);
    expect(offsets[section]).toEqual([0, 5]);
  });
}
test("a failed refresh clears all collection loading flags", async () => {
  fail = true;
  await act(async () => {
    expect(await data.refreshData()).toBe(false);
  });
  expect(data.isLoading.data).toBe(false);
});
