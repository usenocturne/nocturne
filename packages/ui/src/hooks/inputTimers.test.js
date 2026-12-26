import { describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { componentTest } from "../../test/component";
import { useNavigation } from "./useNavigation";
import { useButtonMapping } from "./useButtonMapping";
import { useGradientTransition } from "./useGradientTransition";
import * as presets from "../utils/presetStorage";
import * as colors from "../utils/colorExtractor";
import * as images from "./useImageLoader";

describe("dial inactivity", () => {
  let navigation;
  const containerRef = { current: { scrollTo: mock() } };
  const { render, fireTimers } = componentTest(({ items }) => {
    navigation = useNavigation({
      containerRef,
      items,
      enableScrollTracking: false,
      onItemFocus: () => {},
    });
  });
  test("first dial selection clears after a rerender", async () => {
    const tokens = new Set();
    const classList = {
      contains: (key) => tokens.has(key),
      add: (...list) => list.forEach((k) => tokens.add(k)),
      remove: (...list) => list.forEach((k) => tokens.delete(k)),
    };
    await render({ items: [{ classList, offsetLeft: 0 }] });
    await act(async () => {
      document.dispatchEvent(Object.assign(new Event("wheel"), { deltaX: 20 }));
    });
    expect(navigation.selectedIndex).toBe(0);
    await fireTimers(3000);
    expect(navigation.selectedIndex).toBe(-1);
    expect(tokens.has("scale-105")).toBe(false);
  });
});
describe("preset hold", () => {
  const { render, spy, fireTimers } = componentTest(useButtonMapping);
  test("rerender during a hold saves the latest metadata once", async () => {
    const saved = spy(presets, "setButtonMapping").mockImplementation(() => {});
    await render({
      contentType: "playlist",
      contentId: "p",
      contentName: "Loading",
      isActive: true,
    });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "1" }));
    await render({ contentName: "Loaded" });
    await fireTimers(2000);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(saved.mock.calls[0][1].name).toBe("Loaded");
  });
});
describe("palette cache", () => {
  let update;
  const { render, spy } = componentTest(() => {
    update = useGradientTransition("nowPlaying").updateGradientColors;
  });
  test("evicts older blob palettes in a long session", async () => {
    spy(images, "useImageLoader").mockReturnValue({});
    const extract = spy(colors, "extractColorsFromImageUrl").mockResolvedValue([
      "#ff0000",
      "#000000",
      "#aaaaaa",
      "#333333",
    ]);
    await render();
    const request = async (i) => update("blob:cover-" + i, "nowPlaying");
    await act(async () => {
      for (let i = 0; i < 65; i++) await request(i);
      await request(64);
      await request(0);
    });
    expect(extract).toHaveBeenCalledTimes(66);
  });
});
