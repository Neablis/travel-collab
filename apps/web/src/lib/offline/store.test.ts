import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tripDetailFixture, tripSummaryFactory } from "@tc/factories";
import {
  SCHEMA_VERSION,
  memoryAdapter,
  openDeviceStore,
  openIndexedDbAdapter,
  shedDeviceCopy,
  sweepExpired,
  wipeDeviceStore,
  type StoreAdapter,
} from "@/lib/offline/store";
import { accountKeys, tripKeys } from "@/lib/queryKeys";

const TRIP = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

// The same behaviour, whichever way the bytes are held: the in-memory adapter
// is what every other test in the app runs on, so it must not drift from the
// IndexedDB one that ships.
const adapters: [string, () => StoreAdapter][] = [
  ["memory", () => memoryAdapter()],
  ["IndexedDB", () => openIndexedDbAdapter(new IDBFactory())],
];

describe.each(adapters)("the device store on %s", (_name, make) => {
  let adapter: StoreAdapter;
  beforeEach(() => {
    adapter = make();
  });

  it("answers what was written, with when it was saved", async () => {
    const store = await openDeviceStore("acct-a", adapter, () => 1_700_000_000_000);
    const detail = tripDetailFixture({ tripId: TRIP });
    await store.write(tripKeys.detail(TRIP), detail);
    expect(await store.read(tripKeys.detail(TRIP))).toEqual({ value: detail, savedAt: 1_700_000_000_000 });
  });

  it("is still there when the store is opened again by the same account", async () => {
    const first = await openDeviceStore("acct-a", adapter);
    await first.write(tripKeys.detail(TRIP), tripDetailFixture({ tripId: TRIP }));
    const second = await openDeviceStore("acct-a", adapter);
    expect((await second.read(tripKeys.detail(TRIP)))?.value).toMatchObject({ tripId: TRIP });
  });

  it("is wiped when a different account opens it", async () => {
    const first = await openDeviceStore("acct-a", adapter);
    await first.write(tripKeys.detail(TRIP), tripDetailFixture({ tripId: TRIP }));
    const second = await openDeviceStore("acct-b", adapter);
    expect(await second.read(tripKeys.detail(TRIP))).toBeNull();
    // And the first account's copy does not come back when it signs in again.
    const third = await openDeviceStore("acct-a", adapter);
    expect(await third.read(tripKeys.detail(TRIP))).toBeNull();
  });

  // PR 898 review: a tab still open as the first account wrote into the copy the second had claimed.
  it("takes nothing from a store opened for an account that no longer owns the copy", async () => {
    const first = await openDeviceStore("acct-a", adapter);
    const second = await openDeviceStore("acct-b", adapter);
    await first.write(tripKeys.detail(TRIP), tripDetailFixture({ tripId: TRIP }));
    expect(await adapter.keys()).toEqual([]);
    await second.write(tripKeys.detail(TRIP), tripDetailFixture({ tripId: TRIP }));
    expect(await adapter.keys()).toEqual([tripKeys.detail(TRIP)]);
  });

  it("keeps the trip chosen by hand for its account, and empties it with the copy", async () => {
    await openDeviceStore("acct-a", adapter);
    await adapter.setChosen(TRIP, "acct-a");
    expect(await adapter.chosen()).toBe(TRIP);
    // Not the owner's to change, and gone when another account claims the copy.
    await adapter.setChosen(null, "acct-b");
    expect(await adapter.chosen()).toBe(TRIP);
    await openDeviceStore("acct-b", adapter);
    expect(await adapter.chosen()).toBeNull();
  });

  it("keeps the passkey public keys for their account, and empties them with the copy", async () => {
    const mine = [{ credentialId: "c1", alg: -7 as const, jwk: { kty: "EC" } }];
    await openDeviceStore("acct-a", adapter);
    await adapter.setPasskeys(mine, "acct-a");
    await adapter.setPasskeys([], "acct-b");
    expect(await adapter.passkeys()).toEqual(mine);
    // A session that ended without a sign-out empties what was read, these with it.
    await shedDeviceCopy(adapter);
    expect(await adapter.passkeys()).toEqual([]);
    await adapter.setPasskeys(mine, "acct-a");
    await openDeviceStore("acct-b", adapter);
    expect(await adapter.passkeys()).toEqual([]);
  });

  it("forgets the choice when it is handed back", async () => {
    await openDeviceStore("acct-a", adapter);
    await adapter.setChosen(TRIP, "acct-a");
    await adapter.setChosen(null, "acct-a");
    expect(await adapter.chosen()).toBeNull();
  });

  it("drops an entry saved under another schema version, and answers nothing for it", async () => {
    const store = await openDeviceStore("acct-a", adapter);
    await adapter.put({ key: tripKeys.detail(TRIP), value: tripDetailFixture({ tripId: TRIP }), savedAt: 1, schemaVersion: SCHEMA_VERSION + 1 });
    expect(await store.read(tripKeys.detail(TRIP))).toBeNull();
    expect(await adapter.keys()).toEqual([]);
  });

  it("drops an entry that no longer parses with the contracts' schema", async () => {
    const store = await openDeviceStore("acct-a", adapter);
    await adapter.put({ key: tripKeys.detail(TRIP), value: { tripId: TRIP }, savedAt: 1, schemaVersion: SCHEMA_VERSION });
    expect(await store.read(tripKeys.detail(TRIP))).toBeNull();
    expect(await adapter.keys()).toEqual([]);
  });

  it("drops one trip's entries and leaves another's", async () => {
    const store = await openDeviceStore("acct-a", adapter);
    await store.write(tripKeys.detail(TRIP), tripDetailFixture({ tripId: TRIP }));
    await store.write(tripKeys.detail(OTHER), tripDetailFixture({ tripId: OTHER }));
    await store.dropTrip(TRIP);
    expect(await store.read(tripKeys.detail(TRIP))).toBeNull();
    expect((await store.read(tripKeys.detail(OTHER)))?.value).toMatchObject({ tripId: OTHER });
  });

  it("does not keep a key no policy row names", async () => {
    const store = await openDeviceStore("acct-a", adapter);
    await store.write(tripKeys.history(TRIP), { entries: [] });
    await store.write(`trip:${TRIP}:unheard-of`, 1);
    expect(await adapter.keys()).toEqual([]);
  });

  it("wipes everything, the account's marker too", async () => {
    const store = await openDeviceStore("acct-a", adapter);
    await store.write(tripKeys.detail(TRIP), tripDetailFixture({ tripId: TRIP }));
    await wipeDeviceStore(adapter);
    expect(await adapter.keys()).toEqual([]);
    expect(await adapter.account()).toBeNull();
  });
});

// A future version of the app opens version 2; a tab still holding version 1 open would block
// that upgrade for as long as it lives, and the new tab's store would never open.
describe("the IndexedDB adapter and a newer version", () => {
  it("lets another tab upgrade the database instead of holding it open", async () => {
    const factory = new IDBFactory();
    const adapter = openIndexedDbAdapter(factory);
    await adapter.account();
    const upgraded = await new Promise<string>((resolve) => {
      const request = factory.open("tc-device", 2);
      request.onsuccess = () => resolve("upgraded");
      request.onblocked = () => resolve("blocked");
    });
    expect(upgraded).toBe("upgraded");
  });
});

// PR 912, on a real phone: the copy was "not read" and screens drew skeletons for ever.
describe("a database that does not answer as it should", () => {
  afterEach(() => vi.useRealTimers());

  /** An `open` the test answers by hand, or never. */
  function stuck() {
    const requests: Record<string, (() => void) | undefined | object>[] = [];
    const open = vi.fn(() => {
      const request = {} as Record<string, (() => void) | undefined | object>;
      requests.push(request);
      return request;
    });
    return { factory: { open } as unknown as IDBFactory, open, requests };
  }

  /** What `call` came to after `ms`, or "still waiting". */
  async function after(ms: number, call: Promise<unknown>): Promise<string> {
    let came = "still waiting";
    void call.then(
      () => (came = "answered"),
      (error: Error) => (came = `${error.name}: ${error.message}`),
    );
    await vi.advanceTimersByTimeAsync(ms);
    return came;
  }

  it("fails, saying it timed out, where the open is never answered", async () => {
    vi.useFakeTimers();
    const { factory } = stuck();
    expect(await after(10_000, openIndexedDbAdapter(factory).account())).toMatch(/^TimeoutError: .*opening/);
  });

  it("says the open is blocked, and closes a connection that arrives too late", async () => {
    vi.useFakeTimers();
    const { factory, requests } = stuck();
    const call = openIndexedDbAdapter(factory).account();
    (requests[0]!.onblocked as () => void)();
    expect(await after(10_000, call)).toMatch(/^TimeoutError: .*blocked/);
    const close = vi.fn();
    requests[0]!.result = { close };
    (requests[0]!.onsuccess as () => void)();
    expect(close).toHaveBeenCalled();
  });

  it("opens again after one that was never answered", async () => {
    vi.useFakeTimers();
    const { factory, open } = stuck();
    const adapter = openIndexedDbAdapter(factory);
    await after(10_000, adapter.account());
    await after(0, adapter.account());
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("does not try again for a call it has already reported as timed out", async () => {
    vi.useFakeTimers();
    let fail: ((error: Error) => void) | undefined;
    const transaction = vi.fn(() => {
      const tx = {} as Record<string, unknown>;
      const request = {} as Record<string, unknown>;
      fail = (error) => (Object.assign(request, { error }), (request.onerror as () => void)());
      tx.objectStore = () => ({ get: () => request });
      return tx;
    });
    const { factory, open, requests } = stuck();
    const call = openIndexedDbAdapter(factory).account();
    requests[0]!.result = { transaction, close: vi.fn() };
    (requests[0]!.onsuccess as () => void)();
    expect(await after(10_000, call)).toMatch(/^TimeoutError: /);
    fail!(new DOMException("lost", "UnknownError"));
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(1);
  });

  // One caller's timeout drops the connection the others are still waiting on.
  it("opens afresh for a caller whose connection another gave up on", async () => {
    vi.useFakeTimers();
    const { factory, open, requests } = stuck();
    const adapter = openIndexedDbAdapter(factory);
    void adapter.account().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(3_000);
    void adapter.keys().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(2_000);
    requests[0]!.result = { close: vi.fn() };
    (requests[0]!.onsuccess as () => void)();
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("holds one connection however many adapters the app makes", async () => {
    const factory = new IDBFactory();
    const open = vi.spyOn(factory, "open");
    for (let n = 0; n < 3; n += 1) await openIndexedDbAdapter(factory).account();
    expect(open).toHaveBeenCalledTimes(1);
  });

  // iOS drops an installed app's connections while it is in the background.
  it("reconnects where the browser has closed the connection under it", async () => {
    const factory = new IDBFactory();
    const open = vi.spyOn(factory, "open");
    const adapter = openIndexedDbAdapter(factory);
    await adapter.setAccount("acct-a");
    (open.mock.results[0]!.value as IDBOpenDBRequest).result.close();
    expect(await adapter.account()).toBe("acct-a");
  });
});

describe("sweeping the copy", () => {
  it("leaves a trip chosen by hand, however far off", async () => {
    const adapter = memoryAdapter();
    const store = await openDeviceStore("acct", adapter);
    await store.write(accountKeys.trips, [tripSummaryFactory.build({ tripId: TRIP, startDate: "2027-07-11", endDate: "2027-07-12" })]);
    await store.write(tripKeys.detail(TRIP), tripDetailFixture({ tripId: TRIP }));
    await adapter.setChosen(TRIP, "acct");
    await sweepExpired(store, { at: Date.parse("2027-06-11T12:00:00Z") });
    expect(await store.tripIds()).toEqual([TRIP]);
  });
});

// The demo reset removes every key (`ALL_KEYS`), by way of `dropUnder`.
describe("dropping everything a write removed", () => {
  it("keeps words still waiting to be sent, and the refusals", async () => {
    const adapter = memoryAdapter();
    const store = await openDeviceStore("acct", adapter);
    for (const key of ["trip:t:detail", "outbox:trip:t:page:p#1", "conflict:trip:t:page:p"]) {
      await adapter.put({ key, value: {}, savedAt: 0, schemaVersion: SCHEMA_VERSION });
    }
    await store.dropUnder("");
    expect(await adapter.keys()).toEqual(["outbox:trip:t:page:p#1", "conflict:trip:t:page:p"]);
  });
});

describe("a session that ended without a sign-out", () => {
  const row = (key: string) => ({ key, value: {}, savedAt: 1, schemaVersion: SCHEMA_VERSION });

  it("keeps unsent words for their author, and another account opening the copy removes them", async () => {
    const adapter = memoryAdapter();
    await openDeviceStore("acct-a", adapter);
    for (const key of [tripKeys.detail(TRIP), "outbox:k#1", "conflict:c"]) await adapter.put(row(key));

    await shedDeviceCopy(adapter);
    expect((await adapter.keys()).sort()).toEqual(["conflict:c", "outbox:k#1"]);
    await openDeviceStore("acct-a", adapter);
    expect(await adapter.keys()).toHaveLength(2);

    await openDeviceStore("acct-b", adapter);
    expect(await adapter.keys()).toEqual([]);
  });
});
