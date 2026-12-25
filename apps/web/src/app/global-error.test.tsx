import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: () => {} }));
vi.mock("next/error", () => ({ default: () => <p>Application error</p> }));
// The page is on every page: loading the parsed reader, at once or later, would bring zod with it.
vi.mock("@/lib/offline/savedTrip", () => {
  throw new Error("global-error must not load the saved trip's reader");
});
const device = vi.hoisted(() => ({ adapter: undefined as unknown }));
vi.mock("@/lib/offline/store", async (original) => ({
  ...(await original<typeof import("@/lib/offline/store")>()),
  defaultAdapter: () => device.adapter,
}));
vi.mock("@/lib/offline/codeSet", () => ({ codeSets: async () => [{ build: "b1", files: 50, complete: true }] }));

import { writeSavedRecord } from "@/lib/offline/status";
import { memoryAdapter, SCHEMA_VERSION } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import GlobalError from "./global-error";

/** A signed-in device, with `tripId`'s copy on it or with nothing saved. */
async function keep(tripId: string | null) {
  document.cookie = "tc_signed_in=1; Path=/";
  const adapter = memoryAdapter();
  await adapter.setAccount("dev-alice");
  if (tripId !== null) {
    await writeSavedRecord(adapter, { target: tripId, tripId, confirmedAt: 1, missing: null }, "dev-alice");
    await adapter.put({ key: tripKeys.detail(tripId), value: {}, savedAt: 1, schemaVersion: SCHEMA_VERSION });
  }
  device.adapter = adapter;
}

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
    await keep("t1");
    // It draws `<html>`, which React warns about inside a test's container.
    vi.spyOn(console, "error").mockImplementation(() => {});
    onLine(signal);
    await act(async () => void render(<GlobalError error={new Error("ChunkLoadError")} />));
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open saved trip" }) !== null).toBe(!signal);
  });

  it("offers no button where no trip is saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await keep(null);
    onLine(false);
    await act(async () => void render(<GlobalError error={new Error("ChunkLoadError")} />));
    expect(screen.queryByRole("button", { name: "Open saved trip" })).toBeNull();
  });
});
