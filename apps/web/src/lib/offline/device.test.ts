import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tripDetailFixture, tripSummaryFactory, uuidFrom } from "@tc/factories";
import { seedFrom } from "@/lib/tripFirstData";
import { tripFirstDataFixture } from "@/test-support/tripFirstData";
import { attachAccount, detachAccount, deviceStore } from "@/lib/offline/device";
import { memoryAdapter, openDeviceStore, type StoreAdapter } from "@/lib/offline/store";
import type { ApiResult } from "@/lib/net";
import { offlineStatus, writeSavedRecord } from "@/lib/offline/status";
import { cachedRead, clearQueryCache } from "@/lib/queryCache";
import { accountKeys, tripKeys } from "@/lib/queryKeys";

const TRIP = "11111111-1111-4111-8111-111111111111";
const GLOBALS = seedFrom(tripFirstDataFixture()).globals;

/** A trip dated 2027-06-10 to `last`: the sweep drops what is outside its window, so a stored trip needs dates. */
const endingOn = (tripId: string, last = "2027-06-12") =>
  tripDetailFixture({
    tripId,
    days: [
      { dayId: uuidFrom(1), activityIds: [], date: "2027-06-10", costSubtotal: 0 },
      { dayId: uuidFrom(2), activityIds: [], date: last, costSubtotal: 0 },
    ],
  });

/** A copy another account left behind, with a trip in it. */
async function leftBy(owner: string): Promise<StoreAdapter> {
  const adapter = memoryAdapter();
  const theirs = await openDeviceStore(owner, adapter);
  await theirs.write(tripKeys.detail(TRIP), endingOn(TRIP));
  return adapter;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-06-11T12:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  detachAccount();
  clearQueryCache();
});

describe("attachAccount: the start-up wrong-account wipe", () => {
  it("empties a copy that belongs to another account before anything is read from it", async () => {
    const adapter = await leftBy("acct-a");
    attachAccount("acct-b", (key) => openDeviceStore(key, adapter));
    const store = await deviceStore();
    expect(await store!.read(tripKeys.detail(TRIP))).toBeNull();
    expect(await adapter.account()).toBe("acct-b");
  });

  it("keeps the copy of the account that is signed in again", async () => {
    const adapter = await leftBy("acct-a");
    attachAccount("acct-a", (key) => openDeviceStore(key, adapter));
    const store = await deviceStore();
    expect(await store!.read(tripKeys.detail(TRIP))).toMatchObject({ value: { tripId: TRIP } });
  });

  it("opens once for an account asked for twice", async () => {
    const open = vi.fn(async (key: string) => openDeviceStore(key, memoryAdapter()));
    attachAccount("acct-a", open);
    attachAccount("acct-a", open);
    await deviceStore();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("leaves no copy attached when it cannot be opened, so the app reads from the network as before", async () => {
    attachAccount("acct-a", async () => {
      throw new Error("blocked");
    });
    expect(await deviceStore()).toBeNull();
  });

  it("tries again after an open that failed, so one slow wake does not cost the page its copy", async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    const open = vi.fn(async (key: string) => openDeviceStore(key, memoryAdapter()));
    open.mockRejectedValueOnce(new DOMException("tc-device did not answer", "TimeoutError"));
    attachAccount("acct-a", open);
    expect(await deviceStore()).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await deviceStore()).not.toBeNull();
  });

  it("is not overtaken by an open for a previous account that finishes late", async () => {
    let finishA: (() => void) | undefined;
    const slowA = new Promise<void>((resolve) => (finishA = resolve));
    const storeB = await openDeviceStore("acct-b", memoryAdapter());
    await storeB.write(tripKeys.detail(TRIP), endingOn(TRIP));
    attachAccount("acct-a", async () => {
      await slowA;
      return openDeviceStore("acct-a", memoryAdapter());
    });
    attachAccount("acct-b", async () => storeB);
    await deviceStore();
    finishA?.();
    await slowA;
    await new Promise((resolve) => setTimeout(resolve, 0));
    // What the read cache answers from while the network is down: B's copy, not A's empty one.
    const offline = async (): Promise<ApiResult<never>> => ({ ok: false, error: { status: 0, message: "Network error" } });
    expect(await cachedRead(tripKeys.detail(TRIP), offline)).toMatchObject({ ok: true });
  });
});

describe("detachAccount", () => {
  it("leaves nothing to warm", async () => {
    attachAccount("acct-a", (key) => openDeviceStore(key, memoryAdapter()));
    expect(await deviceStore()).not.toBeNull();
    detachAccount();
    expect(await deviceStore()).toBeNull();
  });
});

describe("attachAccount: the retention sweep (D3)", () => {
  const OTHER = "22222222-2222-4222-8222-222222222222";
  /** Both trips kept whole, with Home's list naming them. */
  async function twoKept(record?: { target: string; tripId: string }): Promise<StoreAdapter> {
    vi.setSystemTime(new Date("2027-06-16T12:00:00Z"));
    const adapter = memoryAdapter();
    const mine = await openDeviceStore("acct-a", adapter);
    // Ended 4 days ago, and 2 days ago.
    const trips = [[TRIP, "2027-06-12"], [OTHER, "2027-06-14"]] as const;
    await mine.write(
      accountKeys.trips,
      trips.map(([tripId, endDate]) => tripSummaryFactory.build({ tripId, startDate: "2027-06-10", endDate })),
    );
    for (const [id, last] of trips) {
      await mine.write(tripKeys.detail(id), endingOn(id, last));
      await mine.write(tripKeys.pages(id), { pages: [], viewerId: null });
    }
    if (record) await writeSavedRecord(adapter, { ...record, confirmedAt: 1, missing: null }, "acct-a");
    return adapter;
  }
  const kept = async (adapter: StoreAdapter) => (await adapter.keys()).filter((key) => key.startsWith("trip:")).sort();

  it("drops every trip but the saved one, never opened again or not", async () => {
    const adapter = await twoKept();
    attachAccount("acct-a", (key) => openDeviceStore(key, adapter));
    await deviceStore();
    expect(await kept(adapter)).toEqual([tripKeys.detail(OTHER), tripKeys.pages(OTHER)].sort());
  });

  it("keeps the whole trip while the one to save is not, and says nothing after a detach", async () => {
    const adapter = await twoKept({ target: TRIP, tripId: TRIP });
    attachAccount("acct-a", (key) => openDeviceStore(key, adapter));
    await deviceStore();
    expect(await kept(adapter)).toEqual([TRIP, OTHER].flatMap((id) => [tripKeys.detail(id), tripKeys.pages(id)]).sort());
    expect(offlineStatus.getSnapshot().saved).toMatchObject({ target: OTHER, tripId: TRIP });
    detachAccount();
    expect(offlineStatus.getSnapshot().saved).toBeNull();
  });

  // Edit the board online, lose signal before the re-read lands, close the app: a board write drops
  // the detail and the globals until they are read again, and the notebook is what is left to read.
  it.each([
    { label: "detail", missing: tripKeys.detail },
    { label: "globals", missing: tripKeys.globals },
  ])("leaves a trip whose stored $label is gone, since a board write drops it until the re-read lands", async ({ missing }) => {
    vi.setSystemTime(new Date("2027-06-30T12:00:00Z"));
    const adapter = memoryAdapter();
    const mine = await openDeviceStore("acct-a", adapter);
    await mine.write(tripKeys.detail(TRIP), endingOn(TRIP));
    await mine.write(tripKeys.globals(TRIP), GLOBALS);
    await mine.write(tripKeys.pages(TRIP), { pages: [], viewerId: null });
    await adapter.remove([missing(TRIP)]);
    attachAccount("acct-a", (key) => openDeviceStore(key, adapter));
    await deviceStore();
    expect(await adapter.keys()).toContain(tripKeys.pages(TRIP));
  });

  it("is attached before the sweep finishes, so a read with no signal in a cold start finds the copy", async () => {
    const adapter = memoryAdapter();
    const mine = await openDeviceStore("acct-a", adapter);
    await mine.write(tripKeys.detail(TRIP), endingOn(TRIP));
    await mine.write(tripKeys.globals(TRIP), GLOBALS);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow: StoreAdapter = { ...adapter, keys: async () => (await gate, adapter.keys()) };
    attachAccount("acct-a", (key) => openDeviceStore(key, slow));
    // The open has finished and the sweep is waiting on `keys`.
    await vi.waitFor(() => expect(cachedRead(tripKeys.detail(TRIP), async () => ({ ok: false, error: { status: 0, message: "" } }))).resolves.toMatchObject({ ok: true }));
    release?.();
    await deviceStore();
  });
});

// KI-2026-12-21: two tabs of one browser share the copy, and each keeps its own idea of whose it is.
describe("a tab left on an account another tab replaced", () => {
  const other = () => new BroadcastChannel("tc-device-account");
  afterEach(() => vi.unstubAllGlobals());

  it("never answers from the next account's copy, told or not", async () => {
    const adapter = memoryAdapter();
    const mine = await openDeviceStore("acct-a", adapter);
    const theirs = await openDeviceStore("acct-b", adapter);
    await theirs.write(tripKeys.detail(TRIP), endingOn(TRIP));
    expect(await theirs.read(tripKeys.detail(TRIP))).not.toBeNull();
    expect(await mine.read(tripKeys.detail(TRIP))).toBeNull();
  });

  it.each([null, "acct-b"])("lets go of its copy and goes to sign in when told of %s", async (account) => {
    const assign = vi.fn();
    vi.stubGlobal("location", { assign });
    attachAccount("acct-a", (key) => openDeviceStore(key, memoryAdapter()));
    const tab = other();
    tab.postMessage({ account });
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("/signin"));
    expect(await deviceStore()).toBeNull();
    tab.close();
  });

  it("stays when another tab opens the same account", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { assign });
    attachAccount("acct-a", (key) => openDeviceStore(key, memoryAdapter()));
    const tab = other();
    tab.postMessage({ account: "acct-a" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(assign).not.toHaveBeenCalled();
    expect(await deviceStore()).not.toBeNull();
    tab.close();
  });
});
