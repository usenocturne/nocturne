import { expect, test } from "bun:test";
import { componentTest } from "../../../../test/component";
import * as daemon from "../../../hooks/useNocturned";
import * as time from "../../../hooks/useCurrentTime";
import * as settings from "../../../contexts/SettingsContext";
import { BluetoothIcon, USBIcon } from "../icons";
import StatusBar from "./StatusBar";

const { render, find, spy } = componentTest(StatusBar);

test("a remembered address and stale device list do not mask disconnection", async () => {
  localStorage.setItem("lastConnectedBluetoothDevice", "phone");
  const phone = { address: "phone", connected: true };
  const bluetooth = {
    connectedDevices: [phone],
    devices: [phone],
    activeSessionDevices: [phone],
    lastConnectedDevice: phone,
  };
  spy(daemon, "useBluetooth").mockReturnValue(bluetooth);
  spy(time, "useCurrentTime").mockReturnValue({});
  spy(settings, "useSettings").mockReturnValue({ settings: {} });
  await render();
  expect(find(({ type }) => type === BluetoothIcon)).toBeDefined();
  bluetooth.connectedDevices = [];
  bluetooth.activeSessionDevices = [];
  bluetooth.lastConnectedDevice = null;
  await render();
  expect(find(({ type }) => type === USBIcon)).toBeDefined();
  bluetooth.activeSessionDevices = [phone];
  await render();
  expect(find(({ type }) => type === BluetoothIcon)).toBeDefined();
});
