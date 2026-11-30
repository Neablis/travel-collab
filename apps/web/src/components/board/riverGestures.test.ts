import { describe, expect, it } from "vitest";
import { TimeWindow } from "@tc/contracts";
import {
  doubleClickWindow,
  dropWindow,
  edgeScrollDelta,
  fromTimeWindow,
  parseTimeWindow,
  placeWindow,
  resizeEnd,
  resizeStart,
  sketchCreates,
  sketchWindow,
  stopMinutes,
  toTimeWindow,
} from "./riverGestures";
import type { RiverAxis } from "./riverLayout";

// 8:00–22:00 at 44px an hour: 11px is a quarter hour, 44px an hour.
const axis: RiverAxis = { t0: 8 * 60, t1: 22 * 60, heightPx: 14 * 44 };
const at = (hours: number) => (hours - 8) * 44;
const hm = (h: number, m = 0) => h * 60 + m;

describe("double-click on empty time", () => {
  it("starts an hour-long stop at the quarter hour nearest the pointer", () => {
    // 9:20 rounds to 9:15; 9:25 rounds to 9:30.
    expect(doubleClickWindow(axis, at(9 + 20 / 60))).toEqual({ start: hm(9, 15), end: hm(10, 15) });
    expect(doubleClickWindow(axis, at(9 + 25 / 60))).toEqual({ start: hm(9, 30), end: hm(10, 30) });
  });

  it("keeps the whole hour on the axis at the bottom", () => {
    expect(doubleClickWindow(axis, at(21 + 50 / 60))).toEqual({ start: hm(21), end: hm(22) });
  });
});

describe("drag across empty time", () => {
  it("runs from the press to the pointer, both snapped", () => {
    expect(sketchWindow(axis, at(9), at(10.5))).toEqual({ start: hm(9), end: hm(10, 30) });
  });

  it("sketches upward as well as down", () => {
    expect(sketchWindow(axis, at(11), at(9.5))).toEqual({ start: hm(9, 30), end: hm(11) });
  });

  it("is never shorter than a quarter hour, whichever way it went", () => {
    expect(sketchWindow(axis, at(9), at(9))).toEqual({ start: hm(9), end: hm(9, 15) });
    expect(sketchWindow(axis, at(9), at(9 + 5 / 60))).toEqual({ start: hm(9), end: hm(9, 15) });
  });

  it("stops at midnight going down and at the axis going up", () => {
    expect(sketchWindow(axis, at(21), at(30)).end).toBe(24 * 60);
    expect(sketchWindow(axis, at(9), at(2)).start).toBe(axis.t0);
  });

  it("opens the add sheet from 30 minutes, and not below", () => {
    expect(sketchCreates({ start: hm(9), end: hm(9, 30) })).toBe(true);
    expect(sketchCreates({ start: hm(9), end: hm(9, 15) })).toBe(false);
  });
});

describe("drag a block's bottom edge", () => {
  it("ends the stop at the quarter hour under the pointer", () => {
    expect(resizeEnd(axis, hm(9), at(17.5))).toBe(hm(17, 30));
  });

  it("leaves at least a quarter hour after an unsnapped start", () => {
    expect(resizeEnd(axis, hm(10, 10), at(9))).toBe(hm(10, 25));
  });

  it("never ends past midnight", () => {
    expect(resizeEnd(axis, hm(21), at(40))).toBe(24 * 60);
  });
});

describe("drop a stop on the river", () => {
  it("lands the block's top where it was held from, on a quarter hour, keeping its length", () => {
    // Held 22px (half an hour) down a 90-minute block, released at 14:40:
    // its top is at 14:10, which rounds to 14:15.
    expect(dropWindow(axis, at(14 + 40 / 60), 22, 90)).toEqual({ start: hm(14, 15), end: hm(15, 45) });
  });

  it("fits the whole stop in the day", () => {
    // Two hours can start no later than 22:00.
    expect(dropWindow(axis, at(23.5), 0, 120)).toEqual({ start: hm(22), end: 24 * 60 });
    // Nor above the axis, however far up the block was held.
    expect(dropWindow(axis, at(8.25), 44, 60)).toEqual({ start: hm(8), end: hm(9) });
  });

  it("gives an untimed stop the add sheet's hour, and a timed one its own length", () => {
    expect(stopMinutes(null)).toBe(60);
    expect(stopMinutes({ start: "09:00", end: "11:30" })).toBe(150);
  });

  // Mitchell, 2026-09-26: every drag source lands by the same rule. A stop off
  // the Unscheduled rack is looked up in the trip's activities like any other
  // and is a card, so it carries no grab offset.
  describe("from the Unscheduled rack", () => {
    const parked = (timeWindow: { start: string; end: string } | null) => ({ r: { timeWindow } });

    it("keeps a parked stop's own length at the time it was dropped", () => {
      expect(placeWindow(axis, at(14), { activityId: "r" }, parked({ start: "09:00", end: "11:30" }))).toEqual({
        start: hm(14),
        end: hm(16, 30),
      });
    });

    it("gives a parked stop with no time an hour", () => {
      expect(placeWindow(axis, at(14), { activityId: "r" }, parked(null))).toEqual({ start: hm(14), end: hm(15) });
    });

    it("pulls a parked stop dropped at the end of the day back so all of it fits", () => {
      // Three hours dropped at 22:30 can start no later than 21:00.
      expect(placeWindow(axis, at(22.5), { activityId: "r" }, parked({ start: "09:00", end: "12:00" }))).toEqual({
        start: hm(21),
        end: 24 * 60,
      });
    });

    it("holds a river block from where it was picked up, and the rack's card from its top", () => {
      const both = { r: { timeWindow: { start: "09:00", end: "10:00" } } };
      expect(placeWindow(axis, at(14), { activityId: "r", grabOffsetPx: 22 }, both).start).toBe(hm(13, 30));
      expect(placeWindow(axis, at(14), { activityId: "r" }, both).start).toBe(hm(14));
    });
  });

  it("keeps a stop that runs to midnight its whole length when it moves", () => {
    // Stored 22:00–23:59, which is how 22:00 to midnight is saved: two hours.
    const toMidnight = { start: "22:00", end: "23:59" };
    expect(stopMinutes(toMidnight)).toBe(120);
    expect(fromTimeWindow(toMidnight)).toEqual({ start: hm(22), end: 24 * 60 });
  });
});

describe("a held touch near the edge of the screen", () => {
  // A phone's river shows between a 300px header and a rack and tab bar that
  // start at 700px, so the bands are 56px inside those edges.
  const scroll = (y: number) => edgeScrollDelta(y, 300, 700);

  it("scrolls near the edges of the part of the screen the river shows in, faster the deeper, and not in between", () => {
    expect(scroll(500)).toBe(0);
    expect(scroll(360)).toBe(0);
    expect(scroll(640)).toBe(0);
    expect(scroll(340)).toBeLessThan(0);
    expect(scroll(660)).toBeGreaterThan(0);
    expect(scroll(310)).toBeLessThan(scroll(340));
    expect(scroll(690)).toBeGreaterThan(scroll(660));
  });

  it("scrolls at full speed with the finger over the header or the rack", () => {
    expect(scroll(100)).toBe(scroll(300));
    expect(scroll(100)).toBeLessThan(0);
    expect(scroll(800)).toBe(scroll(700));
    expect(scroll(800)).toBeGreaterThan(0);
  });
});

describe("the stored form", () => {
  it("reads midnight as 23:59, the last minute a window can hold", () => {
    expect(toTimeWindow({ start: hm(23), end: 24 * 60 })).toEqual({ start: "23:00", end: "23:59" });
  });
});

describe("re-checking a drag payload's window", () => {
  // The check is `TimeWindow`'s shape without the zod import: the river's
  // drag data carries the window, and the schema is the only thing that says
  // what counts. These hold the two equal, so the hand check cannot drift
  // from the contract it stands in for.
  const cases: [unknown, boolean][] = [
    [{ start: "09:00", end: "10:00" }, true],
    [{ start: "23:00", end: "23:59" }, true],
    [{ start: "00:00", end: "00:15" }, true],
    [null, false],
    [undefined, false],
    ["09:00", false],
    [42, false],
    [{}, false],
    [{ start: "09:00" }, false],
    [{ end: "10:00" }, false],
    [{ start: "9:00", end: "10:00" }, false],
    [{ start: "09:00", end: "10:0" }, false],
    [{ start: "24:00", end: "25:00" }, false],
    [{ start: "09:60", end: "10:00" }, false],
    [{ start: "10:00", end: "09:00" }, false],
    [{ start: "09:00", end: "09:00" }, false],
    [{ start: 900, end: "10:00" }, false],
    [{ start: "09:00", end: "10:00", extra: true }, true],
  ];
  it.each(cases)("agrees with TimeWindow.safeParse on %s", (value, valid) => {
    const parsed = TimeWindow.safeParse(value);
    expect(parsed.success).toBe(valid);
    expect(parseTimeWindow(value)).toEqual(valid ? (parsed.success ? parsed.data : null) : null);
  });
});

// M41 D7: the mirror of the bottom edge.
describe("drag a block's top edge", () => {
  it("starts the stop at the quarter hour under the pointer", () => {
    expect(resizeStart(axis, hm(18), at(16.5))).toBe(hm(16, 30));
    // 16:24 is nearer 16:30 than 16:15.
    expect(resizeStart(axis, hm(18), at(16.4))).toBe(hm(16, 30));
  });

  it("leaves at least a quarter hour before an unsnapped end", () => {
    expect(resizeStart(axis, hm(10, 50), at(12))).toBe(hm(10, 35));
  });

  it("never starts before the river's first hour", () => {
    expect(resizeStart(axis, hm(18), at(-5))).toBe(axis.t0);
  });
});
