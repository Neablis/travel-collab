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

/** `queue`: the write waits on the device and is sent later (`outbox.ts`). `refuse`: the write is not sent, and the screen says *Reconnect to edit*. `send()` acts on it. */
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
   * Write families whose writes name no key in `target`, and which this row's
   * `writes` answers for: the board's units, the trip's settings, a new page.
   */
  unkeyed?: readonly string[];
  /**
   * Write families kept on the device from the moment they are made until the server answers, signal or
   * not (ADR-100 decision 1). It says nothing about `writes`: a new one offline can still be refused.
   */
  durable?: readonly string[];
  /** The `code` of a 409 that means the document this family holds changed under a queued write. */
  changedCode?: string;
  /**
   * What a write that went through says this family now is, for the copy kept under `key`: the new
   * value, or `undefined` when its answer says nothing about it and the copy stays as last seen.
   * This is the only way a write changes a copy, apart from dropping what it deleted.
   */
  refill?: (kept: unknown, write: AppliedWrite, key: string) => unknown;
  /**
   * A value of this family that says its whole trip is gone, so nothing of the trip is kept. Asked of
   * what a read returned and of what a write refilled. Such a row's `refill` is also asked with nothing
   * kept, so it must build its value from the write alone.
   */
  gone?: (value: unknown) => boolean;
  /**
   * What this family is without a trip that is gone (refused, deleted or left), or `undefined` when it never
   * named it. For a family that is no trip's own and lists them: Home's trips.
   */
  withoutTrip?: (value: unknown, tripId: string) => unknown;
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

/**
 * What a write does with no signal (ADR-098 decision 2), asked of the table and
 * of nothing else. A write names the device keys it changes (`target`); the first with
 * a row says it (`key` is then what the outbox merges on). A write that names
 * none is judged by its family, by the row that answers for it (`unkeyed`: the
 * board's units, refused since the board is read-only offline, D4; a member,
 * guest or page delete, which the outbox cannot carry). `null` is a
 * write the table says nothing about, which fails as it always did.
 */
export function writeModeFor(family: string | undefined, keys: readonly string[]): { mode: WriteMode; key: string | null } | null {
  for (const key of keys) {
    const row = policyFor(key);
    if (row?.persist) return { mode: row.writes, key };
  }
  const row = offlinePolicy.find((candidate) => family !== undefined && candidate.unkeyed?.includes(family));
  return row ? { mode: row.writes, key: null } : null;
}

/** Whether a write of this family is kept until the server answers it (`durable`). */
export function keepsUnsent(family: string): boolean {
  return offlinePolicy.some((row) => row.durable?.includes(family));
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
