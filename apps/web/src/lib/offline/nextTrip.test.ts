import { describe, expect, it } from "vitest";
import { savedTripOf, savesFrom, unsavedTripDue } from "./nextTrip";

const TODAY = "2027-06-10";
const at = (day: number) => new Date(Date.UTC(2027, 5, 10 + day)).toISOString().slice(0, 10);
/** A trip that starts `from` days from today and ends `to` days from it. */
const trip = (tripId: string, from: number | null, to: number | null = from) => ({
  tripId,
  status: "active" as "active" | "deleted",
  startDate: from === null ? null : at(from),
  endDate: to === null ? null : at(to),
});

describe("savedTripOf", () => {
  it.each([
    ["under way", [trip("soon", 1), trip("now", -2, 2)], "now"],
    ["two under way: the one that started last", [trip("older", -5, 2), trip("newer", -1, 2)], "newer"],
    ["on its last day", [trip("now", -2, 0)], "now"],
    ["starting in 7 days", [trip("near", 7, 9)], "near"],
    ["starting in 8 days", [trip("far", 8, 9)], null],
    ["starting today with no known end", [trip("today", 0, null)], "today"],
    ["undated", [trip("undated", null)], null],
    ["ended 3 days ago", [trip("done", -6, -3)], "done"],
    ["ended 4 days ago", [trip("done", -6, -4)], null],
    ["ended, with one too far off", [trip("far", 30), trip("done", -6, -1), trip("undated", null)], "done"],
    ["ended, with one due", [trip("done", -6, -1), trip("near", 2)], "near"],
    ["two ended: the one that ended last", [trip("longer-ago", -4, -3), trip("last", -9, -1)], "last"],
    ["deleted", [{ ...trip("gone", -1, 1), status: "deleted" as "active" | "deleted" }], null],
    ["none", [], null],
  ])("%s", (_name, trips, saved) => {
    expect(savedTripOf(trips, TODAY)?.tripId ?? null).toBe(saved);
  });
});

describe("savedTripOf, chosen by hand", () => {
  it.each([
    ["far off", [trip("far", 30, 33), trip("near", 2)], "far", "far"],
    ["undated", [trip("near", 2), trip("undated", null)], "undated", "undated"],
    ["against one under way", [trip("now", -1, 2), trip("far", 30)], "far", "far"],
    ["on its last day", [trip("mine", -3, 0), trip("near", 2)], "mine", "mine"],
    ["ended, with another due: it takes over", [trip("mine", -5, -1), trip("near", 2)], "mine", "near"],
    ["ended, with none due: it stays its 3 days", [trip("mine", -5, -1), trip("far", 30)], "mine", "mine"],
    ["ended 4 days ago", [trip("mine", -6, -4)], "mine", null],
    ["deleted", [{ ...trip("mine", 30), status: "deleted" as "active" | "deleted" }, trip("near", 2)], "mine", "near"],
    ["left, so no longer listed", [trip("near", 2)], "mine", "near"],
  ])("%s", (_name, trips, chosen, saved) => {
    expect(savedTripOf(trips, TODAY, chosen)?.tripId ?? null).toBe(saved);
  });
});

describe("unsavedTripDue", () => {
  it.each([
    ["a due trip against a chosen one", [trip("far", 30), trip("near", 2)], "far", ["near", 2, null]],
    ["under way against a chosen one", [trip("far", 30), trip("now", -1, 2)], "far", ["now", -1, null]],
    ["next after the one under way, kept by itself", [trip("now", -1, 2), trip("next", 3)], null, ["next", 3, "now"]],
    ["next, but before the one under way ends", [trip("now", -1, 10), trip("next", 2, 5)], null, ["next", 2, null]],
    ["next, starting on its last day", [trip("now", -1, 3), trip("next", 3)], null, ["next", 3, null]],
    ["two under way", [trip("older", -5, 2), trip("newer", -1, 2)], null, ["older", -5, null]],
    ["the due one is the one kept", [trip("near", 2), trip("far", 30)], null, null],
    ["another more than 7 days away", [trip("near", 2), trip("far", 8)], "near", null],
    ["another that is over", [trip("near", 2), trip("done", -4, -1)], "near", null],
  ])("%s", (_name, trips, chosen, expected) => {
    const due = unsavedTripDue(trips, TODAY, chosen);
    expect(due && [due.trip.tripId, due.startsIn, due.after?.tripId ?? null]).toEqual(expected);
  });
});

describe("savesFrom", () => {
  it.each([
    [at(8), at(1)],
    [at(7), null],
    [at(-1), null],
    [null, null],
  ])("a trip starting %s saves from %s", (start, from) => {
    expect(savesFrom(start, TODAY)).toBe(from);
  });
});
