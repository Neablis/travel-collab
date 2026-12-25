import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tripDetailFixture, uuidFrom } from "@tc/factories";
import { memoryAdapter, openDeviceStore } from "@/lib/offline/store";
import { offlineStatus } from "@/lib/offline/status";
import { tripFirstDataFixture } from "@/test-support/tripFirstData";
import { attachDeviceStore, peekCached, subscribeQueryCache } from "@/lib/queryCache";
import { coverKeys, tripKeys } from "@/lib/queryKeys";
import { primeTripSeed, seedFrom } from "./tripFirstData";

// The query cache is a module, so on the server one instance serves every
// request: a prime there would hand one reader's trip to whoever next asked
// for the same key. `primeTripSeed` refuses without a window, whatever its
// caller checked. This file runs in node, so each test says which side it is.
describe("primeTripSeed", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("stores nothing on the server", () => {
    const seed = seedFrom(tripFirstDataFixture());
    vi.stubGlobal("window", undefined);
    primeTripSeed(seed.detail.tripId, seed);
    vi.unstubAllGlobals();
    expect(peekCached(tripKeys.detail(seed.detail.tripId))).toBeUndefined();
    expect(peekCached(coverKeys.trip(seed.detail.tripId))).toBeUndefined();
  });

  it("stores every read the board makes, in a browser", () => {
    const seed = seedFrom(tripFirstDataFixture());
    const tripId = seed.detail.tripId;
    offlineStatus.setSaved({ target: tripId, tripId: null, confirmedAt: null, missing: null });
    vi.stubGlobal("window", {});
    primeTripSeed(tripId, seed);
    expect(peekCached(tripKeys.detail(tripId))).toBe(seed.detail);
    expect(peekCached(tripKeys.history(tripId))).toBe(seed.history);
    expect(peekCached(tripKeys.access(tripId))).toBe(seed.access);
    expect(peekCached(coverKeys.trip(tripId))).toBe(seed.cover);
    expect(peekCached(tripKeys.pages(tripId))).toBe(seed.pages);
    expect(peekCached(tripKeys.page(tripId, seed.overview!.id))).toBe(seed.overview);
    expect(peekCached(tripKeys.globals(tripId))).toBe(seed.globals);
  });

  // It runs during `TripProvider`'s render. A subscriber told then (the
  // loading skeleton's cover peek) would be updated while another component
  // renders, which React reports and refuses to batch.
  it("tells no subscriber, since it runs during a render", () => {
    const seed = seedFrom(tripFirstDataFixture());
    const heard = vi.fn();
    const unsubscribe = subscribeQueryCache(heard);
    vi.stubGlobal("window", {});
    primeTripSeed(seed.detail.tripId, seed);
    unsubscribe();
    expect(peekCached(tripKeys.detail(seed.detail.tripId))).toBe(seed.detail);
    expect(heard).not.toHaveBeenCalled();
  });
});

// M69 part 8: a trip opened from the server's first data is kept on the device
// like any other read (ADR-098), so the board it opened can be read with no
// signal. The priming goes through the cache's own `primeCached`, so this holds
// the seed to that path: a seed that skipped it would be on screen and not saved.
describe("primeTripSeed with a device copy attached", () => {
  const underway = tripDetailFixture({
    days: [
      { dayId: uuidFrom(1), activityIds: [], date: "2027-06-10", costSubtotal: 0 },
      { dayId: uuidFrom(2), activityIds: [], date: "2027-06-12", costSubtotal: 0 },
    ],
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-06-11T12:00:00Z"));
    offlineStatus.reset();
  });
  afterEach(() => {
    vi.useRealTimers();
    attachDeviceStore(null);
    offlineStatus.reset();
  });

  it("keeps what the board reads of the saved trip", async () => {
    const store = await openDeviceStore("acct-a", memoryAdapter(), () => Date.now());
    attachDeviceStore(store);
    const seed = seedFrom(tripFirstDataFixture({ trip: underway }));
    const tripId = seed.detail.tripId;
    offlineStatus.setSaved({ target: tripId, tripId: null, confirmedAt: null, missing: null });
    vi.stubGlobal("window", {});
    primeTripSeed(tripId, seed);
    vi.unstubAllGlobals();

    // Device writes go one at a time, so wait for all four rather than for one of them.
    const keys = [tripKeys.detail, tripKeys.globals, tripKeys.access, tripKeys.pages].map((key) => key(tripId));
    const entries = () => Promise.all(keys.map((key) => store.read(key)));
    await vi.waitFor(async () => expect(await entries()).not.toContain(null));
    expect((await store.read(tripKeys.detail(tripId)))?.value).toEqual(seed.detail);
    expect((await store.read(tripKeys.access(tripId)))?.value).toEqual(seed.access);
    expect((await store.read(tripKeys.pages(tripId)))?.value).toEqual(seed.pages);
    // The history is outside the policy: on the board, not on the device.
    expect(await store.read(tripKeys.history(tripId))).toBeNull();
  });

  it("keeps nothing of a trip that is not the saved one", async () => {
    const store = await openDeviceStore("acct-a", memoryAdapter(), () => Date.now());
    attachDeviceStore(store);
    const seed = seedFrom(tripFirstDataFixture());
    vi.stubGlobal("window", {});
    primeTripSeed(seed.detail.tripId, seed);
    vi.unstubAllGlobals();
    await vi.advanceTimersByTimeAsync(0);
    expect(await store.read(tripKeys.detail(seed.detail.tripId))).toBeNull();
  });
});
