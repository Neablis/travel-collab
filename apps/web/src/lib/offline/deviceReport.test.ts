// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { tripDetailFixture } from "@tc/factories";
import { memoryAdapter } from "@/lib/offline/store";
import { deviceReport } from "./deviceReport";
import { lastFailure, noteFailure } from "./lastFailure";

/** One log cache, as `sw.js` and the page share it. */
function log() {
  const kept = new Map<string, string>();
  const cache = {
    match: async (key: string) => (kept.has(key) ? new Response(kept.get(key)) : undefined),
    put: async (key: string, response: Response) => void kept.set(key, await response.text()),
  };
  vi.stubGlobal("caches", { open: async () => cache, keys: async () => [] });
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.cookie = "tc_signed_in=; Path=/; Max-Age=0";
  window.history.replaceState(null, "", "/");
});

async function copy() {
  const adapter = memoryAdapter();
  const detail = tripDetailFixture({ name: "Iceland" });
  await adapter.setAccount("acct-a");
  for (const key of ["trip:t1:detail", "trip:t1:pageView:p1"]) await adapter.put({ key, value: detail, savedAt: 5, schemaVersion: 1 });
  return adapter;
}

describe("deviceReport", () => {
  it("lists the trips kept, and whose they are, without touching the copy", async () => {
    log();
    document.cookie = "tc_signed_in=1; Path=/";
    const adapter = await copy();
    const report = await deviceReport(adapter);
    expect(report.owner).toBe("acct-a");
    expect(report.trips).toEqual([expect.objectContaining({ id: "t1", name: "Iceland", pages: 1, savedAt: 5 })]);
    expect(await adapter.keys()).toHaveLength(2);
  });

  // A blocked database never answers, and each ask of the status page opened another connection.
  it("says why where the copy cannot be read in time, over one connection", async () => {
    vi.useFakeTimers();
    try {
      log();
      const open = vi.fn(() => ({}));
      vi.stubGlobal("indexedDB", { open });
      document.cookie = "tc_signed_in=1; Path=/";
      const reports = Promise.all([deviceReport(), deviceReport()]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await reports)[0]).toMatchObject({ owner: null, trips: undefined, unread: expect.stringMatching(/^TimeoutError: /) });
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  }, 4_000);

  // Every PR's preview is one origin, so the phone may hold a later build's database.
  it("names the error where the phone holds a newer database", async () => {
    log();
    const factory = new IDBFactory();
    await new Promise((resolve) => (factory.open("tc-device", 2).onsuccess = resolve));
    vi.stubGlobal("indexedDB", factory);
    document.cookie = "tc_signed_in=1; Path=/";
    expect((await deviceReport()).unread).toMatch(/^VersionError: ./);
  });

  it("reads out no address with nobody signed in", async () => {
    log();
    noteFailure("/api/trips/t1", new TypeError("Failed to fetch"));
    await vi.waitFor(async () => expect(await lastFailure("request")).not.toBeNull());
    expect(await deviceReport(await copy())).toMatchObject({ page: null, copy: null, request: null });
  });

  // A wipe can fail at sign-out; the hint is gone at once.
  it("reads nothing out of a copy nobody is signed in to", async () => {
    log();
    expect(await deviceReport(await copy())).toMatchObject({ owner: null, trips: null });
  });
});

describe("the last request that got no answer", () => {
  it("is kept without its query or a share token", async () => {
    log();
    noteFailure(`/api/invites/${"x".repeat(43)}?a=1`, new TypeError("Failed to fetch"));
    await vi.waitFor(async () => expect(await lastFailure("request")).toMatchObject({ address: "/api/invites/…", reason: "no answer (Failed to fetch)" }));
  });

  it("is not replaced by one called off, nor by the status page's own", async () => {
    log();
    noteFailure("/api/trips", new TypeError("Failed to fetch"));
    noteFailure("/api/called-off", new DOMException("aborted", "AbortError"));
    window.history.replaceState(null, "", "/offline-status");
    noteFailure("/offline-files.json", new TypeError("Failed to fetch"));
    await vi.waitFor(async () => expect(await lastFailure("request")).toMatchObject({ address: "/api/trips" }));
  });

  // A request the page cut off by leaving rejects like a lost signal, and is not one.
  it("is not one cut off by leaving the page", async () => {
    log();
    noteFailure("/api/trips", new TypeError("Failed to fetch"));
    window.dispatchEvent(new Event("pagehide"));
    noteFailure("/api/trips/t/events", new TypeError("Failed to fetch"));
    window.dispatchEvent(new Event("pageshow"));
    await vi.waitFor(async () => expect(await lastFailure("request")).toMatchObject({ address: "/api/trips" }));
  });
});
