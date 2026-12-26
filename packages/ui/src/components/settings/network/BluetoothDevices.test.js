import { beforeEach, expect, mock, test } from "bun:test";
import { componentTest } from "../../../../test/component";
import * as daemon from "../../../hooks/useNocturned";
import BluetoothDevices from "./BluetoothDevices";

const { render, spy, find, fireTimers } = componentTest(BluetoothDevices);
const dialog = () => find(({ props }) => props.children === "Forget Device?");
const touch = (y) => ({ touches: [{ clientX: 10, clientY: y }] });
let card, button;
beforeEach(async () => {
  spy(daemon, "useBluetooth").mockReturnValue({
    devices: [{ address: "phone" }],
    startDiscovery: mock(),
    stopDiscovery: mock(),
    fetchDevices: mock(),
  });
  spy(daemon, "useDeviceInfo").mockReturnValue({});
  await render();
  card = find(({ props }) => props.onTouchStart).props;
  button = find(({ type }) => type === "button").props;
});

test("a stationary hold on the card can still open Forget Device", async () => {
  card.onTouchStart(touch(1));
  card.onTouchMove?.(touch(2));
  await fireTimers(800);
  expect(dialog()).toBeDefined();
});
for (const action of ["onTouchMove", "onTouchCancel"]) {
  test(action + " ends a pending card hold", async () => {
    card.onTouchStart(touch(1));
    card[action]?.(touch(30));
    await fireTimers(800);
    expect(dialog()).toBeUndefined();
  });
}

for (const action of ["onTouchStart", "onMouseDown"]) {
  test(
    "holding Connect via " + action + " never starts a card hold",
    async () => {
      const event = { ...touch(1), stopPropagation: mock() };
      button[action]?.(event);
      if (!event.stopPropagation.mock.calls.length) card[action](event);
      await fireTimers(800);
      expect(dialog()).toBeUndefined();
    },
  );
}
