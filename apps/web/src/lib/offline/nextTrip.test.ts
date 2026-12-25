import { describe, expect, it } from "vitest";
import { savedTripOf, savesFrom } from "./nextTrip";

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
