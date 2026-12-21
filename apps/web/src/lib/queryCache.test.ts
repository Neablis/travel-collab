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
} from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";
import type { ApiResult } from "@/lib/apiClient";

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
