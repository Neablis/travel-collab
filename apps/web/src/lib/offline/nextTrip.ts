import type { TripSummary } from "@tc/contracts";
import { orderHomeTrips } from "@/lib/homeTripOrder";

/** A trip is saved by itself from this many days before it starts (D15). Not `SOON_DAYS`, which the public API shares. */
export const SAVE_WITHIN_DAYS = 7;
/** Days after its last day that the trip which ended last is still saved. */
export const KEEP_DAYS_AFTER_END = 3;

const DAY_MS = 86_400_000;
const days = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

type Listed = Pick<TripSummary, "tripId" | "startDate" | "endDate" | "status">;

/**
 * **The one trip this device saves** (ADR-100 decision 7; the milestone's
 * *Which trip is saved*, rows 2 to 5): the one under way (with two, the one that
 * started last), else the one starting soonest within `SAVE_WITHIN_DAYS`, else
 * the one that ended last, for `KEEP_DAYS_AFTER_END` days, else none. `today` is
 * the reader's calendar day, as Home orders by.
 */
export function savedTripOf<T extends Listed>(trips: readonly T[], today: string): T | null {
  const live = trips.filter((trip) => trip.status !== "deleted");
  // Under way and upcoming lead Home's order, in that order, so only the first can be either.
  const first = orderHomeTrips(live, today)[0];
  if (first?.startDate != null) {
    const until = days(today, first.startDate);
    const underway = until <= 0 && first.endDate !== null && first.endDate >= today;
    if (underway || (until >= 0 && until <= SAVE_WITHIN_DAYS)) return first;
  }
  let ended: T | null = null;
  for (const trip of live) {
    if (trip.endDate === null || trip.endDate >= today || days(trip.endDate, today) > KEEP_DAYS_AFTER_END) continue;
    if (ended === null || trip.endDate > ended.endDate!) ended = trip;
  }
  return ended;
}

/** The day saving starts for a trip still further off than `SAVE_WITHIN_DAYS`, else `null`. */
export function savesFrom(startDate: string | null, today: string): string | null {
  if (startDate === null || days(today, startDate) <= SAVE_WITHIN_DAYS) return null;
  return new Date(Date.parse(`${startDate}T00:00:00Z`) - SAVE_WITHIN_DAYS * DAY_MS).toISOString().slice(0, 10);
}
