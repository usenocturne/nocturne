import { expect, mock, test } from "bun:test";
import { act } from "react";
import { componentTest } from "../../../test/component";
import * as images from "../../hooks/useImageLoader";
import SpotifyImage from "./SpotifyImage";

const { spy, render, fireTimers, find } = componentTest(SpotifyImage);

for (const transition of ["grace timeout", "phone update window ends"]) {
  test("a pending full cover survives when " + transition, async () => {
    const pending = Promise.withResolvers();
    const cancel = mock();
    const loadImage = mock(() => Object.assign(pending.promise, { cancel }));
    spy(images, "useImageLoader").mockReturnValue({
      loadImage,
      isSpotifyReady: true,
      addUrlListener: mock(),
      hasImageFailed: () => false,
    });
    if (transition === "grace timeout")
      await render({ images: "/images/old.webp" });
    await render({
      images: "https://i.scdn.co/image/next",
      skipFetchWhenNowPlaying: true,
      isReceivingNowPlayingUpdates: transition !== "grace timeout",
    });
    expect(loadImage).toHaveBeenCalledTimes(1);
    if (transition === "grace timeout") await fireTimers(4000);
    else await render({ isReceivingNowPlayingUpdates: false });
    expect(find(({ type }) => type === "img").props.src).toBe(
      "/images/not-playing.webp",
    );
    expect(cancel).not.toHaveBeenCalled();
    expect(loadImage).toHaveBeenCalledTimes(1);
    await act(async () => {
      pending.resolve({ data: "data:image/png;base64,complete" });
    });
    expect(find(({ type }) => type === "img").props.src).toBe(
      "data:image/png;base64,complete",
    );
  });
}
