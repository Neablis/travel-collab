import type { TripSummary } from "@tc/contracts";
import { localTodayIso } from "./today";

/**
 * **Is this trip over?** — its last day is before the reader's today (M50
 * decision 7, the offer to publish it as a Playbook).
 *
 * **The READER's calendar, not the trip's.** A trip carries calendar dates and
 * no zone, so the only zone there is to read is the reader's own: the trip is
 * over once their calendar has passed its last day. On the last day itself it
 * is not, however late. `localTodayIso`, never a UTC date: west of Greenwich
 * that says tomorrow from the evening onwards and would offer to publish a
 * trip on its own last night.
 *
 * `endDate` null — undated, or dated with no days — is never over: its end is
 * unknown, and the offer is about days that were lived.
 */
export function tripHasEnded({ endDate }: Pick<TripSummary, "endDate">, now: Date): boolean {
  // ISO calendar dates compare correctly as strings.
  return endDate !== null && endDate < localTodayIso(now);
}

/**
 * **Home's trips in the order Home shows them: the "Next trip" hero first,
 * then *Other trips*** (KI-034).
 *
 * Four bands, in this order:
 *
 * 1. **Under way** — `startDate` on or before `today` and `endDate` on or
 *    after it — most recently started first (KI-2026-09-24-e). The hero
 *    matters most while you are on the trip.
 * 2. **Upcoming** — `startDate` after `today`, or today with no known end —
 *    soonest first. A trip starting today is never a past one.
 * 3. **Undated** — no `startDate`. Its start is unknown, not past, so it
 *    outranks a trip that is over.
 * 4. **Past** — `startDate` before `today` and not under way — most recent
 *    first. That includes a dated trip with no days (`endDate` null): its end
 *    is unknown, and a start already gone by is the only evidence there is.
 *
 * **Ties keep the list's own order** (`sort` is stable). `GET /api/trips`
 * returns newest-created first with `tripId` as the final tie-break
 * (`listTripSummariesVisibleTo`), so the result is deterministic, and within
 * the undated band the newest trip leads — the order Home had before any trip
 * carried a date, which is what `e2e/m8-make-it-real.spec.ts` relies on.
 *
 * `today` is the READER's calendar day (`YYYY-MM-DD`, `lib/today.ts`), passed
 * in rather than read here: "upcoming" is a question about their calendar, and
 * the server does not know it. `null` — before the first client frame has read
 * the clock — treats every dated trip as upcoming; Home's trips cannot arrive
 * before that frame, so it does not show.
 */
export function orderHomeTrips<T extends Pick<TripSummary, "startDate" | "endDate">>(trips: readonly T[], today: string | null): T[] {
  return [...trips].sort((a, b) => {
    const bandA = band(a, today);
    const bandB = band(b, today);
    if (bandA !== bandB) return bandA - bandB;
    if (a.startDate === null || b.startDate === null || a.startDate === b.startDate) return 0;
    // ISO calendar dates compare correctly as strings.
    const soonerFirst = a.startDate < b.startDate ? -1 : 1;
    return bandA === UPCOMING ? soonerFirst : -soonerFirst;
  });
}

const UNDER_WAY = 0;
const UPCOMING = 1;
const UNDATED = 2;
const PAST = 3;

function band({ startDate, endDate }: Pick<TripSummary, "startDate" | "endDate">, today: string | null): number {
  if (startDate === null) return UNDATED;
  if (today === null) return UPCOMING;
  if (startDate <= today && endDate !== null && endDate >= today) return UNDER_WAY;
  if (startDate >= today) return UPCOMING;
  return PAST;
}

/** The three sections Home lays its trips under the hero in (`homeTripSection`). */
export type HomeTripSection = "coming" | "unscheduled" | "past";

/**
 * **Which of Home's sections a trip below the hero sits in** (2026-12-16,
 * Mitchell: *"Move past trips to bottom, unschedule to its own section … so
 * you dont have to see future trips, unscheduled trips, and already completed
 * trips in same place"*).
 *
 * `orderHomeTrips`'s bands, folded to three: under way and upcoming are
 * `coming`, undated is `unscheduled`, and over is `past`. Within a section the
 * band order holds, so feeding it an `orderHomeTrips` list keeps each one sorted.
 */
export function homeTripSection(trip: TripSummary, today: string | null): HomeTripSection {
  const b = band(trip, today);
  if (b === UNDATED) return "unscheduled";
  return b === PAST ? "past" : "coming";
}

/** How many cards a Home section shows a page: two rows of three on a desk. */
export const HOME_TRIPS_PAGE_SIZE = 6;
