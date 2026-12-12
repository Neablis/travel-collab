import { describe, expect, it } from "vitest";
import { continueDaysOf, continueMessage, formatDays } from "./planDays";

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
});
