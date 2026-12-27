"use client";

import { useMemo, useSyncExternalStore } from "react";
import { attachedAccount, deviceCopy, deviceStore } from "@/lib/offline/device";
import { SCHEMA_VERSION, type StoreAdapter } from "@/lib/offline/store";

/**
 * **The conflict record** (ADR-098 decision 3, invariant 3: conflicts are data).
 * When the server refuses a write that was typed against an older page, what
 * the person typed is kept here, whole, until they choose. A key (a notebook
 * page) can hold several, oldest first: a second refusal was typed on their
 * version and does not contain the first one's words, so neither replaces the
 * other. One bar draws the oldest (`ConflictBar`), then the next, whether the
 * refusal came from a save made online or from the outbox replaying one made
 * offline.
 *
 * Kept on the device with the rest of the account's copy, under the account
 * that typed it. It survives a reload and a session that expired
 * (`shedDeviceCopy`), and goes with a sign-out or another account taking the
 * copy.
 */

export type ConflictRecord = {
  /** Which record this is, among those of its key. `record()` gives one to a record that has none. */
  id?: string;
  /** The device key of the thing written (the outbox's merge key). */
  key: string;
  /** `changed`: someone saved the page since this was typed. `refused`: the server will not take it, for another reason. */
  kind: "changed" | "refused";
  /** The request body the person's words travelled in. */
  mine: unknown;
  /** The revision the words were typed against, if the write named one. */
  base: string | null;
  message: string;
  at: string;
  /** Whether the screen already shows the server's version beside these words. A replay's record is not adopted until a screen does. */
  adopted: boolean;
  /** This browser cannot store it: it is held in memory, and a reload loses it. Filled by `record()`. */
  unkept?: boolean;
  /** Who typed it: only that account's copy holds it. Filled by `record()`. */
  account?: string;
  /** Whose words these are (`OutboxEntry.lineage`), so later words typed on top of them replace them. */
  lineage?: string;
};

/** What every conflict record's device key starts with. */
export const CONFLICT_PREFIX = "conflict:";
const CHANNEL = "tc-conflicts";
type Source = () => Promise<StoreAdapter | null>;
export type ConflictSnapshot = readonly ConflictRecord[];
const NONE: ConflictSnapshot = [];

/** The conflict records kept in `source`'s copy, and the in-memory view the screens read. */
export function createConflicts(source: Source, attached: () => string | null = attachedAccount) {
  let snapshot: ConflictSnapshot = NONE;
  const listeners = new Set<() => void>();
  const set = (next: ConflictSnapshot) => {
    snapshot = next.length === 0 ? NONE : next;
    listeners.forEach((listener) => listener());
  };
  // Ids in memory that the device does not hold yet. Anything else missing from disk was resolved in another tab.
  const unwritten = new Set<string>();
  // Ids written or resolved while a `hydrate` was reading, which that read may not show.
  const reading = new Set<{ written: Set<string>; resolved: Set<string> }>();
  let channel: BroadcastChannel | null = null;
  const announce = () => {
    try {
      channel?.postMessage("changed");
    } catch {
      // A closed channel: the other tabs learn at their next read.
    }
  };
  const put = async (record: ConflictRecord): Promise<boolean> => {
    try {
      const adapter = await source();
      if (adapter === null) return false;
      // Another tab may have signed in as someone else and taken the copy: these words are not theirs.
      if ((await adapter.account()) !== (record.account ?? null)) return false;
      // A memory-only copy takes it, for `hydrate` to read back, but it is not kept and says so.
      const held: ConflictRecord = adapter.volatile ? { ...record, unkept: true } : record;
      if (adapter.volatile) set(snapshot.map((r) => (r.id === record.id ? held : r)));
      const entry = { key: CONFLICT_PREFIX + record.id, value: held, savedAt: Date.parse(record.at) || Date.now(), schemaVersion: SCHEMA_VERSION };
      if (!(await adapter.put(entry, record.account))) return false;
      unwritten.delete(record.id!);
      reading.forEach((read) => read.written.add(record.id!));
      announce();
      return !adapter.volatile;
    } catch {
      return false;
    }
  };
  /** Its own id if it has one; else that of the record already holding the same words; else a new one. */
  const identify = (record: ConflictRecord): string => {
    if (record.id !== undefined) return record.id;
    const same = snapshot.find((r) => r.key === record.key && r.account === (record.account ?? attachedAccount() ?? undefined) && JSON.stringify(r.mine) === JSON.stringify(record.mine));
    return same?.id ?? `${record.key}#${record.at}#${Math.random().toString(36).slice(2, 8)}`;
  };

  const store = {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: (): ConflictSnapshot => snapshot,
    forget: () => set(NONE),

    /** Reads the records the device holds, replacing what is in memory. A copy that cannot be read leaves memory as it is. */
    async hydrate(): Promise<void> {
      const during = { written: new Set<string>(), resolved: new Set<string>() };
      reading.add(during);
      try {
        const adapter = await source();
        if (adapter === null) return;
        // Another tab can take the copy while this one is still attached, or this one let go of it mid-read.
        const version = deviceCopy.getVersion();
        const owner = await adapter.account();
        if (owner !== attached()) return;
        const keys = (await adapter.keys()).filter((key) => key.startsWith(CONFLICT_PREFIX));
        const rows = await Promise.all(keys.map((key) => adapter.get(key)));
        const kept = rows
          .filter((row) => row !== undefined && row.schemaVersion === SCHEMA_VERSION)
          .map((row) => ({ ...(row!.value as ConflictRecord), id: row!.key.slice(CONFLICT_PREFIX.length) }))
          .filter((record) => (record.account ?? null) === owner && !during.resolved.has(record.id));
        // A record made in this tab and not yet written stays beside what was read.
        const fresh = snapshot.filter(
          (own) => (unwritten.has(own.id!) || during.written.has(own.id!)) && !kept.some((record) => record.id === own.id),
        );
        if (version !== deviceCopy.getVersion()) return;
        set([...kept, ...fresh].sort((a, b) => a.at.localeCompare(b.at)));
      } catch {
        // Nothing read; what is in memory stands.
      } finally {
        reading.delete(during);
      }
    },

    /**
     * Keeps `record`, beside any already under its key. In memory first, so the
     * bar shows at once. Resolves whether the DEVICE holds it past a reload: the outbox removes
     * a refused write only on `true`.
     */
    async record(record: ConflictRecord): Promise<boolean> {
      const next = { ...record, account: record.account ?? attachedAccount() ?? undefined, id: identify(record) };
      unwritten.add(next.id);
      set(snapshot.some((r) => r.id === next.id) ? snapshot.map((r) => (r.id === next.id ? next : r)) : [...snapshot, next]);
      return put(next);
    },

    /** The screen now shows the server's version beside the words. */
    async markAdopted(id: string): Promise<void> {
      const record = snapshot.find((r) => r.id === id);
      if (record === undefined || record.adopted) return;
      await store.record({ ...record, adopted: true });
    },

    /**
     * The person chose; the record goes. A choice is made on a screen showing
     * the server's version, so the records behind it are beside that already.
     */
    async resolve(id: string): Promise<void> {
      const key = snapshot.find((r) => r.id === id)?.key;
      const behind = snapshot.filter((r) => r.id !== id && r.key === key && !r.adopted).map((r) => ({ ...r, adopted: true }));
      set(snapshot.filter((r) => r.id !== id).map((r) => behind.find((b) => b.id === r.id) ?? r));
      unwritten.delete(id);
      reading.forEach((read) => read.resolved.add(id));
      try {
        await (await source())?.remove([CONFLICT_PREFIX + id]);
        announce();
      } catch {
        // A record that cannot be removed is shown again next time, not lost.
      }
      await Promise.all(behind.map(put));
    },
  };

  if (typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(CHANNEL);
      channel.onmessage = () => void store.hydrate();
    } catch {
      channel = null;
    }
  }
  return store;
}

/** The conflicts of this browser's device copy. */
export const conflicts = createConflicts(async () => (await deviceStore())?.adapter ?? null);

/** How many refused writes wait for the person's choice. */
export function useConflictCount(): number {
  return useSyncExternalStore(conflicts.subscribe, () => conflicts.getSnapshot().length, () => 0);
}

/** The conflict records for `key`, oldest first. */
export function useConflicts(key: string): ConflictSnapshot {
  const all = useSyncExternalStore(conflicts.subscribe, conflicts.getSnapshot, () => NONE);
  return useMemo(() => all.filter((record) => record.key === key), [all, key]);
}
