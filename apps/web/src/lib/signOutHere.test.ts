import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tripDetailFixture } from "@tc/factories";
import { memoryAdapter, openDeviceStore, openIndexedDbAdapter, type StoreAdapter } from "@/lib/offline/store";
import { offlineStatus } from "@/lib/offline/status";
import { attachDeviceStore, cachedRead, clearQueryCache } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";
import { signOutHere } from "@/lib/signOutHere";

const TRIP = "11111111-1111-4111-8111-111111111111";

// What is on the device at the moment the page is left: the wipe must have
// finished BEFORE that navigation, or the page can be gone first.
const signedOutWith: { keys: string[]; account: string | null }[] = [];
let adapter: StoreAdapter;

const signOut = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({ url: "http://localhost/" })));
vi.mock("next-auth/react", () => ({ signOut }));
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
  // The page keeps one connection per factory: a fresh one, so a test that stubs `open` is asked to open.
  globalThis.indexedDB = new IDBFactory();
  signedOutWith.length = 0;
  signOut.mockReset().mockResolvedValue({ url: "http://localhost/" });
  vi.stubGlobal("location", {
    assign: async () => {
      signedOutWith.push({ keys: await adapter.keys(), account: await adapter.account() });
    },
  });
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
    void signOutHere("u1");
    await vi.waitFor(() => expect(signedOutWith).toHaveLength(1));
    expect(signedOutWith[0]).toEqual({ keys: [], account: null });
  });

  it("stops answering from the copy at once, wiped yet or not, and forgets what it was showing", async () => {
    // The wipe hangs (a blocked database), so what it has not yet emptied must still not be read.
    vi.spyOn(indexedDB, "open").mockImplementation(() => ({}) as IDBOpenDBRequest);
    const store = await openDeviceStore("acct-a", memoryAdapter());
    await store.write(tripKeys.detail(TRIP), tripDetailFixture({ tripId: TRIP }));
    attachDeviceStore(store);
    offlineStatus.setSaved({ target: TRIP, tripId: TRIP, confirmedAt: 1, missing: null });

    void signOutHere("u1");
    await vi.waitFor(() => expect(signOut).toHaveBeenCalled());
    await vi.waitFor(() => expect(offlineStatus.getSnapshot().saved).toBeNull());

    expect(offlineStatus.getSnapshot().saved).toBeNull();
    const offline = await cachedRead(tripKeys.detail(TRIP), async () => ({ ok: false, error: { status: 0, message: "x" } }));
    expect(offline.ok).toBe(false);
  });

  // `/signin/verify` has no AppShell, so its Sign out finds nothing attached.
  it("empties a copy left on disk even when none is attached to this page", async () => {
    await keepATrip();
    void signOutHere("u1");
    await vi.waitFor(() => expect(signedOutWith).toHaveLength(1));
    expect(signedOutWith[0]).toEqual({ keys: [], account: null });
  });

  it("still signs out when the device copy cannot be emptied", async () => {
    attachDeviceStore(await openDeviceStore("acct-a", memoryAdapter()));
    vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new Error("storage blocked");
    });
    void signOutHere("u1");
    await vi.waitFor(() => expect(signedOutWith).toHaveLength(1));
  });

  it("does not wait on an empty-out that never finishes", async () => {
    // What `signOut` reads afterwards is not this test's question, and must not be the hung database.
    adapter = memoryAdapter();
    attachDeviceStore(await openDeviceStore("acct-a", memoryAdapter()));
    vi.useFakeTimers();
    // A request that never answers: a blocked database.
    vi.spyOn(indexedDB, "open").mockImplementation(() => ({}) as IDBOpenDBRequest);
    void signOutHere("u1");
    await vi.advanceTimersByTimeAsync(0);
    expect(signedOutWith).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(signedOutWith).toHaveLength(1);
  });

  // KI-2026-12-25: the cookie is the server's to clear, so a wipe with no answer loses the
  // saved trips and leaves the person signed in.
  describe("when the server cannot be reached", () => {
    const kept = async () => expect((await adapter.keys()).length).toBeGreaterThan(0);

    it("touches nothing with no signal, and does not ask", async () => {
      attachDeviceStore(await keepATrip());
      vi.stubGlobal("navigator", { onLine: false });
      expect(await signOutHere("u1")).toBe(false);
      expect(signOut).not.toHaveBeenCalled();
      expect(signedOutWith).toHaveLength(0);
      await kept();
    });

    it("touches nothing when the request fails on a network that leads nowhere", async () => {
      attachDeviceStore(await keepATrip());
      signOut.mockRejectedValue(new TypeError("Failed to fetch"));
      expect(await signOutHere("u1")).toBe(false);
      expect(signedOutWith).toHaveLength(0);
      await kept();
    });

    // Auth.js answers both of these, and clears no cookie: next-auth's `signOut` resolves.
    it.each([
      { url: "http://localhost/signin?error=MissingCSRF" },
      { message: "There was a problem with the server configuration." },
    ])("touches nothing when the answer is a refusal: %o", async (answer) => {
      attachDeviceStore(await keepATrip());
      signOut.mockResolvedValue(answer);
      expect(await signOutHere("u1")).toBe(false);
      expect(signedOutWith).toHaveLength(0);
      await kept();
    });

    it("finishes the sign-out when the answer comes after it stopped waiting", async () => {
      attachDeviceStore(await keepATrip());
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let answer = (_: unknown) => {};
      signOut.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const left = signOutHere("u1");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await left).toBe(false);
      vi.useRealTimers();
      await kept();
      answer({ url: "http://localhost/" });
      await vi.waitFor(() => expect(signedOutWith).toEqual([{ keys: [], account: null }]));
    });

    it("still empties the device of an account the server has closed", async () => {
      attachDeviceStore(await keepATrip());
      signOut.mockRejectedValue(new TypeError("Failed to fetch"));
      expect(await signOutHere("u1", { ended: true })).toBe(true);
      await vi.waitFor(() => expect(signedOutWith).toEqual([{ keys: [], account: null }]));
    });
  });
});
