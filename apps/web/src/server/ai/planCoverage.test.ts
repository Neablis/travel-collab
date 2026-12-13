// Whether a plan turn has planned every day it was asked to (M68 decision 6).
// The model is trusted to stop when it is done and not before; this is the
// server's own count, over the trip as the turn sees it: the saved trip, the
// waiting card's changes (the draft) and what this turn has collected so far.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { BatchableCommand, TripDetail } from "@tc/contracts";
import { tripDetailFactory } from "@tc/factories";
import { scheduleDay } from "@tc/domain";
import { missingDays, planScope, tightTransfers } from "./planCoverage";

function tripOf(dayCount: number): TripDetail {
  return tripDetailFactory.build({}, { transient: { dayCount, activitiesPerDay: 0 } });
}

function add(detail: TripDetail, dayNumber: number, over: Record<string, unknown> = {}): BatchableCommand {
  return {
    type: "AddActivity",
    tripId: detail.tripId,
    activityId: randomUUID(),
    dayId: detail.days[dayNumber - 1]!.dayId,
    title: "Stop",
    timeWindow: { start: "09:00", end: "10:00" },
    ...over,
  } as BatchableCommand;
}

describe("missingDays", () => {
  it("names every day of an empty trip", () => {
    expect(missingDays(tripOf(3), [], null)).toEqual([1, 2, 3]);
  });

  it("counts what the turn has collected, so a day it has planned is not missing", () => {
    const trip = tripOf(3);
    expect(missingDays(trip, [add(trip, 1), add(trip, 3)], null)).toEqual([2]);
  });

  it("does not count an untimed stop as a planned day", () => {
    const trip = tripOf(2);
    expect(missingDays(trip, [add(trip, 1, { timeWindow: undefined })], null)).toEqual([1, 2]);
  });

  // A day spent on the flight is planned by the flight (decision 7's fixed
  // point): asking for another stop on it would push the model to invent one.
  // A transit leg beside an untimed sight is still a day with nothing planned.
  it("does not ask for a day whose only stops are transit legs", () => {
    const trip = tripOf(3);
    const flight = add(trip, 1, { kind: "transit", mode: "flight" });
    const walk = add(trip, 2, { kind: "transit", mode: "walk" });
    const untimed = add(trip, 2, { timeWindow: undefined });
    expect(missingDays(trip, [flight, walk, untimed], null)).toEqual([2, 3]);
  });

  it("counts a timed stop that has no pin yet, which is how a stop with no place is stored", () => {
    const trip = tripOf(2);
    expect(missingDays(trip, [add(trip, 1, { kind: "pending", pendingReason: "maybe" })], null)).toEqual([2]);
  });

  it("only asks about the days in scope", () => {
    const trip = tripOf(14);
    expect(missingDays(trip, [add(trip, 12)], [12, 13, 14])).toEqual([13, 14]);
  });
});

describe("planScope", () => {
  it("is every day from today on when the request names none", () => {
    expect(planScope(5, null, 1)).toEqual([1, 2, 3, 4, 5]);
    expect(planScope(5, null, 3)).toEqual([3, 4, 5]);
  });

  it("keeps the named days the trip has and that are not past", () => {
    expect(planScope(5, [2, 3], 1)).toEqual([2, 3]);
    expect(planScope(5, [2, 3, 9], 3)).toEqual([3]);
    expect(planScope(5, [9], 1)).toEqual([]);
  });

  it("leaves out the days the person keeps free", () => {
    expect(planScope(5, null, 1, [3])).toEqual([1, 2, 4, 5]);
    expect(planScope(5, [2, 3], 1, [3])).toEqual([2]);
  });
});

describe("tightTransfers", () => {
  it("reads the turn's own buffer, not only the saved trip", () => {
    const trip = tripOf(1);
    const kyoto = { name: "Kyoto Station", lat: 34.985, lng: 135.758 };
    const osaka = { name: "Osaka Castle", lat: 34.687, lng: 135.526 };
    const buffer = [
      add(trip, 1, { title: "Kyoto", location: kyoto, timeWindow: { start: "09:00", end: "10:00" } }),
      add(trip, 1, { title: "Osaka", location: osaka, timeWindow: { start: "10:05", end: "11:00" } }),
    ];
    expect(tightTransfers(trip, [], null)).toEqual([]);
    expect(tightTransfers(trip, buffer, null)).toHaveLength(1);
  });

  // A continuation of days 2 and 3 is not told to rearrange a rushed hop the
  // person made on day 1 themselves.
  it("only names the transfers on the days in scope", () => {
    const trip = tripOf(2);
    const kyoto = { name: "Kyoto Station", lat: 34.985, lng: 135.758 };
    const osaka = { name: "Osaka Castle", lat: 34.687, lng: 135.526 };
    const buffer = [
      add(trip, 1, { title: "Kyoto", location: kyoto, timeWindow: { start: "09:00", end: "10:00" } }),
      add(trip, 1, { title: "Osaka", location: osaka, timeWindow: { start: "10:05", end: "11:00" } }),
    ];
    expect(tightTransfers(trip, buffer, [1])).toHaveLength(1);
    expect(tightTransfers(trip, buffer, [2])).toEqual([]);
  });
});

// What `schedule_day` hands the turn's buffer is read back by the same checks
// that nudge a plan turn, so a day it set is planned and never a rushed hop.
describe("a day the server scheduled (M68 decision 17)", () => {
  it("counts as planned and carries no tight transfer", () => {
    const trip = tripOf(1);
    const places = [
      { name: "Kyoto Station", lat: 34.985, lng: 135.758 },
      { name: "Osaka Castle", lat: 34.687, lng: 135.526 },
      { name: "Dotonbori", lat: 34.668, lng: 135.501 },
    ];
    const windows = scheduleDay(places.map((at) => ({ kind: "visit" as const, minutes: 60, at })), "balanced");
    const buffer = places.map((location, i) => add(trip, 1, { title: location.name, location, timeWindow: windows[i]! }));
    expect(missingDays(trip, buffer, null)).toEqual([]);
    expect(tightTransfers(trip, buffer, null)).toEqual([]);
  });
});
