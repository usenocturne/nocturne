import { spyOn } from "bun:test";

export function captureTimers() {
  const pending = new Map();
  let nextId = 1;
  const start = spyOn(globalThis, "setTimeout").mockImplementation(
    (callback, delay) => {
      const id = nextId++;
      pending.set(id, { callback, delay });
      return id;
    },
  );
  const stop = spyOn(globalThis, "clearTimeout").mockImplementation((id) => {
    pending.delete(id);
  });
  return {
    ids: (delay) =>
      [...pending.keys()].filter((id) =>
        Object.is(pending.get(id).delay, delay),
      ),
    fire(id) {
      const timer = pending.get(id);
      pending.delete(id);
      timer?.callback();
    },
    restore() {
      start.mockRestore();
      stop.mockRestore();
    },
  };
}
