import { expect, test } from "bun:test";
import { act } from "react";
import { componentTest } from "../../../../test/component";
import * as daemon from "../../../hooks/useNocturned";
import * as settings from "../../../contexts/SettingsContext";
import PowerMenuOverlay from "./PowerMenuOverlay";

const { render, find, spy } = componentTest(PowerMenuOverlay);

test("delayed brightness replies cannot undo a newer slider position", async () => {
  document.body = { style: {} };
  spy(settings, "useSettings").mockReturnValue({ settings: {} });
  const initial = Promise.withResolvers();
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const request = spy(daemon, "sendNocturneWsRequest")
    .mockReturnValueOnce(initial.promise)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const slider = () => find(({ props }) => props.onChange).props;
  await render({ show: true });
  await act(async () => {
    slider().onChange(40);
    slider().onChange(100);
  });
  expect(request.mock.calls.slice(1)).toEqual([
    ["device.brightness.set", { brightness: 120 }],
    ["device.brightness.set", { brightness: 60 }],
  ]);
  await act(async () => {
    second.resolve({ brightness: 61 });
  });
  expect(slider().value).toBe(99);
  await act(async () => {
    first.resolve({ brightness: 120 });
  });
  expect(slider().value).toBe(99);
  await act(async () => {
    initial.resolve({ brightness: 80, auto: true });
  });
  expect(slider().value).toBe(99);
  expect(slider().disabled).toBe(false);
});
