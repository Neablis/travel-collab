import { ListedTripSummary, PAGE_CHANGED_CODE, Page, PageListEntry, PageSummary, TripAccess, TripDetail, TripGlobals, TripWeather } from "@tc/contracts";
import { tripNow, type TripNowClock } from "@tc/pages";
import { z } from "zod";
import type { NotebookList, PageView } from "@/lib/pagesClient";
import { offlinePolicy, setTripWindow, type AppliedWrite, type PolicyRow, type WriteMode } from "@/lib/offline/rules";
import { accountKeys, tripKeys } from "@/lib/queryKeys";

export * from "@/lib/offline/rules";

/**
 * **The one policy table** (ADR-098 decision 4). Each row names a key family
 * and says whether the device keeps it, whether it is filled when a trip opens,
 * and what its writes do with no signal. Adding a data set to offline is one row
 * here: its keys are in `queryKeys`, its reads go through `cachedRead`, and the
 * shared read path does the rest. No screen and no data handler carries offline
 * code of its own.
 */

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
    refill,
    gone,
    unkeyed,
    durable,
    changedCode,
    goneWith,
    older,
  }: Pick<Partial<PolicyRow>, "warm" | "refusal" | "refill" | "gone" | "unkeyed" | "durable" | "changedCode" | "goneWith" | "older"> = {},
): PolicyRow => ({
  unkeyed,
  durable,
  changedCode,
  family,
  matches: under(tail),
  persist: true,
  warm,
  writes,
  refusal,
  refill,
  gone,
  goneWith,
  older,
  parse: (value) => shape.parse(value),
});

const TripList = z.array(ListedTripSummary);

/** Home's list: no trip's own key, so it is not under `keep`. A 404 on it says nothing about a trip. */
const tripList: PolicyRow = {
  family: "trips",
  matches: (key) => key === accountKeys.trips,
  persist: true,
  warm: true,
  writes: "refuse",
  refusal: "key",
  withoutTrip: (value, tripId) => {
    const trips = value as ListedTripSummary[];
    const kept = trips.filter((trip) => trip.tripId !== tripId);
    return kept.length === trips.length ? undefined : kept;
  },
  parse: (value) => TripList.parse(value),
};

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
    pages: listed ? pages.map((entry) => (entry.id === page.id ? merged(entry, summary) : entry)) : [...pages, summary],
  };
}

/** A listed notebook as the write left it. Its first line goes when it changed: the answer carries no new one. */
function merged(entry: PageListEntry, summary: PageSummary): PageListEntry {
  if (summary.updatedAt < entry.updatedAt) return entry;
  const rest = { ...entry };
  delete rest.preview;
  return { ...(summary.updatedAt === entry.updatedAt ? entry : rest), ...summary };
}

/** A page is kept under both these keys, and a 404 on either means it is gone from both. */
function pageKeys(key: string): string[] {
  const [, tripId, , pageId] = /^trip:([^:]+):(page|pageView):(.+)$/.exec(key) ?? [];
  return tripId === undefined || pageId === undefined ? [key] : [tripKeys.page(tripId, pageId), tripKeys.pageView(tripId, pageId)];
}

const olderPage = (kept: Page, next: Page): boolean => next.updatedAt < kept.updatedAt;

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
offlinePolicy.push(
  keep("pageView", "pageView:", PageViewShape, "queue", {
    refusal: "key",
    changedCode: PAGE_CHANGED_CODE,
    goneWith: pageKeys,
    older: (kept, next) => olderPage((kept as PageView).page, (next as PageView).page),
    refill: (kept, write, key) => {
      const page = answeredPage(write);
      return page !== null && key === tripKeys.pageView(page.tripId, page.id) ? { ...(kept as PageView), page } : undefined;
    },
  }),
  keep("page", "page:", Page, "queue", {
    warm: false,
    refusal: "key",
    changedCode: PAGE_CHANGED_CODE,
    goneWith: pageKeys,
    older: (kept, next) => olderPage(kept as Page, next as Page),
    refill: (_kept, write, key) => {
      const page = answeredPage(write);
      return page !== null && key === tripKeys.page(page.tripId, page.id) ? page : undefined;
    },
  }),
  keep("pages", "pages", NotebookListShape, "refuse", { unkeyed: ["page"], refill: refillList }),
  keep("detail", "detail", TripDetail, "refuse", {
    // Everything else that changes a trip: its members, invites, guests, cover, snapshots and links.
    unkeyed: ["units", "trip", "cover", "snapshot", "share"],
    // The board's edits outlive the page: a dropped request is sent at the next open.
    durable: ["units"],
    refill: (_kept, { answer }, key) => {
      const detail = carried(answer, "detail") as TripDetail | undefined;
      return detail !== undefined && key === tripKeys.detail(detail.tripId) ? detail : undefined;
    },
    gone: (detail) => (detail as TripDetail).status === "deleted",
  }),
  keep("globals", "globals", TripGlobals, "refuse"),
  keep("access", "access", TripAccess, "refuse", { refill: refillAccess }),
  tripList,
  leaveOut("history", "history"),
  // The last weather read, for the saved trip (M70 D7). Not fetched for it, and a 404 on it is no refusal of the trip.
  keep("weather", "weather", TripWeather, "refuse", { warm: false, refusal: "key" }),
);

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

setTripWindow(keepsTrip);

function daysBetween(from: string, to: string): number {
  const ms = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
  return Math.round((ms(to) - ms(from)) / 86_400_000);
}
