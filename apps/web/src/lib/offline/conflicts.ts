"use client";

import { useSyncExternalStore } from "react";
import { deviceStore } from "@/lib/offline/device";
import { SCHEMA_VERSION, type StoreAdapter } from "@/lib/offline/store";

/**
 * **The conflict record** (ADR-098 decision 3, invariant 3: conflicts are data).
 * When the server refuses a write that was typed against an older page, what
 * the person typed is kept here, whole, until they choose. One record per key
 * (a notebook page): a later one replaces the earlier, since it holds the
 * latest words. One bar draws it (`ConflictBar`), whether the refusal came from
 * a save made online or from the outbox replaying one made offline.
 *
 * Kept on the device with the rest of the account's copy, so a reload or a
 * wipe treats it as it treats the copy: it survives the one and goes with the
 * other.
 */

export type ConflictRecord = {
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

export function createConflicts(source: Source) {
  let snapshot: ConflictSnapshot = NONE;
  const listeners = new Set<() => void>();
  const set = (next: ConflictSnapshot) => {
    snapshot = next.length === 0 ? NONE : next;
    listeners.forEach((listener) => listener());
  };
  const without = (key: string) => snapshot.filter((record) => record.key !== key);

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
          .map((row) => row!.value as ConflictRecord);
        // A record made in this tab and not yet written stays beside what was read.
        const fresh = snapshot.filter((own) => !kept.some((record) => record.key === own.key));
        set([...kept, ...fresh]);
      } catch {
        // Nothing read; what is in memory stands.
      }
    },

    /**
     * Keeps `record`, replacing any under its key. In memory first, so the bar
     * shows at once. Resolves whether the DEVICE holds it: the outbox removes a
     * refused write only on `true`.
     */
    async record(record: ConflictRecord): Promise<boolean> {
      set([...without(record.key), record]);
      try {
        const adapter = await source();
        if (adapter === null) return false;
        await adapter.put({ key: PREFIX + record.key, value: record, savedAt: Date.parse(record.at) || Date.now(), schemaVersion: SCHEMA_VERSION });
        return true;
      } catch {
        return false;
      }
    },

    /** The screen now shows the server's version beside the words. */
    async markAdopted(key: string): Promise<void> {
      const record = snapshot.find((r) => r.key === key);
      if (record === undefined || record.adopted) return;
      await this.record({ ...record, adopted: true });
    },

    /** The person chose; the record goes. */
    async resolve(key: string): Promise<void> {
      set(without(key));
      try {
        await (await source())?.remove([PREFIX + key]);
      } catch {
        // A record that cannot be removed is shown again next time, not lost.
      }
    },
  };
}

/** The conflicts of this browser's device copy. */
export const conflicts = createConflicts(async () => (await deviceStore())?.adapter ?? null);

/** The conflict record for `key`, or `null`. */
export function useConflict(key: string): ConflictRecord | null {
  return useSyncExternalStore(
    conflicts.subscribe,
    () => conflicts.getSnapshot().find((record) => record.key === key) ?? null,
    () => null,
  );
}
