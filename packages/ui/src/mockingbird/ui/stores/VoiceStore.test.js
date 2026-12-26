import {
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { captureTimers } from "../../../../test/timers";
import * as bridge from "../../../hooks/useNocturned";
import VoiceStore from "./VoiceStore";

beforeAll(() => {
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
  };
  globalThis.WebSocket = class extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    send() {}
    close() {}
  };
});

const stores = [];

const createStore = () => {
  const store = new VoiceStore(
    {
      viewStore: { appView: "MAIN", isOnboarding: false, isNpv: false },
      overlayController: { showVoice: () => {}, hideVoice: () => {} },
      shelfStore: { clearVoiceItems: () => {}, voiceItems: [] },
      onboardingStore: { setWakewordTriggered: () => {} },
    },
    null,
    null,
  );
  stores.push(store);
  return store;
};

afterEach(() => {
  while (stores.length) {
    stores.pop().dispose();
  }
});

describe("Mockingbird voice capture liveness", () => {
  test("mic level frames rearm the capture timeout while listening", () => {
    const store = createStore();
    store.onWakeWord();
    const initialTimer = store._captureTimeoutId;
    expect(initialTimer).not.toBeNull();

    store._onMicLevel({ level: 0.4 });
    expect(store.micLevelMovingAverage).toBe(0.4);
    expect(store._captureTimeoutId).not.toBeNull();
    expect(store._captureTimeoutId).not.toBe(initialTimer);
  });

  test("mic level frames never arm a capture timeout on their own", () => {
    const store = createStore();
    expect(store._captureTimeoutId).toBeNull();
    store._onMicLevel({ level: 0.2 });
    expect(store._captureTimeoutId).toBeNull();
  });
});

describe("Mockingbird voice session binding from ai.state", () => {
  test("pre-transcript thinking binds the session and swaps capture for AI timeout", () => {
    const store = createStore();
    store.onWakeWord();
    store.onAIState({ state: "thinking", session_id: "session-a" });

    expect(store.currentSessionId).toBe("session-a");
    expect(store.state.aiState).toBe("thinking");
    expect(store._captureTimeoutId).toBeNull();
    expect(store._aiTimeoutId).not.toBeNull();

    store._onMicLevel({ level: 0.1 });
    expect(store._captureTimeoutId).toBeNull();
  });

  test("ai.state from a rejected session neither binds nor mutates the turn", () => {
    const store = createStore();
    store.onWakeWord();
    store.onAIState({ state: "thinking", session_id: "session-a" });

    store.onWakeWord();
    expect(store.currentSessionId).toBeNull();

    store.onAIState({ state: "thinking", session_id: "session-a" });
    expect(store.currentSessionId).toBeNull();
    expect(store.state.aiState).toBe("idle");
  });

  test("final transcription hands off to the AI timeout and mic frames stop rearming", () => {
    const store = createStore();
    store.onWakeWord();
    store.onTranscription({
      transcript: "play jazz",
      is_final: true,
      session_id: "session-b",
    });

    expect(store.currentSessionId).toBe("session-b");
    expect(store._captureTimeoutId).toBeNull();
    expect(store._aiTimeoutId).not.toBeNull();

    store._onMicLevel({ level: 0.3 });
    expect(store._captureTimeoutId).toBeNull();
  });
});

for (const timeout of ["capture", "AI"]) {
  test(`retry after ${timeout} timeout accepts the new voice session`, () => {
    const store = createStore();
    const timers = captureTimers();
    const request = spyOn(bridge, "sendNocturneWsRequest").mockResolvedValue(
      {},
    );
    try {
      store.onWakeWord();
      if (timeout === "AI")
        store.onAIState({ state: "thinking", session_id: "old" });
      timers.fire(store._captureTimeoutId ?? store._aiTimeoutId);
      expect(store.error).toBeTruthy();
      store.retry();
      expect(request).toHaveBeenCalledWith("audio.record.start", {});
      store.onAIState({ state: "thinking", session_id: "retry" });
      store.onTranscription({
        session_id: "retry",
        transcript: "new words",
        is_final: true,
      });
      expect(store.currentSessionId).toBe("retry");
      expect(store.state.asr.transcript).toBe("new words");
      expect(store.error).toBeFalsy();
    } finally {
      timers.restore();
      request.mockRestore();
    }
  });
}

test("platform and subscription independently lock the mic without changing mute preference", () => {
  let ready, subscription;
  const removeReady = mock();
  const removeSubscription = mock();
  const platform = spyOn(bridge, "subscribeAppReadyState").mockImplementation(
    (listener) => {
      ready = listener;
      return removeReady;
    },
  );
  const status = spyOn(
    bridge,
    "subscribeAppSubscribedState",
  ).mockImplementation((listener) => {
    subscription = listener;
    return removeSubscription;
  });
  try {
    const store = createStore();
    ready({ platform: "ios" });
    expect(subscription).toBeFunction();
    subscription({ subscribed: false });
    expect(store.isMicLocked).toBe(true);
    ready({ platform: "android" });
    expect(store.isMicLocked).toBe(true);
    ready({ platform: "macos" });
    subscription({ subscribed: true });
    expect(store.isMicLocked).toBe(true);
    ready({ platform: "ios" });
    expect(store.isMicLocked).toBe(false);
    expect(store.isMicMuted).toBe(false);
    store.dispose();
    expect(removeReady).toHaveBeenCalledTimes(1);
    expect(removeSubscription).toHaveBeenCalledTimes(1);
  } finally {
    platform.mockRestore();
    status.mockRestore();
  }
});

for (const dismissal of ["cancel", "timeout"]) {
  test(`a new wake word survives the previous ${dismissal} animation`, () => {
    const store = createStore();
    const timers = captureTimers();
    const request = spyOn(bridge, "sendNocturneWsRequest").mockResolvedValue(
      {},
    );
    try {
      store.onWakeWord();
      if (dismissal === "cancel") store.cancel();
      else {
        timers.fire(store._captureTimeoutId);
        timers.fire(store._closeTimeoutId);
      }
      const exit = timers.ids(300)[0];
      expect(exit).toBeDefined();
      store.onWakeWord();
      store.onTranscription({ session_id: "new", transcript: "listening" });
      timers.fire(exit);
      expect(store.currentSessionId).toBe("new");
      expect(store.state.asr.transcript).toBe("listening");
      expect(store._captureTimeoutId).not.toBeNull();
    } finally {
      timers.restore();
      request.mockRestore();
    }
  });
}
