import { describe, expect, it } from "vitest";
import { continueDaysOf, continueMessage, formatDays, keptFreeDaysOf, requestedDaysOf } from "./planDays";

describe("the continuation message", () => {
  it("writes runs of days and reads them back", () => {
    expect(formatDays([12, 13, 14])).toBe("12–14");
    expect(formatDays([3, 5, 6])).toBe("3, 5–6");
    expect(continueMessage([12, 13, 14])).toBe("Continue with days 12–14");
    expect(continueDaysOf("Continue with days 12–14")).toEqual([12, 13, 14]);
    expect(continueDaysOf("continue with days 3, 5–6.")).toEqual([3, 5, 6]);
    expect(continueDaysOf("Continue with day 4")).toEqual([4]);
  });

  it("leaves any other sentence alone", () => {
    expect(continueDaysOf("continue")).toBeNull();
    expect(continueDaysOf("Continue with days 12–14 and add a bar")).toBeNull();
  });

  // A typed continuation the card never writes: read as no scope at all, so
  // the model classifier decides, rather than as a plan turn about no days.
  it("reads a reversed range, a day 0 or a range longer than a year as no continuation", () => {
    expect(continueDaysOf("Continue with days 14–12")).toBeNull();
    expect(continueDaysOf("Continue with day 0")).toBeNull();
    expect(continueDaysOf("Continue with days 1-367")).toBeNull();
  });
});

describe("the days a plan request names", () => {
  // Both directions in one table, because fixing either alone has broken the
  // other three times. A day list with no sign of the whole trip is the scope,
  // whatever verb asks for it. Once the message is about the whole trip ("the
  // trip", "our 14 days", "the rest", "everything"), a list narrows it only
  // when a plan verb governs it: a fixed point on one day must not shrink the
  // turn to that day, which drops the rest of the trip without a word on the
  // card. When unsure, the whole trip: a missed scope costs steps, a wrong one
  // the feature.
  it.each<[string, number[] | null, number[]]>([
    ["plan for days 2 and 3", [2, 3], []],
    ["days 2–3: museums and food", [2, 3], []],
    ["add activities to days 4-6", [4, 5, 6], []],
    ["build out days 2 to 4", [2, 3, 4], []],
    ["can you do days 4 to 6", [4, 5, 6], []],
    ["Continue with days 12–14", [12, 13, 14], []],
    ["Day 1 to day 3 please", [1, 2, 3], []],
    ["plan day 2", [2], []],
    ["Can you plan for day 2?", [2], []],
    ["make an itinerary for days 2-3", [2, 3], []],
    ["fill in days 4-6, and day 9", [4, 5, 6, 9], []],
    ["plan days 2 to 4 of our trip", [2, 3, 4], []],
    ["Plan our 14 days in Tokyo; on day 3 we have a concert", null, []],
    ["plan the trip, day 5 is DisneySea", null, []],
    ["Plan our Kyoto trip; on day 2 we have a tea ceremony", null, []],
    ["plan days 2 and 3 of my Kyoto trip", [2, 3], []],
    ["Day 2 to 3pm is free, plan the rest", null, []],
    ["plan everything, we land on day 1 at noon", null, []],
    ["Plan our 10 days; we land on day 1 at night and fly out on day 10", null, []],
    ["plan the trip around the concert on day 3", null, []],
    ["plan the rest of the trip, day 1 is done", null, []],
    ["plan day 2, day 3 is off", [2], [3]],
    ["plan the trip but keep day 3 open", null, [3]],
    ["plan everything except day 3", null, [3]],
    ["plan every day except day 3", null, [3]],
    ["plan the trip but don't plan day 3", null, [3]],
    ["we'll do day 3 ourselves, plan the rest", null, [3]],
    ["plan the trip, we do a concert on day 3", null, []],
    ["skip day 2, plan the others", null, [2]],
    ["don't touch day 5", null, [5]],
    ["don't plan day 5", null, [5]],
    ["plan days 2-4, not day 3", [2, 4], [3]],
    ["plan days 2-4 except day 3", [2, 4], [3]],
    ["plan day 2, don't plan day 3", [2], [3]],
  ])("reads %j as scope %j, keeping %j free", (message, scope, kept) => {
    expect(requestedDaysOf(message)).toEqual(scope);
    expect(keptFreeDaysOf(message)).toEqual(kept);
  });

  // A time of day after "to" makes the mention an hour on one day, not a range.
  it.each([
    "Day 2 to 3pm is free, plan the rest",
    "plan day 2 to 3 pm",
    "day 2 to 15:00 is taken, plan around it",
    "day 2 to noon is free, plan the rest",
    "plan day 2 or 3",
  ])("is null for %j: a time of day or a choice, not days", (message) => {
    expect(requestedDaysOf(message)).toBeNull();
  });

  it("is null when no day is named, so the turn is about the whole trip", () => {
    expect(requestedDaysOf("plan my 14 day trip")).toBeNull();
    expect(requestedDaysOf("plan the first 3 days")).toBeNull();
    expect(requestedDaysOf("plan days 5 to 2")).toBeNull();
  });

  // A day the person keeps free is not one they asked to have planned.
  it("leaves a day kept free out of the scope", () => {
    expect(requestedDaysOf("Plan our trip but keep day 3 free")).toBeNull();
    expect(requestedDaysOf("plan days 2 to 4, leave day 3 empty")).toEqual([2, 4]);
  });
});

describe("the days a request keeps free", () => {
  it.each([
    ["Plan our trip but keep day 3 free", [3]],
    ["leave days 2 and 3 empty", [2, 3]],
    ["day 5 off, plan the rest", [5]],
    ["day 4 is free", [4]],
  ])("reads %j as days %j", (message, days) => {
    expect(keptFreeDaysOf(message)).toEqual(days);
  });

  it("is empty for a request that keeps no day free, or only an hour of one", () => {
    expect(keptFreeDaysOf("plan days 2 and 3")).toEqual([]);
    expect(keptFreeDaysOf("Day 2 to 3pm is free, plan the rest")).toEqual([]);
  });
});
