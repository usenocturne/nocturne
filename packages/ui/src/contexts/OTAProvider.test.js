import { beforeEach, expect, mock, test } from "bun:test";
import { act, createElement } from "react";
import { componentTest } from "../../test/component";
import SoftwareUpdate from "../components/settings/SoftwareUpdate";
import * as daemon from "../hooks/useNocturned";
import * as settings from "./SettingsContext";
import {
  INITIAL_OTA_STATE,
  INSTALL_RETRY_MS,
  OTAProvider,
  persistOtaState,
} from "./OTAContext";

let initialDataLoaded;
const { spy, render, find, fireTimers } = componentTest(
  SoftwareUpdate,
  (screen) => createElement(OTAProvider, { initialDataLoaded }, screen),
);
let listener;
const send = (topic, data) =>
  act(async () => listener({ type: "event", topic, data }));
const card = () => find(({ props }) => props.title)?.props;
const snapshot = () =>
  JSON.parse(localStorage.getItem("nocturne_ota_state_v2"));

beforeEach(() => {
  initialDataLoaded = false;
  spy(settings, "useSettings").mockReturnValue({ settings: {} });
  spy(daemon, "useNocturneInfo").mockReturnValue({
    version: "4.1.9",
    bandaidVersion: "4.1.9",
    refetch: mock(),
  });
  spy(daemon, "subscribeAppReadyState").mockImplementation((callback) =>
    callback({ ready: true, generation: 1 }),
  );
  spy(daemon, "useNocturned").mockReturnValue({
    wsConnected: true,
    addMessageListener: (_, callback) => {
      listener = callback;
    },
    removeMessageListener: mock(),
  });
});

test("only an explicit successful check displays the latest version message", async () => {
  await render();
  await send("ota.check_result", { available: false, error: null });
  expect(card().description).toBe("You're on the latest version.");
  await send("ota.check_result", { available: false, error: "HTTP 503" });
  expect(card().description).toBe("HTTP 503");
  await send("ota.check_result", {});
  expect(card().title).toBe("Update failed");
  await send("ota.check_result", { available: false });
  expect(card().description).toBe("You're on the latest version.");
});

test("automatic retry checks again instead of installing a rejected target", async () => {
  initialDataLoaded = true;
  Object.assign(window, { setInterval, clearInterval });
  settings.useSettings.mockReturnValue({
    settings: { autoUpdateEnabled: true },
  });
  const requests = [];
  spy(daemon, "getGlobalWebSocket").mockReturnValue({
    readyState: WebSocket.OPEN,
    send: (message) => requests.push(JSON.parse(message).method),
  });
  await render();
  await send("ota.check_result", {
    available: true,
    version: "4.2.0",
    kind: "image",
  });
  await send("ota.error", { code: "unknownUpdate", msg: "Withdrawn" });
  expect(card().description).toBe("Withdrawn");
  expect(requests).toEqual(["ota.request_check", "ota.request_install"]);
  await fireTimers(INSTALL_RETRY_MS);
  expect(requests).toEqual([
    "ota.request_check",
    "ota.request_install",
    "ota.request_check",
  ]);
  await send("ota.check_result", { available: false });
  expect(card().description).toBe("You're on the latest version.");
});

function saveInterruptedTransfer() {
  persistOtaState({
    ...INITIAL_OTA_STATE,
    isActive: true,
    updateId: "update-a",
    kind: "builtinWebapp",
    version: "4.2.0",
    phase: "streaming",
    percent: 6,
  });
}

test("a kiosk restart waits for live progress before displaying the transfer", async () => {
  saveInterruptedTransfer();
  await render();
  expect(card()?.footer).toBeUndefined();
  await send("ota.progress", {});
  expect(card()?.footer).toBeUndefined();
  expect(
    find(({ props }) => props.children === "Recovering update status…"),
  ).toBeDefined();
  await send("ota.progress", { phase: "streaming", percent: 42 });
  expect(card().footer).toBeDefined();
  expect(snapshot().percent).toBe(42);
  await fireTimers(60000);
  expect(card().title).toBe("Nocturne 4.2.0");
  await send("ota.error", { msg: "Archive rejected" });
  expect(card().description).toBe("Archive rejected");
  expect(snapshot()).toBeNull();
});

test("a missed terminal event expires the unconfirmed snapshot and allows retry", async () => {
  initialDataLoaded = true;
  Object.assign(window, { setInterval, clearInterval });
  const request = mock();
  spy(daemon, "getGlobalWebSocket").mockReturnValue({
    readyState: WebSocket.OPEN,
    send: request,
  });
  saveInterruptedTransfer();
  await render();
  await fireTimers(60000);
  expect(card().description).toContain("could not be recovered");
  expect(snapshot()).toBeNull();
  expect(request).not.toHaveBeenCalled();
  const retry = find(({ props }) => props.children === "Try Again");
  await act(async () => retry.props.onClick());
  expect(request).toHaveBeenCalledTimes(1);
  expect(JSON.parse(request.mock.calls[0][0]).method).toBe("ota.request_check");
  await send("ota.check_result", { available: false, error: "HTTP 503" });
  expect(card().description).toBe("HTTP 503");
  expect(request).toHaveBeenCalledTimes(1);
});
