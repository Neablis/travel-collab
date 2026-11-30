import type { CarriedAsk, NewTripPrefill } from "@tc/contracts";

// **What rides the navigation into a new trip** (ADR-084 §5, M56 D5) — the
// BANKING half of `pendingCarriedAsks.ts`.
//
// The read half parses what is banked, so it imports zod and the contracts
// barrel; this half only writes (`JSON.stringify` into `localStorage`), so it
// imports nothing at runtime. The split is what keeps the assistant's
// hand-off button — which the homepage's panels render — from carrying zod
// into the homepage's first load: the button banks synchronously before the
// navigation, so the write cannot be a lazy import. The shapes are the
// contracts' own (`NewTripPrefill`, `CarriedAsk`), imported as types only,
// and the records the read half parses are built from the same fields.

/** Ten minutes, `pendingPlaybookAdd`'s budget: a create is seconds, a walk of the picker a few minutes. */
export const PENDING_CARRIED_ASKS_MAX_AGE_MS = 10 * 60 * 1000;

/** Every access is wrapped: Safari's private mode throws on `localStorage`. */
export function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function remember(key: string, record: object): void {
  try {
    storage()?.setItem(key, JSON.stringify(record));
  } catch {
    // Full quota, or storage refused: the trip is still made, without what rode along.
  }
}

/** Bank a hand-off to New trip before opening it, or before going to Home to. */
export function rememberNewTripHandOff(
  handOff: { prefill: NewTripPrefill; asks: readonly CarriedAsk[]; turnId?: string },
  now: number = Date.now(),
): void {
  remember(HAND_OFF_KEY, { ...handOff, at: now });
}

/** Bank what the new trip's board picks up, just before New trip goes to it. */
export function rememberIntoTrip(
  tripId: string,
  into: { kickoff: string | null; asks: readonly CarriedAsk[]; turnId?: string },
  now: number = Date.now(),
): void {
  remember(INTO_TRIP_KEY, { tripId, ...into, at: now });
}

/** The key a banked hand-off to New trip waits under, for the read half. */
export const HAND_OFF_KEY = "pending_new_trip_hand_off";

/** The key what a new trip leaves for its board waits under, for the read half. */
export const INTO_TRIP_KEY = "pending_into_trip";
