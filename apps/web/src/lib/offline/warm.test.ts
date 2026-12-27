import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tripDetailFixture, tripSummaryFactory, uuidFrom } from "@tc/factories";
import { tripFirstDataFixture, FIRST_DATA_OVERVIEW_ID } from "@/test-support/tripFirstData";
import { seedFrom } from "@/lib/tripFirstData";
import type { ApiResult } from "@/lib/net";
import { memoryAdapter, openDeviceStore, type DeviceStore, type StoreAdapter } from "@/lib/offline/store";
import { offlinePolicy } from "@/lib/offline/policy";
import { offlineStatus, readSavedRecord, writeSavedRecord } from "@/lib/offline/status";
import { attachDeviceStore, beginWrite, cachedRead, clearQueryCache, endWrite, peekCached, refillFromWrite } from "@/lib/queryCache";
import { accountKeys, tripKeys } from "@/lib/queryKeys";
import { attachAccount, detachAccount, deviceStore } from "@/lib/offline/device";
import { keepSavedTrip, keepSavedTripAfresh, warmSteps, warmTrip } from "@/lib/offline/warm";

const fetchTripDetailMock = vi.fn();
const fetchTripGlobalsMock = vi.fn();
const fetchTripAccessMock = vi.fn();
const fetchPagesMock = vi.fn();
const fetchPageViewMock = vi.fn();
const fetchTripsMock = vi.fn();
vi.mock("@/lib/apiClient", () => ({
  fetchTripDetail: (...a: unknown[]) => fetchTripDetailMock(...a),
  fetchTripGlobals: (...a: unknown[]) => fetchTripGlobalsMock(...a),
  fetchTripAccess: (...a: unknown[]) => fetchTripAccessMock(...a),
  fetchTrips: (...a: unknown[]) => fetchTripsMock(...a),
}));
vi.mock("@/lib/pagesClient", () => ({
  fetchPages: (...a: unknown[]) => fetchPagesMock(...a),
  fetchPageView: (...a: unknown[]) => fetchPageViewMock(...a),
}));

// No caches here: the app's files are `codeSet.test.ts`'s.
vi.mock("@/lib/offline/codeSet", () => ({ saveCodeSet: async () => "current", missingCodeFiles: async () => 0 }));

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
  fetchTripsMock.mockResolvedValue(ok([]));
  fetchPageViewMock.mockImplementation(async (_trip: string, pageId: string) =>
    ok({ page: { ...seed.overview!, id: pageId }, publicToken: null, publishable: true }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  detachAccount();
  for (const mock of [fetchTripDetailMock, fetchTripGlobalsMock, fetchTripAccessMock, fetchPagesMock, fetchPageViewMock, fetchTripsMock]) mock.mockReset();
});

describe("warmTrip", () => {
  it("keeps the whole trip and every notebook page on the device", async () => {
    today("2027-06-11");
    expect(await warmTrip(TRIP, { store })).toBe("warmed");

    const kept = async (key: string) => (await store.read(key))?.value;
    expect(await kept(tripKeys.detail(TRIP))).toEqual(dated());
    expect(await kept(tripKeys.globals(TRIP))).toBeDefined();
    expect(await kept(tripKeys.access(TRIP))).toBeDefined();
    expect(await kept(tripKeys.pages(TRIP))).toBeDefined();
    // Home's list too: the app can be opened on a trip and Home never loaded before the signal goes.
    expect(await kept(accountKeys.trips)).toEqual([]);
    expect(await kept(tripKeys.pageView(TRIP, FIRST_DATA_OVERVIEW_ID))).toMatchObject({ publishable: true });
    // The board's history is outside the policy: not kept, not even read.
    expect(await kept(tripKeys.history(TRIP))).toBeUndefined();
  });

  // The notebook is the large part of a trip, and a warm reads all of it: holding every page body in
  // memory for the life of the tab would grow with every trip opened.
  it("does not hold the notebook's pages in memory, only on the device", async () => {
    today("2027-06-11");
    await warmTrip(TRIP, { store });
    expect(peekCached(tripKeys.pageView(TRIP, FIRST_DATA_OVERVIEW_ID))).toBeUndefined();
    expect(await store.read(tripKeys.pageView(TRIP, FIRST_DATA_OVERVIEW_ID))).not.toBeNull();
  });

  it("asks the browser to keep the copy through a short disk", async () => {
    today("2027-06-11");
    await warmTrip(TRIP, { store });
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it("stops at the first write the device refuses, rather than keep reading", async () => {
    today("2027-06-11");
    let writes = 0;
    const failing: DeviceStore = {
      ...store,
      write: async () => {
        if (++writes === 2) throw new DOMException("full", "QuotaExceededError");
        return true;
      },
    };
    expect(await warmTrip(TRIP, { store: failing })).toBe("full");
    expect(writes).toBe(2);
    // The first notebook page is the second write; the families after it were never read.
    expect(fetchTripAccessMock).not.toHaveBeenCalled();
  });

  // PR 898 review: another tab's account owns the copy, so every write is skipped without an error.
  it("does not call it warmed when another account owns it and nothing was written", async () => {
    today("2027-06-11");
    const adapter = memoryAdapter();
    const mine = await openDeviceStore("acct-a", adapter, () => Date.now());
    await adapter.setAccount("acct-b");
    expect(await warmTrip(TRIP, { store: mine })).toBe("stopped");
  });

  it("does not call it warmed when a read failed part-way", async () => {
    today("2027-06-11");
    fetchTripAccessMock.mockResolvedValue({ ok: false, error: { status: 500, message: "no" } });
    expect(await warmTrip(TRIP, { store })).toBe("stopped");
  });

  it("still calls it warmed when a page was deleted meanwhile (a 404 is not a failure)", async () => {
    today("2027-06-11");
    fetchPageViewMock.mockResolvedValue({ ok: false, error: { status: 404, message: "gone" } });
    expect(await warmTrip(TRIP, { store })).toBe("warmed");
  });

  // PR 899 review: access revoked mid-warm. The pages 403'd and the later steps kept the trip anyway.
  it("keeps nothing of a trip it is refused part-way, and stops reading", async () => {
    today("2027-06-11");
    fetchPageViewMock.mockResolvedValue({ ok: false, error: { status: 403, message: "not yours" } });
    expect(await warmTrip(TRIP, { store })).toBe("dropped");
    expect(await store.read(tripKeys.detail(TRIP))).toBeNull();
    expect(await store.read(tripKeys.pages(TRIP))).toBeNull();
    expect(fetchTripAccessMock).not.toHaveBeenCalled();
  });

  it("waits for a screen's read before each of its own", async () => {
    today("2027-06-11");
    let release: () => void = () => undefined;
    const screenRead = cachedRead(tripKeys.history(TRIP), () => new Promise<ApiResult<null>>((resolve) => (release = () => resolve(ok(null)))));
    const warming = warmTrip(TRIP, { store });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(fetchPagesMock).not.toHaveBeenCalled();
    release();
    await screenRead;
    expect(await warming).toBe("warmed");
  });

  it("does nothing with no signal, so old data is never kept as new", async () => {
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
    expect(await warmTrip(TRIP, { store })).toBe("stopped");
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
      put: async (entry, account) => {
        puts.push(entry.key);
        return base.put(entry, account);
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

  // KI-2026-12-21-d: an older answer still waiting its turn landed over the one just saved.
  it("takes its turn behind the changes already asked of the copy", async () => {
    today("2027-06-11");
    const { page } = ((await fetchPageViewMock(TRIP, FIRST_DATA_OVERVIEW_ID)) as { value: { page: { title: string } } }).value;
    const fresh = ((await fetchPagesMock()) as { value: { pages: object[] } }).value;
    await store.write(tripKeys.pages(TRIP), fresh);
    let answer!: () => void;
    const slow = new Response(
      new ReadableStream({
        start: (out) => {
          answer = () => {
            out.enqueue(new TextEncoder().encode(JSON.stringify({ page: { ...page, title: "Older" } })));
            out.close();
          };
        },
      }),
    );
    refillFromWrite(tripKeys.all(TRIP), slow);
    fetchPagesMock.mockClear();
    const warming = warmTrip(TRIP, { store });
    await vi.waitFor(() => expect(fetchPagesMock).toHaveBeenCalled());
    await settle();
    answer();
    expect(await warming).toBe("warmed");
    await settle();
    expect((await store.read(tripKeys.pages(TRIP)))?.value).toEqual(fresh);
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

  // The warm's read of a page is slow; a save applies meanwhile. The
  // read that returns afterwards is older than the server, and must not be written under a fresh time.
  it("does not keep a read that a write applied during", async () => {
    today("2027-06-11");
    let release: () => void = () => undefined;
    fetchPageViewMock.mockImplementationOnce(async (_trip: string, pageId: string) => {
      await new Promise<void>((resolve) => (release = resolve));
      return ok({ page: { id: pageId }, publicToken: null, publishable: true });
    });
    const warming = warmTrip(TRIP, { store });
    await vi.waitFor(() => expect(fetchPageViewMock).toHaveBeenCalled());
    const overtaken = tripKeys.pageView(TRIP, fetchPageViewMock.mock.calls[0]![1] as string);
    beginWrite(tripKeys.all(TRIP));
    endWrite(tripKeys.all(TRIP));
    release();
    // The page was read and not kept, so the trip is not stamped as saved.
    expect(await warming).toBe("stopped");
    await settle();
    expect(puts).not.toContain(overtaken);
  });
});

describe("a warm joining a screen's read", () => {
  it("still keeps the answer", async () => {
    today("2027-06-11");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const screenRead = cachedRead(tripKeys.access(TRIP), async () => {
      await gate;
      return fetchTripAccessMock();
    });
    const warming = warmTrip(TRIP, { store });
    release();
    await screenRead;
    expect(await warming).toBe("warmed");
    expect(await store.read(tripKeys.access(TRIP))).not.toBeNull();
  });
});

describe("a warm across accounts", () => {
  it("does not join the previous account's warm of the same trip", async () => {
    today("2027-06-11");
    let release: () => void = () => undefined;
    fetchTripDetailMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return ok(dated());
    });
    attachAccount("acct-a", (key) => openDeviceStore(key, memoryAdapter()));
    await deviceStore();
    const first = warmTrip(TRIP);
    await vi.waitFor(() => expect(fetchTripDetailMock).toHaveBeenCalledTimes(1));
    detachAccount();
    attachAccount("acct-b", (key) => openDeviceStore(key, memoryAdapter()));
    await deviceStore();
    // clearQueryCache so the second warm's read is not itself joined to the first's read in flight.
    clearQueryCache();
    const second = warmTrip(TRIP);
    release();
    expect(await first).toBe("skipped");
    expect(await second).toBe("warmed");
    expect(fetchTripDetailMock).toHaveBeenCalledTimes(2);
  });
});

describe("keepSavedTrip", () => {
  const OTHER = "22222222-2222-4222-8222-222222222222";
  const listed = (tripId: string, startDate: string, endDate: string) => tripSummaryFactory.build({ tripId, startDate, endDate });
  let adapter: StoreAdapter;
  const keep = () => keepSavedTrip({ store, pauseMs: 0 });
  const record = () => readSavedRecord(adapter);
  const tripsKept = () => store.tripIds();

  beforeEach(async () => {
    today("2027-06-11");
    adapter = memoryAdapter();
    store = await openDeviceStore("acct-a", adapter, () => Date.now());
    fetchTripsMock.mockResolvedValue(ok([listed(TRIP, "2027-06-10", "2027-06-12")]));
    // A trip the device saved before, which the list no longer chooses.
    await store.write(tripKeys.detail(OTHER), dated());
  });

  it("saves the trip the list chooses, records it whole, and drops the others", async () => {
    await keep();
    expect(await record()).toEqual({ target: TRIP, tripId: TRIP, confirmedAt: Date.now(), missing: null });
    expect(await tripsKept()).toEqual([TRIP]);
    expect((await store.read(tripKeys.pageView(TRIP, FIRST_DATA_OVERVIEW_ID)))?.value).toBeDefined();
  });

  it("keeps the earlier trip, and opens it still, until the new one is whole", async () => {
    await writeSavedRecord(adapter, { target: OTHER, tripId: OTHER, confirmedAt: 1, missing: null }, "acct-a");
    fetchTripsMock.mockResolvedValue(ok([listed(TRIP, "2027-06-10", "2027-06-12"), listed(OTHER, "2027-06-01", "2027-06-02")]));
    fetchPageViewMock.mockResolvedValue({ ok: false, error: { status: 500, message: "no" } });
    await keep();
    expect(await record()).toMatchObject({ target: TRIP, tripId: OTHER, confirmedAt: 1, missing: { pages: 1 } });
    expect((await tripsKept()).sort()).toEqual([TRIP, OTHER].sort());
  });

  // A trip's first open writes to it, which overtakes a page's read.
  it("reads again for a page the first pass did not get", async () => {
    fetchPageViewMock.mockResolvedValueOnce({ ok: false, error: { status: 500, message: "no" } });
    await keep();
    expect(await record()).toMatchObject({ tripId: TRIP, missing: null });
  });

  it("reads a page again only once it has moved", async () => {
    await keep();
    clearQueryCache();
    fetchPageViewMock.mockClear();
    await keep();
    expect(fetchPageViewMock).not.toHaveBeenCalled();

    clearQueryCache();
    const list = seedFrom(tripFirstDataFixture({ trip: dated() })).pages;
    fetchPagesMock.mockResolvedValue(ok({ ...list, pages: list.pages.map((page) => ({ ...page, updatedAt: "2028-01-01T00:00:00.000Z" })) }));
    await keep();
    expect(fetchPageViewMock).toHaveBeenCalled();
  });

  it("says not saved when the device will not store it", async () => {
    store = { ...store, write: async (key) => (key === accountKeys.trips ? true : Promise.reject(new DOMException("full", "QuotaExceededError"))) };
    await keep();
    expect(offlineStatus.getSnapshot().saved).toMatchObject({ target: TRIP, tripId: null, missing: { full: true } });
  });

  it("keeps nothing when no trip is due", async () => {
    fetchTripsMock.mockResolvedValue(ok([]));
    await keep();
    expect(await record()).toMatchObject({ target: null, tripId: null });
    expect(await tripsKept()).toEqual([]);
  });

  it("saves the trip chosen by hand, however far off", async () => {
    await adapter.setChosen(OTHER, "acct-a");
    fetchTripsMock.mockResolvedValue(ok([listed(TRIP, "2027-06-10", "2027-06-12"), listed(OTHER, "2027-07-11", "2027-07-12")]));
    await keep();
    expect(await record()).toMatchObject({ target: OTHER, tripId: OTHER });
    expect(offlineStatus.getSnapshot().chosen).toBe(OTHER);
  });

  it.each([
    ["has ended", [listed(TRIP, "2027-06-10", "2027-06-12"), listed(OTHER, "2027-06-01", "2027-06-02")]],
    ["is no longer listed, deleted or left", [listed(TRIP, "2027-06-10", "2027-06-12")]],
  ])("forgets a chosen trip that %s", async (_why, list) => {
    await adapter.setChosen(OTHER, "acct-a");
    fetchTripsMock.mockResolvedValue(ok(list));
    await keep();
    expect(await adapter.chosen()).toBeNull();
    expect(await record()).toMatchObject({ target: TRIP });
  });

  // PR 917 review: the run that judged the old choice must not erase the new one.
  it("keeps a choice made while the list was out, after the one before it was over", async () => {
    const NEW = "33333333-3333-4333-8333-333333333333";
    await adapter.setChosen(OTHER, "acct-a");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const list = [listed(OTHER, "2027-06-01", "2027-06-02"), listed(NEW, "2027-07-11", "2027-07-12")];
    fetchTripsMock.mockImplementationOnce(async () => (await gate, ok(list)));
    const running = keep();
    await vi.waitFor(() => expect(fetchTripsMock).toHaveBeenCalled());
    await adapter.setChosen(NEW, "acct-a");
    release();
    await running;
    expect(await adapter.chosen()).toBe(NEW);
  });

  it("saves again for a choice made while a save was running", async () => {
    fetchTripsMock.mockResolvedValue(ok([listed(TRIP, "2027-06-10", "2027-06-12"), listed(OTHER, "2027-07-11", "2027-07-12")]));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    fetchTripDetailMock.mockImplementationOnce(async () => (await gate, ok(dated())));
    const first = keep();
    await vi.waitFor(() => expect(fetchTripDetailMock).toHaveBeenCalled());
    await adapter.setChosen(OTHER, "acct-a");
    // The app's own copy is not attached here, so the store is handed to the second save too.
    const second = keepSavedTripAfresh({ store, pauseMs: 0 });
    release();
    await Promise.all([first, second]);
    expect(await record()).toMatchObject({ target: OTHER, tripId: OTHER });
  });

  it("with no signal checks what is there again, and reads nothing", async () => {
    await keep();
    await adapter.remove([tripKeys.pageView(TRIP, FIRST_DATA_OVERVIEW_ID)]);
    fetchTripsMock.mockClear();
    vi.stubGlobal("navigator", { onLine: false });
    await keep();
    expect(await record()).toMatchObject({ tripId: TRIP, missing: { pages: 1 } });
    expect(fetchTripsMock).not.toHaveBeenCalled();
  });

  // PR 916 review: the trip being refreshed is the one recorded as whole, and a refusal removes it.
  it("claims nothing of a saved trip the server now refuses", async () => {
    await keep();
    clearQueryCache();
    fetchTripAccessMock.mockResolvedValue({ ok: false, error: { status: 403, message: "not yours" } });
    await keep();
    expect(await record()).toMatchObject({ target: null, tripId: null, confirmedAt: null });
    expect(offlineStatus.getSnapshot().saved).toMatchObject({ tripId: null, confirmedAt: null });
  });

  // `onLine` is true on a weak signal and behind a captive portal.
  it("checks what is there again when the trip list cannot be read", async () => {
    await keep();
    clearQueryCache();
    await adapter.remove([tripKeys.pageView(TRIP, FIRST_DATA_OVERVIEW_ID)]);
    fetchTripsMock.mockResolvedValue(lost());
    offlineStatus.reset();
    await keep();
    expect(offlineStatus.getSnapshot().saved).toMatchObject({ tripId: TRIP, missing: { pages: 1 } });
  });

  it("still says the device would not store it when checked again", async () => {
    await writeSavedRecord(adapter, { target: TRIP, tripId: TRIP, confirmedAt: 1, missing: { trip: false, pages: 0, files: 0, full: true } }, "acct-a");
    fetchTripsMock.mockResolvedValue(lost());
    await keep();
    expect(await record()).toMatchObject({ missing: { full: true } });
  });

  it("does not call a copy saved that will not outlive the page", async () => {
    store = await openDeviceStore("acct-a", { ...memoryAdapter(), volatile: true }, () => Date.now());
    await keep();
    expect(offlineStatus.getSnapshot().saved).toMatchObject({ target: TRIP, tripId: null, missing: { full: true } });
  });

  // Between the two the status would say the trip is not saved, with a Retry, as the save starts.
  it("says it is saving by the time it names a trip that is not whole", async () => {
    const seen: boolean[] = [];
    const stop = offlineStatus.subscribe(() => {
      const { saved, saving } = offlineStatus.getSnapshot();
      if (saved?.target === TRIP && saved.tripId !== TRIP) seen.push(saving);
    });
    await keep();
    stop();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(false);
  });

  it("reads nothing while a screen's read is out", async () => {
    let release: () => void = () => undefined;
    const screenRead = cachedRead(tripKeys.history(TRIP), () => new Promise<ApiResult<null>>((resolve) => (release = () => resolve(ok(null)))));
    const saving = keep();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(fetchTripsMock).not.toHaveBeenCalled();
    release();
    await Promise.all([screenRead, saving]);
    expect(fetchTripDetailMock).toHaveBeenCalled();
  });
});
