import { describe, expect, it } from "vitest";
import { continueDaysOf, continueMessage, formatDays, requestedDaysOf } from "./planDays";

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
  it("reads single days, lists and ranges, however they are joined", () => {
    expect(requestedDaysOf("plan days 2 and 3 of my Kyoto trip")).toEqual([2, 3]);
    expect(requestedDaysOf("plan day 3 for me")).toEqual([3]);
    expect(requestedDaysOf("fill in days 4-6, and day 9")).toEqual([4, 5, 6, 9]);
    expect(requestedDaysOf("Plan day 1 to day 3 please")).toEqual([1, 2, 3]);
    expect(requestedDaysOf("can you schedule out days 2-4")).toEqual([2, 3, 4]);
  });

  // Only a day list a plan verb governs is a scope. A day mentioned in passing,
  // or a time of day after one, would narrow a whole-trip plan to the wrong days.
  it("is null for a day mentioned in passing, a time of day, or a choice of days", () => {
    expect(requestedDaysOf("Day 2 to 3pm is free, plan the rest")).toBeNull();
    expect(requestedDaysOf("plan day 2 to 3pm")).toBeNull();
    expect(requestedDaysOf("Plan our 10 days; we land on day 1 at night and fly out on day 10")).toBeNull();
    expect(requestedDaysOf("plan the trip, on day 3 we have a concert")).toBeNull();
    expect(requestedDaysOf("plan day 2 or 3")).toBeNull();
  });

  it("is null when no day is named, so the turn is about the whole trip", () => {
    expect(requestedDaysOf("plan my 14 day trip")).toBeNull();
    expect(requestedDaysOf("plan the first 3 days")).toBeNull();
    expect(requestedDaysOf("plan days 5 to 2")).toBeNull();
  });
});
