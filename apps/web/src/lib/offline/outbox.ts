"use client";

import { useSyncExternalStore } from "react";
import { deviceStore } from "@/lib/offline/device";
import { SCHEMA_VERSION, type StoreAdapter, type StoredEntry } from "@/lib/offline/store";

/**
 * **The outbox** (ADR-098 decision 2): a write the policy table says to `queue`,
 * made with no signal, waits here on the device and is sent when the signal
 * returns. It lives in the device copy's own store, so it belongs to that
 * account's copy and is wiped with it (sign-out, a wrong account).
 *
 * - **Merge by key.** One entry per key (a notebook page): the person's newer
 *   document replaces the older, and keeps the older's place in the order and
 *   the revision it was typed against (`merge`), since the words were typed on
 *   that page.
 * - **Ordered replay**, oldest first, one at a time, stopping at the first that
 *   cannot be sent yet.
 * - **One tab replays.** Web Locks, where the browser has them; every tab hears
 *   `online`, one holds the lock.
 * - **Never drops silently.** An entry leaves the outbox only when the server
 *   took it, or when the server refused it for good AND the refusal is kept
 *   (`onRefused`, which is a conflict record). If keeping the refusal fails the
 *   entry stays.
 *
 * It knows nothing of pages or of `fetch`: what is sent, and what a refusal
 * means, are `deliver` and `onRefused`, given by `net.ts`, the one place a
 * request is made.
 */

export type QueuedRequest = { path: string; method: string; headers: Record<string, string>; body: string };
export type OutboxEntry = {
  /** The merge key: the device key of the thing written (a page). */
  key: string;
  /** Order of first queueing; a merged write keeps its place. */
  seq: number;
  /** Bumped by a merge, so a delivery of an older version does not remove a newer one. */
  rev: number;
  request: QueuedRequest;
  /** What `send()` needs to close the write's scope and make its device keys stale once it lands. */
  scope?: string;
  family?: string;
  stale?: readonly string[];
  /** The device keys of the thing written, which the server's answer is kept under once it lands. */
  target?: readonly string[];
  /** Who typed it. It is only ever sent under this account's session. */
  account?: string;
  queuedAt: number;
};

/** What delivering one entry came to. `retry`: no signal or a fault that may pass; try later. */
export type Delivery =
  | { kind: "sent"; body: unknown }
  | { kind: "retry" }
  | { kind: "refused"; status: number; code?: string; message: string };

export type Deliver = (entry: OutboxEntry) => Promise<Delivery>;
/** Keeps a permanent refusal where the person will find it. Resolves `false`, or rejects, when it could not, and the entry stays. */
export type OnRefused = (entry: OutboxEntry, refusal: Extract<Delivery, { kind: "refused" }>) => Promise<boolean>;
/** Combines the entry already queued under a key with a newer request for it. */
export type Merge = (older: QueuedRequest, newer: QueuedRequest) => QueuedRequest;
/** Moves a request that was merged in while the one before it was in flight on to what that one left behind (`answer`). */
export type Rebase = (newer: QueuedRequest, answer: unknown) => QueuedRequest;
export type OutboxExtra = Pick<OutboxEntry, "scope" | "family" | "stale" | "target" | "account">;

const PREFIX = "outbox:";
const LOCK = "tc-outbox-replay";
const WRITE_LOCK = "tc-outbox-write";
const CHANNEL = "tc-outbox";

export type OutboxSnapshot = { readonly pending: readonly string[] };
const NONE: OutboxSnapshot = { pending: [] };

type Source = () => Promise<StoreAdapter | null>;

/** The outbox kept in `source`'s copy: queueing, replaying, and the list of keys waiting. */
export function createOutbox(source: Source) {
  let snapshot: OutboxSnapshot = NONE;
  const listeners = new Set<() => void>();
  const deliveredListeners = new Map<string, Set<(body: unknown) => void>>();
  let replaying = false;
  let again = false;
  let writing: Promise<unknown> = Promise.resolve();
  let channel: BroadcastChannel | null = null;

  const set = (pending: readonly string[]) => {
    const same = pending.length === snapshot.pending.length && pending.every((key, i) => key === snapshot.pending[i]);
    if (same) return;
    snapshot = pending.length === 0 ? NONE : { pending };
    listeners.forEach((listener) => listener());
  };

  async function load(adapter: StoreAdapter): Promise<OutboxEntry[]> {
    const keys = (await adapter.keys()).filter((key) => key.startsWith(PREFIX));
    const rows = await Promise.all(keys.map((key) => adapter.get(key)));
    return rows
      .filter((row): row is StoredEntry => row !== undefined && row.schemaVersion === SCHEMA_VERSION)
      .map((row) => row.value as OutboxEntry)
      .sort((a, b) => a.seq - b.seq);
  }

  const store = (entry: OutboxEntry): StoredEntry => ({ key: PREFIX + entry.key, value: entry, savedAt: entry.queuedAt, schemaVersion: SCHEMA_VERSION });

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

  function announce(): void {
    try {
      channel ??= typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL);
      channel?.postMessage("changed");
    } catch {
      // A browser without it: the other tabs learn at their next replay.
    }
  }

  /** Re-reads the queue from the device, for the in-memory view the screens read. */
  async function hydrate(): Promise<void> {
    const adapter = await source();
    set(adapter === null ? [] : (await load(adapter).catch(() => [])).map((entry) => entry.key));
  }

  if (typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(CHANNEL);
      channel.onmessage = () => void hydrate();
    } catch {
      channel = null;
    }
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: (): OutboxSnapshot => snapshot,
    hydrate,

    /** Calls `listener` with the server's answer each time the entry under `key` is delivered; returns the unsubscribe. */
    onDelivered(key: string, listener: (body: unknown) => void): () => void {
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
          if (adapter === null) return false;
          // Another tab may have signed in as someone else and taken the copy: these words are not theirs.
          if (extra.account !== undefined && (await adapter.account()) !== extra.account) return false;
          const queued = await load(adapter);
          const older = queued.find((entry) => entry.key === key);
          const entry: OutboxEntry = older
            ? { ...older, ...extra, request: merge(older.request, request), rev: older.rev + 1 }
            : { key, seq: (queued.at(-1)?.seq ?? 0) + 1, rev: 1, request, ...extra, queuedAt: now };
          await adapter.put(store(entry));
          set([...queued.filter((e) => e.key !== key), entry].sort((a, b) => a.seq - b.seq).map((e) => e.key));
          announce();
          return true;
        });
      } catch {
        return false;
      }
    },

    /**
     * Sends what is queued, oldest first, in this tab only. Stops at the first
     * entry that cannot be sent yet; a later `online` or start tries again. A
     * call made while one is running makes that one go round once more.
     */
    async replay(deliver: Deliver, onRefused: OnRefused, rebase: Rebase = (newer) => newer): Promise<void> {
      if (replaying) {
        again = true;
        return;
      }
      replaying = true;
      try {
        do {
          again = false;
          const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
          if (locks === undefined) await drain();
          else
            await locks.request(LOCK, { ifAvailable: true }, async (lock) => {
              if (lock !== null) await drain();
            });
        } while (again);
      } finally {
        replaying = false;
      }

      async function drain(): Promise<void> {
        const adapter = await source();
        if (adapter === null) return;
        for (;;) {
          const entry = (await load(adapter))[0];
          if (entry === undefined) break;
          const outcome = await deliver(entry).catch((): Delivery => ({ kind: "retry" }));
          if (outcome.kind === "retry") break;
          if (outcome.kind === "refused") {
            // Kept before it is removed: a refusal that could not be kept leaves the entry where it is.
            const kept = await onRefused(entry, outcome).catch(() => false);
            if (!kept) break;
          }
          await exclusive(async () => {
            const now = (await adapter.get(PREFIX + entry.key))?.value as OutboxEntry | undefined;
            if (now === undefined) return;
            // A newer write merged into this entry while it was in flight is not the one that was sent.
            if (now.rev === entry.rev) await adapter.remove([PREFIX + entry.key]);
            else if (outcome.kind === "sent") await adapter.put(store({ ...now, request: rebase(now.request, outcome.body) }));
          });
          if (outcome.kind === "sent") deliveredListeners.get(entry.key)?.forEach((listener) => listener(outcome.body));
          set((await load(adapter)).map((e) => e.key));
          announce();
        }
        set((await load(adapter)).map((e) => e.key));
      }
    },
  };
}

/** The outbox of this browser's device copy. */
export const outbox = createOutbox(async () => (await deviceStore())?.adapter ?? null);

const getPending = () => outbox.getSnapshot().pending;
const serverPending = (): readonly string[] => NONE.pending;

/** Whether a write under `key` waits on this device, for the screen that shows *Saved on this device*. */
export function useOutboxWaiting(key: string): boolean {
  return useSyncExternalStore(outbox.subscribe, () => getPending().includes(key), () => serverPending().length > 0);
}
