import type { TimeWindow, TripPace } from "@tc/contracts";
import { GEO_INFEASIBLE_KM, haversineKm, transferMinutes } from "./conflicts";

// The times of one day, set by the server from an ordered list of places (M68
// decision 17). The model says which places, in what order, and how long each
// takes; it never writes a clock time, which is where a plan used to spend
// about 200 output tokens a stop and trip the tight-transfer rule.
//
// Pure, and built on the speeds `conflicts.ts` already owns: a hop here is
// given at least the minutes `transferMinutes` says it needs, so the rule that
// flags a tight transfer cannot flag what this returns.

export type ScheduleKind = "visit" | "meal";

export type SchedulePlace = {
  kind: ScheduleKind;
  /** How long the stop takes. */
  minutes: number;
  /** Null when the place has no coordinates: no transfer is computed to or from it. */
  at: { lat: number; lng: number } | null;
};

type PaceShape = {
  /** First stop's earliest start, in minutes after midnight. */
  start: number;
  /** Nothing ends after this. */
  end: number;
  /** The least gap between two stops, even a neighbouring pair. */
  buffer: number;
};

// A slow day starts late, breathes between stops and ends early; a packed one
// starts early and runs close. Balanced is the default when a trip states no pace.
export const PACE_SHAPE: Record<TripPace, PaceShape> = {
  slow: { start: 10 * 60, end: 21 * 60 + 30, buffer: 30 },
  balanced: { start: 9 * 60, end: 22 * 60, buffer: 15 },
  packed: { start: 8 * 60 + 30, end: 22 * 60 + 30, buffer: 10 },
};

// The earliest a meal starts, and the latest it may. A meal the day reaches too
// late for lunch is dinner; one it reaches too late for dinner is left out.
const LUNCH = { from: 12 * 60, latest: 14 * 60 };
const DINNER = { from: 18 * 60 + 30, latest: 20 * 60 + 30 };

// Starts land on a five-minute grid a person reads, and only ever round up, so
// a rounded gap is never shorter than the one the transfer needed.
const GRID = 5;
const roundUp = (minutes: number) => Math.ceil(minutes / GRID) * GRID;

const hhmm = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/**
 * The window of each place, index for index with `places`, or null for a place
 * the day has no room for. A null place is skipped, not squeezed: the next
 * place is timed from the last one that was kept.
 */
export function scheduleDay(places: readonly SchedulePlace[], pace: TripPace | null): (TimeWindow | null)[] {
  const shape = PACE_SHAPE[pace ?? "balanced"];
  let cursor = shape.start;
  let previous: SchedulePlace | null = null;
  // A day holds one lunch and one dinner; a third meal has no slot.
  const taken = new Set<typeof LUNCH | typeof DINNER>();
  return places.map((place) => {
    let start = cursor;
    if (previous !== null) {
      let hop = 0;
      if (previous.at !== null && place.at !== null) {
        const km = haversineKm(previous.at, place.at);
        // Past GEO_INFEASIBLE_KM the tight-transfer rule steps aside, so only
        // the buffer is owed there.
        if (km <= GEO_INFEASIBLE_KM) hop = transferMinutes(km, null);
      }
      start += Math.max(shape.buffer, hop);
    }
    if (place.kind === "meal") {
      const slot = !taken.has(LUNCH) && start <= LUNCH.latest ? LUNCH : DINNER;
      start = Math.max(start, slot.from);
      if (taken.has(slot) || start > slot.latest) return null;
      taken.add(slot);
    }
    start = roundUp(start);
    const end = start + place.minutes;
    if (end > shape.end) return null;
    cursor = end;
    previous = place;
    return { start: hhmm(start), end: hhmm(end) };
  });
}
