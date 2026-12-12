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
  // A day list or range anywhere in the request is its scope, whatever verb
  // asks for it. Reading only a list a plan verb governed missed most real
  // phrasings, and a miss widens a two-day request to the whole trip.
  it.each([
    ["plan for days 2 and 3", [2, 3]],
    ["days 2–3: museums and food", [2, 3]],
    ["add activities to days 4-6", [4, 5, 6]],
    ["build out days 2 to 4", [2, 3, 4]],
    ["can you do days 4 to 6", [4, 5, 6]],
    ["Can you plan for day 2?", [2]],
    ["make an itinerary for days 2-3", [2, 3]],
    ["fill in days 4-6, and day 9", [4, 5, 6, 9]],
    // A range written with "day" on both ends is still a range.
    ["Day 1 to day 3 please", [1, 2, 3]],
    // The trade: a day named only as context now narrows the turn too. Rarer
    // than a request for some days, and the card names any day left over.
    ["plan the trip, on day 3 we have a concert", [3]],
  ])("reads %j as days %j", (message, days) => {
    expect(requestedDaysOf(message)).toEqual(days);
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
