"use client";

import { useSyncExternalStore } from "react";
import { CONFLICT_PREFIX } from "@/lib/offline/conflicts";
import { deviceStore } from "@/lib/offline/device";
import { SCHEMA_VERSION, type StoreAdapter, type StoredEntry } from "@/lib/offline/store";

/**
 * **The outbox** (ADR-098 decision 2): a write the policy table says to `queue`,
 * made with no signal, waits here on the device and is sent when the signal
 * returns. It lives in the device copy's own store, so it belongs to that
 * account's copy and is wiped with it (sign-out, a wrong account). A session
 * that merely expired leaves it (`shedDeviceCopy`).
 *
 * - **Merge by key, within one lineage.** A newer document replaces the one
 *   queued under its key (a notebook page) only when it was typed on top of it:
 *   same `lineage`. It keeps the older's place in the order and the revision it
 *   was typed against (`merge`). Words from another lineage (another tab, or a
 *   page loaded without them) get an entry of their own, so neither is lost.
 *   A write with no words (a rename) merges into whatever is last.
 * - **Ordered replay**, oldest first, one at a time. No signal stops it; a
 *   fault that is one key's own (a 5xx) passes that key over and sends the rest.
 * - **A board unit is kept while it is on its way** (ADR-100 decision 1): an entry of its own (`keep`),
 *   never merged, dropped when the server answers. While the page that made it can still send it, the
 *   replay leaves it and everything behind it in its trip. No sender sends past an earlier one that has
 *   none (`stranded`), and one refused takes what its page queued behind it.
 * - **One tab replays.** Web Locks, where the browser has them; every tab hears
 *   `online`, one holds the lock.
 * - **Never drops silently.** An entry leaves the outbox only when the server
 *   took it, or when the server refused it for good AND the refusal is kept
 *   (`onRefused`: a conflict record, or for a board unit a lost record, `keepLost`). If keeping the
 *   refusal fails the entry stays. The person's own Discard of a stuck unit is the exception (`net.ts`).
 *   A board on screen that is refused keeps its own lost record (`holdLoss`) and offers Retry itself.
 *
 * It knows nothing of pages or of `fetch`: what is sent, and what a refusal
 * means, are `deliver` and `onRefused`, given by `net.ts`, the one place a
 * request is made.
 */

export type QueuedRequest = { path: string; method: string; headers: Record<string, string>; body: string };
export type OutboxEntry = {
  /** Which entry this is: a key can hold several, of different lineages. */
  id: string;
  /** The merge key: the device key of the thing written (a page). */
  key: string;
  /** Whose words these are: writes of one lineage were typed on top of each other. None for a write with no words. */
  lineage?: string;
  /** The document the words were typed on. */
  was?: unknown;
  /** The request bodies this entry has been sent as, latest last: one may have landed with its answer lost. */
  tried?: readonly string[];
  /** Newer request bodies of the same lineage sent past this entry (an unload flush). */
  passed?: readonly string[];
  /** Order of first queueing; a merged write keeps its place. */
  seq: number;
  /** Bumped by a merge, so a delivery of an older version does not remove a newer one. */
  rev: number;
  request: QueuedRequest;
  /** What `send()` needs to close the write's scope, once it is sent. */
  scope?: string;
  family?: string;
  /** The device keys of the thing written. */
  target?: readonly string[];
  /** Who typed it. It is only ever sent under this account's session. */
  account?: string;
  /** The page whose sender holds this entry: it is not replayed while that page still does. */
  owner?: string;
  /** Entries that go in order with each other: when one cannot go, none behind it does. Its own key without. */
  group?: string;
  /** What the person did, in words, to say what a refusal lost. */
  label?: string;
  queuedAt: number;
};

/** What delivering one entry came to. `retry`: no signal or a fault that may pass; try later. */
export type Delivery =
  | { kind: "sent"; body: unknown }
  /** `only: "key"`: the fault is this write's own, so the other keys are still sent. */
  | { kind: "retry"; only?: "key" }
  | { kind: "refused"; status: number; code?: string; message: string };

/** A refused board unit, kept until the person dismisses it. */
export type Lost = { id: string; message: string; at: string; request: QueuedRequest };
export type Deliver = (entry: OutboxEntry) => Promise<Delivery>;
/** Keeps a permanent refusal where the person will find it. Resolves `false`, or rejects, when it could not, and the entry stays. */
export type OnRefused = (
  entry: OutboxEntry,
  refusal: Extract<Delivery, { kind: "refused" }>,
  /** How many entries made behind it are taken with it. */
  behind: number,
) => Promise<boolean>;
/** Combines the entry already queued under a key with a newer request for it. */
export type Merge = (older: QueuedRequest, newer: QueuedRequest) => QueuedRequest;
/** Moves a request that was merged in while the one before it was in flight on to what that one left behind (`answer`). */
export type Rebase = (newer: QueuedRequest, answer: unknown, delivered: QueuedRequest) => QueuedRequest;
export type OutboxExtra = Pick<OutboxEntry, "scope" | "family" | "target" | "account" | "lineage" | "was" | "owner" | "group" | "label">;
/** What was delivered: the request body as it went, and whose words it carried. */
export type Delivered = { body: string; lineage?: string };
export type DeliveredListener = (answer: unknown, sent: Delivered) => void;

const PREFIX = "outbox:";
const LOST = "lost:";
const UNIT = "unit:";
/** A page's lock, held for as long as the page lives, so another tab can tell its sender is still there. */
const PAGE_LOCK = "tc-page:";
const LOCK = "tc-outbox-replay";
const WRITE_LOCK = "tc-outbox-write";
const CHANNEL = "tc-outbox";
/** How many bodies an entry remembers of what was sent: enough for a few lost answers in a row. */
const REMEMBERED = 5;

type Message = { delivered?: { key: string; answer: unknown; sent: Delivered } };

export type OutboxSnapshot = { readonly pending: readonly string[] };
const NONE: OutboxSnapshot = { pending: [] };

type Source = () => Promise<StoreAdapter | null>;

/** The key of one board unit: its own, so units never merge. */
export const unitKey = (tripId: string, unitId: string): string => `${UNIT}${tripId}:${unitId}`;
/** Whether `key` is a board unit's. */
export const isUnitKey = (key: string): boolean => key.startsWith(UNIT);

/**
 * How many things typed are on this device and nowhere else: queued, refused and waiting on a choice
 * (`conflicts.ts`), or refused and not yet dismissed (`keepLost`). A wipe takes all three. Read off
 * the device's own keys, not the outbox's list, which is empty until it has been read.
 */
export async function countUnsentChanges(adapter: Pick<StoreAdapter, "keys">): Promise<number> {
  const unsaved = [PREFIX, CONFLICT_PREFIX, LOST];
  return (await adapter.keys()).filter((key) => unsaved.some((prefix) => key.startsWith(prefix))).length;
}

/** The outbox kept in `source`'s copy: queueing, replaying, and the list of keys waiting. */
export function createOutbox(source: Source, page: string = Math.random().toString(36).slice(2)) {
  let snapshot: OutboxSnapshot = NONE;
  const listeners = new Set<() => void>();
  const deliveredListeners = new Map<string, Set<DeliveredListener>>();
  let hydrated = false;
  let replaying: Promise<void> | null = null;
  // The entries this page's sender holds, and those of them the device took.
  const claimed = new Set<string>();
  const stored = new Set<string>();
  // Those being removed: their sender's until the removal is done.
  const dropping = new Set<string>();
  const claims = (key: string) => claimed.has(key) || dropping.has(key);
  let announced = false;
  let again = false;
  let writing: Promise<unknown> = Promise.resolve();
  let channel: BroadcastChannel | null = null;

  const set = (keys: readonly string[]) => {
    const pending = [...new Set(keys)];
    const same = pending.length === snapshot.pending.length && pending.every((key, i) => key === snapshot.pending[i]);
    if (same) return;
    snapshot = pending.length === 0 ? NONE : { pending };
    listeners.forEach((listener) => listener());
  };

  /** Whether a unit of `tripId` with no sender here waits ahead of `key` (of anything, when `key` is not queued). */
  function strandedAhead(tripId: string, key: string): boolean {
    for (const queued of snapshot.pending) {
      if (queued === key) return false;
      if (queued.startsWith(unitKey(tripId, "")) && !claims(queued)) return true;
    }
    return false;
  }

  async function load(adapter: StoreAdapter): Promise<OutboxEntry[]> {
    const keys = (await adapter.keys()).filter((key) => key.startsWith(PREFIX));
    const rows = await Promise.all(keys.map((key) => adapter.get(key)));
    return rows
      .filter((row): row is StoredEntry => row !== undefined && row.schemaVersion === SCHEMA_VERSION)
      .map((row) => ({ ...(row.value as OutboxEntry), id: row.key.slice(PREFIX.length) }))
      .sort((a, b) => a.seq - b.seq);
  }

  const store = (entry: OutboxEntry): StoredEntry => ({ key: PREFIX + entry.id, value: entry, savedAt: entry.queuedAt, schemaVersion: SCHEMA_VERSION });

  /** Rewrites one entry, if it is still queued. Inside `exclusive`. */
  async function amend(adapter: StoreAdapter, id: string, change: (entry: OutboxEntry) => OutboxEntry): Promise<OutboxEntry | undefined> {
    const now = (await adapter.get(PREFIX + id))?.value as OutboxEntry | undefined;
    if (now === undefined) return undefined;
    const next = change({ ...now, id });
    await adapter.put(store(next), next.account);
    return next;
  }

  // A change to the queue reads it, then writes it. Two at once (a page's autosave and its rename)
  // would each read the queue without the other and one would be lost, so they take turns, in this
  // tab and, with Web Locks, across tabs.
  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    const locked = () => (locks === undefined ? work() : (locks.request(WRITE_LOCK, {}, work) as Promise<T>));
    const next = writing.then(locked, locked);
    writing = next.catch(() => undefined);
    return next;
  }

  function announce(message: Message = {}): void {
    try {
      channel ??= typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL);
      channel?.postMessage(message);
    } catch {
      // A browser without it: the other tabs learn at their next replay.
    }
  }

  /** Holds this page's lock, once, and never lets go: it ends with the page. */
  function holdPageLock(): void {
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    if (announced || locks === undefined) return;
    announced = true;
    void locks.request(PAGE_LOCK + page, () => new Promise<never>(() => {})).catch(() => undefined);
  }

  /** Whether a sender that can still send this entry holds it, here or in another tab. */
  async function held(entry: OutboxEntry): Promise<boolean> {
    if (entry.owner === undefined) return false;
    if (entry.owner === page) return claimed.has(entry.key);
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    if (locks?.query === undefined) return false;
    return (await locks.query()).held?.some((lock) => lock.name === PAGE_LOCK + entry.owner) ?? false;
  }

  /**
   * Re-reads the queue from the device, for the in-memory view the screens read. `false` when it could
   * not be read, which leaves the view as it was: unreadable is not empty.
   */
  async function hydrate(): Promise<boolean> {
    const adapter = await source();
    const entries = adapter === null ? [] : await load(adapter).catch(() => null);
    if (entries === null) return false;
    set(entries.map((entry) => entry.key));
    hydrated = adapter !== null;
    return true;
  }

  const delivered = (key: string, answer: unknown, sent: Delivered) =>
    deliveredListeners.get(key)?.forEach((listener) => listener(answer, sent));

  if (typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(CHANNEL);
      // The tab that holds the lock delivers; the one that typed the words has to hear of it too.
      channel.onmessage = ({ data }: MessageEvent<Message>) => {
        if (data?.delivered) delivered(data.delivered.key, data.delivered.answer, data.delivered.sent);
        void hydrate();
      };
    } catch {
      channel = null;
    }
  }

  const api = {
    /** Keeps an entry this page is about to send itself; `release` or `drop` when it stops. */
    async keep(key: string, request: QueuedRequest, extra: OutboxExtra): Promise<void> {
      claimed.add(key);
      stored.add(key);
      holdPageLock();
      if (!(await api.enqueue(key, request, { ...extra, owner: page }))) stored.delete(key);
    },
    /** Whether `key` is kept, or being kept, for this page's sender. */
    holds: (key: string): boolean => stored.has(key),
    /** This page will not send `key` any more: the replay may. */
    release(key: string): void {
      claimed.delete(key);
      stored.delete(key);
      listeners.forEach((listener) => listener());
    },
    /** Whether this page's sender holds `key`: it is on its way. */
    claims,
    /** The write under `key` is done with (answered, or taken back): nothing of it is kept. */
    async drop(key: string): Promise<void> {
      claimed.delete(key);
      stored.delete(key);
      dropping.add(key);
      try {
        await exclusive(async () => {
          const adapter = await source();
          if (adapter === null) return;
          const queued = await load(adapter);
          const gone = queued.filter((entry) => entry.key === key);
          if (gone.length === 0) return;
          await adapter.remove(gone.map((entry) => PREFIX + entry.id));
          set(queued.filter((entry) => entry.key !== key).map((entry) => entry.key));
          announce();
        });
      } catch {
        // It is sent again at the next open, and the server applies its key once.
      } finally {
        dropping.delete(key);
      }
    },
    /** `stranded` by what was last read, for a page that is going and cannot wait. */
    strandedAhead,
    /** `strandedAhead`, read from the device, after whatever is being written to it. */
    async stranded(tripId: string, key: string): Promise<boolean> {
      if (!(await exclusive(hydrate).catch(() => false))) return true;
      return strandedAhead(tripId, key);
    },

    /** Keeps what a refused unit said, so a page that goes before it is read still says it. */
    async keepLost(entry: Pick<OutboxEntry, "id" | "request" | "queuedAt" | "account">, message: string, at: string = new Date().toISOString()): Promise<boolean> {
      const adapter = await source();
      if (adapter === null) return false;
      const value: Lost = { id: entry.id, message, at, request: entry.request };
      return adapter.put({ key: LOST + entry.id, value, savedAt: entry.queuedAt, schemaVersion: SCHEMA_VERSION }, entry.account);
    },
    async losses(): Promise<Lost[]> {
      const adapter = await source();
      if (adapter === null) return [];
      const keys = (await adapter.keys()).filter((key) => key.startsWith(LOST));
      const rows = await Promise.all(keys.map((key) => adapter.get(key)));
      return rows.filter((row): row is StoredEntry => row?.schemaVersion === SCHEMA_VERSION).map((row) => row.value as Lost);
    },
    async forgetLost(id: string): Promise<void> {
      await (await source())?.remove([LOST + id]);
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: (): OutboxSnapshot => snapshot,
    hydrate,
    /** Whether `getSnapshot` says what the attached copy holds, rather than nothing yet. */
    isHydrated: () => hydrated,
    /** The copy changed hands: what is in memory no longer speaks for it. */
    stale(): void {
      hydrated = false;
    },

    /** Calls `listener` with the server's answer each time an entry under `key` is delivered, by this tab or another; returns the unsubscribe. */
    onDelivered(key: string, listener: DeliveredListener): () => void {
      const set = deliveredListeners.get(key) ?? new Set();
      set.add(listener);
      deliveredListeners.set(key, set);
      return () => {
        set.delete(listener);
      };
    },

    /**
     * Keeps `request` for later under `key`. Resolves `false` when the device
     * cannot hold it (no copy attached, a storage failure), so the caller can
     * say the write was not kept rather than that it was.
     */
    async enqueue(
      key: string,
      request: QueuedRequest,
      extra: OutboxExtra,
      merge: Merge = (_older, newer) => newer,
      now: number = Date.now(),
    ): Promise<boolean> {
      try {
        return await exclusive(async () => {
          const adapter = await source();
          if (adapter === null || adapter.volatile) return false;
          // Another tab may have signed in as someone else and taken the copy: these words are not theirs.
          if (extra.account !== undefined && (await adapter.account()) !== extra.account) return false;
          const queued = await load(adapter);
          const last = queued.filter((entry) => entry.key === key).at(-1);
          // Words that were not typed on top of the queued ones do not contain them.
          const older = last?.lineage !== undefined && extra.lineage !== undefined && last.lineage !== extra.lineage ? undefined : last;
          const seq = (queued.at(-1)?.seq ?? 0) + 1;
          const entry: OutboxEntry = older
            ? {
                ...older,
                ...extra,
                lineage: extra.lineage ?? older.lineage,
                was: older.lineage === undefined ? extra.was : older.was,
                request: merge(older.request, request),
                rev: older.rev + 1,
              }
            : { id: `${key}#${seq}`, key, seq, rev: 1, request, ...extra, queuedAt: now };
          // The owner is read again in the write's own transaction: a tab that took the copy since the check above.
          if (!(await adapter.put(store(entry), extra.account))) return false;
          set([...queued.filter((e) => e.id !== entry.id), entry].sort((a, b) => a.seq - b.seq).map((e) => e.key));
          announce();
          return true;
        });
      } catch {
        return false;
      }
    },

    /**
     * Notes on the entries of `lineage` under `key` that `body`, newer than what
     * they hold, has been sent past them: if it lands, they are out of date.
     */
    async passed(key: string, lineage: string, body: string): Promise<void> {
      try {
        await exclusive(async () => {
          const adapter = await source();
          if (adapter === null) return;
          for (const entry of await load(adapter)) {
            if (entry.key !== key || entry.lineage !== lineage) continue;
            await amend(adapter, entry.id, (now) => ({ ...now, passed: [...(now.passed ?? []), body].slice(-REMEMBERED) }));
          }
        });
      } catch {
        // The entry stands; at worst the person is asked which words to keep.
      }
    },

    /**
     * Sends what is queued, oldest first, in this tab only. Stops when nothing
     * can be sent yet; a later `online` or start tries again. A call made while
     * one is running makes that one go round once more.
     */
    async replay(deliver: Deliver, onRefused: OnRefused, rebase: Rebase = (newer) => newer): Promise<void> {
      if (replaying !== null) {
        again = true;
        return replaying;
      }
      const round = async () => {
        do {
          again = false;
          const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
          if (locks === undefined) await drain();
          else
            await locks.request(LOCK, { ifAvailable: true }, async (lock) => {
              if (lock !== null) await drain();
            });
        } while (again);
      };
      replaying = round().finally(() => (replaying = null));
      return replaying;

      async function drain(): Promise<void> {
        const adapter = await source();
        if (adapter === null) return;
        const group = (e: OutboxEntry) => e.group ?? e.key;
        // Keys with a fault of their own this round, or a live sender: what follows under them waits, in order.
        const skipped = new Set<string>();
        for (;;) {
          const next = (await load(adapter)).find((e) => !skipped.has(group(e)));
          if (next === undefined) break;
          if (await held(next)) {
            skipped.add(group(next));
            continue;
          }
          // Recorded before it goes: an answer that never arrives still leaves what was sent.
          const entry = await exclusive(() =>
            amend(adapter, next.id, (now) =>
              now.tried?.at(-1) === now.request.body ? now : { ...now, tried: [...(now.tried ?? []), now.request.body].slice(-REMEMBERED) },
            ),
          );
          if (entry === undefined) continue;
          const outcome = await deliver(entry).catch((): Delivery => ({ kind: "retry" }));
          if (outcome.kind === "retry") {
            if (outcome.only !== "key") break;
            skipped.add(group(entry));
            continue;
          }
          if (outcome.kind === "refused") {
            // A board's edits are made on top of each other: none behind a refused one goes without it.
            const behind = !isUnitKey(entry.key)
              ? []
              : (await load(adapter)).filter(
                  (e) => e.seq > entry.seq && group(e) === group(entry) && e.owner === entry.owner && !claims(e.key),
                );
            // Kept before it is removed: a refusal that could not be kept leaves the entry where it is.
            const kept = await onRefused(entry, outcome, behind.length).catch(() => false);
            if (!kept) break;
            if (behind.length > 0) await exclusive(() => adapter.remove(behind.map((e) => PREFIX + e.id)));
          }
          await exclusive(async () => {
            const now = (await adapter.get(PREFIX + entry.id))?.value as OutboxEntry | undefined;
            if (now === undefined) return;
            // A newer write merged into this entry while it was in flight is not the one that was sent.
            if (now.rev === entry.rev) await adapter.remove([PREFIX + entry.id]);
            else if (outcome.kind === "sent") await adapter.put(store({ ...now, id: entry.id, request: rebase(now.request, outcome.body, entry.request) }), now.account);
          });
          if (outcome.kind === "sent") {
            const sent = { body: entry.request.body, lineage: entry.lineage };
            delivered(entry.key, outcome.body, sent);
            announce({ delivered: { key: entry.key, answer: outcome.body, sent } });
          }
          set((await load(adapter)).map((e) => e.key));
          announce();
        }
        set((await load(adapter)).map((e) => e.key));
      }
    },
  };
  return api;
}

/** The outbox of this browser's device copy. */
export const outbox = createOutbox(async () => (await deviceStore())?.adapter ?? null);

const getPending = () => outbox.getSnapshot().pending;
const serverPending = (): readonly string[] => NONE.pending;

/** Whether a write under `key` waits on this device, for the screen that shows *Saved on this device*. */
export function useOutboxWaiting(key: string): boolean {
  return useSyncExternalStore(outbox.subscribe, () => getPending().includes(key), () => serverPending().length > 0);
}
