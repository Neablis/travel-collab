import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tripDetailFixture } from "@tc/factories";
import { memoryAdapter, openDeviceStore, openIndexedDbAdapter, type StoreAdapter } from "@/lib/offline/store";
import { offlineStatus } from "@/lib/offline/status";
import { attachDeviceStore, cachedRead, clearQueryCache } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";
import { signOutHere } from "@/lib/signOutHere";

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

beforeEach(() => {
  signedOutWith.length = 0;
  clearQueryCache();
});
afterEach(() => {
  attachDeviceStore(null);
  offlineStatus.reset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("signOutHere and the device copy", () => {
  it("empties the device copy, and its owner, before it signs out", async () => {
    attachDeviceStore(await keepATrip());
    signOutHere("u1");
    await vi.waitFor(() => expect(signedOutWith).toHaveLength(1));
    expect(signedOutWith[0]).toEqual({ keys: [], account: null });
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
    adapter = openIndexedDbAdapter();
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
