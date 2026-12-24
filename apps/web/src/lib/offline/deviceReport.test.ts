// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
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
});
