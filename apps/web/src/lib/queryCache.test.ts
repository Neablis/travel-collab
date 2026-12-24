import { clearSendFailures, OPT_OUT_REASON, retryFailedSends, send } from "@/lib/net";
import { leaveTrip, removeGuest, revokeTripInvite, sendTripCommand } from "@/lib/apiClient";
import { deletePage } from "@/lib/pagesClient";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEDUPE,
  applyOptimistic,
  holdLatest,
  peekLatest,
  beginWrite,
  cachedRead,
  clearQueryCache,
  endWrite,
  invalidate,
  peekCached,
  primeCached,
  subscribeQueryCache,
  writesSettled,
  attachDeviceStore,
  setShellReads,
  refillFromWrite,
} from "@/lib/queryCache";
import { accountKeys, tripKeys } from "@/lib/queryKeys";
import type { ApiResult } from "@/lib/apiClient";
import { memoryAdapter, openDeviceStore, type DeviceStore, type StoreAdapter } from "@/lib/offline/store";
import { offlineStatus } from "@/lib/offline/status";
import { registerPolicyRow } from "@/lib/offline/policy";
import { TripGlobals } from "@tc/contracts";
import { pageFixture, tripAccessFixture, tripDetailFixture, uuidFrom } from "@tc/factories";

const TRIP = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

/** A reader that counts its calls, so "did this hit the network" is assertable. */
function reader<T>(value: T) {
  const calls = { count: 0 };
  const read = (): Promise<ApiResult<T>> => {
    calls.count += 1;
    return Promise.resolve({ ok: true, value });
  };
  return { read, calls };
}

/** A reader that resolves only when you tell it to — for the in-flight cases. */
function deferredReader<T>(value: T) {
  const calls = { count: 0 };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = async (): Promise<ApiResult<T>> => {
    calls.count += 1;
    await gate;
    return { ok: true, value };
  };
  return { read, calls, release: () => release() };
}

beforeEach(() => {
  clearQueryCache();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  clearQueryCache();
});

describe("cachedRead", () => {
  it("reuses a stored result inside the window instead of reading again", async () => {
    const { read, calls } = reader({ name: "Japan" });

    const first = await cachedRead(tripKeys.detail(TRIP), read);
    const second = await cachedRead(tripKeys.detail(TRIP), read);

    expect(calls.count).toBe(1);
    expect(first).toEqual({ ok: true, value: { name: "Japan" } });
    expect(second).toEqual(first);
  });

  it("reads again once the window has passed", async () => {
    const { read, calls } = reader({ name: "Japan" });

    await cachedRead(tripKeys.detail(TRIP), read, { dedupeMs: DEDUPE.NAVIGATION });
    vi.advanceTimersByTime(DEDUPE.NAVIGATION + 1);
    await cachedRead(tripKeys.detail(TRIP), read, { dedupeMs: DEDUPE.NAVIGATION });

    expect(calls.count).toBe(2);
  });

  it("joins an identical read already in flight rather than duplicating it", async () => {
    const { read, calls, release } = deferredReader({ name: "Japan" });

    const a = cachedRead(tripKeys.detail(TRIP), read);
    const b = cachedRead(tripKeys.detail(TRIP), read);
    release();

    expect(await a).toEqual(await b);
    expect(calls.count).toBe(1);
  });

  it("keys are per-resource — one trip's detail is not another's", async () => {
    const one = reader({ name: "Japan" });
    const two = reader({ name: "Peru" });

    const a = await cachedRead(tripKeys.detail(TRIP), one.read);
    const b = await cachedRead(tripKeys.detail(OTHER), two.read);

    expect(a).toEqual({ ok: true, value: { name: "Japan" } });
    expect(b).toEqual({ ok: true, value: { name: "Peru" } });
  });

  // The retry trap: a cached `ok: false` makes "Try again" a no-op for the
  // rest of the window, which is worse than the failure it caches.
  it("never stores a failure, so an immediate retry really retries", async () => {
    const calls = { count: 0 };
    const read = async (): Promise<ApiResult<{ name: string }>> => {
      calls.count += 1;
      return calls.count === 1
        ? { ok: false, error: { status: 500, message: "boom" } }
        : { ok: true, value: { name: "Japan" } };
    };

    const failed = await cachedRead(tripKeys.detail(TRIP), read);
    const retried = await cachedRead(tripKeys.detail(TRIP), read);

    expect(failed.ok).toBe(false);
    expect(retried).toEqual({ ok: true, value: { name: "Japan" } });
    expect(calls.count).toBe(2);
  });

  it("resolves rather than rejects when the reader throws", async () => {
    const result = await cachedRead(tripKeys.detail(TRIP), () => {
      throw new Error("offline");
    });

    expect(result).toEqual({ ok: false, error: { status: 0, message: "offline" } });
  });
});

describe("write scopes", () => {
  // What `beginWrite`'s clear does not cover on its own, and therefore the
  // only thing pinning the suspend-caching half of a write scope.
  //
  // Two components can mount during one write — `TripProvider` and
  // `NextTripHero` read the same `TripDetail`. If the first read goes out
  // before the server has applied the command and the second after, caching
  // the first would hand the second an answer the write has already falsified,
  // with nothing left to correct it.
  it("does not serve a second read the answer a mid-write read came back with", async () => {
    const early = reader({ name: "server had not applied it yet" });
    const late = reader({ name: "server has applied it" });

    beginWrite(tripKeys.all(TRIP));
    await cachedRead(tripKeys.detail(TRIP), early.read);
    const second = await cachedRead(tripKeys.detail(TRIP), late.read);
    endWrite(tripKeys.all(TRIP));

    expect(second).toEqual({ ok: true, value: { name: "server has applied it" } });
    expect(late.calls.count).toBe(1);
  });

  // Isolates `beginWrite`'s CLEAR, specifically its detach half: a read already
  // on the wire when the command was sent is pre-write by definition, and a
  // read arriving afterwards must not be handed it.
  it("does not let a read after the write join one that was in flight before it", async () => {
    const preWrite = deferredReader({ name: "before the command" });
    const fresh = reader({ name: "asked again" });

    const pending = cachedRead(tripKeys.detail(TRIP), preWrite.read);
    beginWrite(tripKeys.all(TRIP));
    const after = cachedRead(tripKeys.detail(TRIP), fresh.read);
    preWrite.release();
    endWrite(tripKeys.all(TRIP));

    expect(await after).toEqual({ ok: true, value: { name: "asked again" } });
    expect(fresh.calls.count).toBe(1);
    await pending;
  });

  // Overlapping writes: a page autosave and a command can be open at once, so
  // the scope is counted rather than a flag. The first `endWrite` must not
  // re-enable caching while the second write is still out.
  it("stays suspended until the LAST overlapping write closes", async () => {
    const early = reader({ name: "mid-write" });
    const late = reader({ name: "settled" });

    beginWrite(tripKeys.all(TRIP));
    beginWrite(tripKeys.all(TRIP));
    endWrite(tripKeys.all(TRIP)); // one closes; one is still open

    // Both of these happen while that second write is still outstanding, so
    // the first must not be stored for the second to be served. A scope kept
    // as a flag rather than a count reopens here and they share.
    await cachedRead(tripKeys.detail(TRIP), early.read);
    const second = await cachedRead(tripKeys.detail(TRIP), late.read);
    endWrite(tripKeys.all(TRIP));

    expect(second).toEqual({ ok: true, value: { name: "settled" } });
    expect(late.calls.count).toBe(1);
  });
});

describe("invalidate", () => {
  it("drops every key under the prefix in one call", async () => {
    const detail = reader({ name: "Japan" });
    const pages = reader({ pages: [] });
    await cachedRead(tripKeys.detail(TRIP), detail.read);
    await cachedRead(tripKeys.pages(TRIP), pages.read);

    invalidate(tripKeys.all(TRIP));

    await cachedRead(tripKeys.detail(TRIP), detail.read);
    await cachedRead(tripKeys.pages(TRIP), pages.read);
    expect(detail.calls.count).toBe(2);
    expect(pages.calls.count).toBe(2);
  });

  it("leaves another trip's cache alone", async () => {
    const mine = reader({ name: "Japan" });
    const theirs = reader({ name: "Peru" });
    await cachedRead(tripKeys.detail(TRIP), mine.read);
    await cachedRead(tripKeys.detail(OTHER), theirs.read);

    invalidate(tripKeys.all(TRIP));

    await cachedRead(tripKeys.detail(TRIP), mine.read);
    await cachedRead(tripKeys.detail(OTHER), theirs.read);
    expect(mine.calls.count).toBe(2);
    expect(theirs.calls.count).toBe(1);
  });

  // The race the generation counter exists for. Without it, the pre-command
  // read lands after the write and is cached, and the next mount inside the
  // window serves a board that has silently reverted the edit.
  // CodeRabbit, PR #175: stopping the stale read from STORING was only half of
  // it. The promise stayed in `inFlight`, so a read starting after the write
  // JOINED the pre-write request and got its answer directly — the cache never
  // had to be involved. Invalidation has to detach, not just mark.
  it("a read starting after a write does not join the pre-write request still in flight", async () => {
    const stale = deferredReader({ name: "before the command" });
    const fresh = reader({ name: "after the command" });

    const pending = cachedRead(tripKeys.detail(TRIP), stale.read);
    invalidate(tripKeys.all(TRIP)); // the command lands mid-read
    // Starts while the pre-write read is STILL pending — this is the case the
    // first version of this suite stepped over by awaiting the stale read first.
    const after = cachedRead(tripKeys.detail(TRIP), fresh.read);
    stale.release();

    expect(await after).toEqual({ ok: true, value: { name: "after the command" } });
    expect(fresh.calls.count).toBe(1);
    await pending;
  });

  // The `finally` guard, which the two cases above do not reach. Once
  // invalidation DETACHES, a superseded request can still finish afterwards —
  // and if its cleanup deleted the slot unconditionally it would evict the
  // newer read that replaced it. Nothing breaks visibly; the cache just stops
  // de-duplicating, and every later reader starts its own request.
  it("a detached request finishing late does not evict the read that replaced it", async () => {
    const stale = deferredReader({ name: "before the command" });
    const fresh = deferredReader({ name: "after the command" });

    const pending = cachedRead(tripKeys.detail(TRIP), stale.read);
    invalidate(tripKeys.all(TRIP));
    const replacement = cachedRead(tripKeys.detail(TRIP), fresh.read);
    stale.release(); // the detached request lands while `replacement` is still open
    await pending;

    // A third reader arriving now must JOIN `replacement`, not start a second
    // request — which it can only do if `replacement` still holds the slot.
    const joiner = cachedRead(tripKeys.detail(TRIP), fresh.read);
    fresh.release();

    expect(await joiner).toEqual({ ok: true, value: { name: "after the command" } });
    expect(fresh.calls.count).toBe(1);
    await replacement;
  });

  // CodeRabbit, PR #175: `clearQueryCache` reset the per-key generation counter
  // to zero, and a read that started before the clear had captured zero — so it
  // compared equal and repopulated the cache it was supposed to have been
  // flushed out of. `resetDemoData` is the live caller: it deletes every trip
  // the account has, and this let a deleted one come straight back.
  it("a read that was in flight when the cache was cleared does not repopulate it", async () => {
    const stale = deferredReader({ name: "before the reset" });
    const fresh = reader({ name: "after the reset" });

    const pending = cachedRead(tripKeys.detail(TRIP), stale.read);
    clearQueryCache();
    stale.release();
    await pending;

    const next = await cachedRead(tripKeys.detail(TRIP), fresh.read);
    expect(next).toEqual({ ok: true, value: { name: "after the reset" } });
    expect(fresh.calls.count).toBe(1);
  });

  it("stops a read that was already in flight from storing its stale answer", async () => {
    const stale = deferredReader({ name: "before the command" });
    const fresh = reader({ name: "after the command" });

    const inFlight = cachedRead(tripKeys.detail(TRIP), stale.read);
    invalidate(tripKeys.all(TRIP)); // the command lands mid-read
    stale.release();
    await inFlight;

    const next = await cachedRead(tripKeys.detail(TRIP), fresh.read);
    expect(next).toEqual({ ok: true, value: { name: "after the command" } });
    expect(fresh.calls.count).toBe(1);
  });
});

// Trip settings' sections remount on every open of the sheet; this is what
// they paint from while `cachedRead` revalidates.
describe("peekCached", () => {
  it("answers the last stored value past the window, and nothing a write has invalidated", async () => {
    await cachedRead(tripKeys.access(TRIP), reader({ members: 2 }).read);
    vi.advanceTimersByTime(DEDUPE.DOCUMENT + 1);
    expect(peekCached(tripKeys.access(TRIP))).toEqual({ members: 2 });

    invalidate(tripKeys.all(TRIP));
    expect(peekCached(tripKeys.access(TRIP))).toBeUndefined();
  });

  it("never answers a failure", async () => {
    await cachedRead(tripKeys.access(TRIP), () =>
      Promise.resolve({ ok: false as const, error: { status: 500, message: "boom" } }),
    );
    expect(peekCached(tripKeys.access(TRIP))).toBeUndefined();
  });
});

// `useSyncExternalStore`'s contract: whatever can change what `peekCached`
// answers must notify, or a painter of the key keeps showing a dropped entry.
describe("subscribeQueryCache", () => {
  it("hears every change to a stored answer, and nothing that changes none", async () => {
    const heard = vi.fn();
    const stop = subscribeQueryCache(heard);
    await cachedRead(tripKeys.access(TRIP), reader({ members: 1 }).read);
    expect(heard).toHaveBeenCalledTimes(1);
    primeCached(tripKeys.access(TRIP), { members: 2 });
    expect(heard).toHaveBeenCalledTimes(2);
    invalidate(tripKeys.all(OTHER));
    expect(heard).toHaveBeenCalledTimes(2);
    invalidate(tripKeys.all(TRIP));
    expect(heard).toHaveBeenCalledTimes(3);
    clearQueryCache();
    expect(heard).toHaveBeenCalledTimes(4);
    stop();
  });
});

// The cover picker stores a write's answer straight in (PR #384 review), and a
// read that left before the write must not land over it, or be joined after.
describe("primeCached", () => {
  it("supersedes a read already on the wire", async () => {
    const key = tripKeys.access(TRIP);
    const stale = deferredReader({ members: 1 });
    const pending = cachedRead(key, stale.read);
    primeCached(key, { members: 2 });
    stale.release();
    expect(await pending).toEqual({ ok: true, value: { members: 1 } });
    expect(peekCached(key)).toEqual({ members: 2 });

    const fresh = reader({ members: 3 });
    const again = deferredReader({ members: 1 });
    void cachedRead(key, again.read, { dedupeMs: 0 });
    primeCached(key, { members: 2 });
    const after = cachedRead(key, fresh.read, { dedupeMs: 0 });
    again.release();
    expect(await after).toEqual({ ok: true, value: { members: 3 } });
  });
});

// M69 part 6 (ADR-099 decision 3): a write that has been sent and not answered is a
// layer over the stored entry, never an edit of it.
describe("optimistic layers", () => {
  const key = tripKeys.access(TRIP);
  const plus = (n: number) => ({ key, apply: (current: unknown) => ({ ...(current as object), [`w${n}`]: n }) });

  it("shows on the stored entry at once, to a peek and to a read inside the window alike", async () => {
    primeCached(key, { members: 1 });
    applyOptimistic([plus(1)]);
    expect(peekCached(key)).toEqual({ members: 1, w1: 1 });
    expect(await cachedRead(key, reader({ members: 9 }).read)).toEqual({ ok: true, value: { members: 1, w1: 1 } });
  });

  // `keepWith` is the warm's write to the device: a value the server refused must not be kept under a fresh time.
  it("hands keepWith the stored value on a hit, never one an unconfirmed write has laid over it", async () => {
    primeCached(key, { members: 1 });
    applyOptimistic([plus(1)]);
    const kept = vi.fn(async () => undefined);
    await cachedRead(key, reader({ members: 9 }).read, { keepWith: kept });
    expect(kept.mock.calls.flat()).not.toContainEqual({ members: 1, w1: 1 });
  });

  it("is a layer and not an edit: taking it back leaves the stored entry exactly as it was", () => {
    primeCached(key, { members: 1 });
    applyOptimistic([plus(1)]).rollback();
    expect(peekCached(key)).toEqual({ members: 1 });
  });

  it("answers the same object until something changes, which useSyncExternalStore requires", () => {
    primeCached(key, { members: 1 });
    applyOptimistic([plus(1)]);
    expect(peekCached(key)).toBe(peekCached(key));
  });

  it("tells the subscribers when a layer arrives and when it leaves", () => {
    primeCached(key, { members: 1 });
    const heard = vi.fn();
    subscribeQueryCache(heard);
    const write = applyOptimistic([plus(1)]);
    expect(heard).toHaveBeenCalledTimes(1);
    write.rollback();
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it("replays the layers that are left when one is taken back, in the order they were applied", () => {
    primeCached(key, { members: 1 });
    const first = applyOptimistic([plus(1)]);
    applyOptimistic([plus(2)]);
    first.rollback();
    expect(peekCached(key)).toEqual({ members: 1, w2: 2 });
  });

  it("makes a confirmed write part of the stored entry, so the screen does not step back", () => {
    primeCached(key, { members: 1 });
    applyOptimistic([plus(1)]).confirm();
    expect(peekCached(key)).toEqual({ members: 1, w1: 1 });
  });

  it("keeps the later write on top when its confirm comes first, and writes both in the order they were made", () => {
    primeCached(key, { members: 1 });
    const set = (n: number) => ({ key, apply: (current: unknown) => ({ ...(current as object), at: n }) });
    const first = applyOptimistic([set(30)]);
    const second = applyOptimistic([set(70)]);
    second.confirm();
    expect(peekCached(key)).toEqual({ members: 1, at: 70 });
    first.confirm();
    expect(peekCached(key)).toEqual({ members: 1, at: 70 });
    // Gone as layers: nothing left to fold, and the entry holds the later value.
    first.rollback();
    expect(peekCached(key)).toEqual({ members: 1, at: 70 });
  });

  it("writes a confirmed later layer into the entry once the earlier one is taken back", () => {
    primeCached(key, { members: 1 });
    const first = applyOptimistic([plus(1)]);
    const second = applyOptimistic([plus(2)]);
    second.confirm();
    first.rollback();
    expect(peekCached(key)).toEqual({ members: 1, w2: 2 });
    // Stored, not still a layer: a later rollback of nothing leaves it.
    invalidate(tripKeys.all(TRIP));
    expect(peekCached(key)).toBeUndefined();
  });

  it("is replaced by the server's own answer once it is primed", () => {
    primeCached(key, { members: 1 });
    const write = applyOptimistic([plus(1)]);
    write.confirm();
    primeCached(key, { members: 2 });
    expect(peekCached(key)).toEqual({ members: 2 });
  });

  it("is settled once: a second settle changes nothing", () => {
    primeCached(key, { members: 1 });
    const write = applyOptimistic([plus(1)]);
    write.confirm();
    write.rollback();
    expect(peekCached(key)).toEqual({ members: 1, w1: 1 });
  });

  it("keeps an entry an invalidation asked to drop while a layer is on it, and drops it when the layer settles", () => {
    primeCached(key, { members: 1 });
    const write = applyOptimistic([plus(1)]);
    invalidate(tripKeys.all(TRIP));
    expect(peekCached(key)).toEqual({ members: 1, w1: 1 });
    write.confirm();
    expect(peekCached(key)).toBeUndefined();
  });

  it("shows nothing for a key with no stored read, and the layer when a read lands", async () => {
    applyOptimistic([plus(1)]);
    expect(peekCached(key)).toBeUndefined();
    await cachedRead(key, reader({ members: 1 }).read);
    expect(peekCached(key)).toEqual({ members: 1, w1: 1 });
  });

  it("survives an apply that throws: the read is shown without that write", () => {
    primeCached(key, { members: 1 });
    applyOptimistic([
      {
        key,
        apply: () => {
          throw new Error("shape not expected");
        },
      },
    ]);
    expect(peekCached(key)).toEqual({ members: 1 });
  });

  it("is gone when the cache is cleared, and settling it afterwards does not touch a later entry", () => {
    primeCached(key, { members: 1 });
    const write = applyOptimistic([plus(1)]);
    clearQueryCache();
    primeCached(key, { members: 5 });
    write.rollback();
    expect(peekCached(key)).toEqual({ members: 5 });
  });
});

// What a screen paints over its own state (`useCachedValue`): the newest value anyone gave
// the key, which an invalidation does not take away (M69 part 6).
describe("peekLatest", () => {
  const key = tripKeys.access(TRIP);
  const plus = { key, apply: (current: unknown) => ({ ...(current as object), w: 1 }) };

  it("keeps the confirmed value after the write's scope clears the entry", () => {
    primeCached(key, { members: 1 });
    const write = applyOptimistic([plus]);
    beginWrite(tripKeys.all(TRIP));
    write.confirm();
    endWrite(tripKeys.all(TRIP));
    expect(peekCached(key)).toBeUndefined();
    expect(peekLatest(key)).toEqual({ members: 1, w: 1 });
  });

  it("goes back to the value from before a refused write, not to the optimistic one", () => {
    primeCached(key, { members: 1 });
    const write = applyOptimistic([plus]);
    beginWrite(tripKeys.all(TRIP));
    write.rollback();
    endWrite(tripKeys.all(TRIP));
    expect(peekLatest(key)).toEqual({ members: 1 });
  });

  it("takes a screen's own newer value, and a later write is shown over that one, with no entry stored", () => {
    primeCached(key, { members: 1 });
    holdLatest(key, { members: 2 });
    invalidate(tripKeys.all(TRIP));
    applyOptimistic([plus]);
    expect(peekLatest(key)).toEqual({ members: 2, w: 1 });
    expect(peekLatest(key)).toBe(peekLatest(key));
  });

  it("is forgotten when the cache is cleared", () => {
    holdLatest(key, { members: 2 });
    clearQueryCache();
    expect(peekLatest(key)).toBeUndefined();
  });
});

// KI-2026-09-14-e: TripProvider re-reads when this resolves, so resolving while
// a write is still out re-reads too early, and never resolving never re-reads.
describe("writesSettled", () => {
  it("is null when nothing overlapping is being written", () => {
    beginWrite(tripKeys.all(OTHER));
    expect(writesSettled(tripKeys.all(TRIP))).toBeNull();
    endWrite(tripKeys.all(OTHER));
  });

  it("resolves only when the LAST overlapping write closes", async () => {
    let settled = false;
    beginWrite(tripKeys.all(TRIP));
    beginWrite(tripKeys.all(TRIP));
    void writesSettled(tripKeys.all(TRIP))!.then(() => { settled = true; });

    endWrite(tripKeys.all(TRIP));
    await Promise.resolve();
    expect(settled).toBe(false);

    endWrite(tripKeys.all(TRIP));
    await Promise.resolve();
    expect(settled).toBe(true);
  });

  it("resolves when the cache is cleared, since no scope is open after that", async () => {
    beginWrite(tripKeys.all(TRIP));
    const settled = writesSettled(tripKeys.all(TRIP))!;
    clearQueryCache();
    await expect(settled).resolves.toBeUndefined();
  });
});

// ADR-098 decision 1: the cache keeps a copy on the device, and answers from it
// when the network has failed (status 0), and only then.
describe("the device copy", () => {
  let adapter: StoreAdapter;
  let store: DeviceStore;

  /** A trip under way on 2027-06-11, which is in the window the device keeps. */
  const underway = (tripId = TRIP) =>
    tripDetailFixture({
      tripId,
      days: [
        { dayId: uuidFrom(1), activityIds: [], date: "2027-06-10", costSubtotal: 0 },
        { dayId: uuidFrom(2), activityIds: [], date: "2027-06-12", costSubtotal: 0 },
      ],
    });
  const offline = (): Promise<ApiResult<never>> => Promise.resolve({ ok: false, error: { status: 0, message: "Network error" } });
  const refused = (status: number) => (): Promise<ApiResult<never>> =>
    Promise.resolve({ ok: false, error: { status, message: "nope" } });
  /** The device write is not waited on by the read, so let it land. */
  const settle = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(async () => {
    vi.setSystemTime(new Date("2027-06-11T12:00:00Z"));
    offlineStatus.reset();
    adapter = memoryAdapter();
    store = await openDeviceStore("acct-a", adapter, () => Date.now());
    attachDeviceStore(store);
  });
  afterEach(() => {
    attachDeviceStore(null);
    offlineStatus.reset();
  });

  it("keeps what a read returned, and answers from it when the next read gets no network", async () => {
    const detail = underway();
    await cachedRead(tripKeys.detail(TRIP), reader(detail).read);
    await settle();

    clearQueryCache(); // a reload: the memory is gone, the device is not
    const answer = await cachedRead(tripKeys.detail(TRIP), offline);
    expect(answer).toEqual({ ok: true, value: detail });
    expect(offlineStatus.getSnapshot().served[TRIP]).toBe(new Date("2027-06-11T12:00:00Z").getTime());
  });

  it("never answers from the device while the network answers (ADR-046)", async () => {
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await settle();
    clearQueryCache();

    const fresh = { ...underway(), name: "Renamed since" };
    const answer = await cachedRead(tripKeys.detail(TRIP), reader(fresh).read);
    expect(answer).toEqual({ ok: true, value: fresh });
    expect(offlineStatus.getSnapshot().served[TRIP]).toBeUndefined();
  });

  it("does not answer from the device for a refusal or a server error, only for no network", async () => {
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await settle();
    clearQueryCache();
    const answer = await cachedRead(tripKeys.detail(TRIP), refused(500));
    expect(answer).toEqual({ ok: false, error: { status: 500, message: "nope" } });
  });

  it("is not answered from the device when the read is authoritative, as a conflict check is", async () => {
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await settle();
    clearQueryCache();
    const answer = await cachedRead(tripKeys.detail(TRIP), offline, { authoritative: true });
    expect(answer.ok).toBe(false);
  });

  // A trip outside the window (D3) has no copy, and the screen shows the message as it is.
  it("says the trip was not saved, not the browser's fetch error, when the device holds nothing", async () => {
    const answer = await cachedRead(tripKeys.detail(TRIP), offline);
    expect(answer).toEqual({ ok: false, error: { status: 0, message: "No connection, and this was not saved on this device." } });
  });

  it("a read the network answered later clears that a trip was being shown from the device", async () => {
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await settle();
    clearQueryCache();
    await cachedRead(tripKeys.detail(TRIP), offline);
    expect(offlineStatus.getSnapshot().served[TRIP]).toBeDefined();
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read, { dedupeMs: 0 });
    expect(offlineStatus.getSnapshot().served[TRIP]).toBeUndefined();
  });

  // PR 898 review: another tab's account owns the copy, so the write is skipped.
  it("says nothing of having saved a trip when the copy is another account's and nothing was written", async () => {
    await adapter.setAccount("acct-b");
    primeCached(tripKeys.detail(TRIP), underway());
    await settle();
    expect(await adapter.keys()).toEqual([]);
    expect(offlineStatus.getSnapshot().savedAt).toEqual({});
  });

  it("says nothing of having saved a family the device does not keep", async () => {
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await settle();
    offlineStatus.reset();
    await cachedRead(tripKeys.history(TRIP), reader({ entries: [] }).read);
    await settle();
    expect(offlineStatus.getSnapshot().savedAt).toEqual({});
  });

  it("keeps a trip only inside the window: one months away is not written", async () => {
    vi.setSystemTime(new Date("2027-01-01T12:00:00Z"));
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await settle();
    expect(await adapter.keys()).toEqual([]);
  });

  it("keeps another family of a trip only once its detail says the trip is in the window", async () => {
    const globals = { days: [], cities: [], tags: [] };
    await cachedRead(tripKeys.globals(TRIP), reader(globals).read);
    await settle();
    expect(await adapter.keys()).toEqual([]); // the detail is not known yet

    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    clearQueryCache();
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await cachedRead(tripKeys.globals(TRIP), reader(globals).read);
    await settle();
    expect((await adapter.keys()).sort()).toEqual([tripKeys.detail(TRIP), tripKeys.globals(TRIP)].sort());
  });

  it("does not write an answer a write has made stale while it was on the wire", async () => {
    const slow = deferredReader(underway());
    const pending = cachedRead(tripKeys.detail(TRIP), slow.read);
    invalidate(tripKeys.all(TRIP));
    slow.release();
    await pending;
    await settle();
    expect(await adapter.keys()).toEqual([]);
  });

  it("keeps what a write's own answer primed, since it is the server's state", async () => {
    primeCached(tripKeys.detail(TRIP), underway());
    await settle();
    expect(await adapter.keys()).toEqual([tripKeys.detail(TRIP)]);
  });

  it.each([403, 404])("drops the whole trip from the device on a %i, and no other trip", async (status) => {
    for (const id of [TRIP, OTHER]) await cachedRead(tripKeys.detail(id), reader(underway(id)).read);
    await settle();
    clearQueryCache();

    await cachedRead(tripKeys.pages(TRIP), refused(status));
    await settle();
    expect(await adapter.keys()).toEqual([tripKeys.detail(OTHER)]);
  });

  it("forgets when the trip was saved once its copy is gone, so the bar does not name a copy that is not there", async () => {
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await settle();
    expect(offlineStatus.getSnapshot().savedAt[TRIP]).toBeDefined();
    clearQueryCache();
    await cachedRead(tripKeys.pages(TRIP), refused(403));
    expect(offlineStatus.getSnapshot().savedAt[TRIP]).toBeUndefined();
  });

  // A screen's read joining the warm's (or the reverse) shares the network's answer only.
  it("a read joining one already on the wire still applies its own authoritative choice", async () => {
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await settle();
    clearQueryCache();
    let fail!: () => void;
    const slow = () => new Promise<ApiResult<never>>((resolve) => (fail = () => resolve({ ok: false, error: { status: 0, message: "x" } })));
    const first = cachedRead(tripKeys.detail(TRIP), slow);
    const joined = cachedRead(tripKeys.detail(TRIP), slow, { authoritative: true });
    fail();
    expect((await first).ok).toBe(true);
    expect((await joined).ok).toBe(false);
  });

  // A page another member deleted answers 404 on its own key; the rest of the trip is fine.
  it.each([404])("drops only that page's entry on a %i for a page key, and the healthy trip survives", async (status) => {
    const PAGE = uuidFrom(7);
    const OTHER_PAGE = uuidFrom(8);
    const list = { pages: [], viewerId: null };
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await cachedRead(tripKeys.pages(TRIP), reader(list).read);
    await settle();
    // Written straight to the copy: what part 8's warm would have kept.
    await store.write(tripKeys.page(TRIP, PAGE), pageFixture({ id: PAGE, tripId: TRIP }));
    await store.write(tripKeys.page(TRIP, OTHER_PAGE), pageFixture({ id: OTHER_PAGE, tripId: TRIP }));
    clearQueryCache();

    await cachedRead(tripKeys.page(TRIP, PAGE), refused(status));
    await settle();
    expect((await adapter.keys()).sort()).toEqual(
      [tripKeys.detail(TRIP), tripKeys.pages(TRIP), tripKeys.page(TRIP, OTHER_PAGE)].sort(),
    );
  });

  it("keeps a page read that lands before its trip's detail, once the detail arrives", async () => {
    const PAGE = uuidFrom(7);
    const view = { page: pageFixture({ id: PAGE, tripId: TRIP }), publicToken: null, publishable: false };
    await cachedRead(tripKeys.pageView(TRIP, PAGE), reader(view).read);
    await settle();
    expect(await adapter.keys()).toEqual([]); // the detail is not known yet

    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await settle();
    expect((await adapter.keys()).sort()).toEqual([tripKeys.detail(TRIP), tripKeys.pageView(TRIP, PAGE)].sort());
  });

  it("does not keep a page read that waited for a detail a write has since cleared", async () => {
    const PAGE = uuidFrom(7);
    const view = { page: pageFixture({ id: PAGE, tripId: TRIP }), publicToken: null, publishable: false };
    await cachedRead(tripKeys.pageView(TRIP, PAGE), reader(view).read);
    invalidate(tripKeys.all(TRIP));
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await settle();
    expect(await adapter.keys()).toEqual([tripKeys.detail(TRIP)]);
  });

  // A write through the one send path. Offline means "as last seen", so it may take nothing off
  // the device that nothing will put back (M69 re-review).
  describe("a write that settled", () => {
    const PAGE = uuidFrom(7);
    const GONE = uuidFrom(8);
    const globals = { days: [], cities: [], tags: [] };
    const access = tripAccessFixture({ tripId: TRIP });
    const page = pageFixture({ id: PAGE, tripId: TRIP, title: "Before" });
    const gone = pageFixture({ id: GONE, tripId: TRIP, title: "Doomed" });
    const keys = () => [
      tripKeys.detail(TRIP),
      tripKeys.globals(TRIP),
      tripKeys.access(TRIP),
      tripKeys.pages(TRIP),
      tripKeys.page(TRIP, PAGE),
      tripKeys.pageView(TRIP, PAGE),
      tripKeys.page(TRIP, GONE),
      tripKeys.pageView(TRIP, GONE),
    ];
    const kept = async () => {
      await store.write(tripKeys.detail(TRIP), underway());
      await store.write(tripKeys.globals(TRIP), globals);
      await store.write(tripKeys.access(TRIP), access);
      await store.write(tripKeys.pages(TRIP), { pages: [page, gone], viewerId: null });
      for (const each of [page, gone]) {
        await store.write(tripKeys.page(TRIP, each.id), each);
        await store.write(tripKeys.pageView(TRIP, each.id), { page: each, publicToken: null, publishable: true });
      }
    };
    const write = async (body: unknown, { status = 200, method = "POST", removes }: { status?: number; method?: string; removes?: string[] } = {}) => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
      await send(
        { path: "/api/x", method },
        { family: "units", optimistic: false, reason: OPT_OUT_REASON.OWN_QUEUE, scope: tripKeys.all(TRIP), removes },
      );
      vi.unstubAllGlobals();
      await settle();
    };
    const read = async (key: string) => (await store.read(key))?.value;
    const titles = async () => ((await read(tripKeys.pages(TRIP))) as { pages: { title: string }[] }).pages.map((p) => p.title);

    it("leaves every copy readable, and refills the trip from the answer that carries it", async () => {
      await kept();
      const next = { ...underway(), name: "Renamed" };
      await write({ detail: next });
      expect((await adapter.keys()).sort()).toEqual(keys().sort());
      clearQueryCache();
      expect(await cachedRead(tripKeys.detail(TRIP), offline)).toEqual({ ok: true, value: next });
    });

    it("refills a saved page everywhere it is kept, the notebook list's title included", async () => {
      await kept();
      await write({ page: { ...page, title: "After" } });
      expect(await read(tripKeys.page(TRIP, PAGE))).toMatchObject({ title: "After" });
      expect(await read(tripKeys.pageView(TRIP, PAGE))).toMatchObject({ publishable: true, page: { title: "After" } });
      expect(await read(tripKeys.page(TRIP, GONE))).toMatchObject({ title: "Doomed" });
      expect(await titles()).toEqual(["After", "Doomed"]);
    });

    it("drops what the write deleted, from the notebook list too, and nothing else", async () => {
      await kept();
      await write({ ok: true }, { method: "DELETE", removes: [tripKeys.page(TRIP, GONE), tripKeys.pageView(TRIP, GONE)] });
      expect((await adapter.keys()).sort()).toEqual(keys().filter((key) => !key.endsWith(GONE)).sort());
      expect(await titles()).toEqual(["Before"]);
    });

    // PR 898 review: the first DELETE committed and its answer was lost, so the Retry reads 404.
    it("drops what a retried delete deleted when the server says it is already gone", async () => {
      await kept();
      vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
      await send(
        { path: "/api/x", method: "DELETE" },
        { family: "page", affects: [{ key: "k" }], scope: tripKeys.all(TRIP), removes: [tripKeys.page(TRIP, GONE), tripKeys.pageView(TRIP, GONE)] },
      );
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "gone" }), { status: 404 })));
      retryFailedSends();
      await settle();
      vi.unstubAllGlobals();
      clearSendFailures();
      expect((await adapter.keys()).sort()).toEqual(keys().filter((key) => !key.endsWith(GONE)).sort());
    });

    it("leaves the device alone when the write did not go through", async () => {
      await kept();
      await write({ detail: { ...underway(), name: "Refused" } }, { status: 500, removes: [tripKeys.page(TRIP, GONE)] });
      expect((await adapter.keys()).sort()).toEqual(keys().sort());
      expect(await read(tripKeys.detail(TRIP))).toMatchObject({ name: underway().name });
    });
  });

  // M69 re-review 2. Each goes through the client helper the screen calls, so what a write
  // removes is what that helper and the policy table declare.
  describe("after a write, what the copy holds", () => {
    const PAGE = uuidFrom(7);
    const OTHER_PAGE = uuidFrom(8);
    const globals = TripGlobals.parse({ days: [], cities: [], tags: [] });
    const guest = {
      guestId: "guest_1",
      tripId: TRIP,
      name: "Grandma",
      travelling: true,
      linkedUserId: null,
      createdBy: "u1",
      createdAt: "2027-06-01T00:00:00.000Z",
    };
    const access = tripAccessFixture({ tripId: TRIP, guests: [guest] });
    const invite = access.invites[0]!;
    const page = pageFixture({ id: PAGE, tripId: TRIP, title: "One" });
    const other = pageFixture({ id: OTHER_PAGE, tripId: TRIP, title: "Two" });
    /** A trip's copy, as a warm would have left it. */
    const kept = async () => {
      await store.write(tripKeys.detail(TRIP), underway());
      await store.write(tripKeys.globals(TRIP), globals);
      await store.write(tripKeys.access(TRIP), access);
      await store.write(tripKeys.pages(TRIP), { pages: [page, other], viewerId: null });
      for (const each of [page, other]) await store.write(tripKeys.page(TRIP, each.id), each);
      offlineStatus.noteSaved(TRIP, Date.now());
    };
    const answering = (body: unknown) =>
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
    const command = (detail: unknown) => {
      answering({ detail });
      return send(
        { path: "/api/x", method: "POST" },
        { family: "units", optimistic: false, reason: OPT_OUT_REASON.OWN_QUEUE, scope: tripKeys.all(TRIP) },
      );
    };
    afterEach(() => vi.unstubAllGlobals());

    it("is rewritten by the next online read, though the write cleared the detail from memory", async () => {
      await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
      await cachedRead(tripKeys.globals(TRIP), reader(globals).read);
      await command(underway());
      await settle();

      const fresh = { ...globals, homeTimeZone: "Asia/Tokyo" };
      await cachedRead(tripKeys.globals(TRIP), reader(fresh).read);
      await settle();
      clearQueryCache();
      expect(await cachedRead(tripKeys.globals(TRIP), offline)).toEqual({ ok: true, value: fresh });
    });

    it("holds nothing of a trip the person left, and no saved time for it", async () => {
      await kept();
      await store.write(tripKeys.detail(OTHER), underway(OTHER));
      answering({ ok: true });
      await leaveTrip(TRIP);
      await settle();
      expect(await adapter.keys()).toEqual([tripKeys.detail(OTHER)]);
      expect(offlineStatus.getSnapshot().savedAt[TRIP]).toBeUndefined();
    });

    it("holds nothing of a trip a write answered as deleted", async () => {
      await kept();
      await command({ ...underway(), status: "deleted" });
      await settle();
      expect(await adapter.keys()).toEqual([]);
      expect(offlineStatus.getSnapshot().savedAt[TRIP]).toBeUndefined();
    });

    it("holds nothing of a trip an online read answers as deleted, nor keeps more of it", async () => {
      await kept();
      await cachedRead(tripKeys.detail(TRIP), reader({ ...underway(), status: "deleted" as const }).read);
      await cachedRead(tripKeys.globals(TRIP), reader(globals).read);
      await settle();
      expect(await adapter.keys()).toEqual([]);
    });

    it("no longer lists a revoked invite, and keeps the rest of the access list", async () => {
      await kept();
      answering({ invite: { ...invite, status: "revoked", revokedAt: "2027-06-11T12:00:00.000Z" } });
      await revokeTripInvite(TRIP, invite.inviteId);
      await settle();
      expect((await store.read(tripKeys.access(TRIP)))?.value).toEqual({ ...access, invites: [] });
    });

    it("no longer lists a removed guest, and keeps the rest of the access list", async () => {
      await kept();
      answering(guest);
      await removeGuest(TRIP, guest.guestId);
      await settle();
      expect((await store.read(tripKeys.access(TRIP)))?.value).toEqual({ ...access, guests: [] });
    });

    it("keeps both removals when two deletes answer together", async () => {
      await kept();
      answering({ ok: true });
      await Promise.all([deletePage(TRIP, PAGE), deletePage(TRIP, OTHER_PAGE)]);
      await settle();
      expect((await store.read(tripKeys.pages(TRIP)))?.value).toMatchObject({ pages: [] });
    });
  });

  it("does not drop a trip for a 500", async () => {
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await settle();
    clearQueryCache();
    await cachedRead(tripKeys.pages(TRIP), refused(500));
    await settle();
    expect(await adapter.keys()).toEqual([tripKeys.detail(TRIP)]);
  });

  // The gate box: a new data set takes part in offline with one policy row and
  // no other code. `chat` has no reader, no fallback and no store write of its own.
  it("one policy row is enough: a new family is kept and answered offline", async () => {
    const key = `trip:${TRIP}:chat`;
    const chat = { messages: ["hello"] };
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await cachedRead(key, reader(chat).read);
    await settle();
    expect(await adapter.keys()).toEqual([tripKeys.detail(TRIP)]); // no row yet: not kept

    const remove = registerPolicyRow({
      family: "chat",
      matches: (k) => k.endsWith(":chat"),
      persist: true,
      warm: false,
      writes: "refuse",
      parse: (v) => v,
    });
    try {
      await cachedRead(key, reader(chat).read, { dedupeMs: 0 });
      await settle();
      clearQueryCache();
      expect(await cachedRead(key, offline)).toEqual({ ok: true, value: chat });
    } finally {
      remove();
    }
  });
});

// PR 898 and PR 899 review: ways a copy said something the server had since taken back.
describe("the device copy after a refusal or a delete", () => {
  let adapter: StoreAdapter;
  let store: DeviceStore;
  const PAGE = uuidFrom(7);
  const underway = () =>
    tripDetailFixture({ tripId: TRIP, days: [{ dayId: uuidFrom(1), activityIds: [], date: "2027-06-11", costSubtotal: 0 }] });
  const offline = (): Promise<ApiResult<never>> => Promise.resolve({ ok: false, error: { status: 0, message: "Network error" } });
  const refused = (status: number) => (): Promise<ApiResult<never>> =>
    Promise.resolve({ ok: false, error: { status, message: "nope" } });
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const page = (updatedAt: string, title = "Plan") => pageFixture({ id: PAGE, tripId: TRIP, title, updatedAt });
  const view = (value: ReturnType<typeof page>) => ({ page: value, publicToken: null, publishable: false });
  const list = (entries: ReturnType<typeof page>[]) => ({ pages: entries, viewerId: null });

  beforeEach(async () => {
    vi.setSystemTime(new Date("2027-06-11T12:00:00Z"));
    offlineStatus.reset();
    adapter = memoryAdapter();
    store = await openDeviceStore("acct-a", adapter, () => Date.now());
    attachDeviceStore(store);
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await settle();
  });
  afterEach(() => {
    attachDeviceStore(null);
    offlineStatus.reset();
  });

  it("drops a deleted page from both its keys and from the notebook list", async () => {
    const other = pageFixture({ tripId: TRIP, id: uuidFrom(8) });
    await store.write(tripKeys.pages(TRIP), list([page("2027-06-01T00:00:00.000Z"), other]));
    await store.write(tripKeys.page(TRIP, PAGE), page("2027-06-01T00:00:00.000Z"));
    await store.write(tripKeys.pageView(TRIP, PAGE), view(page("2027-06-01T00:00:00.000Z")));
    clearQueryCache();
    await cachedRead(tripKeys.pageView(TRIP, PAGE), refused(404));
    await settle();
    expect((await adapter.keys()).sort()).toEqual([tripKeys.detail(TRIP), tripKeys.pages(TRIP)].sort());
    const kept = (await store.read(tripKeys.pages(TRIP)))?.value as { pages: { id: string }[] };
    expect(kept.pages.map((p) => p.id)).toEqual([other.id]);
  });

  const LISTED = {
    status: "active",
    members: [{ userId: "u-1", role: "owner" }],
    createdAt: "2027-06-01T00:00:00.000Z",
  };
  // Home is drawn from the kept list offline, so a trip that is gone may not go on being named there.
  it.each([
    ["the server refuses", async () => void (await cachedRead(tripKeys.detail(TRIP), refused(403)))],
    ["the person leaves", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })));
      await leaveTrip(TRIP);
      vi.unstubAllGlobals();
    }],
    // A trip outside the device window is listed but has no detail kept for a refill to find gone.
    ["the owner deletes, with no detail kept,", async () => {
      await store.dropTrip(TRIP);
      const answer = { ok: true, tripId: TRIP, detail: { ...underway(), status: "deleted" }, history: null };
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(answer), { status: 200 })));
      await sendTripCommand({ type: "DeleteTrip", tripId: TRIP });
      vi.unstubAllGlobals();
    }],
  ])("takes a trip %s out of the kept list", async (_name, lose) => {
    const summary = (tripId: string, name: string) => ({ ...LISTED, tripId, name });
    await store.write(accountKeys.trips, [summary(TRIP, "Lost"), summary(uuidFrom(9), "Kept")]);
    clearQueryCache();
    await lose();
    await settle();
    const kept = (await store.read(accountKeys.trips))?.value as { name: string }[];
    expect(kept.map((trip) => trip.name)).toEqual(["Kept"]);
  });

  it("drops the whole trip on a 403 for a page", async () => {
    await store.write(tripKeys.page(TRIP, PAGE), page("2027-06-01T00:00:00.000Z"));
    await cachedRead(tripKeys.page(TRIP, PAGE), refused(403));
    await settle();
    expect(await adapter.keys()).toEqual([]);
  });

  it("does not store a read sent before the refusal that answers after it, and serves nothing until a later success", async () => {
    const slow = deferredReader({ days: [], cities: [], tags: [] });
    const early = cachedRead(tripKeys.globals(TRIP), slow.read);
    await cachedRead(tripKeys.pages(TRIP), refused(403));
    slow.release();
    await early;
    await settle();
    expect(await adapter.keys()).toEqual([]);

    // Something the refused trip still has on disk (another tab wrote it) is not served either.
    await store.write(tripKeys.access(TRIP), tripAccessFixture({ tripId: TRIP }));
    expect((await cachedRead(tripKeys.access(TRIP), offline)).ok).toBe(false);

    clearQueryCache();
    await cachedRead(tripKeys.detail(TRIP), reader(underway()).read);
    await settle();
    expect(await adapter.keys()).toContain(tripKeys.detail(TRIP));
  });

  it("keeps saying a page is from the device after another of the trip's reads lands", async () => {
    await store.write(tripKeys.page(TRIP, PAGE), page("2027-06-01T00:00:00.000Z"));
    clearQueryCache();
    await cachedRead(tripKeys.page(TRIP, PAGE), offline);
    await cachedRead(tripKeys.globals(TRIP), reader({ days: [], cities: [], tags: [] }).read);
    expect(offlineStatus.getSnapshot().served[TRIP]).toBeDefined();
  });

  it("answers nothing from a copy detached while it was being read", async () => {
    await store.write(tripKeys.page(TRIP, PAGE), page("2027-06-01T00:00:00.000Z"));
    clearQueryCache();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const asked = vi.fn();
    const read = store.read;
    store.read = async (key) => {
      asked();
      await gate;
      return read(key);
    };
    const reading = cachedRead(tripKeys.page(TRIP, PAGE), offline);
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    attachDeviceStore(null);
    release();
    expect((await reading).ok).toBe(false);
    expect(offlineStatus.getSnapshot().served[TRIP]).toBeUndefined();
  });

  it("does not put an older page over a newer one", async () => {
    await cachedRead(tripKeys.page(TRIP, PAGE), reader(page("2027-06-09T00:00:00.000Z", "Newer")).read);
    await settle();
    primeCached(tripKeys.page(TRIP, PAGE), page("2027-06-02T00:00:00.000Z", "Older"));
    await settle();
    expect(((await store.read(tripKeys.page(TRIP, PAGE)))?.value as { title: string }).title).toBe("Newer");
  });

  it("does not stand the copy in for an answer that could not be read", async () => {
    const answer = await cachedRead(tripKeys.detail(TRIP), () =>
      Promise.resolve({ ok: false as const, error: { status: 0, message: "bad", code: "unreadable" } }), { dedupeMs: 0 });
    expect(answer.ok).toBe(false);
  });
});

// PR 899 review: the warm's own write sat inside the shared request, so a screen joining it waited on IndexedDB.
describe("a reader joining a read that is being kept", () => {
  it("has its answer without waiting for the keeping", async () => {
    const slow = deferredReader(1);
    const keeping = vi.fn(() => new Promise<void>(() => undefined));
    void cachedRead(tripKeys.history(TRIP), slow.read, { keepWith: keeping });
    const joined = cachedRead(tripKeys.history(TRIP), slow.read);
    slow.release();
    expect(await joined).toEqual({ ok: true, value: 1 });
    expect(keeping).toHaveBeenCalledWith(1);
  });
});

// The offline shell on a weak signal: the server neither answers nor fails.
describe("reads in the offline shell", () => {
  const never = () => new Promise<ApiResult<never>>(() => undefined);
  const access = tripAccessFixture({ tripId: TRIP });

  beforeEach(async () => {
    const store = await openDeviceStore("acct-a", memoryAdapter());
    await store.write(tripKeys.access(TRIP), access);
    attachDeviceStore(store);
    setShellReads(true);
  });
  afterEach(() => {
    setShellReads(false);
    attachDeviceStore(null);
  });

  it("answers from the copy without waiting for the network", async () => {
    let got: unknown = "nothing yet";
    void cachedRead(tripKeys.access(TRIP), never).then((r) => (got = r));
    await vi.advanceTimersByTimeAsync(0);
    expect(got).toEqual({ ok: true, value: access });
  });

  it("fails a read with no copy after 3 seconds, so a screen waiting on it beside others draws", async () => {
    let got: unknown = "nothing yet";
    void cachedRead(tripKeys.history(TRIP), never).then((r) => (got = r));
    await vi.advanceTimersByTimeAsync(2_999);
    expect(got).toBe("nothing yet");
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toMatchObject({ ok: false, error: { status: 0, message: "No connection, and this was not saved on this device." } });
  });

  // A write whose headers arrived and whose body never does holds the queue of device work.
  it("answers from the copy within 3 seconds while device work is stuck behind a write", async () => {
    let finish: (body: unknown) => void = () => undefined;
    const stalled = new Promise((resolve) => (finish = resolve));
    refillFromWrite(tripKeys.all(TRIP), { clone: () => ({ json: () => stalled }) } as unknown as Response);
    let got: unknown = "nothing yet";
    void cachedRead(tripKeys.access(TRIP), never).then((r) => (got = r));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(got).toEqual({ ok: true, value: access });
    finish(undefined);
  });

  it("leaves a read that must be the server's own word waiting for it", async () => {
    let got: unknown = "nothing yet";
    void cachedRead(tripKeys.access(TRIP), never, { authoritative: true }).then((r) => (got = r));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(got).toBe("nothing yet");
  });
});
