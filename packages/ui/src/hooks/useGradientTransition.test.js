import { describe, expect, it } from "bun:test";
import {
  createGradientRequestTracker,
  loadCoverColors,
} from "./useGradientTransition";

describe("gradient request ordering", () => {
  it("rejects a late local-art completion after canonical art starts", () => {
    const tracker = createGradientRequestTracker();
    const localRequest = tracker.begin("nowPlaying");
    const canonicalRequest = tracker.begin("nowPlaying");

    expect(tracker.isCurrent(canonicalRequest)).toBe(true);
    expect(tracker.isCurrent(localRequest)).toBe(false);
  });

  it("tracks unrelated sections independently", () => {
    const tracker = createGradientRequestTracker();
    const recentsRequest = tracker.begin("recents");
    tracker.begin("nowPlaying");

    expect(tracker.isCurrent(recentsRequest)).toBe(true);
  });
});

describe("gradient cover colors", () => {
  const cover = "https://i.scdn.co/image/ab67616d0000b273abc";
  const small = "https://i.scdn.co/image/ab67616d00004851abc";
  const run = async (url, responses, cached = false) => {
    const requested = [];
    const previews = [];
    const colors = await loadCoverColors({
      url,
      loadCover: async (requestedUrl) => {
        requested.push(requestedUrl);
        const { delay = 0, colors } = responses[requestedUrl] ?? {};
        await Bun.sleep(delay);
        if (!colors) throw new Error("unavailable");
        return { colors };
      },
      isCached: () => cached,
      onPreviewColors: (previewColors) => previews.push(previewColors),
    });
    return { colors, previews, requested };
  };

  it("shows the small cover's colors before the full cover's", async () => {
    expect(
      await run(cover, {
        [small]: { colors: ["#111111"] },
        [cover]: { colors: ["#222222"], delay: 10 },
      }),
    ).toEqual({
      colors: ["#222222"],
      previews: [["#111111"]],
      requested: [small, cover],
    });
  });

  it("never goes back to the small cover's colors", async () => {
    const result = await run(cover, {
      [small]: { colors: ["#111111"], delay: 10 },
      [cover]: { colors: ["#222222"] },
    });
    await Bun.sleep(20);

    expect(result.colors).toEqual(["#222222"]);
    expect(result.previews).toEqual([]);
  });

  it("uses whichever cover loads when the other fails", async () => {
    const onlyFull = await run(cover, { [cover]: { colors: ["#222222"] } });
    const onlySmall = await run(cover, { [small]: { colors: ["#111111"] } });

    expect(onlyFull.colors).toEqual(["#222222"]);
    expect(onlySmall.colors).toEqual(["#111111"]);
  });

  it("skips the small cover when it is not needed or missing", async () => {
    const playlist = "https://i.scdn.co/image/ab67706c0000da84abc";
    const cached = await run(cover, { [cover]: { colors: ["#222222"] } }, true);
    const other = await run(playlist, { [playlist]: { colors: ["#333333"] } });

    expect(cached.requested).toEqual([cover]);
    expect(other.requested).toEqual([playlist]);
  });
});
