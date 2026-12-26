import { afterEach, beforeEach, spyOn } from "bun:test";
import { act, createElement, isValidElement } from "react";
import { createRoot } from "react-dom/client";
import { captureTimers } from "./timers";

function findElement(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
  }
  if (!isValidElement(node)) return;
  if (predicate(node)) return node;
  return findElement(node.props.children, predicate);
}

export function componentTest(Component, wrap = (screen) => screen) {
  const spies = [];
  let root, previous, tree, props, timers;
  function Screen() {
    tree = Component(props);
    return null;
  }
  function spy(module, name) {
    const fn = spyOn(module, name);
    spies.push(fn);
    return fn;
  }
  beforeEach(() => {
    const storage = new Map();
    const globals = {
      IS_REACT_ACT_ENVIRONMENT: true,
      requestAnimationFrame: (callback) => setTimeout(callback, 16),
      cancelAnimationFrame: (id) => clearTimeout(id),
      document: new EventTarget(),
      window: Object.assign(new EventTarget(), {
        HTMLIFrameElement: class {},
        setTimeout: (...args) => setTimeout(...args),
        clearTimeout: (id) => clearTimeout(id),
      }),
      KeyboardEvent: class extends Event {
        constructor(type, options) {
          super(type, options);
          this.key = options.key;
          this.repeat = options.repeat ?? false;
        }
      },
      localStorage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, String(value)),
        removeItem: (key) => storage.delete(key),
      },
    };
    previous = Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]);
    Object.assign(globalThis, globals);
    root = createRoot(
      Object.assign(new EventTarget(), {
        nodeType: 1,
        tagName: "DIV",
        ownerDocument: document,
      }),
    );
    props = {};
    timers = captureTimers();
  });
  afterEach(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      while (spies.length) spies.pop().mockRestore();
      timers.restore();
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    }
  });
  return {
    spy,
    render: (changes = {}) =>
      act(async () => {
        props = { ...props, ...changes };
        root.render(wrap(createElement(Screen)));
      }),
    find: (predicate) => findElement(tree, predicate),
    fireTimers: (delay) =>
      act(async () => {
        for (const id of timers.ids(delay)) timers.fire(id);
      }),
  };
}
