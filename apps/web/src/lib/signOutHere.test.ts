import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tripDetailFixture } from "@tc/factories";
import { memoryAdapter, openDeviceStore, openIndexedDbAdapter, type StoreAdapter } from "@/lib/offline/store";
import { offlineStatus } from "@/lib/offline/status";
import { attachDeviceStore, cachedRead, clearQueryCache } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";
import { signOutHere } from "@/lib/signOutHere";
import { lastFailure, noteFailure } from "@/lib/offline/lastFailure";

const TRIP = "11111111-1111-4111-8111-111111111111";

// What `signOut` finds on the device at the moment it is called: the wipe must
// have finished BEFORE the navigation it starts, or the page can be gone first.
const signedOutWith: { keys: string[]; account: string | null }[] = [];
let adapter: StoreAdapter;

vi.mock("next-auth/react", () => ({
  signOut: vi.fn(async () => {
    signedOutWith.push({ keys: await adapter.keys(), account: await adapter.account() });
  }),
}));
vi.mock("@/lib/askOwnership", () => ({ forgetAskConversationsOf: vi.fn() }));
vi.mock("@/lib/pwaLock", () => ({ forgetActivity: vi.fn() }));
vi.mock("@/lib/sessionHint", () => ({ clearSignedInHint: vi.fn() }));

async function keepATrip() {
  adapter = openIndexedDbAdapter();
  const store = await openDeviceStore("acct-a", adapter);
  await store.write(tripKeys.detail(TRIP), tripDetailFixture({ tripId: TRIP }));
  return store;
}

/** One log cache, gone when deleted. */
function stubCaches() {
  const kept = new Map<string, string>();
  vi.stubGlobal("window", { location: { pathname: "/home" } });
  vi.stubGlobal("caches", {
    open: async () => ({
      match: async (key: string) => (kept.has(key) ? new Response(kept.get(key)) : undefined),
      put: async (key: string, response: Response) => void kept.set(key, await response.text()),
    }),
    delete: async () => (kept.clear(), true),
  });
}

beforeEach(() => {
  // The page keeps one connection per factory: a fresh one, so a test that stubs `open` is asked to open.
  globalThis.indexedDB = new IDBFactory();
  signedOutWith.length = 0;
  clearQueryCache();
});
afterEach(() => {
  attachDeviceStore(null);
  offlineStatus.reset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("signOutHere and the device copy", () => {
  it("empties the device copy, and its owner, before it signs out", async () => {
    attachDeviceStore(await keepATrip());
    signOutHere("u1");
    await vi.waitFor(() => expect(signedOutWith).toHaveLength(1));
    expect(signedOutWith[0]).toEqual({ keys: [], account: null });
  });

  // On a shared phone `/offline-status` showed the last address to whoever opened it next.
  it("forgets the addresses that got no answer", async () => {
    stubCaches();
    noteFailure(`/trips/${TRIP}`, new TypeError("Failed to fetch"));
    await vi.waitFor(async () => expect(await lastFailure("request")).not.toBeNull());
    signOutHere("u1");
    await vi.waitFor(() => expect(signedOutWith).toHaveLength(1));
    expect(await lastFailure("request")).toBeNull();
  });

  // A session can end with nobody signing out, and the next account claims the browser.
  it("and so does another account claiming the copy, though the same one opening it keeps them", async () => {
    stubCaches();
    adapter = memoryAdapter();
    await openDeviceStore("acct-a", adapter);
    noteFailure(`/trips/${TRIP}`, new TypeError("Failed to fetch"));
    await vi.waitFor(async () => expect(await lastFailure("request")).not.toBeNull());
    await openDeviceStore("acct-a", adapter);
    expect(await lastFailure("request")).not.toBeNull();
    await openDeviceStore("acct-b", adapter);
    expect(await lastFailure("request")).toBeNull();
  });

  it("stops answering from the copy at once, wiped yet or not, and forgets what it was showing", async () => {
    // The wipe hangs (a blocked database), so what it has not yet emptied must still not be read.
    vi.spyOn(indexedDB, "open").mockImplementation(() => ({}) as IDBOpenDBRequest);
    const store = await openDeviceStore("acct-a", memoryAdapter());
    await store.write(tripKeys.detail(TRIP), tripDetailFixture({ tripId: TRIP }));
    attachDeviceStore(store);
    offlineStatus.noteSaved(TRIP, 1);

    signOutHere("u1");

    expect(offlineStatus.getSnapshot().savedAt).toEqual({});
    const offline = await cachedRead(tripKeys.detail(TRIP), async () => ({ ok: false, error: { status: 0, message: "x" } }));
    expect(offline.ok).toBe(false);
  });

  // `/signin/verify` has no AppShell, so its Sign out finds nothing attached.
  it("empties a copy left on disk even when none is attached to this page", async () => {
    await keepATrip();
    signOutHere("u1");
    await vi.waitFor(() => expect(signedOutWith).toHaveLength(1));
    expect(signedOutWith[0]).toEqual({ keys: [], account: null });
  });

  it("still signs out when the device copy cannot be emptied", async () => {
    attachDeviceStore(await openDeviceStore("acct-a", memoryAdapter()));
    vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    signOutHere("u1");
    await vi.waitFor(() => expect(signedOutWith).toHaveLength(1));
  });

  it("does not wait on an empty-out that never finishes", async () => {
    // What `signOut` reads afterwards is not this test's question, and must not be the hung database.
    adapter = memoryAdapter();
    attachDeviceStore(await openDeviceStore("acct-a", memoryAdapter()));
    vi.useFakeTimers();
    // A request that never answers: a blocked database.
    vi.spyOn(indexedDB, "open").mockImplementation(() => ({}) as IDBOpenDBRequest);
    signOutHere("u1");
    await vi.advanceTimersByTimeAsync(0);
    expect(signedOutWith).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(signedOutWith).toHaveLength(1);
  });
});
