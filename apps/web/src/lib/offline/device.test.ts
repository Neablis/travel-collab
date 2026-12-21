import { afterEach, describe, expect, it, vi } from "vitest";
import { tripDetailFixture } from "@tc/factories";
import { attachAccount, detachAccount, deviceStore } from "@/lib/offline/device";
import { memoryAdapter, openDeviceStore, type StoreAdapter } from "@/lib/offline/store";
import type { ApiResult } from "@/lib/net";
import { cachedRead, clearQueryCache } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";

const TRIP = "11111111-1111-4111-8111-111111111111";

/** A copy another account left behind, with a trip in it. */
async function leftBy(owner: string): Promise<StoreAdapter> {
  const adapter = memoryAdapter();
  const theirs = await openDeviceStore(owner, adapter);
  await theirs.write(tripKeys.detail(TRIP), tripDetailFixture({ tripId: TRIP }));
  return adapter;
}

afterEach(() => {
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
    await storeB.write(tripKeys.detail(TRIP), tripDetailFixture({ tripId: TRIP }));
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
