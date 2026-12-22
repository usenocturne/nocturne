import { describe, expect, test } from "bun:test";
import { ErrorBoundary } from "./ErrorBoundary";

const createBoundary = (hasError: boolean, resetKeys?: readonly unknown[]) => {
  const boundary = new ErrorBoundary({
    children: "content",
    fallback: "fallback",
    resetKeys,
  });
  boundary.state = { hasError };
  const updates: unknown[] = [];
  boundary.setState = (update: unknown) => {
    updates.push(update);
  };
  return { boundary, updates };
};

describe("ErrorBoundary", () => {
  test("replaces failed children with the fallback", () => {
    expect(createBoundary(false).boundary.render()).toBe("content");
    expect(ErrorBoundary.getDerivedStateFromError()).toEqual({
      hasError: true,
    });
    expect(createBoundary(true).boundary.render()).toBe("fallback");
  });

  test("renders nothing when a failed child has no fallback", () => {
    const boundary = new ErrorBoundary({ children: "content" });
    boundary.state = { hasError: true };
    expect(boundary.render()).toBeNull();
  });

  test("retries once the reset keys change", () => {
    const { boundary, updates } = createBoundary(true, ["library"]);
    boundary.componentDidUpdate(
      { children: "content", resetKeys: ["settings"] },
      { hasError: true },
    );
    expect(updates).toEqual([{ hasError: false }]);
  });

  test("keeps the fallback while the keys match", () => {
    const { boundary, updates } = createBoundary(true, ["settings"]);
    boundary.componentDidUpdate(
      { children: "content", resetKeys: ["settings"] },
      { hasError: true },
    );
    expect(updates).toEqual([]);
  });

  test("does not reset when the key change itself caused the error", () => {
    const { boundary, updates } = createBoundary(true, ["settings"]);
    boundary.componentDidUpdate(
      { children: "content", resetKeys: ["library"] },
      { hasError: false },
    );
    expect(updates).toEqual([]);
  });
});
