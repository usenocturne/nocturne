import { beforeEach, afterEach, expect, spyOn, test } from "bun:test";
import { runInAction } from "mobx";
import * as bridge from "../../../hooks/useNocturned";
import { captureTimers } from "../../../../test/timers";
import PlayerStore from "./PlayerStore";
import ShelfStore from "./ShelfStore";
import { PresetsController, PresetsDataStore } from "./PresetsStore";

let previous, root, presets, request;
beforeEach(() => {
  previous = {
    window: globalThis.window,
    localStorage: globalThis.localStorage,
  };
  const memory = new Map();
  globalThis.localStorage = {
    getItem: (key) => memory.get(key) ?? null,
    setItem: (key, value) => memory.set(key, value),
    removeItem: (key) => memory.delete(key),
  };
  root = {
    viewStore: { showNpv() {} },
    spotifyControls: { playTrack: async () => true },
    presetsDataStore: { syncActiveDeviceFromStorage() {} },
  };
  globalThis.window = { carThingRootStore: root };
  root.playerStore = new PlayerStore(root, {}, {});
  root.shelfStore = new ShelfStore(root, {});
  presets = new PresetsController(root, {}).presetsUiState;
  request = spyOn(bridge, "sendNocturneWsRequest").mockResolvedValue({});
});

afterEach(() => {
  request.mockRestore();
  Object.assign(globalThis, previous);
});

test("artwork for an old preset cannot replace a newly saved slot in memory or storage", async () => {
  let finish;
  request.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const data = new PresetsDataStore();
  await new Promise((resolve) => setImmediate(resolve));
  await data.savePreset("spotify:playlist:new", 3, "car_thing", {
    name: "New",
    image_url: "new.jpg",
  });
  finish({ name: "Old", images: [{ url: "old.jpg" }] });
  await new Promise((resolve) => setImmediate(resolve));
  const saved = {
    context_uri: "spotify:playlist:new",
    name: "New",
    image_url: "new.jpg",
  };
  expect(data.getPreset(3)).toMatchObject(saved);
  expect(JSON.parse(localStorage.getItem(data.storageKey))[3]).toMatchObject(
    saved,
  );
});

test("a new playback context supersedes the previously played preset", async () => {
  runInAction(() => {
    root.playerStore.state.is_playing = true;
  });
  await presets.playPresetContext({ context_uri: "spotify:playlist:p" });
  root.playerStore.setContextUri("spotify:playlist:p");
  expect(presets.showNowPlaying("spotify:playlist:p")).toBe(true);
  root.playerStore.setContextUri("spotify:album:a");
  expect(presets.showNowPlaying("spotify:playlist:p")).toBe(false);
  expect(presets.showNowPlaying("spotify:album:a")).toBe(true);
});

test("paused music retains the active preset but stops both equalizers", () => {
  const shelf = root.shelfStore.shelfController.shelfSwiperItemUiState;
  root.playerStore.setContextUri("spotify:playlist:p");
  runInAction(() => {
    root.playerStore.state.is_playing = true;
  });
  expect([presets.isPlaying, shelf.isPlaying]).toEqual([true, true]);
  runInAction(() => {
    root.playerStore.state.is_playing = false;
  });
  expect(presets.showNowPlaying("spotify:playlist:p")).toBe(true);
  expect([presets.isPlaying, shelf.isPlaying]).toEqual([false, false]);
});

test("showing presets during an exit cancels that exit and starts a new dismissal window", () => {
  const timers = captureTimers();
  try {
    presets.showPresets();
    presets.hidePresets();
    const exit = timers.ids(500)[0];
    presets.showPresets();
    expect(presets.currentIsPresets).toBe(true);
    timers.fire(exit);
    expect(presets.isShowingPresets).toBe(true);
    timers.fire(timers.ids(4000)[0]);
    expect(presets.isAnimatingOut).toBe(true);
    timers.fire(timers.ids(500)[0]);
    expect(presets.isShowingPresets).toBe(false);
  } finally {
    timers.restore();
  }
});
