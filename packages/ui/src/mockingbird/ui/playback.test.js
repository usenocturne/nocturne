import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, createElement, createRef } from "react";
import { autorun, observable, runInAction } from "mobx";
import TracklistStore from "./stores/TracklistStore";
import { createRoot } from "react-dom/client";
import * as bridge from "../../hooks/useNocturned";
import * as playerState from "../../hooks/useSpotifyPlayerState";
import { NpvStore } from "./stores/stubs";
import PlayerStore from "./stores/PlayerStore";
import { useCarThingSpotifyIntegration } from "./hooks/useCarThingSpotifyIntegration";
import Jellyfish from "./components/Listening/Jellyfish";
import { transitionDurationMs } from "./styles/Variables";
import { captureTimers } from "../../../test/timers";

class Element extends EventTarget {
  nodeType = 1;
  children = [];
  style = {};
  dataset = {};
  getContext() {
    return null;
  }
  constructor(tag, ownerDocument) {
    super();
    this.tagName = tag.toUpperCase();
    this.ownerDocument = ownerDocument;
  }
  setAttribute(name, value) {
    this[name] = value;
  }
  removeAttribute(name) {
    delete this[name];
  }
  insertBefore(child, before) {
    this.children.splice(this.children.indexOf(before), 0, child);
  }
  appendChild(child) {
    this.children.push(child);
  }
  removeChild(child) {
    this.children.splice(this.children.indexOf(child), 1);
  }
}

let root, stores, container, timers, request, restore, ScrubbingBackdrop;

beforeEach(async () => {
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.localStorage = {
    getItem: (key) => (key === "knobSeeksPlaybackEnabled" ? "true" : null),
    setItem() {},
    removeItem() {},
  };
  globalThis.window = Object.assign(new EventTarget(), {
    HTMLIFrameElement: class {},
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (id) => clearTimeout(id),
  });
  globalThis.document = new EventTarget();
  document.createTextNode = (text) => ({ nodeType: 3, nodeValue: text });
  document.createElement = (tag) => new Element(tag, document);
  document.createElementNS = (_, tag) => document.createElement(tag);
  document.documentElement = {
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {} },
  };
  container = document.createElement("div");
  root = createRoot(container);
  request = spyOn(bridge, "sendNocturneWsRequest").mockResolvedValue({});
  const listen = spyOn(bridge, "addGlobalWsListener").mockReturnValue(() => {});
  const activeDevice = spyOn(
    playerState,
    "getActiveDeviceType",
  ).mockReturnValue("COMPUTER");
  const context = await import("./contexts/CarThingStore");
  ScrubbingBackdrop = (
    await import("./components/Views/Npv/Scrubbing/ScrubbingBackdrop")
  ).default;
  stores = {};
  stores.playerStore = new PlayerStore(stores, {}, {});
  stores.npvStore = new NpvStore(stores, {});
  window.carThingRootStore = stores;
  const useStore = spyOn(context, "useCarThingStore").mockReturnValue(stores);
  timers = captureTimers();
  restore = () => {
    timers.restore();
    useStore.mockRestore();
    listen.mockRestore();
    activeDevice.mockRestore();
    request.mockRestore();
    Object.assign(globalThis, previous);
  };
});

afterEach(async () => {
  try {
    await act(() => root.unmount());
  } finally {
    restore();
  }
});

const render = (component, props) =>
  act(() => root.render(createElement(component, props)));

test("one dial notch from idle commits once after settling", async () => {
  const onSeek = mock(() => true);
  const playbackProgress = {
    duration: 100000,
    progressPercentage: 20,
    updateProgress: mock(),
  };
  await render(ScrubbingBackdrop, { playbackProgress, onSeek });
  await act(() => stores.npvStore.npvController.handleDialRight());
  expect(stores.npvStore.scrubbingUiState.isScrubbing).toBe(true);
  expect(onSeek).not.toHaveBeenCalled();
  await act(() => timers.fire(timers.ids(350)[0]));
  expect(onSeek).toHaveBeenCalledTimes(1);
  expect(onSeek).toHaveBeenCalledWith(25000);
  expect(stores.npvStore.scrubbingUiState.isScrubbing).toBe(false);
  expect(playbackProgress.updateProgress).toHaveBeenCalledWith(25000);
});

test("other media cannot start a Spotify dial seek or inherit one", async () => {
  const onSeek = mock();
  const playbackProgress = {
    duration: 100000,
    progressPercentage: 20,
    updateProgress: mock(),
  };
  await render(ScrubbingBackdrop, { playbackProgress, onSeek });
  const { npvController, controlButtonsUiState, scrubbingUiState } =
    stores.npvStore;
  await act(() => npvController.handleDialRight());
  await act(() =>
    runInAction(() => {
      controlButtonsUiState.showOtherMediaControls = true;
    }),
  );
  await act(() => npvController.handleDialRight());
  expect(scrubbingUiState.isScrubbing).toBe(false);
  expect(timers.ids(350)).toHaveLength(0);
  expect(onSeek).not.toHaveBeenCalled();
});

function Integration({ playback, controls }) {
  useCarThingSpotifyIntegration(stores, playback, controls);
  return null;
}

test("an external mute during a dial burst resets the next step", async () => {
  stores.volumeStore = {};
  const controls = {};
  const showLevel = (level) =>
    render(Integration, {
      controls,
      playback: {
        device: { id: "desktop", type: "COMPUTER", volume_percent: level },
        item: { id: "song", type: "track" },
      },
    });
  await showLevel(75);
  await act(() => stores.volumeStore.increaseVolume());
  await showLevel(0);
  expect(stores.npvStore.volumeUiState.displayVolume).toBe(0);
  await act(() => stores.volumeStore.increaseVolume());
  expect(request).toHaveBeenLastCalledWith(
    "spotify.player.volume",
    { volumePercent: 6 },
    expect.anything(),
  );
  await showLevel(0);
  await act(() => stores.volumeStore.increaseVolume());
  expect(request).toHaveBeenLastCalledWith(
    "spotify.player.volume",
    { volumePercent: 13 },
    expect.anything(),
  );
});

test("episode checks, saves and removals use the complete episode URI and roll back failed requests", async () => {
  const uri = "spotify:episode:123";
  const controls = {
    likeTarget: { source: "spotify", reference: "123" },
    checkIsTrackLiked: mock(async () => false),
    likeTrack: mock(async () => true),
    unlikeTrack: mock(async () => false),
  };
  const playback = { item: { type: "episode", uri, id: "123" } };
  await render(Integration, { playback, controls });
  await act(() => timers.fire(timers.ids(500)[0]));
  const buttons = stores.npvStore.controlButtonsUiState;
  await buttons.handleAddToSavedEpisodesClick();
  expect(controls.likeTrack).toHaveBeenCalledWith(uri);
  expect(controls.checkIsTrackLiked).toHaveBeenCalledWith(uri);
  expect(buttons.isSaved).toBe(true);
  await buttons.handleRemoveFromSavedEpisodesClick();
  expect(controls.unlikeTrack).toHaveBeenCalledWith(uri);
  expect(buttons.isSaved).toBe(true);
  controls.unlikeTrack.mockResolvedValue(true);
  await buttons.handleRemoveFromSavedEpisodesClick();
  expect(buttons.isSaved).toBe(false);
});

test("playback changes update observed context, cover and source", async () => {
  const { playerStore } = stores;
  const updates = [];
  const stop = autorun(() =>
    updates.push([
      playerStore.contextUri,
      playerStore.currentImageId,
      playerStore.isOtherMediaPlaying,
    ]),
  );
  try {
    await render(Integration, {
      playback: {
        context: { type: "album", uri: "spotify:album:a" },
        item: { album: { images: [{ url: "example.test/a" }] } },
      },
    });
    await render(Integration, { playback: { item: { is_phone_media: true } } });
    expect(updates).toEqual([
      ["", "", false],
      ["spotify:album:a", "https://example.test/a", false],
      ["spotify:track:unknown", "", true],
    ]);
  } finally {
    stop();
  }
});

test("untitled phone playback routes play and pause to the phone until stopped", async () => {
  const controls = {
    phoneMediaPlay: mock(),
    phoneMediaPause: mock(),
    playTrack: mock(),
  };
  const playback = {
    item: {
      id: "private",
      name: "Phone Audio",
      artists: [],
      is_phone_media: true,
    },
    is_playing: true,
  };
  await render(Integration, { playback, controls });
  const { controlButtonsUiState: buttons, playingInfoUiState: info } =
    stores.npvStore;
  expect(buttons.isPlaying).toBe(true);
  expect(info.title).toBe("Phone Audio");
  buttons.handlePauseClick();
  expect(controls.phoneMediaPause).toHaveBeenCalledTimes(1);
  await render(Integration, {
    playback: { ...playback, is_playing: false },
    controls,
  });
  buttons.handlePlayClick();
  expect(controls.phoneMediaPlay).toHaveBeenCalledTimes(1);
  await render(Integration, { playback, controls });
  await render(Integration, { playback: null, controls });
  expect(stores.playerStore.isOtherMediaPlaying).toBe(false);
  expect(buttons.isPlaying).toBe(false);
  expect(buttons.showOtherMediaControls).toBe(false);
  expect(info.title).toBe("");
  buttons.handlePlayClick();
  expect(controls.playTrack).toHaveBeenCalledTimes(1);
});

test("tracklist highlights receive the playing URI and optional queue UID", async () => {
  const list = new TracklistStore(stores).tracklistUiState;
  const context = { type: "playlist", uri: "spotify:playlist:a" };
  list.contextItem = context;
  const item = { uri: "spotify:track:b", uid: "second" };
  await render(Integration, { playback: { context, item } });
  expect(list.browsingCurrentContext).toBe(true);
  expect(list.currentPlayingTrackUri).toBe(item.uri);
  expect(list.currentPlayingTrackUid).toBe(item.uid);
  stores.playerStore.reset();
  expect(list.currentPlayingTrackUri).toBeUndefined();
  expect(list.currentPlayingTrackUid).toBeUndefined();
});

test("context names load once per URI, reject stale replies and preserve local titles", async () => {
  let resolveOld;
  request.mockImplementation(async (_, { contentId }) =>
    contentId === "a"
      ? new Promise((resolve) => {
          resolveOld = resolve;
        })
      : { name: "New playlist" },
  );
  const play = (id, position) =>
    render(Integration, {
      playback: {
        context: { type: "playlist", uri: `spotify:playlist:${id}` },
        item: { name: "Track" },
        progress_ms: position,
      },
    });
  await play("a", 10);
  await play("a", 20);
  await play("b", 40);
  await play("b", 50);
  await act(async () => resolveOld({ name: "Old playlist" }));
  const info = stores.npvStore.playingInfoUiState;
  expect(info.contextHeaderTitle).toBe("New playlist");
  expect(request).toHaveBeenCalledTimes(2);
  const album = (name) =>
    render(Integration, {
      playback: {
        context: { type: "album", uri: "spotify:album:c" },
        item: { album: { name } },
      },
    });
  await album("Old name");
  await album("Updated name");
  expect(info.contextHeaderTitle).toBe("Updated name");
  expect(request).toHaveBeenCalledTimes(2);
});

for (const state of ["error", "thinking"]) {
  test(`listening orb mounts in the existing ${state} state`, async () => {
    const ref = createRef();
    const voiceStore = observable({
      thinking: true,
      error: state === "error" ? "error" : null,
      state: { micPan: 0 },
    });
    await render(Jellyfish, { ref, voiceStore });
    await act(() => ref.current.maybeUpdateState(0));
    await act(() => timers.fire(ref.current.transitionTimeoutId));
    expect(ref.current.state.animationState).toBe(state);
  });
}

test("a new listening turn leaves the thinking animation", async () => {
  const ref = createRef();
  const voiceStore = observable({
    thinking: false,
    error: null,
    state: { micPan: 0 },
  });
  await render(Jellyfish, { ref, voiceStore });
  const change = async (thinking) => {
    runInAction(() => {
      voiceStore.thinking = thinking;
    });
    await act(() => ref.current.maybeUpdateState(0));
    await act(() => timers.fire(ref.current.transitionTimeoutId));
  };
  await change(true);
  expect(ref.current.state.animationState).toBe("thinking");
  await change(false);
  expect(ref.current.state.animationState).toBe("listening");
});

test("an obsolete playback poll cannot start another loop after the parent stops again", async () => {
  const Shell = (await import("./MockingbirdShell")).default;
  const subscribe = spyOn(bridge, "subscribeAppReadyState").mockImplementation(
    (listener) => {
      listener({ ready: true });
      return () => {};
    },
  );
  stores.nightModeController = { appOpacity: 1 };
  try {
    let finish;
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await render(Shell, {});
    await act(() => timers.fire(timers.ids(1500)[0]));
    await render(Shell, { currentPlayback: { item: {} } });
    await render(Shell, {});
    await act(async () => finish({ item: { id: "old" } }));
    expect(timers.ids(3000)).toHaveLength(0);
    await act(() => timers.fire(timers.ids(1500)[0]));
    expect(timers.ids(3000)).toHaveLength(1);
  } finally {
    subscribe.mockRestore();
  }
});

test("an earlier scrub dismissal cannot unmount a newly active scrubber", async () => {
  await render(ScrubbingBackdrop, {});
  const ui = stores.npvStore.scrubbingUiState;
  await act(() => ui.startScrubbing());
  await act(() => ui.stopScrubbing());
  const exit = timers.ids(300).at(-1);
  await act(() => ui.startScrubbing());
  await act(() => timers.fire(exit));
  expect(ui.isScrubbing).toBe(true);
  expect(container.children).toHaveLength(1);
});

test("a rapid second tour press keeps turning disabled during the Now Playing explanation", async () => {
  const LearnTactile = (await import("./components/Onboarding/LearnTactile"))
    .default;
  stores.viewStore = { backToContentShelf() {} };
  stores.overlayController = { isShowing: () => false };
  stores.settingsStore = { viewStack: [] };
  stores.onboardingStore = observable({
    dialPressCounter: 0,
    dialTurnEnabled: false,
    isOnboardingOngoing: true,
    pause() {},
    setDialPressEnabled() {},
    setBackEnabled() {},
    playTts() {},
    setDialTurnEnabled(value) {
      this.dialTurnEnabled = value;
    },
    waitForTts: () => new Promise(() => {}),
  });
  const tour = stores.onboardingStore;
  await render(LearnTactile, {});
  await act(() =>
    runInAction(() => {
      tour.dialPressCounter = 1;
    }),
  );
  const turn = timers.ids(transitionDurationMs).at(-1);
  expect(turn).toBeDefined();
  await act(() =>
    runInAction(() => {
      tour.dialPressCounter = 2;
    }),
  );
  await act(() => timers.fire(turn));
  expect(tour.dialTurnEnabled).toBe(false);
});

test("each settings push and pop owns its entire transition", async () => {
  const Settings = (await import("./components/Settings/Settings")).default;
  stores.settingsStore = observable({
    viewStack: [{ id: "first" }],
    unavailableSettingsBannerUiState: {},
  });
  stores.overlayController = { isSettingsShowing: true };
  await render(Settings, {});
  const stack = stores.settingsStore.viewStack;
  const change = (mutate) =>
    act(() =>
      runInAction(() => {
        mutate();
      }),
    );
  await change(() => stack.push({ id: "second" }));
  const firstEnter = timers.ids(500)[0];
  await change(() => stack.push({ id: "third" }));
  expect(timers.ids(500)).not.toContain(firstEnter);
  await change(() => stack.pop());
  const firstExit = timers.ids(500).at(-1);
  expect(firstExit).toBeDefined();
  await change(() => stack.pop());
  expect(timers.ids(500)).not.toContain(firstExit);
});

for (const previous of ["button", "swipe"]) {
  test(`${previous} Previous animates the returned track right only once`, async () => {
    const controls = { skipToPrevious: mock(async () => true) };
    const play = (id) =>
      render(Integration, { playback: { item: { id } }, controls });
    await play("b");
    const { npvController, controlButtonsUiState, playingInfoUiState } =
      stores.npvStore;
    if (previous === "button") controlButtonsUiState.handleSkipPrevClick();
    else npvController.previous();
    await play("b");
    await play("a");
    expect(playingInfoUiState.swipeHandler.swipeDirection).toBe("RIGHT");
    await play("b");
    expect(playingInfoUiState.swipeHandler.swipeDirection).toBe("LEFT");
  });
}

test("a late seek acknowledgement cannot change the next track's position", async () => {
  let finishSeek;
  const onSeek = () =>
    new Promise((resolve) => {
      finishSeek = resolve;
    });
  const playbackProgress = {
    duration: 100000,
    progressPercentage: 20,
    updateProgress: mock(),
  };
  await render(ScrubbingBackdrop, { playbackProgress, onSeek });
  await act(() => stores.npvStore.npvController.handleDialRight());
  await act(() => timers.fire(timers.ids(350)[0]));
  await act(() =>
    runInAction(() => {
      stores.npvStore.playingInfoUiState.currentItem.uri = "spotify:track:new";
    }),
  );
  await act(async () => finishSeek(true));
  expect(playbackProgress.updateProgress).not.toHaveBeenCalled();
});
