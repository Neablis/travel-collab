// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useOnline } from "@/lib/useOnline";

/** jsdom's `navigator.onLine` is read-only; the browser's flips with the connection. */
function setOnLine(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
  window.dispatchEvent(new Event(value ? "online" : "offline"));
}

afterEach(() => setOnLine(true));

describe("useOnline", () => {
  it("follows the browser's online and offline events", () => {
    const { result } = renderHook(() => useOnline());
    expect(result.current).toBe(true);
    act(() => setOnLine(false));
    expect(result.current).toBe(false);
    act(() => setOnLine(true));
    expect(result.current).toBe(true);
  });

  it("starts offline when the page is opened with no signal", () => {
    Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
    const { result } = renderHook(() => useOnline());
    expect(result.current).toBe(false);
  });

  it("takes both listeners off when the component goes", () => {
    const remove = vi.spyOn(window, "removeEventListener");
    const { unmount } = renderHook(() => useOnline());
    unmount();
    expect(remove).toHaveBeenCalledWith("online", expect.any(Function));
    expect(remove).toHaveBeenCalledWith("offline", expect.any(Function));
    remove.mockRestore();
  });
});
