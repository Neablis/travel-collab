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
 * *Which trip is saved*): the one `chosen` by hand until its last day has
 * passed (`choiceHolds`), else the one under way (with two, the one that started
 * last), else the one starting soonest within `SAVE_WITHIN_DAYS`, else the one
 * that ended last, for `KEEP_DAYS_AFTER_END` days, else none. `today` is the
 * reader's calendar day, as Home orders by.
 */
export function savedTripOf<T extends Listed>(trips: readonly T[], today: string, chosen: string | null = null): T | null {
  const live = trips.filter((trip) => trip.status !== "deleted");
  const mine = live.find((trip) => trip.tripId === chosen);
  if (mine !== undefined && choiceHolds(mine, today)) return mine;
  // Under way and upcoming lead Home's order, in that order, so only the first can be either.
  const first = orderHomeTrips(live, today)[0];
  if (first !== undefined && isDue(first, today)) return first;
  let ended: T | null = null;
  for (const trip of live) {
    if (trip.endDate === null || trip.endDate >= today || days(trip.endDate, today) > KEEP_DAYS_AFTER_END) continue;
    if (ended === null || trip.endDate > ended.endDate!) ended = trip;
  }
  return ended;
}

/** Under way, or starting within `SAVE_WITHIN_DAYS`. */
function isDue({ startDate, endDate }: Listed, today: string): boolean {
  if (startDate === null) return false;
  const until = days(today, startDate);
  return (until <= 0 && endDate !== null && endDate >= today) || (until >= 0 && until <= SAVE_WITHIN_DAYS);
}

/** A choice by hand lasts until the trip is deleted or its last day has passed; an undated trip has none. */
export function choiceHolds(trip: Listed, today: string): boolean {
  return trip.status !== "deleted" && (trip.endDate === null || trip.endDate >= today);
}

export type UnsavedDue<T> = {
  trip: T;
  /** Days until it starts; 0 or less once it has. */
  startsIn: number;
  /** The trip under way, kept by itself and over before this one starts, that this one is saved after. */
  after: T | null;
};

/** The first trip under way or due, in Home's order, that is not the one kept. */
export function unsavedTripDue<T extends Listed>(trips: readonly T[], today: string, chosen: string | null): UnsavedDue<T> | null {
  const kept = savedTripOf(trips, today, chosen);
  const live = trips.filter((trip) => trip.status !== "deleted");
  const trip = orderHomeTrips(live, today).find((other) => other.tripId !== kept?.tripId && isDue(other, today));
  if (trip === undefined) return null;
  const startsIn = days(today, trip.startDate!);
  const waits = startsIn > 0 && kept !== null && kept.tripId !== chosen && kept.startDate !== null && kept.startDate <= today;
  // One that overlaps is replaced while still under way, so nothing is "saved after" it.
  const after = waits && isDue(kept, today) && kept.endDate! < trip.startDate! ? kept : null;
  return { trip, startsIn, after };
}

/** The day saving starts for a trip still further off than `SAVE_WITHIN_DAYS`, else `null`. */
export function savesFrom(startDate: string | null, today: string): string | null {
  if (startDate === null || days(today, startDate) <= SAVE_WITHIN_DAYS) return null;
  return new Date(Date.parse(`${startDate}T00:00:00Z`) - SAVE_WITHIN_DAYS * DAY_MS).toISOString().slice(0, 10);
}
