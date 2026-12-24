import type { ApiResult } from "@/lib/net";
import { inTripWindow, policyFor, tripIdOf, type TripDetail, type TripGlobals, type AppliedWrite } from "@/lib/offline/rules";
import { NO_TRIP, offlineStatus } from "@/lib/offline/status";
import type { DeviceStore } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";

/**
 * A read-through cache for the typed API client: in-flight de-duplication plus
 * a short reuse window, keyed by `queryKeys.ts`.
 *
 * **Why this exists.** Nothing in this app refetches on window focus and there
 * is no polling and no socket, so a repeated request is always a REMOUNT: the
 * lens switcher unmounts the lens it leaves (`TripBoardScreen`'s
 * `{view === "Overview" && <OverviewLens/>}`), so a round trip to Calendar and
 * back re-ran `/globals`, `/pages` and `/pages/:id` for data that could not
 * have changed in the second you were away. Navigating home → trip refetched
 * the same `TripDetail` the home page's hero had just read.
 *
 * **Why it is a window and not a store.** The flip side of "no realtime" is
 * that refetch-on-mount is the ONLY way this product ever shows you a
 * co-traveller's edit. A long-lived cache would buy request count with
 * correctness on the one flow the product is named after. So the windows are
 * short (see `DEDUPE`) and every local write invalidates — the cache suppresses
 * the thrash, never the next real read.
 *
 * **Why it is not in `apiClient.ts`.** The helpers there stay pure fetchers,
 * uncached, which is what makes them usable as an SWR `fetcher` verbatim. The
 * caching decision belongs to the call site that knows how fresh it needs to
 * be, the way `useSWR(key, fetcher, { dedupingInterval })` does. Keeping it out
 * of the client also keeps `apiClient.test.ts`'s totality suite honest: that
 * suite drives each helper twice with different mocked outcomes, and a helper
 * that had quietly cached the first one would pass while testing nothing.
 *
 * **There is deliberately no window for search.** City search was the third
 * target when this module was written and it is the one that came back out: a
 * cached query cannot fail, and `/api/cities`' four reachable states (results,
 * no matches, loading, failed) are a milestone exit gate. Saving the request
 * and keeping the failure state reachable are mutually exclusive on that
 * endpoint — a background revalidation would keep the state and save nothing.
 * The cost it was aimed at is real and belongs on the server. See ADR-046's
 * Consequences and KI-2026-09-14-d.
 *
 * ADR-046 records the decision and the migration.
 */

export type CacheKey = string;

/**
 * How long a resolved read may be reused, by kind of data. Named rather than
 * inlined because the number IS the freshness policy, and a bare `30_000` at a
 * call site is a policy nobody can review.
 */
export const DEDUPE = {
  /**
   * One navigation round trip. Long enough to cover leaving a route and coming
   * back, short enough that a co-traveller's edit is at most this stale. This
   * is the window for `TripDetail`, the one document two people edit at once.
   */
  NAVIGATION: 5_000,
  /**
   * Trip documents that are read far more than they are written — the notebook
   * list, a page's content, the globals projection. Every local write to the
   * trip invalidates them, so this window only ever hides a REMOTE write.
   */
  DOCUMENT: 30_000,
} as const;

type Entry = {
  /** Only ever an `ok: true` result — see `cachedRead`. */
  result: ApiResult<unknown>;
  storedAt: number;
};

/** A read on the wire, tagged so a later one can tell whether it is still its own. */
type Pending = {
  token: number;
  promise: Promise<ApiResult<unknown>>;
  /** Set as the answer arrives: it was still current, so a `keepWith` reader may keep it. */
  current: boolean;
};

const entries = new Map<CacheKey, Entry>();
const inFlight = new Map<CacheKey, Pending>();

/**
 * Who hears that a stored answer changed — a read landing, a prime, an
 * invalidation or a clear. For a component that paints straight from the cache
 * (`peekCached` through `useSyncExternalStore`) and so must re-render when
 * ANOTHER reader of the same key brings a newer answer: the trip header's cover
 * band and Trip settings' cover picker read one key (PR #384 review), and
 * before this each only saw its own reads.
 */
const listeners = new Set<() => void>();

function emitChange(): void {
  listeners.forEach((listener) => listener());
}

/**
 * **Optimistic writes, as a layer over `entries`** (ADR-099 decision 3, M69).
 * A write that has been sent and not yet answered is a LAYER: a function from
 * a cached value to the value it will have once the server agrees. The stored
 * entry is never touched by it, so what a reader sees is `entries` folded
 * through the layers in the order they were applied.
 *
 * That is what makes a rollback exact. Two writes land on one read, the first
 * is refused: removing its layer and folding the rest again leaves the second
 * write's effect on the read as it was. A snapshot taken before the first and
 * restored on its failure would erase the second, which the user also made.
 */
type Layer = {
  id: number;
  applies: Map<CacheKey, (current: unknown) => unknown>;
  /** Keys the server has agreed to but whose earlier layers have not settled yet: still folded, in place. */
  confirmed: Set<CacheKey>;
};

const layers: Layer[] = [];
let nextLayerId = 0;

/**
 * Keys `invalidate` was asked to drop while a layer sat on them. Dropping the
 * entry then would leave the layer nothing to fold over (the screen would lose
 * the write it just showed, and a surviving write would lose its base when an
 * earlier one failed), so the entry stays and goes the moment its last layer
 * settles. The invalidation is deferred, never lost.
 */
const staleWhileLayered = new Set<CacheKey>();

/**
 * The newest value anyone gave a key: a read, a prime, a confirmed write, or a
 * screen's own state (`holdLatest`). Unlike `entries` an invalidation leaves it,
 * because it is only what a screen already on show paints over its own state
 * (`useCachedValue`): dropping it would put the screen back on the value from
 * before a write it has just shown, until the server's answer is parsed. It is
 * also what a write's layer folds over once the write scope has cleared the entry.
 */
const latest = new Map<CacheKey, Entry["result"]>();

type Memo = Map<CacheKey, { base: Entry["result"]; ids: string; result: Entry["result"] }>;

/** What a reader sees for a key, memoised: `useSyncExternalStore` needs the same object until something changes. */
const shown: Memo = new Map();
/** The same for `peekLatest`, apart so the two cannot evict each other's object on every call. */
const shownLatest: Memo = new Map();

function layersOn(key: CacheKey): Layer[] {
  return layers.filter((layer) => layer.applies.has(key));
}

/** `base` (the stored result, unless given) with every layer on `key` folded in, or `undefined` with no base. */
function view(key: CacheKey, base = entries.get(key)?.result, memos: Memo = shown): Entry["result"] | undefined {
  if (base === undefined) return undefined;
  const mine = layersOn(key);
  if (mine.length === 0 || !base.ok) return base;
  const ids = mine.map((layer) => layer.id).join(",");
  const memo = memos.get(key);
  if (memo !== undefined && memo.base === base && memo.ids === ids) return memo.result;
  let value = base.value;
  for (const layer of mine) value = applySafely(layer.applies.get(key)!, value);
  const result: Entry["result"] = { ok: true, value };
  memos.set(key, { base, ids, result });
  return result;
}

// A write's own `apply` runs on whatever shape the cache holds, which another
// reader may have stored differently than the write expected. A throw must cost
// the screen the optimistic change, not the whole read.
function applySafely(apply: (current: unknown) => unknown, value: unknown): unknown {
  try {
    return apply(value);
  } catch {
    return value;
  }
}

/** An optimistic write in flight: settle it exactly once, one way or the other. */
export type OptimisticWrite = {
  /** The server agreed: the change becomes part of the stored entry. */
  confirm: () => void;
  /** The server refused or never answered: the change leaves, and the surviving writes are replayed over the read. */
  rollback: () => void;
};

/**
 * Show a write's effect on the cached reads at once. `applies` is the write's
 * `affects`: for each key, the function that turns the stored value into the
 * one the write will leave. A key with nothing stored shows nothing until a
 * read lands, and then shows it with the write applied.
 */
export function applyOptimistic(applies: { key: CacheKey; apply: (current: unknown) => unknown }[]): OptimisticWrite {
  const layer: Layer = {
    id: ++nextLayerId,
    applies: new Map(applies.map(({ key, apply }) => [key, apply])),
    confirmed: new Set(),
  };
  layers.push(layer);
  emitChange();
  let settled = false;
  const settle = (commit: boolean) => {
    if (settled) return;
    settled = true;
    const keys = [...layer.applies.keys()];
    if (commit) {
      // Not written into the entry yet: an earlier write on the key may still be
      // out, and writing this one under it would fold the older value over the
      // newer when the newer answers first. It stays a layer, in its place, until
      // every layer before it has settled.
      for (const key of keys) layer.confirmed.add(key);
    } else {
      // Gone already when `clearQueryCache` emptied the layers under it.
      const at = layers.indexOf(layer);
      if (at >= 0) layers.splice(at, 1);
    }
    for (const key of keys) settleKey(key);
    emitChange();
  };
  return { confirm: () => settle(true), rollback: () => settle(false) };
}

/** Writes the oldest layers on `key` into the entry while they are confirmed, then drops what a deferred `invalidate` was waiting on. */
function settleKey(key: CacheKey): void {
  for (let first = layersOn(key)[0]; first?.confirmed.has(key); first = layersOn(key)[0]) {
    const apply = first.applies.get(key)!;
    first.applies.delete(key);
    first.confirmed.delete(key);
    if (first.applies.size === 0) layers.splice(layers.indexOf(first), 1);
    const newest = latest.get(key);
    if (newest?.ok) latest.set(key, { ok: true, value: applySafely(apply, newest.value) });
    const entry = entries.get(key);
    if (staleWhileLayered.has(key) && layersOn(key).length === 0) {
      staleWhileLayered.delete(key);
      entries.delete(key);
    } else if (entry?.result.ok) {
      // The write is now the stored truth, so the screen does not step back
      // to the pre-write value between the headers and the caller's `prime`
      // of the server's own answer.
      entries.set(key, { ...entry, result: { ok: true, value: applySafely(apply, entry.result.value) } });
    }
  }
  if (layersOn(key).length === 0) {
    if (staleWhileLayered.delete(key)) entries.delete(key);
    shown.delete(key);
    shownLatest.delete(key);
  }
}

/** Calls `listener` whenever any stored answer changes; returns the unsubscribe. */
export function subscribeQueryCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * One monotonic clock for the whole cache. Every read takes a ticket from it;
 * every invalidation and every clear stamps itself with one.
 *
 * This is the same shape as `HomeScreen`'s `loadTicket`, and it is here for
 * a race that ticket does not cover: a read already on the wire when a write
 * lands. Without it, `dispatch(command)` → (the in-flight `GET /api/trips/:id`
 * resolves) would STORE the pre-command trip, and the next mount inside the
 * window would serve it — a board that silently reverts the edit you just made.
 * The read still returns its stale value to the caller that asked for it (it
 * asked before the write, and TripProvider reconciles from the command's own
 * response anyway); it just may not be CACHED.
 *
 * **It never resets, and that is the point** (CodeRabbit, PR #175). This was a
 * per-key counter that `clearQueryCache` cleared along with everything else —
 * so a read that started before the clear had captured `0`, compared equal to a
 * freshly-cleared `0`, and repopulated the cache it had just been flushed out
 * of. `resetDemoData` is the live caller, and it deletes every trip the account
 * has: a deleted trip came straight back. A clock that only ever goes up cannot
 * have that bug, because a ticket taken before a stamp is always below it.
 */
let clock = 0;

/** When each key was last invalidated, by clock ticket. */
const invalidatedAt = new Map<CacheKey, number>();

/** When the whole cache was last cleared, by clock ticket. */
let clearedAt = 0;

/**
 * May a read that took ticket `token` still store its result under `key`?
 *
 * No if the key was invalidated, or the cache cleared, after it started.
 */
function mayStore(key: CacheKey, token: number): boolean {
  return (invalidatedAt.get(key) ?? 0) < token && clearedAt < token;
}

/**
 * Key prefixes with a write outstanding, and how many (writes to one trip can
 * overlap — the optimistic sender is sequential, but a page autosave and a
 * command are not).
 *
 * **This is the third race, and the one only a browser found** (PR #175). The
 * first two were about a read on the WIRE when a write landed. This one is
 * about a read that never reaches the wire at all: `cachedRead` served a
 * STORED entry from before the command was even sent, because invalidating in
 * a `finally` happens when the write RESOLVES — and by then `TripProvider` has
 * already taken that answer and set its state. It reads once on mount, so
 * there is no second read to correct it: the board came back missing the day
 * you had just added and stayed that way until a document reload.
 *
 * Reproduced on the preview by adding a day and navigating away and back
 * inside the window — naturally about one time in five, and every time with a
 * slow write.
 *
 * The rule this encodes: **a read taken while a write to its trip is
 * outstanding is not cacheable.** Two mechanisms, and deliberately only two,
 * because a third was written and removed — no test could kill it on its own,
 * and a mechanism no test can kill is the unproven claim this file has already
 * been caught by twice:
 *
 * 1. `beginWrite` CLEARS the scope, so a read arriving after the write was
 *    sent finds nothing stored and nothing pre-write to join. This is the fix
 *    for the defect above.
 * 2. While the scope is open nothing may be STORED, so two reads during one
 *    write do not share an answer the write has since falsified — the first
 *    can precede the server applying the command and the second follow it.
 */
const writing = new Map<string, number>();

function writeOutstandingFor(key: CacheKey): boolean {
  for (const prefix of writing.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Open a write scope. Clears what is cached under `prefix` now, and suspends
 * caching for it until the matching `endWrite`.
 *
 * Pair it with `endWrite`. `send()` (`net.ts`) closes the scope when the response
 * headers arrive (its `finally`), before the caller has read the body.
 */
export function beginWrite(prefix: string): void {
  invalidate(prefix);
  writing.set(prefix, (writing.get(prefix) ?? 0) + 1);
}

/** Close a write scope, and clear anything cached while it was open. The device copy is `refillFromWrite`'s. */
export function endWrite(prefix: string): void {
  const left = (writing.get(prefix) ?? 1) - 1;
  if (left <= 0) writing.delete(prefix);
  else writing.set(prefix, left);
  invalidate(prefix);
  for (const waiter of [...settleWaiters]) {
    if (writesOverlapping(waiter.prefix)) continue;
    settleWaiters.delete(waiter);
    waiter.resolve();
  }
}

/** Callers of `writesSettled` still waiting for their scope to close. */
const settleWaiters = new Set<{ prefix: string; resolve: () => void }>();

/**
 * Whether a write overlapping `prefix` is outstanding now — `writesSettled`'s
 * question without the waiting, for a caller deciding whether a value it holds
 * may be stored (`primeTripSeed`'s caller).
 */
export function writesOpen(prefix: string): boolean {
  return writesOverlapping(prefix);
}

/** Whether any open write scope could move a key under `prefix`, or be moved by one. */
function writesOverlapping(prefix: string): boolean {
  for (const open of writing.keys()) {
    if (prefix.startsWith(open) || open.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Resolves once no write overlapping `prefix` is outstanding, or `null` if
 * none is outstanding now.
 *
 * **For a reader that must not be left behind by a write it cannot see**
 * (KI-2026-09-14-e). A read taken while a write is open is not cached, but it
 * is still RETURNED — and if the write is applied after that read was
 * answered, the reader holds the pre-write state with nothing to correct it.
 * The write that did it is usually one a component that has since unmounted
 * sent: the optimistic sender's head, or KI-5's unmount flush. A reader that
 * mounts during such a write asks this, and reads again when it resolves.
 */
export function writesSettled(prefix: string): Promise<void> | null {
  if (!writesOverlapping(prefix)) return null;
  return new Promise((resolve) => settleWaiters.add({ prefix, resolve }));
}

/** The scope that matches every key — `"".startsWith` is true of all of them. */
export const ALL_KEYS = "";

/**
 * **The device copy** (ADR-098 decision 1, M69 part 7). When one is attached,
 * an answer for a family the policy table keeps (`offline/policy.ts`, asked through `offline/rules.ts`) is also
 * written to it, and a read that gets NO network answer (status 0) is answered
 * from it. Which families, which trips and how a stored value is re-read are
 * the policy's; nothing here knows a screen or a data set.
 *
 * ADR-046 still holds: the copy is used only when the network has failed, never
 * in place of a fresh read, and it is never stored back into the memory above,
 * so the next read still goes to the wire.
 *
 * Attached once the signed-in account is known (`openDeviceStore`), detached
 * at sign-out. With none attached the cache behaves as it did before M69.
 */
let device: DeviceStore | null = null;

/** Attaches the signed-in account's device copy to the read path, or detaches it with `null`. */
export function attachDeviceStore(store: DeviceStore | null): void {
  device = store;
  awaitingDetail.clear();
  refusedTrips.clear();
}

/** Whether `store` is still the attached copy: false after a sign-out or an account change detached it. */
export function isAttachedDeviceStore(store: DeviceStore): boolean {
  return device === store;
}

/** Whether the server has refused `tripId` since it last answered for it: nothing of it is to be kept. */
export function isTripRefused(tripId: string): boolean {
  return refusedTrips.has(tripId);
}

/**
 * Trips the server has refused (403, 404), each with the clock ticket of the refusal. Until a read sent
 * AFTER it succeeds, nothing of the trip is written to the copy or answered from it: an answer already
 * on the wire, or one still held in memory, would put it straight back.
 */
const refusedTrips = new Map<string, number>();

/**
 * Answers for a trip's non-detail families that landed before its detail did.
 * The window (D3) is the detail's to say, and the page screen reads both at
 * once, so on a cold deep link the page can come first: it waits here, and
 * `keepOnDevice` writes it when the detail arrives. `invalidate` drops what it
 * covers, so a write is not undone by a wait.
 */
const awaitingDetail = new Map<string, Map<CacheKey, unknown>>();

/**
 * Every change to the device copy, one at a time and in the order it was asked for. A refill is a
 * read and then a write, so two running at once would each put back what the other removed.
 */
let deviceWork: Promise<void> = Promise.resolve();

function queueDevice(work: () => Promise<void>): void {
  deviceWork = deviceWork.then(() => quietly(work));
}

/** Resolves once every change asked of the device copy so far has been made. For tests. */
export function deviceWorkDone(): Promise<void> {
  return deviceWork;
}

/** Drops a whole trip from the copy, and what the offline bar was told about it. */
function forgetTrip(store: DeviceStore, tripId: string): void {
  awaitingDetail.delete(tripId);
  offlineStatus.forget(tripId);
  queueDevice(async () => {
    await store.dropTrip(tripId);
    // Again: a write queued ahead of this one says when it saved.
    offlineStatus.forget(tripId);
    await unlist(store, tripId);
  });
}

/** Takes a trip that is gone out of whatever lists it (`withoutTrip`), so the copy does not go on naming it. */
async function unlist(store: DeviceStore, tripId: string): Promise<void> {
  for (const key of await store.keys("")) {
    const without = policyFor(key)?.withoutTrip;
    if (without === undefined) continue;
    const kept = await store.read(key);
    const next = kept === null ? undefined : without(kept.value, tripId);
    // Checked after the read, which a sign-out can overtake: nothing goes back into a wiped copy.
    if (next !== undefined && device === store) await store.write(key, next);
  }
}

/** Every device call is best effort: a full disk or a blocked database costs the copy, never the read. */
async function quietly(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch {
    // Part 8's warm step is what stops on a storage error; a single read does not report one.
  }
}

/**
 * Write `value` to the device copy, if the policy keeps its family and the trip
 * is in the window (D3). The window is read off the trip's detail: from memory,
 * and when a write has cleared that (or it has not landed yet), from the detail
 * already on the device, whose window was decided when it was kept. With neither
 * the value waits: the page reading it has asked for the detail beside it.
 */
function keepOnDevice(key: CacheKey, value: unknown): void {
  const store = device;
  const tripId = tripIdOf(key);
  const row = policyFor(key);
  if (store === null || !row?.persist) return;
  if (tripId !== null) {
    if (refusedTrips.has(tripId)) return;
    if (row.gone?.(value)) return forgetTrip(store, tripId);
    const isDetail = key === tripKeys.detail(tripId);
    const detail = isDetail ? (value as TripDetail) : okValue<TripDetail>(tripKeys.detail(tripId));
    if (detail === undefined) {
      const waiting = awaitingDetail.get(tripId) ?? new Map<CacheKey, unknown>();
      waiting.set(key, value);
      awaitingDetail.set(tripId, waiting);
      queueDevice(async () => {
        const kept = await store.read(tripKeys.detail(tripId));
        if (kept === null) return;
        const globals = await store.read(tripKeys.globals(tripId));
        if (inWindow(kept.value as TripDetail, (globals?.value ?? null) as TripGlobals | null)) {
          await write(store, tripId, key, value);
        }
      });
      return;
    }
    // A trip a read has just said is gone keeps nothing more.
    if (!isDetail && policyFor(tripKeys.detail(tripId))?.gone?.(detail)) return;
    const keeps = inWindow(detail, okValue<TripGlobals>(tripKeys.globals(tripId)) ?? null);
    if (isDetail) {
      // The window is now known, for what waited on it as well.
      const waiting = awaitingDetail.get(tripId);
      awaitingDetail.delete(tripId);
      if (keeps) for (const [waitingKey, waitingValue] of waiting ?? []) keepOnDevice(waitingKey, waitingValue);
    }
    if (!keeps) return;
  }
  queueDevice(() => write(store, tripId, key, value));
}

function inWindow(detail: TripDetail, globals: TripGlobals | null): boolean {
  return inTripWindow(detail, globals, { at: Date.now(), deviceZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
}

/** Puts one value into the copy, unless it was detached while this waited its turn: nothing goes back into a wiped one. */
async function write(store: DeviceStore, tripId: string | null, key: CacheKey, value: unknown): Promise<void> {
  if (device !== store || (tripId !== null && refusedTrips.has(tripId))) return;
  const older = policyFor(key)?.older;
  if (older !== undefined) {
    const kept = await store.read(key);
    if (kept !== null && older(kept.value, value)) return;
  }
  if (!(await store.write(key, value))) return;
  if (tripId !== null) offlineStatus.noteSaved(tripId, Date.now());
}

function okValue<T>(key: CacheKey): T | undefined {
  const hit = entries.get(key)?.result;
  return hit?.ok ? (hit.value as T) : undefined;
}

const NOT_SAVED = "No connection, and this was not saved on this device.";

/**
 * A read that got no answer and has no copy. A screen shows the message as it is, and the browser's
 * own ("Failed to fetch") reads as the app breaking. With no copy attached nothing was ever going to
 * be saved, so the failure stands.
 */
function notSaved<T>(failure: ApiResult<T>): ApiResult<T> {
  return device === null || failure.ok ? failure : { ok: false, error: { ...failure.error, message: NOT_SAVED } };
}

/** What stands in for a read that got no network answer: the device's copy, or `null` with none. */
async function answerFromDevice<T>(key: CacheKey): Promise<ApiResult<T> | null> {
  const store = device;
  const tripId = tripIdOf(key);
  const refusedNow = () => device !== store || (tripId !== null && refusedTrips.has(tripId));
  if (store === null || refusedNow()) return null;
  let kept: Awaited<ReturnType<DeviceStore["read"]>> = null;
  await quietly(async () => {
    kept = await store.read(key);
  });
  // Asked again: a sign-out or a refusal can overtake the read.
  if (kept === null || refusedNow()) return null;
  const { value, savedAt } = kept as { value: unknown; savedAt: number };
  offlineStatus.noteServed(tripId ?? NO_TRIP, savedAt, key);
  return { ok: true, value: value as T };
}

/**
 * A refusal that says this person no longer reaches the trip (403) or that it
 * is gone (404): its copy on the device goes at once (ADR-098 decision 6). The
 * policy row says what the key's 404 speaks for: a trip-level family's is the
 * trip's, a page's is that page's alone, under every key it is kept by and in
 * the list that names it. A 403 is the person losing the trip, whatever the key.
 */
function forgetOnDevice(key: CacheKey, status: number): void {
  const store = device;
  const tripId = tripIdOf(key);
  if (store === null || tripId === null) return;
  const row = policyFor(key);
  if (row?.refusal === "key" && status === 404) {
    const gone = row.goneWith?.(key) ?? [key];
    for (const each of gone) awaitingDetail.get(tripId)?.delete(each);
    queueDevice(() => applyToDevice(store, tripKeys.all(tripId), { answer: undefined, removed: gone }));
  } else {
    refusedTrips.set(tripId, ++clock);
    forgetTrip(store, tripId);
  }
}

/**
 * **What a write that went through does to the device copy** (`send()` calls it for a write with a
 * scope). The entries it deleted go, a whole trip's with what the offline bar knew of it. Every other
 * copy stays readable, "as last seen", and is rewritten where the policy table finds its new value in
 * the write's answer: nothing is dropped that nothing would put back. It refills and never starts a
 * copy, so the window (D3) was already decided when the copy was made. Call it before the answer's
 * body is read.
 */
export function refillFromWrite(prefix: string, response: Response, removed: readonly string[] = []): void {
  const store = device;
  if (store === null) return;
  let answer: Promise<unknown>;
  try {
    // A body can be read once, and the caller reads it.
    answer = response.clone().json().catch(() => undefined);
  } catch {
    answer = Promise.resolve(undefined);
  }
  queueDevice(async () => applyToDevice(store, prefix, { answer: await answer, removed }));
}

/** Drops what `removed` names, then refills what is kept under `prefix` from the answer. */
async function applyToDevice(store: DeviceStore, prefix: string, applied: AppliedWrite): Promise<void> {
  const { removed } = applied;
  for (const gone of removed) {
    await store.dropUnder(gone);
    const tripId = tripIdOf(gone);
    if (gone === ALL_KEYS) offlineStatus.reset();
    else if (tripId !== null && gone === tripKeys.all(tripId)) {
      offlineStatus.forget(tripId);
      await unlist(store, tripId);
    }
  }
  // A write that says the trip is gone takes it out of the lists even with no detail kept to refill:
  // a trip outside the window is listed and nothing else.
  const written = tripIdOf(prefix);
  if (written !== null) {
    const key = tripKeys.detail(written);
    const row = policyFor(key);
    // A `gone` family's new value is all in the answer, so there is no kept one to hand it.
    const next = row?.refill?.(undefined, applied, key);
    if (next !== undefined && row?.gone?.(next)) return forgetTrip(store, written);
  }
  for (const key of await store.keys(prefix)) {
    const row = policyFor(key);
    if (row?.refill === undefined) continue;
    const kept = await store.read(key);
    if (kept === null) continue;
    const next = row.refill(kept.value, applied, key);
    // Checked after the read, which a sign-out can overtake: nothing goes back into a wiped copy.
    if (next === undefined || device !== store || row.older?.(kept.value, next)) continue;
    const tripId = tripIdOf(key);
    if (tripId !== null && row.gone?.(next)) {
      await store.dropTrip(tripId);
      offlineStatus.forget(tripId);
      await unlist(store, tripId);
    } else await store.write(key, row.parse(next));
  }
}

export type CachedReadOptions<T = unknown> = {
  /** Reuse a stored result younger than this. Defaults to `DEDUPE.NAVIGATION`. */
  dedupeMs?: number;
  // True for a read that must be the server's own word (a conflict check): with
  // no network it fails, rather than answering from the device copy. Stated as
  // what the read IS so a caller names no offline machinery (ADR-098).
  authoritative?: boolean;
  // For a caller that writes what it reads to the device itself (the warm step,
  // which must learn of a refused write): called with each answer the cache
  // takes as current, a stored one or a hit, and never with one a write
  // overlapped, so a stale read is not kept under a fresh time. The read does
  // not write it a second time. Must not throw.
  keepWith?: (value: T) => Promise<void>;
  /**
   * False for a read whose answer is only being kept on the device (the warm's
   * notebook pages): it is handed to `keepWith` and not held in memory, which
   * would otherwise grow with every page of every trip opened. Default true.
   */
  inMemory?: boolean;
  /**
   * Answer without the writes still on their way, for a screen that holds the answer and shows it
   * through `useCachedValue`, which applies them itself. Held with them applied, a refused write
   * could not be taken back off the screen.
   */
  stored?: true;
};

/**
 * Read through the cache.
 *
 * Three outcomes, in order: a stored result inside the window is returned as
 * is; an identical read already in flight is joined rather than duplicated;
 * otherwise the read runs and its result is stored **if it succeeded**.
 *
 * **Failures are never stored.** A cached `ok: false` would make a retry a
 * no-op for the rest of the window — the user presses Try again and nothing
 * happens, which is a worse failure than the one it caches. Failures still
 * de-duplicate while in flight, which is the half that is safe.
 *
 * **This helper resolves and never rejects**, upholding the invariant
 * `apiClient.ts` and `pagesClient.ts` both state at the top of the file. The
 * catch below should be unreachable through those helpers; it is kept for the
 * reason `TripProvider.load`'s is — the cost of being wrong about that is a
 * caller's `.then` that never runs, and a spinner with no error and no retry.
 */
export function cachedRead<T>(
  key: CacheKey,
  read: () => Promise<ApiResult<T>>,
  options: CachedReadOptions<T> = {},
): Promise<ApiResult<T>> {
  const network = networkRead(key, read, options);
  if (!shellReads || options.authoritative || options.keepWith !== undefined) return network;
  return shellRead(key, network);
}

/**
 * **Reads in the offline shell** (M70): the server may neither answer nor fail, which is a weak
 * signal's usual shape, and a read that waits for it draws placeholders over a trip the phone holds.
 * So the device's copy answers at once, and a read with no copy fails after a few seconds, as it
 * would with no signal. The network read still runs and keeps what it brings.
 *
 * It stays on for as long as the shell is on screen: leaving it is a whole page load, and the server
 * answering is no promise that its other reads will. The session is read from a cookie, so it can
 * answer over a database that does not. Once it has, a read waits those few seconds for the network
 * before the copy stands in, since the shell may be held on screen over a good signal.
 */
let shellReads = false;
let shellServerAnswers = false;
const SHELL_READ_WAIT_MS = 3_000;

/** Turns the offline shell's reads on or off. */
export function setShellReads(on: boolean): void {
  shellReads = on;
  shellServerAnswers = false;
}

/** Whether the server last answered the shell: the network is then asked before the copy. */
export function setShellServerAnswers(answers: boolean): void {
  shellServerAnswers = answers;
}

async function shellRead<T>(key: CacheKey, network: Promise<ApiResult<T>>): Promise<ApiResult<T>> {
  const none: ApiResult<T> = { ok: false, error: { status: 0, message: "No answer yet" } };
  // A write's refill goes first, or a read straight after it answers from before it. Not for ever:
  // a write whose body stalls holds the queue.
  let queueTimer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([deviceWork, new Promise<void>((resolve) => (queueTimer = setTimeout(resolve, SHELL_READ_WAIT_MS)))]);
  clearTimeout(queueTimer);
  if (!shellServerAnswers) {
    const kept = await answerFromDevice<T>(key);
    if (kept !== null) return kept;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), SHELL_READ_WAIT_MS)));
  const result = await Promise.race([network, late]);
  clearTimeout(timer);
  return result ?? (await answerFromDevice<T>(key)) ?? notSaved(none);
}

function networkRead<T>(
  key: CacheKey,
  read: () => Promise<ApiResult<T>>,
  { dedupeMs = DEDUPE.NAVIGATION, authoritative = false, keepWith, inMemory = true, stored: unlayered }: CachedReadOptions<T>,
): Promise<ApiResult<T>> {
  const hit = entries.get(key);
  if (hit !== undefined && Date.now() - hit.storedAt < dedupeMs) {
    const shown = (unlayered ? hit.result : view(key)) as ApiResult<T>;
    // What is kept is the stored answer, never the optimistic layers over it, and nothing while a
    // write could still move it: a value the server then refuses must not be kept under a fresh time.
    const stored = hit.result;
    if (keepWith !== undefined && stored.ok && layersOn(key).length === 0 && !writeOutstandingFor(key)) {
      return keepWith(stored.value as T).then(() => shown);
    }
    return Promise.resolve(shown);
  }

  // Only a read that is still current may be joined. `invalidate` and
  // `clearQueryCache` DETACH the requests they supersede (rather than merely
  // marking them), so what is left here is never pre-write.
  // A reader joining a read on the wire shares its NETWORK answer, not its policy: whether a
  // failure is then answered from the device depends on what the joiner asked for.
  const pending = inFlight.get(key);
  if (pending !== undefined) return answer(pending, keepWith, key, authoritative);

  const token = ++clock;
  const entry = { token, current: false } as Pending;
  const request = (async (): Promise<ApiResult<T>> => {
    try {
      const result = await read();
      const tripId = tripIdOf(key);
      // Sent after the refusal and answered: the person reaches the trip again.
      if (result.ok && tripId !== null && token > (refusedTrips.get(tripId) ?? token)) refusedTrips.delete(tripId);
      if (result.ok && !writeOutstandingFor(key) && mayStore(key, token)) {
        staleWhileLayered.delete(key);
        if (inMemory) entries.set(key, { result, storedAt: Date.now() });
        if (inMemory) latest.set(key, result);
        if (keepWith === undefined) keepOnDevice(key, result.value);
        if (inMemory) emitChange();
        entry.current = true;
      }
      if (result.ok) {
        offlineStatus.clearServed(tripId ?? NO_TRIP, key);
      } else if (result.error.status === 403 || result.error.status === 404) {
        forgetOnDevice(key, result.error.status);
      }
      return result;
    } catch (err) {
      return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
    } finally {
      if (inFlight.get(key)?.token === token) inFlight.delete(key);
    }
  })();

  entry.promise = request as Promise<ApiResult<unknown>>;
  inFlight.set(key, entry);
  return answer(entry, keepWith, key, authoritative);
}

/**
 * One reader's answer from a shared read. Keeping it is that reader's own step, after the network's
 * answer, so a reader joining a warm's read does not wait on the warm's write to the device.
 */
async function answer<T>(
  pending: Pending,
  keepWith: ((value: T) => Promise<void>) | undefined,
  key: CacheKey,
  authoritative: boolean,
): Promise<ApiResult<T>> {
  const result = (await pending.promise) as ApiResult<T>;
  // Only an answer that was taken as current: one a write overtook is not kept under a fresh time.
  if (result.ok && pending.current && keepWith !== undefined) await keepWith(result.value).catch(() => undefined);
  return settle(key, result, authoritative);
}

/** What a reader gets for the network's answer: with no network, the device's copy unless the read must be the server's own word. */
async function settle<T>(key: CacheKey, result: ApiResult<T>, authoritative: boolean): Promise<ApiResult<T>> {
  // `unreadable` is an answer that came and did not parse: old data must not stand in for it.
  const unanswered = !result.ok && result.error.status === 0 && result.error.code !== "unreadable";
  if (!unanswered || authoritative) return result;
  return (await answerFromDevice<T>(key)) ?? notSaved(result);
}

/**
 * The last successful result stored under `key`, **however old**, or
 * `undefined` if there is none — synchronously, for a first render.
 *
 * **For painting, never for deciding.** A component that remounts every time
 * it is shown (Trip settings' sections: the sheet's content unmounts when it
 * closes) starts from `undefined` and draws a skeleton on every open, then
 * reflows when its read lands — even when that read is a cache hit, because
 * `cachedRead` answers through a promise, after the first paint. Peeking gives
 * it the last answer to paint at once; it still calls `cachedRead` on mount,
 * which revalidates in the background once the window has passed.
 *
 * This is stale-while-revalidate, and it keeps the module's promise: the
 * window still decides whether a read goes to the wire, and every write still
 * invalidates, so a peek can never show something a local write has
 * falsified — only something a remote write has, for as long as the
 * revalidation it is followed by takes.
 */
export function peekCached<T>(key: CacheKey): T | undefined {
  const shownResult = view(key);
  return shownResult?.ok ? (shownResult.value as T) : undefined;
}

/**
 * Store `value` as the answer under `key`, as if a read had just returned it.
 *
 * **For a write whose response IS the new state** — the cover picker's pick
 * answers with the cover it stored, so reading it back again would only cost a
 * request and leave every painter of the key on the old one until it landed.
 * Supersedes any read of `key` already on the wire, the way `invalidate` does:
 * that read started before the write, and must not be stored over it.
 *
 * `silent` stores without telling the subscribers: for a prime made DURING a
 * render (`TripProvider`'s seed), where notifying would update another
 * component mid-render — React's "Cannot update a component while rendering a
 * different component". Its readers render from the same seed anyway.
 */
export function primeCached<T>(key: CacheKey, value: T, { silent = false }: { silent?: boolean } = {}): void {
  invalidatedAt.set(key, ++clock);
  inFlight.delete(key);
  // A prime is the server's own answer, so it is fresh: nothing left to drop later.
  staleWhileLayered.delete(key);
  const result = { ok: true, value } as const;
  entries.set(key, { result, storedAt: Date.now() });
  latest.set(key, result);
  keepOnDevice(key, value);
  if (!silent) emitChange();
}

/**
 * `peekCached`, but never taken away by an invalidation: the newest value the
 * key was given, with the writes still pending on it applied.
 */
export function peekLatest<T>(key: CacheKey): T | undefined {
  const result = view(key, latest.get(key), shownLatest);
  return result?.ok ? (result.value as T) : undefined;
}

/**
 * A screen's own state is the newest value of `key`: it read it, or adopted a
 * write's answer. Only `peekLatest` sees it; no read is answered from it.
 */
export function holdLatest<T>(key: CacheKey, value: T): void {
  const held = latest.get(key);
  if (held?.ok && held.value === value) return;
  latest.set(key, { ok: true, value });
  emitChange();
}

/**
 * Drop everything cached under `prefix`, and stop any read already in flight
 * under it from being stored.
 *
 * Call it after a successful write, with the widest prefix the write could
 * have moved — `tripKeys.all(tripId)` for a planning command or a page edit.
 * The keys are built so a prefix names a family; see `queryKeys.ts`.
 */
export function invalidate(prefix: string): void {
  const at = ++clock;
  for (const [tripId, waiting] of awaitingDetail) {
    for (const key of waiting.keys()) if (key.startsWith(prefix)) waiting.delete(key);
    if (waiting.size === 0) awaitingDetail.delete(tripId);
  }
  let dropped = false;
  for (const key of entries.keys()) {
    if (!key.startsWith(prefix)) continue;
    if (layersOn(key).length > 0) {
      staleWhileLayered.add(key);
      continue;
    }
    entries.delete(key);
    dropped = true;
  }
  // A COPY of the keys: the loop deletes from the map it is walking.
  for (const key of [...inFlight.keys()]) {
    if (!key.startsWith(prefix)) continue;
    invalidatedAt.set(key, at);
    // DETACHED, not just stamped (CodeRabbit, PR #175). Stamping alone stopped
    // the pre-write read from being stored but left its promise here to be
    // JOINED — so the next read after the write got the pre-write answer handed
    // straight to it, without the cache being consulted at all. The request
    // still resolves for whoever already awaits it; it is simply no longer the
    // answer anyone new receives.
    inFlight.delete(key);
  }
  if (dropped) emitChange();
}

/**
 * Empty the cache completely. For tests.
 *
 * **Deliberately not wired to sign-out**, which is the first thing to check of
 * any module-level cache holding another account's trips. It does not need to
 * be: `signOut({ callbackUrl: "/" })` in `AccountMenu` ends in a
 * `window.location.href` assignment — a full document load, which takes this
 * module's Maps with it. The cache outlives a client-side route change, which
 * is the whole point, and cannot outlive a sign-out.
 *
 * **The memory only.** The device copy is not touched, and survives a reload
 * by design; sign-out wipes it (`signOutHere`).
 */
export function clearQueryCache(): void {
  // Stamp BEFORE emptying, and never reset `clock` — see its comment. Every
  // read already on the wire holds a ticket below this stamp, so none of them
  // can store.
  clearedAt = ++clock;
  entries.clear();
  awaitingDetail.clear();
  layers.length = 0;
  staleWhileLayered.clear();
  shown.clear();
  latest.clear();
  shownLatest.clear();
  inFlight.clear();
  invalidatedAt.clear();
  writing.clear();
  // No scope is open any more, so nobody is waiting on one.
  for (const waiter of settleWaiters) waiter.resolve();
  settleWaiters.clear();
  emitChange();
}
