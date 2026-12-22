import { describe, expect, it } from "bun:test";
import {
  pushGradientLayer,
  removeCoveredLayers,
  revealGradientLayers,
} from "./gradientLayers";

const start = [{ id: 0, css: "old song", isRevealed: true }];
const show = (layers, css) =>
  revealGradientLayers(pushGradientLayer(layers, css));

describe("gradient layers", () => {
  it("keeps the older layers solid when the gradient changes mid-fade", () => {
    expect(show(show(start, "small cover"), "full cover")).toEqual([
      { id: 0, css: "old song", isRevealed: true },
      { id: 1, css: "small cover", isRevealed: true },
      { id: 2, css: "full cover", isRevealed: true },
    ]);
  });

  it("starts new layers hidden so they fade in", () => {
    expect(pushGradientLayer(start, "small cover").at(-1)?.isRevealed).toBe(
      false,
    );
  });

  it("keeps the layers when the gradient is unchanged", () => {
    expect(pushGradientLayer(start, "old song")).toBe(start);
  });

  it("removes only the layers behind one that finished fading in", () => {
    const layers = show(show(start, "small cover"), "full cover");

    expect(removeCoveredLayers(layers, 1).map(({ css }) => css)).toEqual([
      "small cover",
      "full cover",
    ]);
    expect(removeCoveredLayers(layers, 2).map(({ css }) => css)).toEqual([
      "full cover",
    ]);
  });

  it("limits the layers during rapid skips and keeps ids unique", () => {
    let layers = start;
    for (let i = 0; i < 12; i++) layers = show(layers, `song ${i}`);

    expect(layers).toHaveLength(6);
    expect(new Set(layers.map((layer) => layer.id)).size).toBe(6);
    expect(layers.at(-1)).toMatchObject({ css: "song 11", isRevealed: true });
  });
});
