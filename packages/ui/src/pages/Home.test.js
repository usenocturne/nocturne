import { expect, test } from "bun:test";
import { componentTest } from "../../test/component";
import * as controls from "../hooks/useSpotifyPlayerControls";
import Home from "./Home";

const { render, find, spy } = componentTest(Home);

test("only the live collection context marks Liked Songs as playing", async () => {
  spy(controls, "useSpotifyPlayerControls").mockReturnValue({});
  window.localStorage = localStorage;
  localStorage.setItem("playingLikedSongs", "true");
  const isLikedSongs = () =>
    find(({ props }) => props.playingStateMap).props.playingStateMap.likedSongs;
  await render({
    activeSection: "library",
    currentPlayback: { context: { uri: "spotify:user:me:collection" } },
  });
  expect(isLikedSongs()).toBe(true);
  await render({
    currentPlayback: { context: null, item: { is_phone_media: true } },
  });
  expect(isLikedSongs()).toBe(false);
  await render({
    currentPlayback: { context: { uri: "spotify:playlist:collection" } },
  });
  expect(isLikedSongs()).toBe(false);
});
