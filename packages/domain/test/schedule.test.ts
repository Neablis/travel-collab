import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { witness } from "./support/witness";
import { GEO_INFEASIBLE_KM, haversineKm, PACE_SHAPE, scheduleDay, transferMinutes, type SchedulePlace } from "../src";

const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

// Within a few degrees, so most pairs are inside the tight-transfer range and
// some are past GEO_INFEASIBLE_KM.
const arbPlace: fc.Arbitrary<SchedulePlace> = fc.record({
  kind: fc.constantFrom("visit" as const, "meal" as const),
  minutes: fc.integer({ min: 15, max: 240 }),
  at: fc.option(fc.record({ lat: fc.double({ min: 34, max: 36, noNaN: true }), lng: fc.double({ min: 134, max: 136, noNaN: true }) }), { nil: null }),
});
const arbPace = fc.constantFrom("slow" as const, "balanced" as const, "packed" as const, null);

describe("scheduleDay", () => {
  // The failure this guards: a schedule that leaves less than a hop needs, which
  // the tight-transfer rule would then flag on the assistant's own plan.
  it("leaves every kept hop the minutes the tight-transfer rule needs, and ends by the day's end", () => {
    const w = witness("scheduleDay hops");
    fc.assert(
      fc.property(fc.array(arbPlace, { minLength: 1, maxLength: 10 }), arbPace, (places, pace) => {
        const windows = scheduleDay(places, pace);
        const kept = places.flatMap((place, i) => (windows[i] ? [{ place, window: windows[i]! }] : []));
        for (const { window } of kept) {
          expect(minutesOf(window.end)).toBeLessThanOrEqual(PACE_SHAPE[pace ?? "balanced"].end);
        }
        for (let i = 0; i + 1 < kept.length; i++) {
          const a = kept[i]!;
          const b = kept[i + 1]!;
          const gap = minutesOf(b.window.start) - minutesOf(a.window.end);
          expect(gap).toBeGreaterThanOrEqual(0);
          if (a.place.at === null || b.place.at === null) continue;
          const km = haversineKm(a.place.at, b.place.at);
          if (km > GEO_INFEASIBLE_KM) continue;
          w.tick();
          expect(gap).toBeGreaterThanOrEqual(transferMinutes(km, null));
        }
      }),
    );
    w.atLeast(40); // observed 87 under the pinned seed
  });

  it("puts a meal in a meal slot, the first at lunch and a later one at dinner", () => {
    const meal: SchedulePlace = { kind: "meal", minutes: 60, at: null };
    const [lunch, dinner] = scheduleDay([meal, meal], "balanced");
    expect(lunch).toEqual({ start: "12:00", end: "13:00" });
    expect(dinner).toEqual({ start: "18:30", end: "19:30" });
  });

  it("starts a slow day later than a packed one", () => {
    const visit: SchedulePlace = { kind: "visit", minutes: 60, at: null };
    expect(scheduleDay([visit], "slow")[0]!.start > scheduleDay([visit], "packed")[0]!.start).toBe(true);
  });

  // The failure this guards: stops timed from the pace start on top of a ticket
  // or a check-in already on the day, which the overlap rule then flags.
  it("keeps clear of a window the day already holds, with the pace's buffer", () => {
    const visit: SchedulePlace = { kind: "visit", minutes: 60, at: null };
    const busy = [{ start: "09:00", end: "11:00" }];
    const [first, second] = scheduleDay([visit, visit], "balanced", busy);
    expect(minutesOf(first!.start)).toBeGreaterThanOrEqual(11 * 60 + PACE_SHAPE.balanced.buffer);
    expect(minutesOf(second!.start)).toBeGreaterThanOrEqual(minutesOf(first!.end) + PACE_SHAPE.balanced.buffer);
  });

  it("fits a stop before a window when it ends a buffer ahead of it, and not when it would not", () => {
    const visit: SchedulePlace = { kind: "visit", minutes: 60, at: null };
    // 09:00-10:00 then a 10:15 start: the buffer is 15, so the stop fits before.
    expect(scheduleDay([visit], "balanced", [{ start: "10:15", end: "11:00" }])[0]).toEqual({ start: "09:00", end: "10:00" });
    // One minute later is not a full buffer, so it goes after.
    expect(scheduleDay([visit], "balanced", [{ start: "10:14", end: "11:00" }])[0]!.start).toBe("11:15");
  });

  // The failure this guards: a dinner dropped for running past the day's end
  // still marked the slot taken, so a shorter one that would fit was dropped too.
  it("leaves the meal slot free when a meal is dropped for running past the day's end", () => {
    const long: SchedulePlace = { kind: "visit", minutes: 570, at: null };
    const windows = scheduleDay(
      [long, { kind: "meal", minutes: 120, at: null }, { kind: "meal", minutes: 30, at: null }],
      "slow",
    );
    expect(windows[1]).toBeNull();
    expect(windows[2]).toEqual({ start: "20:00", end: "20:30" });
  });

  // The failure this guards: a stop after a busy window got only the pace
  // buffer, so a retry's second stop an hour away from the first one's was put 15
  // minutes after it and the tight-transfer rule flagged the assistant's own plan.
  it("leaves the travel a busy window's place needs before the next stop", () => {
    const kinkakuji = { lat: 35.0394, lng: 135.7292 };
    const nishiki = { lat: 34.6873, lng: 135.5262 }; // Osaka Castle, rail away
    const [window] = scheduleDay([{ kind: "visit", minutes: 60, at: nishiki }], "balanced", [{ start: "09:00", end: "10:00", at: kinkakuji }]);
    const needed = transferMinutes(haversineKm(kinkakuji, nishiki), null);
    expect(needed).toBeGreaterThan(PACE_SHAPE.balanced.buffer);
    expect(minutesOf(window!.start) - 10 * 60).toBeGreaterThanOrEqual(needed);
  });

  // The failure this guards: the meal slot was picked before the busy shift, so
  // a lunch a ticket pushed past 14:00 was dropped while dinner sat free.
  it("takes dinner for a lunch a busy window pushes past its slot", () => {
    const [lunch] = scheduleDay([{ kind: "meal", minutes: 60, at: null }], "balanced", [{ start: "12:00", end: "15:00" }]);
    expect(lunch).toEqual({ start: "18:30", end: "19:30" });
  });

  it("times a day with no stated pace as balanced", () => {
    const visit: SchedulePlace = { kind: "visit", minutes: 60, at: null };
    expect(scheduleDay([visit], null)).toEqual(scheduleDay([visit], "balanced"));
    expect(scheduleDay([visit], null)[0]!.start).toBe("09:00");
  });
});
