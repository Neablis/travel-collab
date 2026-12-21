import { Page, PageListEntry, PageSummary, TripAccess, TripDetail, TripGlobals } from "@tc/contracts";
import { tripNow, type TripNowClock } from "@tc/pages";
import { z } from "zod";
import type { NotebookList, PageView } from "@/lib/pagesClient";
import { tripKeys } from "@/lib/queryKeys";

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
  /**
   * A write family whose writes name no key, and which this row's `writes`
   * answers for: the board's units.
   */
  unkeyed?: string;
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
  { warm = true, refusal = "trip", refill, gone, unkeyed }: Pick<Partial<PolicyRow>, "warm" | "refusal" | "refill" | "gone" | "unkeyed"> = {},
): PolicyRow => ({
  unkeyed,
  family,
  matches: under(tail),
  persist: true,
  warm,
  writes,
  refusal,
  refill,
  gone,
  parse: (value) => shape.parse(value),
});

/** `answer[field]`, when a write's answer carries one. */
function carried(answer: unknown, field: string): unknown {
  return typeof answer === "object" && answer !== null ? (answer as Record<string, unknown>)[field] : undefined;
}

/** The page a write answered with, if it did. */
function answeredPage({ answer }: AppliedWrite): Page | null {
  const parsed = Page.safeParse(carried(answer, "page"));
  return parsed.success ? parsed.data : null;
}

/**
 * The notebook list after a write: the list it answered with (the default notebooks), else the
 * kept one without what it deleted and with the page it answered with renamed or added.
 */
function refillList(kept: unknown, write: AppliedWrite): unknown {
  const list = kept as NotebookList;
  const answered = carried(write.answer, "pages");
  if (answered !== undefined) return { viewerId: carried(write.answer, "viewerId") ?? list.viewerId, pages: answered };
  const pages = list.pages.filter((entry) => !write.removed.includes(tripKeys.page(entry.tripId, entry.id)));
  const page = answeredPage(write);
  if (page === null) return pages.length === list.pages.length ? undefined : { ...list, pages };
  const summary = PageSummary.parse(page);
  const listed = pages.some((entry) => entry.id === page.id);
  return {
    ...list,
    pages: listed ? pages.map((entry) => (entry.id === page.id ? { ...entry, ...summary } : entry)) : [...pages, summary],
  };
}

/** The access list after a write: the one it answered with, else the kept one without the invite or guest it removed. */
function refillAccess(kept: unknown, { answer, removed }: AppliedWrite): unknown {
  const answered = carried(answer, "access");
  if (answered !== undefined) return answered;
  const access = kept as TripAccess;
  const invites = access.invites.filter((invite) => !removed.includes(tripKeys.accessInvite(access.tripId, invite.inviteId)));
  const guests = access.guests.filter((guest) => !removed.includes(tripKeys.accessGuest(access.tripId, guest.guestId)));
  const unchanged = invites.length === access.invites.length && guests.length === access.guests.length;
  return unchanged ? undefined : { ...access, invites, guests };
}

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
    refill: (kept, write, key) => {
      const page = answeredPage(write);
      return page !== null && key === tripKeys.pageView(page.tripId, page.id) ? { ...(kept as PageView), page } : undefined;
    },
  }),
  keep("page", "page:", Page, "queue", {
    warm: false,
    refusal: "key",
    refill: (_kept, write, key) => {
      const page = answeredPage(write);
      return page !== null && key === tripKeys.page(page.tripId, page.id) ? page : undefined;
    },
  }),
  keep("pages", "pages", NotebookListShape, "refuse", { refill: refillList }),
  keep("detail", "detail", TripDetail, "refuse", {
    unkeyed: "units",
    refill: (_kept, { answer }, key) => {
      const detail = carried(answer, "detail") as TripDetail | undefined;
      return detail !== undefined && key === tripKeys.detail(detail.tripId) ? detail : undefined;
    },
    gone: (detail) => (detail as TripDetail).status === "deleted",
  }),
  keep("globals", "globals", TripGlobals, "refuse"),
  keep("access", "access", TripAccess, "refuse", { refill: refillAccess }),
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

/** The row that speaks for `key`, or `null` for a family the table does not name. */
export function policyFor(key: string): PolicyRow | null {
  return offlinePolicy.find((row) => row.matches(key)) ?? null;
}

/**
 * What a write does with no signal (ADR-098 decision 2), asked of the table and
 * of nothing else. A write names the device keys it changes (`target`); the first with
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
 * counts its own days. A deleted trip is never kept, whatever its dates.
 */
export function keepsTrip(trip: TripDetail, globals: TripGlobals | null, clock: TripNowClock): boolean {
  if (trip.status === "deleted") return false;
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

