import { describe, expect, it } from "vitest";
import type { Money, TripDetail, TripGlobalsDay } from "@tc/contracts";
import { tripDetailFactory, withCostRollups } from "@tc/factories";
import { renderMacro } from "./registry";
import type { WidgetContext } from "./registry-types";
import { sentenceLine } from "./sentence";

// KI-2026-09-24-p: every one of these printed one sum of two currencies, in dollars.
//
// Two people. Day 1: $20 each planned, €50 each pending. Unscheduled: ¥300 each.
function mixed(): TripDetail {
  const trip = tripDetailFactory.build(
    {},
    { transient: { dayCount: 1, activitiesPerDay: 2, unscheduledCount: 1, costed: true, currency: "USD" } },
  );
  const [a, b] = trip.days[0]!.activityIds as [string, string];
  const set = (id: string, kind: "planned" | "pending", cost: Money) =>
    (trip.activities[id] = { ...trip.activities[id]!, kind, tags: [], cost, participants: [] });
  trip.members = [{ userId: "u1", role: "owner" }, { userId: "u2", role: "editor" }];
  set(a, "planned", { amountMinor: 2000, currency: "USD" });
  set(b, "pending", { amountMinor: 5000, currency: "EUR" });
  set(trip.backlog[0]!, "planned", { amountMinor: 30_000, currency: "JPY" });
  return withCostRollups(trip);
}

function contextOf(trip: TripDetail): WidgetContext {
  const day = { index: 0, date: null, cities: [], activityCount: 2, costSubtotal: 4000, otherCosts: trip.days[0]!.otherCosts,
    place: null, timeZone: null, weatherPlace: null } satisfies TripGlobalsDay;
  return {
    trip, page: { tripId: trip.tripId }, user: null, today: null,
    globals: { days: [day], cities: [], tags: [], description: null } as unknown as WidgetContext["globals"],
  };
}

const said = (name: string, params: Record<string, unknown> = {}) => JSON.stringify(renderMacro(contextOf(mixed()), name, params));

describe("notebook totals on a trip priced in more than one currency", () => {
  it("says a sum per currency, the trip's own first", () => {
    expect(said("cost")).toContain("$40.00 + ¥600.00 committed · €100.00 estimated");
    expect(said("cost.rows")).toContain('"$40.00 + €100.00"');
    expect(said("cost.rows")).toContain('"¥600.00"');
    expect(said("cost.rows")).toContain('"$40.00 + €100.00 + ¥600.00"');
    expect(said("day.rows")).toContain('"$40.00 + €100.00"');
  });

  it("prints a day card's total by currency and each stop in its own", () => {
    const card = said("day.detail");
    expect(card).toContain('"cost":"$40.00 + €100.00"');
    expect(card).toContain('"cost":"€50.00"');
  });

  it("says it in a repeat's sentence", () => {
    expect(sentenceLine(contextOf(mixed()), "day", { kind: "day", index: 0 }, [{ field: "costSubtotal" }])).toBe("$40.00 + €100.00");
  });

  it("names what a chart leaves out at the price of everyone in it, as the totals do", () => {
    expect(said("cost.breakdown")).toContain("Not charted: €100.00 + ¥600.00 in other currencies.");
    expect(said("cost.chart")).toContain("€100.00 + ¥600.00 in other currencies");
    expect(said("cost.balances")).toContain("€100.00 + ¥600.00 in other currencies");
  });
});
