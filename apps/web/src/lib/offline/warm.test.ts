import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tripDetailFixture, uuidFrom } from "@tc/factories";
import { tripFirstDataFixture, FIRST_DATA_OVERVIEW_ID } from "@/test-support/tripFirstData";
import { seedFrom } from "@/lib/tripFirstData";
import type { ApiResult } from "@/lib/net";
import { memoryAdapter, openDeviceStore, type DeviceStore, type StoreAdapter } from "@/lib/offline/store";
import { offlinePolicy } from "@/lib/offline/policy";
import { offlineStatus } from "@/lib/offline/status";
import { attachDeviceStore, clearQueryCache } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";
import { attachAccount, detachAccount } from "@/lib/offline/device";
import { warmSteps, warmTrip } from "@/lib/offline/warm";

const fetchTripDetailMock = vi.fn();
const fetchTripGlobalsMock = vi.fn();
const fetchTripAccessMock = vi.fn();
const fetchPagesMock = vi.fn();
const fetchPageViewMock = vi.fn();
vi.mock("@/lib/apiClient", () => ({
  fetchTripDetail: (...a: unknown[]) => fetchTripDetailMock(...a),
  fetchTripGlobals: (...a: unknown[]) => fetchTripGlobalsMock(...a),
  fetchTripAccess: (...a: unknown[]) => fetchTripAccessMock(...a),
}));
vi.mock("@/lib/pagesClient", () => ({
  fetchPages: (...a: unknown[]) => fetchPagesMock(...a),
  fetchPageView: (...a: unknown[]) => fetchPageViewMock(...a),
}));

const TRIP = "11111111-1111-4111-8111-111111111111";
const ok = <T,>(value: T): ApiResult<T> => ({ ok: true, value });
const lost = (): ApiResult<never> => ({ ok: false, error: { status: 0, message: "Network error" } });

/** A trip dated 2027-06-10 to 2027-06-12; "today" is set per test. */
const dated = () =>
  tripDetailFixture({
    tripId: TRIP,
    days: [
      { dayId: uuidFrom(1), activityIds: [], date: "2027-06-10", costSubtotal: 0 },
      { dayId: uuidFrom(2), activityIds: [], date: "2027-06-12", costSubtotal: 0 },
    ],
  });

const today = (date: string) => vi.setSystemTime(new Date(`${date}T12:00:00Z`));

let store: DeviceStore;
let persist: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clearQueryCache();
  offlineStatus.reset();
  store = await openDeviceStore("acct-a", memoryAdapter(), () => Date.now());
  persist = vi.fn(async () => true);
  vi.stubGlobal("navigator", { onLine: true, storage: { persist } });

  const seed = seedFrom(tripFirstDataFixture({ trip: dated() }));
  fetchTripDetailMock.mockResolvedValue(ok(dated()));
  fetchTripGlobalsMock.mockResolvedValue(ok(seed.globals));
  fetchTripAccessMock.mockResolvedValue(ok(seed.access));
  fetchPagesMock.mockResolvedValue(ok(seed.pages));
  fetchPageViewMock.mockImplementation(async (_trip: string, pageId: string) =>
    ok({ page: { ...seed.overview!, id: pageId }, publicToken: null, publishable: true }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  detachAccount();
  for (const mock of [fetchTripDetailMock, fetchTripGlobalsMock, fetchTripAccessMock, fetchPagesMock, fetchPageViewMock]) mock.mockReset();
});

describe("warmTrip", () => {
  it("keeps the whole trip and every notebook page on the device, and says when", async () => {
    today("2027-06-11");
    expect(await warmTrip(TRIP, { store })).toBe("warmed");

    const kept = async (key: string) => (await store.read(key))?.value;
    expect(await kept(tripKeys.detail(TRIP))).toEqual(dated());
    expect(await kept(tripKeys.globals(TRIP))).toBeDefined();
    expect(await kept(tripKeys.access(TRIP))).toBeDefined();
    expect(await kept(tripKeys.pages(TRIP))).toBeDefined();
    expect(await kept(tripKeys.pageView(TRIP, FIRST_DATA_OVERVIEW_ID))).toMatchObject({ publishable: true });
    // The board's history is outside the policy: not kept, not even read.
    expect(await kept(tripKeys.history(TRIP))).toBeUndefined();
    expect(offlineStatus.getSnapshot().savedAt[TRIP]).toBe(Date.now());
  });

  it("asks the browser to keep the copy through a short disk", async () => {
    today("2027-06-11");
    await warmTrip(TRIP, { store });
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: "3 days after its end", date: "2027-06-15", kept: true },
    { label: "4 days after its end", date: "2027-06-16", kept: false },
  ])("a trip $label is kept: $kept", async ({ date, kept }) => {
    today(date);
    // The copy was made while the trip was under way.
    await store.write(tripKeys.detail(TRIP), dated());
    await store.write(tripKeys.pages(TRIP), { pages: [], viewerId: null });

    expect(await warmTrip(TRIP, { store })).toBe(kept ? "warmed" : "dropped");

    expect((await store.read(tripKeys.pages(TRIP))) !== null).toBe(kept);
    // A trip dropped is not re-filled, and not asked to be kept either.
    expect(persist).toHaveBeenCalledTimes(kept ? 1 : 0);
  });

  it("stops at the first write the device refuses, rather than keep reading", async () => {
    today("2027-06-11");
    let writes = 0;
    const failing: DeviceStore = {
      ...store,
      write: async () => {
        if (++writes === 2) throw new DOMException("full", "QuotaExceededError");
      },
    };
    expect(await warmTrip(TRIP, { store: failing })).toBe("stopped");
    expect(writes).toBe(2);
    // The first notebook page is the second write; the families after it were never read.
    expect(fetchTripAccessMock).not.toHaveBeenCalled();
    expect(offlineStatus.getSnapshot().savedAt[TRIP]).toBeUndefined();
  });

  it("does nothing with no signal, so old data is never stamped as new", async () => {
    today("2027-06-11");
    vi.stubGlobal("navigator", { onLine: false, storage: { persist } });
    expect(await warmTrip(TRIP, { store })).toBe("skipped");
    expect(fetchTripDetailMock).not.toHaveBeenCalled();
  });

  it("does nothing when no copy is attached for this account", async () => {
    today("2027-06-11");
    expect(await warmTrip(TRIP)).toBe("skipped");
    expect(fetchTripDetailMock).not.toHaveBeenCalled();
  });

  it("is answered by the server only, never by the copy it is filling", async () => {
    today("2027-06-11");
    await warmTrip(TRIP, { store });
    attachDeviceStore(store);
    clearQueryCache();
    fetchTripDetailMock.mockResolvedValue(lost());
    const before = (await store.read(tripKeys.detail(TRIP)))!.savedAt;
    vi.setSystemTime(Date.now() + 60_000);
    expect(await warmTrip(TRIP, { store })).toBe("skipped");
    expect((await store.read(tripKeys.detail(TRIP)))!.savedAt).toBe(before);
  });
});

describe("the warm steps", () => {
  // The steps live beside the policy table, not in it, because a step holds a
  // fetcher and those import the cache, which imports the table: a cycle. The
  // price is two lists to keep in step, so this holds them to each other.
  it("has a step for every family the policy marks warm, and no step for any other", () => {
    const warm = offlinePolicy.filter((r) => r.warm).map((r) => r.family);
    expect(Object.keys(warmSteps).sort()).toEqual(warm.sort());
  });
});

describe("a warm with a copy attached", () => {
  let puts: string[];
  let adapter: StoreAdapter;
  beforeEach(async () => {
    puts = [];
    const base = memoryAdapter();
    adapter = {
      ...base,
      put: async (entry) => {
        puts.push(entry.key);
        await base.put(entry);
      },
    };
    store = await openDeviceStore("acct-a", adapter, () => Date.now());
    attachDeviceStore(store);
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("writes each key once, however many reads and steps touch it", async () => {
    today("2027-06-11");
    expect(await warmTrip(TRIP, { store })).toBe("warmed");
    await settle();
    expect(puts.filter((key, at) => puts.indexOf(key) !== at)).toEqual([]);
    expect(puts).toContain(tripKeys.pages(TRIP));
  });

  it("writes nothing after the copy is detached, as a sign-out does mid-warm", async () => {
    today("2027-06-11");
    attachAccount("acct-a", async () => store);
    let release: () => void = () => undefined;
    fetchPageViewMock.mockImplementation(async (_trip: string, pageId: string) => {
      await new Promise<void>((resolve) => (release = resolve));
      return ok({ page: { id: pageId }, publicToken: null, publishable: true });
    });
    const warming = warmTrip(TRIP);
    await vi.waitFor(() => expect(fetchPageViewMock).toHaveBeenCalled());
    detachAccount();
    await adapter.clear();
    release();
    expect(await warming).toBe("skipped");
    await settle();
    expect(await adapter.keys()).toEqual([]);
  });

  it("joins a warm of the same trip already running instead of reading it all again", async () => {
    today("2027-06-11");
    const [a, b] = await Promise.all([warmTrip(TRIP, { store }), warmTrip(TRIP, { store })]);
    expect([a, b]).toEqual(["warmed", "warmed"]);
    await settle();
    // A second warm running alongside would write every key again.
    expect(puts.filter((key, at) => puts.indexOf(key) !== at)).toEqual([]);
  });
});
