import { afterAll, beforeAll, describe, expect, it } from "bun:test";

const IPHONE = "A8:AB:B5:AB:02:ED";
const ANDROID = "0C:C4:13:31:CB:4D";
const REMEMBERED_KEY = "lastConnectedBluetoothDevice";
const WATCHDOG_MS = 10000;
const PAST_INITIAL_DELAY_MS = 1200;

const originals = {
  localStorage: globalThis.localStorage,
  WebSocket: globalThis.WebSocket,
  window: globalThis.window,
  setInterval: globalThis.setInterval,
};
const storage = new Map();
const sentMethods = [];
let socket;
let runWatchdog;
let nocturned;

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeWebSocket.CONNECTING;

  constructor() {
    socket = this;
  }

  send(raw) {
    const { id, method } = JSON.parse(raw);
    sentMethods.push(method);
    const payload =
      method === "bluetooth.devices.list"
        ? [
            { address: IPHONE, connected: true, paired: true },
            { address: ANDROID, connected: false, paired: true },
          ]
        : {};
    queueMicrotask(() =>
      this.receive({ type: "response", id, result: { payload } }),
    );
  }

  close() {}

  receive(message) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

const connectionEvent = (event, device, connection_type) =>
  socket.receive({
    type: "event",
    topic: "bluetooth.connection",
    data: { event, device, connection_type },
  });

const dialCount = () =>
  sentMethods.filter((method) => method === "bluetooth.device.connect").length;

beforeAll(async () => {
  globalThis.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
  };
  globalThis.window = { dispatchEvent: () => true };
  globalThis.WebSocket = FakeWebSocket;
  globalThis.setInterval = (callback, delay, ...args) => {
    if (delay === WATCHDOG_MS) {
      runWatchdog = callback;
      return 0;
    }
    return originals.setInterval(callback, delay, ...args);
  };

  nocturned = await import("./useNocturned");
  nocturned.sendNocturneWsRequest("device.version").catch(() => {});
  await Bun.sleep(0);
  socket.readyState = FakeWebSocket.OPEN;
  await socket.onopen();
  nocturned.stopBtReconnect();
});

afterAll(() => {
  nocturned.stopBtReconnect();
  for (const [name, value] of Object.entries(originals)) {
    if (value === undefined) delete globalThis[name];
    else globalThis[name] = value;
  }
});

describe("automatic reconnect with one phone connected", () => {
  it("prefers the remembered phone and otherwise the newest session", () => {
    const { selectLiveBtSession } = nocturned;
    expect(selectLiveBtSession([], ANDROID)).toBeNull();
    expect(selectLiveBtSession([IPHONE], ANDROID)).toBe(IPHONE);
    expect(selectLiveBtSession([IPHONE, ANDROID], IPHONE)).toBe(IPHONE);
    expect(selectLiveBtSession([IPHONE, ANDROID], null)).toBe(ANDROID);
  });

  it("does not dial the remembered phone after it leaves", async () => {
    connectionEvent("connection_established", IPHONE, "iap2");
    storage.set(REMEMBERED_KEY, ANDROID);

    connectionEvent("connection_closed", ANDROID, "generic");
    await Bun.sleep(PAST_INITIAL_DELAY_MS);

    expect(dialCount()).toBe(0);
    expect(storage.get(REMEMBERED_KEY)).toBe(IPHONE);
    expect(nocturned.getBtReconnectState().pending).toBe(false);
  });

  it("keeps the watchdog quiet when another phone is remembered", async () => {
    storage.set(REMEMBERED_KEY, ANDROID);

    runWatchdog();
    await Bun.sleep(20);

    expect(dialCount()).toBe(0);
    expect(storage.get(REMEMBERED_KEY)).toBe(IPHONE);
  });

  it("dials again once the last connected phone leaves", async () => {
    connectionEvent("connection_closed", IPHONE, "rfcomm");
    await Bun.sleep(PAST_INITIAL_DELAY_MS);

    expect(dialCount()).toBe(1);
  });
});
