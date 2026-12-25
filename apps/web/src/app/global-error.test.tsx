import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: () => {} }));
vi.mock("next/error", () => ({ default: () => <p>Application error</p> }));
const saved = vi.hoisted(() => vi.fn());
vi.mock("@/lib/offline/savedTrip", () => ({ readSavedTrip: saved }));
vi.mock("@/lib/offline/codeSet", () => ({ codeSets: async () => [{ build: "b1", files: 50, complete: true }] }));

import GlobalError from "./global-error";

const onLine = (value: boolean) => Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
afterEach(() => {
  cleanup();
  onLine(true);
  vi.restoreAllMocks();
});

describe("GlobalError", () => {
  // Offline, a screen whose code was never loaded crashes here (KI-2026-12-22-e).
  it.each([
    [false, "This needs a connection"],
    [true, "Application error"],
  ])("with a signal %s shows %s", async (signal, text) => {
    saved.mockResolvedValue({ status: "trip" });
    // It draws `<html>`, which React warns about inside a test's container.
    vi.spyOn(console, "error").mockImplementation(() => {});
    onLine(signal);
    await act(async () => void render(<GlobalError error={new Error("ChunkLoadError")} />));
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open saved trip" }) !== null).toBe(!signal);
  });

  it("offers no button where no trip is saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    saved.mockResolvedValue({ status: "none" });
    onLine(false);
    await act(async () => void render(<GlobalError error={new Error("ChunkLoadError")} />));
    expect(screen.queryByRole("button", { name: "Open saved trip" })).toBeNull();
  });
});
