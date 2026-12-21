import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tripDetailFixture, uuidFrom } from "@tc/factories";
import { attachAccount, detachAccount, deviceStore } from "@/lib/offline/device";
import { memoryAdapter, openDeviceStore, type StoreAdapter } from "@/lib/offline/store";
import type { ApiResult } from "@/lib/net";
import { cachedRead, clearQueryCache } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";

const TRIP = "11111111-1111-4111-8111-111111111111";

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
  it("drops a trip past its window that was never opened again, and keeps one inside it", async () => {
    vi.setSystemTime(new Date("2027-06-16T12:00:00Z"));
    const adapter = memoryAdapter();
    const mine = await openDeviceStore("acct-a", adapter);
    // Ended 4 days ago, and 2 days ago.
    for (const [id, last] of [[TRIP, "2027-06-12"], [OTHER, "2027-06-14"]] as const) {
      await mine.write(tripKeys.detail(id), endingOn(id, last));
      await mine.write(tripKeys.pages(id), { pages: [], viewerId: null });
    }
    attachAccount("acct-a", (key) => openDeviceStore(key, adapter));
    await deviceStore();
    expect((await adapter.keys()).sort()).toEqual([tripKeys.detail(OTHER), tripKeys.pages(OTHER)].sort());
  });

  it("drops what a trip left with no detail to say whether it is in the window", async () => {
    const adapter = memoryAdapter();
    const mine = await openDeviceStore("acct-a", adapter);
    await mine.write(tripKeys.pages(TRIP), { pages: [], viewerId: null });
    attachAccount("acct-a", (key) => openDeviceStore(key, adapter));
    await deviceStore();
    expect(await adapter.keys()).toEqual([]);
  });
});
