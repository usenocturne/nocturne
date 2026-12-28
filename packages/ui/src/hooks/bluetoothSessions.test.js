import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement, Fragment } from "react";
import { componentTest } from "../../test/component";
import {
  getAppReadyState,
  getAppSubscribedState,
  disconnectBluetoothDevice,
  getBluetoothConnectionState,
  useBluetooth,
  cleanupGlobalWebSocket,
} from "./useNocturned";
import { usePhoneCalls } from "./usePhoneCalls";
import {
  hasStrictNocturnePlusAccess,
  subscribePhonePresentation,
} from "./useSubscription";

const nativeSocket = globalThis.WebSocket;
let socket, count, clients, phoneCalls;

class LocalSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = 1;
  requests = [];
  constructor() {
    socket = this;
  }
  send(message) {
    this.requests.push(JSON.parse(message));
  }
  receive(message) {
    return act(async () => {
      this.onmessage({ data: JSON.stringify(message) });
    });
  }
  reply(request, result) {
    return this.receive({ type: "response", id: request.id, result });
  }
  requestsFor(method) {
    return this.requests.filter((r) => r.method === method);
  }
  close(code) {
    this.readyState = 3;
    this.onclose({ code });
  }
}
function Listener({ index }) {
  clients[index] = useBluetooth();
  return null;
}
afterEach(async () => {
  await act(async () => cleanupGlobalWebSocket());
  globalThis.WebSocket = nativeSocket;
});
const { render, fireTimers, spy } = componentTest(
  () => {
    phoneCalls = usePhoneCalls();
    return null;
  },
  (screen) =>
    createElement(
      Fragment,
      null,
      screen,
      ...Array.from({ length: count }, (_, index) =>
        createElement(Listener, { index, key: index }),
      ),
    ),
);
beforeEach(() => {
  cleanupGlobalWebSocket();
  globalThis.WebSocket = LocalSocket;
  clients = [];
  count = 1;
});
const devices = {
  payload: [{ address: "phone", connected: true, paired: true }],
};

async function renderSession() {
  count = 0;
  await render();
  await act(async () => socket.onopen());
}

const event = (topic, data) => socket.receive({ type: "event", topic, data });
const connect = (device) =>
  event("bluetooth.connection", {
    event: "connection_established",
    device,
    connection_type: "generic",
  });
const verified = {
  subscribed: true,
  subscription_status: "active",
  has_lifetime: true,
  is_admin: true,
  entitlements_verified: true,
};
const ready = (grants = verified) =>
  event("app.ready", { platform: "android", ...grants });
const syncClock = () =>
  socket.reply(socket.requestsFor("device.time.get").at(-1), {});
const hasAccess = () => hasStrictNocturnePlusAccess(getAppSubscribedState());

const pendingPin = {
  type: "bluetooth_pin",
  pin: "012345",
  request_id: "challenge",
  address: "C",
};

test.each([
  ["unrelated replay", () => connect("A"), "challenge"],
  ["matching connection", () => connect("c"), null],
  [
    "matching cancellation",
    () =>
      event("bluetooth.agent", { event: "cancel", request_id: "challenge" }),
    null,
  ],
  [
    "older cancellation",
    () => event("bluetooth.agent", { event: "cancel", request_id: "old" }),
    "challenge",
  ],
  [
    "newer prompt",
    () => event("bluetooth.agent", { ...pendingPin, request_id: "new" }),
    "new",
  ],
])(
  "pending pairing handles an intervening %s",
  async (_, duringRestore, expectedId) => {
    await render();
    await act(async () => socket.onopen());
    const pending = socket.requestsFor("bluetooth.pairing.pending")[0];
    await duringRestore();
    await socket.reply(socket.requestsFor("bluetooth.devices.list")[0], {
      payload: [],
    });
    await socket.reply(pending, { request: pendingPin });
    if (expectedId === null) {
      expect(clients[0].pairingRequest).toBeNull();
    } else {
      expect(clients[0].pairingRequest).toMatchObject({
        requestId: expectedId,
        address: "C",
        pairingKey: "012345",
      });
    }
  },
);

test("a BlueZ path identifies the pending and visible PIN when address lookup fails", async () => {
  await render();
  await act(async () => socket.onopen());
  await socket.reply(socket.requestsFor("bluetooth.devices.list")[0], {
    payload: [],
  });
  await connect("A");
  await socket.reply(socket.requestsFor("bluetooth.pairing.pending")[0], {
    request: {
      ...pendingPin,
      address: null,
      device: "/org/bluez/hci0/dev_AA_BB_CC_DD_EE_FF",
    },
  });
  expect(clients[0].pairingRequest?.address).toBe("AA:BB:CC:DD:EE:FF");
  await connect("B");
  expect(clients[0].pairingRequest?.pairingKey).toBe("012345");
  await connect("aa:bb:cc:dd:ee:ff");
  expect(clients[0].pairingRequest).toBeNull();
});

test("a kiosk joining during a handoff follows the surviving phone", async () => {
  await render();
  await act(async () => socket.onopen());
  await socket.reply(socket.requestsFor("bluetooth.devices.list")[0], {
    payload: [],
  });
  await connect("A");
  await ready();
  await syncClock();
  await event("subscription.updated", {
    entitlements_verified: false,
    is_admin: false,
  });
  await event("bluetooth.connection", {
    event: "connection_closed",
    device: "A",
    initiated_by: "user",
  });
  await connect("B");
  expect(clients[0].activeSessionDevices.map((d) => d.address)).toEqual(["B"]);
  expect(hasAccess()).toBe(false);
  await connect("B");
  await ready();
  await syncClock();
  expect(clients[0].activeSessionDevices.map((d) => d.address)).toEqual(["B"]);
  expect(
    socket.requestsFor("phone.calls.get").map((r) => r.params.device),
  ).toEqual(["A", "B"]);
  await event("phone.call.started", {
    device: "B",
    call_id: "live",
    direction: "incoming",
    status: "ringing",
  });
  expect(phoneCalls.incomingCall?.device).toBe("B");
});

test("a failed handoff restores calls only after the surviving phone replays readiness", async () => {
  await renderSession();
  await connect("A");
  await ready();
  await syncClock();
  await connect("B");
  await event("bluetooth.connection", {
    event: "connection_closed",
    device: "B",
  });
  await connect("A");
  expect(hasAccess()).toBe(false);
  await ready();
  await syncClock();
  expect(
    socket.requestsFor("phone.calls.get").map((r) => r.params.device),
  ).toEqual(["A", "A"]);
  await event("phone.call.started", {
    device: "A",
    call_id: "restored",
    direction: "incoming",
    status: "ringing",
  });
  expect(phoneCalls.incomingCall?.device).toBe("A");
});

test("a native iPhone stays visible before readiness and repeated replays launch the app once", async () => {
  await render();
  await act(async () => socket.onopen());
  await socket.reply(socket.requestsFor("bluetooth.devices.list")[0], {
    payload: [],
  });
  await connect("old");
  await event("bluetooth.connection", {
    event: "connection_closed",
    device: "old",
  });
  const nextDrive = Date.now() + 11 * 60_000;
  const now = spy(Date, "now").mockReturnValue(nextDrive);
  const iphone = {
    device: "iphone",
    event: "connection_established",
    connection_type: "iap2",
  };
  await event("bluetooth.connection", iphone);
  expect(clients[0].activeSessionDevices.map((d) => d.address)).toEqual([
    "iphone",
  ]);
  expect(getAppReadyState().ready).toBe(false);
  expect(hasAccess()).toBe(false);
  expect(socket.requestsFor("device.launchApp")).toHaveLength(0);
  for (let i = 0; i < 2; i++) {
    await event("bluetooth.connection", iphone);
    await event("app.ready", { platform: "ios", ...verified });
    await syncClock();
  }
  expect(socket.requestsFor("device.launchApp")).toHaveLength(1);

  await act(async () => socket.close(1006));
  await fireTimers(1000);
  await act(async () => socket.onopen());
  await event("bluetooth.connection", iphone);
  await event("app.ready", { platform: "ios", ...verified });
  await syncClock();
  expect(socket.requestsFor("device.launchApp")).toHaveLength(0);

  await event("bluetooth.connection", {
    ...iphone,
    event: "connection_closed",
  });
  now.mockReturnValue(nextDrive + 11 * 60_000);
  await event("bluetooth.connection", iphone);
  await event("app.ready", { platform: "ios", ...verified });
  await syncClock();
  expect(socket.requestsFor("device.launchApp")).toHaveLength(1);
});

test.each([
  ["ios", "iap2", null],
  ["android", "generic", "previous"],
])(
  "startup replay binds calls to the live %s phone",
  async (platform, transport, saved) => {
    const key = "lastConnectedBluetoothDevice";
    if (saved) localStorage.setItem(key, saved);
    else localStorage.removeItem(key);
    await render();
    await act(async () => socket.onopen());
    await event("bluetooth.connection", {
      event: "connection_established",
      device: "phone",
      connection_type: transport,
    });
    expect(localStorage.getItem(key)).toBe("phone");
    if (saved) localStorage.setItem(key, saved);
    await event("app.ready", { platform, ...verified });
    await syncClock();
    await socket.reply(socket.requestsFor("bluetooth.devices.list")[0], {
      payload: [{ address: "previous", connected: true, paired: true }],
    });
    expect(clients[0].activeSessionDevices.map((d) => d.address)).toEqual([
      "phone",
    ]);
    expect(socket.requestsFor("phone.calls.get")[0].params.device).toBe(
      "phone",
    );
    await event("phone.call.started", {
      device: "phone",
      call_id: "live",
      direction: "incoming",
      status: "ringing",
    });
    expect(phoneCalls.incomingCall?.device).toBe("phone");
  },
);

test.each([
  ["bluetooth.connection", "connection_closed", "user"],
  ["bluetooth.connection", "connection_closed", "device"],
  ["bluetooth.device", "disconnected", "device"],
])("%s %s by %s retires grants on the open socket", async (topic, name, by) => {
  await renderSession();
  await connect("phone");
  await ready();
  await syncClock();
  const { generation } = getAppReadyState();
  expect(hasAccess()).toBe(true);
  await event(topic, {
    event: name,
    device: "phone",
    connection_type: "android",
    initiated_by: by,
  });
  expect(getAppSubscribedState()).toEqual({
    subscribed: null,
    status: null,
    hasLifetime: false,
    isAdmin: false,
    entitlementsVerified: false,
  });
  expect(getAppReadyState()).toEqual({
    ready: false,
    platform: null,
    generation,
  });
  await connect("second");
  await event("subscription.updated", verified);
  expect(hasAccess()).toBe(false);
  await ready({ subscribed: true, subscription_status: "active" });
  expect(hasAccess()).toBe(false);
  await event("subscription.updated", { entitlements_verified: true });
  await syncClock();
  expect(hasAccess()).toBe(true);
  expect(getAppReadyState().generation).toBe(generation + 1);
});

test("a replacement invalidates the old clock and ignores a late close", async () => {
  await renderSession();
  await connect("phone");
  await ready();
  await connect("second");
  await syncClock();
  expect(getAppReadyState().ready).toBe(false);
  expect(hasAccess()).toBe(false);
  await ready();
  await syncClock();
  await event("bluetooth.connection", {
    event: "connection_closed",
    device: "phone",
  });
  expect(getAppReadyState().ready).toBe(true);
  expect(hasAccess()).toBe(true);
});

test("an unknown tier is distinct from a confirmed free account", async () => {
  await renderSession();
  expect(getAppSubscribedState().subscribed).toBeNull();
  expect(hasAccess()).toBe(false);
  await connect("phone");
  await ready({ subscribed: false, entitlements_verified: true });
  await syncClock();
  expect(getAppSubscribedState().subscribed).toBe(false);
  expect(hasAccess()).toBe(false);
});

test("phone presentation closes synchronously before the next message", async () => {
  await renderSession();
  await connect("phone");
  await ready();
  let enabled;
  const off = subscribePhonePresentation(true, (value) => {
    enabled = value;
  });
  try {
    expect(enabled).toBe(false);
    await syncClock();
    expect(enabled).toBe(true);
    await act(async () => {
      socket.onmessage({
        data: JSON.stringify({
          type: "event",
          topic: "bluetooth.connection",
          data: { event: "connection_closed", device: "phone" },
        }),
      });
      expect(enabled).toBe(false);
    });
    await connect("second");
    await ready({ entitlements_verified: false });
    await syncClock();
    expect(enabled).toBe(false);
    await event("subscription.updated", verified);
    expect(enabled).toBe(true);
    await event("subscription.updated", { entitlements_verified: false });
    expect(enabled).toBe(false);
  } finally {
    off();
  }
});

test("cached readiness is revoked even if Disconnect gets no close event", async () => {
  localStorage.setItem("lastConnectedBluetoothDevice", "phone");
  await renderSession();
  await ready();
  await syncClock();
  expect(hasAccess()).toBe(true);
  let disconnect;
  await act(async () => {
    disconnect = disconnectBluetoothDevice("phone");
  });
  await socket.reply(socket.requestsFor("bluetooth.device.disconnect")[0], {
    status: "disconnected",
  });
  await disconnect;
  expect(hasAccess()).toBe(false);
});

test("a prior phone's call and delayed snapshot never appear for the next phone", async () => {
  const call = {
    device: "phone",
    call_id: "one",
    direction: "incoming",
    status: "ringing",
  };
  await renderSession();
  await connect("phone");
  await ready();
  await syncClock();
  await event("phone.call.started", call);
  expect(phoneCalls.incomingCall?.device).toBe("phone");
  const first = socket.requestsFor("phone.calls.get")[0];
  await connect("second");
  await ready();
  await syncClock();
  expect(phoneCalls.incomingCall).toBeNull();
  await event("phone.call.started", { ...call, device: "second" });
  await socket.reply(first, { calls: [call] });
  await event("phone.call.updated", call);
  expect(phoneCalls.incomingCall?.device).toBe("second");
});

test("concurrent consumers share one RPC and each receive the connected device", async () => {
  count = 2;
  await render();
  const requests = socket.requestsFor("bluetooth.devices.list");
  expect(requests).toHaveLength(1);
  await socket.reply(requests[0], devices);
  for (const consumer of clients) {
    expect(consumer.hasFetchedInitialDevices).toBe(true);
    expect(consumer.connectedDevices[0]?.address).toBe("phone");
  }
});
test("a connection event can arrive before the first list reply", async () => {
  await render();
  await socket.receive({
    type: "event",
    topic: "bluetooth.connection",
    data: { event: "connection_established", device: "phone" },
  });
  expect(clients[0].connectedDevices[0]?.address).toBe("phone");
  await socket.reply(socket.requestsFor("bluetooth.devices.list")[0], devices);
  expect(clients[0].connectedDevices).toHaveLength(1);
});
test("a new listener never publishes an unfetched empty list", async () => {
  await render();
  await socket.reply(socket.requestsFor("bluetooth.devices.list")[0], devices);
  expect(getBluetoothConnectionState().connected).toBe(true);
  count = 2;
  await render();
  const whilePending = getBluetoothConnectionState().connected;
  await socket.reply(socket.requestsFor("bluetooth.devices.list")[1], {
    payload: [],
  });
  expect(whilePending).toBe(true);
  expect(getBluetoothConnectionState().connected).toBe(false);
});
test("old clock retries cannot publish a stale platform on the replacement socket", async () => {
  await render();
  await socket.reply(socket.requestsFor("bluetooth.devices.list")[0], {
    payload: [],
  });
  const ready = (platform) =>
    socket.receive({
      type: "event",
      topic: "app.ready",
      data: { platform, subscribed: true },
    });
  await ready("web");
  expect(socket.requestsFor("device.time.get")).toHaveLength(1);
  await act(async () => socket.close(1006));
  await fireTimers(1000);
  await act(async () => socket.onopen());
  for (const request of socket.requests) await socket.reply(request, {});
  await ready("android");
  const clock = socket.requestsFor("device.time.get")[0];
  await socket.reply(clock, {});
  expect(getAppReadyState().platform).toBe("android");
  await fireTimers(5000);
  await fireTimers(1000);
  const retries = socket.requestsFor("device.time.get").slice(1);
  for (const request of retries) await socket.reply(request, {});
  expect(getAppReadyState().platform).toBe("android");
  expect(retries).toHaveLength(0);
});
