import { Page, PageListEntry, TripAccess, TripDetail, TripGlobals } from "@tc/contracts";
import { tripNow, type TripNowClock } from "@tc/pages";
import { z } from "zod";
import type { NotebookList, PageView } from "@/lib/pagesClient";

/**
 * **The one policy table** (ADR-098 decision 4). Each row names a key family
 * and says whether the device keeps it, whether it is filled when a trip opens,
 * and what its writes do with no signal. Adding a data set to offline is one row
 * here: its keys are in `queryKeys`, its reads go through `cachedRead`, and the
 * shared read path does the rest. No screen and no data handler carries offline
 * code of its own.
 */

/** `queue`: the write waits on the device and is sent later (`outbox.ts`). `refuse`: the write is not sent, and the screen says *Reconnect to edit*. `send()` acts on it. */
export type WriteMode = "queue" | "refuse";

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
  /**
   * A write family whose writes name no key, and which this row's `writes`
   * answers for: the board's units.
   */
  unkeyed?: string;
  /**
   * Which writes change this family: `"board"` (the trip's planning data, the
   * default) or `"notebook"` (its pages). A write makes stale only the families
   * on its side, so a page autosave does not take the board off the device.
   */
  side?: "board" | "notebook";
  /** Re-reads a stored value with the contracts' schema. A value that no longer parses is dropped, never returned. */
  parse: (value: unknown) => unknown;
  /**
   * How the server's answer to a write of this key changes the copy already
   * kept, so the thing just written stays readable offline rather than being
   * the one with no copy. A family without one is left to its next read.
   */
  amend?: (kept: unknown, answer: unknown) => unknown;
};

const NotebookListShape = z.object({
  pages: z.array(PageListEntry),
  viewerId: z.string().nullable(),
}) satisfies z.ZodType<NotebookList>;

const PageViewShape = z.object({
  page: Page,
  publicToken: z.string().nullable(),
  publishable: z.boolean(),
}) satisfies z.ZodType<PageView>;

/** A `trip:<id>:<tail>` key family, matched by its tail so a row names no trip. */
const under = (tail: string) => (key: string) => /^trip:[^:]+:/.test(key) && key.replace(/^trip:[^:]+:/, "").startsWith(tail);

const keep = (
  family: string,
  tail: string,
  shape: z.ZodType,
  writes: WriteMode,
  {
    warm = true,
    refusal = "trip",
    side = "board",
    amend,
    unkeyed,
  }: { warm?: boolean; refusal?: "trip" | "key"; side?: "board" | "notebook"; amend?: PolicyRow["amend"]; unkeyed?: string } = {},
): PolicyRow => ({
  amend,
  unkeyed,
  family,
  matches: under(tail),
  persist: true,
  warm,
  writes,
  refusal,
  side,
  parse: (value) => shape.parse(value),
});

const leaveOut = (family: string, tail: string): PolicyRow => ({
  family,
  matches: under(tail),
  persist: false,
  warm: false,
  writes: "refuse",
  parse: (value) => value,
});

/**
 * The board's families refuse writes offline (D4: the board is read-only) and a
 * notebook page's queue (its text is typed on, and kept, offline).
 */
export const offlinePolicy: PolicyRow[] = [
  keep("pageView", "pageView:", PageViewShape, "queue", {
    refusal: "key",
    side: "notebook",
    amend: (kept, answer) => ({ ...(kept as PageView), page: (answer as { page: unknown }).page }),
  }),
  keep("page", "page:", Page, "queue", { warm: false, refusal: "key", side: "notebook", amend: (_kept, answer) => (answer as { page: unknown }).page }),
  keep("pages", "pages", NotebookListShape, "refuse", { side: "notebook" }),
  keep("detail", "detail", TripDetail, "refuse", { unkeyed: "units" }),
  keep("globals", "globals", TripGlobals, "refuse"),
  keep("access", "access", TripAccess, "refuse"),
  leaveOut("history", "history"),
  leaveOut("weather", "weather"),
];

/** Add a row; returns the call that takes it out again, for a test. */
export function registerPolicyRow(row: PolicyRow): () => void {
  offlinePolicy.push(row);
  return () => {
    const at = offlinePolicy.indexOf(row);
    if (at >= 0) offlinePolicy.splice(at, 1);
  };
}

export function policyFor(key: string): PolicyRow | null {
  return offlinePolicy.find((row) => row.matches(key)) ?? null;
}

/**
 * Whether a write of `family` (`net.ts`'s `Family`: the resource it changes)
 * makes the device's copy of `key` stale. A page write changes the notebook, the
 * rest of the trip's writes change the board, and the assistant, which can do
 * either, or a write that does not say, changes both.
 */
export function staleAfterWrite(family: string | undefined, key: string): boolean {
  if (family === undefined || family === "assistant") return true;
  const side = policyFor(key)?.side ?? "board";
  return (family === "page" || family === "notebook") === (side === "notebook");
}

/**
 * What a write does with no signal (ADR-098 decision 2), asked of the table and
 * of nothing else. A write names the device keys it makes stale; the first with
 * a row says it (`key` is then what the outbox merges on). A write that names
 * none is judged by its family, by the row that answers for it (`unkeyed`: the
 * board's units, refused since the board is read-only offline, D4). `null` is a
 * write the table says nothing about, which fails as it always did.
 */
export function writeModeFor(family: string | undefined, keys: readonly string[]): { mode: WriteMode; key: string | null } | null {
  for (const key of keys) {
    const row = policyFor(key);
    if (row?.persist) return { mode: row.writes, key };
  }
  const row = offlinePolicy.find((candidate) => candidate.unkeyed !== undefined && candidate.unkeyed === family);
  return row ? { mode: row.writes, key: null } : null;
}

/** The trip a key belongs to, or `null` for a key outside any trip's family. */
export function tripIdOf(key: string): string | null {
  const match = /^trip:([^:]+):/.exec(key);
  return match?.[1] ?? null;
}

/** Days after its last day that a trip's copy is still kept (D3). Dropping it is `warm.ts`'s (part 8). */
export const KEEP_DAYS_AFTER_END = 3;

/**
 * Whether a trip is in the window the device keeps: under way, starting within
 * `SOON_DAYS`, or ended no more than `KEEP_DAYS_AFTER_END` days ago. The phase is
 * `tripNow`'s, the one answer every reader of "now" asks (ADR-080); only the
 * days since the end are worked out here, on the first day's clock as `tripNow`
 * counts its own days.
 */
export function keepsTrip(trip: TripDetail, globals: TripGlobals | null, clock: TripNowClock): boolean {
  const now = tripNow(trip, globals, clock);
  if (now.phase === "underway" || now.phase === "soon") return true;
  if (now.phase !== "ended") return false;
  const last = trip.days.map((day) => day.date).filter((date) => date !== null).at(-1) ?? null;
  if (last === null || now.firstDayToday === null) return false;
  return daysBetween(last, now.firstDayToday) <= KEEP_DAYS_AFTER_END;
}

function daysBetween(from: string, to: string): number {
  const ms = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
  return Math.round((ms(to) - ms(from)) / 86_400_000);
}

