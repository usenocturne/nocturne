import { beforeEach, expect, test } from "bun:test";
import { act, createElement } from "react";
import { componentTest } from "../../test/component";
import * as daemon from "../hooks/useNocturned";
import * as settings from "./SettingsContext";
import {
  AI_TIMEOUT_MS,
  CAPTURE_TIMEOUT_MS,
  IDLE_CLOSE_TIMEOUT_MS,
  OVERLAY_FADE_MS,
} from "../components/common/overlays/voice/constants";
import { useVoice, VoiceProvider } from "./VoiceContext";

let listener, voice;
const { spy, render, fireTimers } = componentTest(
  () => {
    voice = useVoice();
  },
  (screen) => createElement(VoiceProvider, null, screen),
);
const send = (topic, data = {}) =>
  act(async () => {
    listener({ type: "event", topic, data });
  });

beforeEach(async () => {
  spy(settings, "useSettings").mockReturnValue({
    settings: { micMuted: false },
    isMicLocked: false,
  });
  spy(daemon, "addGlobalWsListener").mockImplementation((_, cb) => {
    listener = cb.onMessage;
    return () => {
      listener = null;
    };
  });
  spy(daemon, "sendNocturneWsRequest").mockResolvedValue({});
  await render();
  await send("voice.wakeword");
});

for (const phase of ["idle", "fading", "thinking"]) {
  test("a wake during " + phase + " survives the previous timer", async () => {
    await send("ai.state", { state: "thinking", session_id: "first" });
    if (phase !== "thinking")
      await send("ai.state", { state: "idle", session_id: "first" });
    if (phase === "fading") await fireTimers(IDLE_CLOSE_TIMEOUT_MS);
    await send("voice.wakeword");
    await fireTimers(IDLE_CLOSE_TIMEOUT_MS);
    await fireTimers(OVERLAY_FADE_MS);
    await fireTimers(AI_TIMEOUT_MS);
    expect(voice.state.phase).toBe("listening");
    expect(voice.state.isOpen).toBe(true);
    await send("ai.state", { state: "thinking", session_id: "second" });
    expect(voice.state.currentSessionId).toBe("second");
  });
}

test("capture timeout followed by a retry accepts the next session", async () => {
  await fireTimers(CAPTURE_TIMEOUT_MS);
  expect(voice.state.phase).toBe("error");
  await act(async () => voice.actions.retry());
  await send("ai.state", { state: "thinking", session_id: "retry" });
  expect(voice.state.currentSessionId).toBe("retry");
});
