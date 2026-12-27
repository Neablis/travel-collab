import { describe, expect, it } from "vitest";
import type { Money, TripDetail } from "@tc/contracts";
import { recostDetail, tripDetailFromState, type TripState } from "../src";

// ADR-008: no rate, so no total holds two currencies. The trip's own is the total and what the budget is
// held against; each other is a sum of its own beside it. Every sum here is worked out by hand.
const PEOPLE = 2;

/** Day 1: $20 and €50 each. Day 2: €5 each. Unscheduled: ¥300 each. Budget $50. */
function mixed(): TripDetail {
  const stop = (cost: Money | null) => ({
    title: "Stop", timeWindow: null, location: null, notes: null, anchors: [], kind: "planned" as const, tags: [], cost,
    bookedBy: null, participants: [], mode: null, endLocation: null, pendingReason: null, flightNumber: null, booking: null,
  });
  const state: TripState = {
    tripId: "7d9a1f8e-0000-4000-8000-00000000000a", name: "Rome", members: [{ userId: "u1", role: "owner" }], forkedFrom: null,
    startDate: null, currency: "USD", budget: { amountMinor: 5000, currency: "USD" }, dismissedConflictIds: [], status: "active",
    days: [{ dayId: "d1", activityIds: ["a", "b"] }, { dayId: "d2", activityIds: ["c", "d"] }],
    backlog: ["e"],
    activities: {
      a: stop({ amountMinor: 2000, currency: "USD" }),
      b: stop({ amountMinor: 5000, currency: "EUR" }),
      c: stop({ amountMinor: 500, currency: "EUR" }),
      d: stop(null),
      e: stop({ amountMinor: 30_000, currency: "JPY" }),
    },
  };
  return tripDetailFromState(state, "2026-12-27T00:00:00.000Z");
}

describe("a trip priced in more than one currency", () => {
  it("totals each currency by itself, for the days, the backlog and the trip", () => {
    const trip = recostDetail(mixed(), PEOPLE);
    expect(trip.days.map((d) => [d.costSubtotal, d.otherCosts])).toEqual([
      [4000, [{ amountMinor: 10_000, currency: "EUR" }]],
      [0, [{ amountMinor: 1000, currency: "EUR" }]],
    ]);
    expect([trip.unscheduledCostSubtotal, trip.unscheduledOtherCosts]).toEqual([0, [{ amountMinor: 60_000, currency: "JPY" }]]);
    expect([trip.tripCostTotal, trip.otherCosts]).toEqual([
      4000,
      [{ amountMinor: 11_000, currency: "EUR" }, { amountMinor: 60_000, currency: "JPY" }],
    ]);
  });

  it("holds the budget against the trip's own currency only", () => {
    const trip = recostDetail(mixed(), PEOPLE);
    expect(trip.budgetRemaining).toBe(1000);
    expect(trip.conflicts.filter((c) => c.kind === "over-budget")).toEqual([]);
  });

  it("lists no other currency once there is none, though the detail it was given did", () => {
    const trip = recostDetail(mixed(), PEOPLE);
    for (const activity of Object.values(trip.activities)) if (activity.cost) activity.cost = { ...activity.cost, currency: "USD" };
    const after = recostDetail(trip, PEOPLE);
    expect([after, ...after.days].filter((part) => "otherCosts" in part)).toEqual([]);
    expect(after).not.toHaveProperty("unscheduledOtherCosts");
  });
});
