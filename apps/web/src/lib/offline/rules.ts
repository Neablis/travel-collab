import type { TripDetail, TripGlobals } from "@tc/contracts";
import type { TripNowClock } from "@tc/pages";

/**
 * **The policy table itself, with no schema in it.** The shared request and
 * read paths (`net.ts`, `queryCache.ts`, the device store) are on every page's
 * first load by way of analytics, where zod may not be
 * (`analyticsFirstLoad.test.ts`), so they ask this module. The rows, which
 * carry the contracts' schemas, are written in `policy.ts` and put here when it
 * loads; the client modules (`apiClient`, `pagesClient`) load it, so it is there
 * wherever there is a read or a write it has a say in.
 */
export type { TripDetail, TripGlobals };

/** `queue`: the write waits on the device and is sent later. `refuse`: the screen says *Reconnect to edit*. Part 10 acts on it. */
export type WriteMode = "queue" | "refuse";

/** A write the server took: its JSON answer, and the cache keys of what it deleted. */
export type AppliedWrite = { answer: unknown; removed: readonly string[] };

export type PolicyRow = {
  /** For a reader of the table, and for a test's failure message. */
  family: string;
  matches: (key: string) => boolean;
  /** Whether the answer is written to the device copy. A `false` row records a decision to leave the family out. */
  persist: boolean;
  /** Whether opening a trip online fills this family (part 8). */
  warm: boolean;
  writes: WriteMode;
  /**
   * What a 403 or 404 on this family's key says is gone. Default `"trip"`: the
   * trip itself, so its whole copy goes. `"key"` for a family whose own entry
   * can vanish (a page another member deleted) while the trip is healthy.
   */
  refusal?: "trip" | "key";
  /** Every key one of this family's values is kept under, for a `"key"` 404: they all go together. */
  goneWith?: (key: string) => readonly string[];
  /** Whether `next` is older than the value already kept, when two writes' answers arrive out of order. */
  older?: (kept: unknown, next: unknown) => boolean;
  /**
   * What a write that went through says this family now is, for the copy kept under `key`: the new
   * value, or `undefined` when its answer says nothing about it and the copy stays as last seen.
   * This is the only way a write changes a copy, apart from dropping what it deleted.
   */
  refill?: (kept: unknown, write: AppliedWrite, key: string) => unknown;
  /**
   * A value of this family that says its whole trip is gone, so nothing of the trip is kept. Asked of
   * what a read returned and of what a write refilled.
   */
  gone?: (value: unknown) => boolean;
  /** Re-reads a stored value with the contracts' schema. A value that no longer parses is dropped, never returned. */
  parse: (value: unknown) => unknown;
};

export const offlinePolicy: PolicyRow[] = [];

/** Add a row; returns the call that takes it out again, for a test. */
export function registerPolicyRow(row: PolicyRow): () => void {
  offlinePolicy.push(row);
  return () => {
    const at = offlinePolicy.indexOf(row);
    if (at >= 0) offlinePolicy.splice(at, 1);
  };
}

/** The row that speaks for `key`, or `null` for a family the table does not name. */
export function policyFor(key: string): PolicyRow | null {
  return offlinePolicy.find((row) => row.matches(key)) ?? null;
}

/** The trip a key belongs to, or `null` for a key outside any trip's family. */
export function tripIdOf(key: string): string | null {
  const match = /^trip:([^:]+):/.exec(key);
  return match?.[1] ?? null;
}

type TripWindow = (trip: TripDetail, globals: TripGlobals | null, clock: TripNowClock) => boolean;

let tripWindow: TripWindow = () => false;

/** `policy.ts` gives its `keepsTrip`, which reads the trip's phase and so cannot be written here. */
export function setTripWindow(window: TripWindow): void {
  tripWindow = window;
}

/** Whether the device keeps this trip (`keepsTrip`). */
export const inTripWindow: TripWindow = (...args) => tripWindow(...args);
