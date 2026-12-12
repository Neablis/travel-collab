// Whether a plan turn has planned every day it was asked to (M68 decision 6).
// The model is trusted to stop when it is done and not before; this is the
// server's own count, over the trip as the turn sees it: the saved trip, the
// waiting card's changes (the draft) and what this turn has collected so far.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { BatchableCommand, TripDetail } from "@tc/contracts";
import { tripDetailFactory } from "@tc/factories";
import { missingDays, tightTransfers } from "./planCoverage";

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

  it("counts the draft already applied to the trip", () => {
    const trip = tripOf(2);
    const drafted = tripDetailFactory.build({}, { transient: { dayCount: 2, activitiesPerDay: 1 } });
    expect(missingDays(drafted, [], null)).toEqual([]);
    expect(missingDays(trip, [], null)).toEqual([1, 2]);
  });

  it("does not count an untimed stop, or a transit leg, as a planned day", () => {
    const trip = tripOf(3);
    const untimed = add(trip, 1, { timeWindow: undefined });
    const transit = add(trip, 2, { kind: "transit", mode: "walk" });
    expect(missingDays(trip, [untimed, transit], null)).toEqual([1, 2, 3]);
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

describe("tightTransfers", () => {
  it("reads the turn's own buffer, not only the saved trip", () => {
    const trip = tripOf(1);
    const kyoto = { name: "Kyoto Station", lat: 34.985, lng: 135.758 };
    const osaka = { name: "Osaka Castle", lat: 34.687, lng: 135.526 };
    const buffer = [
      add(trip, 1, { title: "Kyoto", location: kyoto, timeWindow: { start: "09:00", end: "10:00" } }),
      add(trip, 1, { title: "Osaka", location: osaka, timeWindow: { start: "10:05", end: "11:00" } }),
    ];
    expect(tightTransfers(trip, [])).toEqual([]);
    expect(tightTransfers(trip, buffer)).toHaveLength(1);
  });
});
