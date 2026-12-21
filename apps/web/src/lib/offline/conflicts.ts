"use client";

import { useSyncExternalStore } from "react";
import { deviceStore } from "@/lib/offline/device";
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
 * Kept on the device with the rest of the account's copy, so a reload or a
 * wipe treats it as it treats the copy: it survives the one and goes with the
 * other.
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
};

const PREFIX = "conflict:";
type Source = () => Promise<StoreAdapter | null>;
export type ConflictSnapshot = readonly ConflictRecord[];
const NONE: ConflictSnapshot = [];

/** The conflict records kept in `source`'s copy, and the in-memory view the screens read. */
export function createConflicts(source: Source) {
  let snapshot: ConflictSnapshot = NONE;
  const listeners = new Set<() => void>();
  const set = (next: ConflictSnapshot) => {
    snapshot = next.length === 0 ? NONE : next;
    listeners.forEach((listener) => listener());
  };
  const put = async (record: ConflictRecord): Promise<boolean> => {
    try {
      const adapter = await source();
      if (adapter === null) return false;
      await adapter.put({ key: PREFIX + record.id, value: record, savedAt: Date.parse(record.at) || Date.now(), schemaVersion: SCHEMA_VERSION });
      return true;
    } catch {
      return false;
    }
  };
  /** Its own id if it has one; else that of the record already holding the same words; else a new one. */
  const identify = (record: ConflictRecord): string => {
    if (record.id !== undefined) return record.id;
    const same = snapshot.find((r) => r.key === record.key && JSON.stringify(r.mine) === JSON.stringify(record.mine));
    return same?.id ?? `${record.key}#${record.at}#${Math.random().toString(36).slice(2, 8)}`;
  };

  return {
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
      try {
        const adapter = await source();
        if (adapter === null) return;
        const keys = (await adapter.keys()).filter((key) => key.startsWith(PREFIX));
        const rows = await Promise.all(keys.map((key) => adapter.get(key)));
        const kept = rows
          .filter((row) => row !== undefined && row.schemaVersion === SCHEMA_VERSION)
          .map((row) => ({ ...(row!.value as ConflictRecord), id: row!.key.slice(PREFIX.length) }));
        // A record made in this tab and not yet written stays beside what was read.
        const fresh = snapshot.filter((own) => !kept.some((record) => record.id === own.id));
        set([...kept, ...fresh].sort((a, b) => a.at.localeCompare(b.at)));
      } catch {
        // Nothing read; what is in memory stands.
      }
    },

    /**
     * Keeps `record`, beside any already under its key. In memory first, so the
     * bar shows at once. Resolves whether the DEVICE holds it: the outbox removes
     * a refused write only on `true`.
     */
    async record(record: ConflictRecord): Promise<boolean> {
      const next = { ...record, id: identify(record) };
      set(snapshot.some((r) => r.id === next.id) ? snapshot.map((r) => (r.id === next.id ? next : r)) : [...snapshot, next]);
      return put(next);
    },

    /** The screen now shows the server's version beside the words. */
    async markAdopted(id: string): Promise<void> {
      const record = snapshot.find((r) => r.id === id);
      if (record === undefined || record.adopted) return;
      await this.record({ ...record, adopted: true });
    },

    /**
     * The person chose; the record goes. A choice is made on a screen showing
     * the server's version, so the records behind it are beside that already.
     */
    async resolve(id: string): Promise<void> {
      const key = snapshot.find((r) => r.id === id)?.key;
      const behind = snapshot.filter((r) => r.id !== id && r.key === key && !r.adopted).map((r) => ({ ...r, adopted: true }));
      set(snapshot.filter((r) => r.id !== id).map((r) => behind.find((b) => b.id === r.id) ?? r));
      try {
        await (await source())?.remove([PREFIX + id]);
      } catch {
        // A record that cannot be removed is shown again next time, not lost.
      }
      await Promise.all(behind.map(put));
    },
  };
}

/** The conflicts of this browser's device copy. */
export const conflicts = createConflicts(async () => (await deviceStore())?.adapter ?? null);

/** How many refused writes wait for the person's choice. */
export function useConflictCount(): number {
  return useSyncExternalStore(conflicts.subscribe, () => conflicts.getSnapshot().length, () => 0);
}

/** The oldest conflict record for `key`, or `null`. */
export function useConflict(key: string): ConflictRecord | null {
  return useSyncExternalStore(
    conflicts.subscribe,
    () => conflicts.getSnapshot().find((record) => record.key === key) ?? null,
    () => null,
  );
}
