import { describe, expect, it } from "vitest";
import type { TripEvent } from "@tc/contracts";
import { decideTripCommand, diffTripStates, evolveTrip, tripStatesEqual, type TripState } from "../src";
import { TRIP, uuid } from "./support/tripGenerator";

// A trip's own prices follow its currency, by the same numbers: nothing is converted, because the app
// has no rate (Mitchell, 2026-12-27; ADR-008). A price in some third currency was put there on purpose.

const HOTEL = uuid(901);
const MUSEUM = uuid(902);

const add = (activityId: string, amountMinor: number, currency: string): TripEvent => ({
  type: "ActivityAdded",
  version: 1,
  payload: {
    tripId: TRIP, activityId, dayId: null, title: "Stop", timeWindow: null, location: null, notes: null, anchors: [],
    kind: "activity", tags: [], cost: { amountMinor, currency }, bookedBy: null, participants: [], mode: null,
    endLocation: null, pendingReason: null, flightNumber: null, booking: null,
  } as never,
});
const currency = (to: string): TripEvent => ({ type: "TripCurrencySet", version: 1, payload: { tripId: TRIP, currency: to } });
const budget = (amountMinor: number, of: string): TripEvent => ({
  type: "TripBudgetSet",
  version: 1,
  payload: { tripId: TRIP, budget: { amountMinor, currency: of } },
});
const fold = (events: TripEvent[], from: TripState | null = null): TripState => events.reduce<TripState | null>(evolveTrip, from)!;
const created: TripEvent = { type: "TripCreated", version: 1, payload: { tripId: TRIP, name: "Rome", createdBy: "u1", forkedFrom: null } as never };
const costs = (state: TripState) => [state.activities[HOTEL]?.cost, state.activities[MUSEUM]?.cost];

describe("changing a trip's currency", () => {
  const priced = [created, add(HOTEL, 2000, "USD"), add(MUSEUM, 5000, "GBP"), budget(90000, "USD")];

  const switchTo = (state: TripState, to: string): TripState => {
    const decision = decideTripCommand(state, { type: "SetTripCurrency", tripId: TRIP, currency: to }, { actorId: "u1" });
    if (!decision.ok) throw new Error(decision.rejection.message);
    return fold(decision.events, state);
  };

  it("moves the prices and the budget that were in the trip's currency, and no other price", () => {
    const state = switchTo(fold(priced), "EUR");
    expect(costs(state)).toEqual([{ amountMinor: 2000, currency: "EUR" }, { amountMinor: 5000, currency: "GBP" }]);
    expect(state.budget).toEqual({ amountMinor: 90000, currency: "EUR" });
  });

  it("follows every switch in turn, and leaves a price typed in the old currency afterwards alone", () => {
    const state = fold([add(MUSEUM, 700, "USD")], switchTo(switchTo(fold(priced), "EUR"), "JPY"));
    expect(costs(state)).toEqual([{ amountMinor: 2000, currency: "JPY" }, { amountMinor: 700, currency: "USD" }]);
  });

  // An undo or a revert puts each price back by itself, and so did every switch before prices followed.
  it("moves no price for an event that names none", () => {
    const state = fold([...priced, currency("EUR"), currency("GBP"), currency("USD")]);
    expect(tripStatesEqual(state, fold(priced))).toBe(true);
  });

  // Switching to a currency one stop already had makes the two alike; the way back must tell them apart.
  it("is undone exactly, a stop that already had the new currency included", () => {
    const before = fold(priced);
    const after = switchTo(before, "GBP");
    expect(costs(after)).toEqual([{ amountMinor: 2000, currency: "GBP" }, { amountMinor: 5000, currency: "GBP" }]);
    expect(tripStatesEqual(fold(diffTripStates(after, before), after), before)).toBe(true);
  });
});
