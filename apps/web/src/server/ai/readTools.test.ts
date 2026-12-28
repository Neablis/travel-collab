import { describe, expect, it } from "vitest";
import { asSchema } from "ai";
import { JAPAN_TRIP_DAY_COUNT, JAPAN_TRIP_NAME } from "@tc/fixtures";
import { tripDetailFactory } from "@tc/factories";
import type { TripDetail } from "@tc/contracts";
import { newDayReadBudget, type AssistantDeps } from "@/server/assistant/deps";
import { MAX_DAYS_READ_PER_TURN } from "@/server/assistant/limits";
import { demoTripDetail } from "@/server/planning/demoTrip";
import { DEMO_TRIP_ID } from "@/lib/demoTrip";
import {
  findFreeTime,
  readDay,
  readDays,
  readTrip,
  FindFreeTimeInputSchema,
  MAX_READ_DAYS,
  ReadDayInput,
  type DayReadout,
  type FreeTimeReadout,
} from "@/server/assistant/tools/read";
import { READ_TOOLS } from "@/server/assistant/tools/read";
import { aiToolsFor } from "@/server/assistant/registry";

// The read family, built the way a turn builds it — `aiToolsFor` over the
// registry definitions, which is what `buildReadTools()` was before the grant
// replaced it. The library port is stubbed because nothing in this file calls
// `search_playbooks`; its answer is an integration claim about a WHERE clause
// (readTools.int.test.ts), and a unit test over a stubbed query would assert
// the stub.
function readToolSet() {
  return aiToolsFor(READ_TOOLS, { playbooks: { discover: async () => [] }, readBudget: newDayReadBudget(MAX_DAYS_READ_PER_TURN) });
}

// The canonical fixture (ADR-030) — the 14-day Japan trip, folded through the
// real domain by `demoTripDetail(DEMO_TRIP_ID)`. Not a hand-built TripDetail: a fixture
// that can drift from what the product actually renders is a fixture that
// stops catching anything, and this one is verified by `pnpm seed:verify`.
const japan: TripDetail = demoTripDetail(DEMO_TRIP_ID);

// A day that carries real time windows, so the free-time assertions are about
// arithmetic rather than about an empty trip.
const firstScheduledDayIndex = japan.days.findIndex((day) =>
  day.activityIds.some((id) => japan.activities[id]?.timeWindow),
);

describe("read_trip", () => {
  it("reports the trip's shape with 1-based day numbers", () => {
    const readout = readTrip(japan);
    expect(readout.name).toBe(JAPAN_TRIP_NAME);
    expect(readout.dayCount).toBe(JAPAN_TRIP_DAY_COUNT);
    expect(readout.currency).toBe(japan.currency);
    expect(readout.tripCostTotal).toBe(japan.tripCostTotal);
    expect(readout.days).toHaveLength(JAPAN_TRIP_DAY_COUNT);
    expect(readout.days[0]!.day).toBe(1);
    expect(readout.days.at(-1)!.day).toBe(JAPAN_TRIP_DAY_COUNT);
  });

  it("carries each day's stop count and cost subtotal from the projection", () => {
    const readout = readTrip(japan);
    for (const [index, day] of japan.days.entries()) {
      expect(readout.days[index]).toMatchObject({
        day: index + 1,
        date: day.date,
        stopCount: day.activityIds.length,
        costSubtotal: day.costSubtotal,
      });
    }
  });

  // The raw Conflict id embeds UUIDs the model must never copy — the same rule
  // the command envelope follows (context.ts).
  it("exposes conflicts by ref, never by raw id", () => {
    for (const conflict of readTrip(japan).conflicts) {
      expect(conflict).toHaveProperty("ref");
      expect(conflict).not.toHaveProperty("id");
    }
  });

  // The whole reason this field exists: "which days are near Kyoto?" (the
  // Nara-shaped question from the 2026-08-29 live run — Nara is not in this
  // fixture, but Kyoto is the same shape of answer) must be answerable from
  // `read_trip` ALONE, without opening a single day. Days 7-10 are the Japan
  // fixture's Kyoto stretch (fixtures/src/japan/trip.ts).
  //
  // Days 8-10 sit entirely in Kyoto. Day 7 and day 11 are its ends, and they
  // report TWO cities each — this used to assert `["Kyoto"]` and `["Osaka"]`
  // for them, which was the one-city-per-day assumption KI-59 was about, not a
  // fact about the trip: day 7 starts on the platform at Odawara Station and
  // day 11 starts at Kyoto Station. `citiesOfDay` returns a list precisely for
  // this case and until KI-59 was fixed nothing in the fixture exercised it,
  // so the multi-city ends are asserted here rather than dropped.
  it("carries each day's cities, so a place can be found without reading every day", () => {
    const readout = readTrip(japan);
    for (const day of [8, 9, 10]) {
      expect(readout.days[day - 1]!.cities, `day ${day}`).toEqual(["Kyoto"]);
    }
    // In time order: where the day starts, then where it ends.
    expect(readout.days[6]!.cities).toEqual(["Odawara", "Kyoto"]); // day 7
    expect(readout.days[10]!.cities).toEqual(["Kyoto", "Osaka"]); // day 11
    // The question still answers: five days of this trip touch Kyoto.
    expect(readout.days.filter((d) => d.cities.includes("Kyoto"))).toHaveLength(5);
  });

  it("reports no cities for a day with no located stop, never throwing", () => {
    const readout = readTrip(japan);
    for (const day of readout.days) {
      expect(Array.isArray(day.cities)).toBe(true);
    }
  });
});

describe("read_day", () => {
  it("carries the time windows the command envelope never did", () => {
    const readout = readDay(japan, firstScheduledDayIndex + 1) as DayReadout;
    expect(readout.day).toBe(firstScheduledDayIndex + 1);
    const scheduled = readout.stops.filter((stop) => stop.timeWindow !== null);
    expect(scheduled.length).toBeGreaterThan(0);
    for (const stop of scheduled) {
      expect(stop.timeWindow!.start).toMatch(/^\d{2}:\d{2}$/);
      expect(stop.timeWindow!.end).toMatch(/^\d{2}:\d{2}$/);
    }
  });

  it("carries location, notes, kind, tags and cost for every stop", () => {
    const readout = readDay(japan, firstScheduledDayIndex + 1) as DayReadout;
    for (const stop of readout.stops) {
      expect(stop).toHaveProperty("location");
      expect(stop).toHaveProperty("notes");
      expect(stop).toHaveProperty("kind");
      expect(Array.isArray(stop.tags)).toBe(true);
      expect(stop).toHaveProperty("cost");
    }
    // Money stays integer minor units all the way to the model.
    for (const stop of readout.stops) {
      if (stop.cost) expect(Number.isInteger(stop.cost.amountMinor)).toBe(true);
    }
  });

  // A trip whose first stop is pinned at its CITY's centroid and whose second
  // carries the geocoded venue every location in this repo carried before
  // `precision` existed — so the readout has to distinguish "city-level" from
  // "we do not know", and cannot do it by having only one case.
  const cityLevelTrip = (): { detail: TripDetail; cityStopIndex: number } => {
    const detail = tripDetailFactory.build({}, { transient: { dayCount: 1, activitiesPerDay: 2, located: true } });
    const [first] = detail.days[0]!.activityIds;
    const activity = detail.activities[first!]!;
    return {
      detail: {
        ...detail,
        activities: {
          ...detail.activities,
          [first!]: { ...activity, location: { ...activity.location!, precision: "city" } },
        },
      },
      cityStopIndex: 0,
    };
  };

  // Enrichment pins a stop at its city's centroid whenever the vendor cannot
  // corroborate the venue, which for small independent venues is the common
  // case (KI-2026-08-30-f). Without this field the model reads a stop with a
  // city and a country and tells the user it placed it — a claim about a pin
  // nobody made.
  it("tells the model how precisely a stop is placed, and says nothing when that is unknown", () => {
    const { detail, cityStopIndex } = cityLevelTrip();
    const readout = readDay(detail, 1) as DayReadout;
    expect(readout.stops[cityStopIndex]!.location!.precision).toBe("city");
    // ABSENT is UNKNOWN, never "venue": every location written before the field
    // existed has none (contracts/src/activity.ts).
    expect(readout.stops[1]!.location!.precision).toBeNull();
  });

  // Through the tool boundary, not just the readout: `defineTool` parses every
  // result against the declared output schema, so a field the interface carries
  // and the schema forgets is stripped on the way to the model — silently, and
  // in the one direction no type checker looks.
  it("keeps precision through the tool's own output parse", async () => {
    const { detail, cityStopIndex } = cityLevelTrip();
    const definition = READ_TOOLS.find((tool) => tool.name === "read_day")!;
    const result = (await definition.invoke({ days: 1 } as never, { trip: detail, readBudget: newDayReadBudget(MAX_DAYS_READ_PER_TURN) } as unknown as AssistantDeps)) as DayReadout;
    expect(result.stops[cityStopIndex]!.location!.precision).toBe("city");
  });

  it("never hands the model an activity UUID", () => {
    const readout = readDay(japan, 1) as DayReadout;
    const serialized = JSON.stringify(readout);
    for (const id of Object.keys(japan.activities)) {
      expect(serialized).not.toContain(id);
    }
  });

  it("says how many days there are rather than throwing on an out-of-range day", () => {
    expect(readDay(japan, JAPAN_TRIP_DAY_COUNT + 1)).toEqual({
      error: `This trip has ${JAPAN_TRIP_DAY_COUNT} days, so there is no day ${JAPAN_TRIP_DAY_COUNT + 1}.`,
    });
    expect(readDay(japan, 0)).toHaveProperty("error");
  });
});

describe("read_day, batched", () => {
  // The exact call `read_day({ days: [8, 9, 10] })` this batching exists to
  // make possible — one call, not three — for a candidate set `read_trip`'s
  // `cities` field would have surfaced.
  it("reads several days in one call, in the order asked", () => {
    const readout = readDays(japan, [8, 9, 10]);
    expect(readout.days).toHaveLength(3);
    expect((readout.days[0] as DayReadout).day).toBe(8);
    expect((readout.days[1] as DayReadout).day).toBe(9);
    expect((readout.days[2] as DayReadout).day).toBe(10);
  });

  it("collapses a day asked for more than once to a single entry", () => {
    const readout = readDays(japan, [8, 9, 8]);
    expect(readout.days.map((d) => (d as DayReadout).day)).toEqual([8, 9]);
  });

  it("reports an out-of-range day as its own error without failing the batch", () => {
    const readout = readDays(japan, [8, JAPAN_TRIP_DAY_COUNT + 1]);
    expect((readout.days[0] as DayReadout).day).toBe(8);
    expect(readout.days[1]).toHaveProperty("error");
  });

  it("keeps the single-day shape a bare DayReadout, not a batch of one", async () => {
    const tools = readToolSet();
    // Structural: the SCHEMA accepts both a bare number and a list under the
    // same `days` field, which is what "batch every day into one call rather
    // than one tool per day" needs to be expressible without a second tool
    // (ADR-022 §1) or a second field.
    expect(ReadDayInput.safeParse({ days: 8 }).success).toBe(true);
    expect(ReadDayInput.safeParse({ days: [8] }).success).toBe(true);
    // And through the TOOL, which is what the SDK validates a call with — the
    // schema the model reads is slimmed (modelFacingSchema.ts), the check is not.
    const viaTool = asSchema(tools.read_day!.inputSchema);
    expect((await viaTool.validate!({ days: 8 })).success).toBe(true);
    expect((await viaTool.validate!({ days: [8] })).success).toBe(true);
  });

  it(`bounds a batch to ${MAX_READ_DAYS} days, as a schema failure rather than a silent truncation`, () => {
    const atCap = Array.from({ length: MAX_READ_DAYS }, (_, i) => i + 1);
    const overCap = [...atCap, MAX_READ_DAYS + 1];
    expect(ReadDayInput.safeParse({ days: atCap }).success).toBe(true);
    const result = ReadDayInput.safeParse({ days: overCap });
    expect(result.success).toBe(false);
  });
});

describe("find_free_time", () => {
  const wholeTrip = { kind: "trip" } as const;

  it("searches the whole trip, 08:00-22:00, when nothing narrows it", () => {
    const readout = findFreeTime(japan, wholeTrip, {}) as FreeTimeReadout;
    expect(readout.searched).toBe("the whole trip");
    expect(readout.window).toEqual({ after: "08:00", before: "22:00" });
    expect(new Set(readout.gaps.map((gap) => gap.day)).size).toBeGreaterThan(1);
  });

  it("returns 1-based day numbers and HH:mm boundaries, not the domain's minutes", () => {
    const readout = findFreeTime(japan, wholeTrip, {}) as FreeTimeReadout;
    for (const gap of readout.gaps) {
      expect(gap.day).toBeGreaterThanOrEqual(1);
      expect(gap.day).toBeLessThanOrEqual(JAPAN_TRIP_DAY_COUNT);
      expect(gap.start).toMatch(/^\d{2}:\d{2}$/);
      expect(gap.end).toMatch(/^\d{2}:\d{2}$/);
      expect(gap.durationMinutes).toBeGreaterThan(0);
    }
  });

  // The translation this tool exists to own: the user says "after 9pm", the
  // domain speaks minutes from midnight. Getting this wrong is silent — the
  // answer is still well-formed, just about the wrong part of the day.
  it('translates "21:00" to 1260 minutes before asking the domain', () => {
    const readout = findFreeTime(japan, wholeTrip, { after: "21:00" }) as FreeTimeReadout;
    expect(readout.window.after).toBe("21:00");
    for (const gap of readout.gaps) {
      const startMinutes = Number(gap.start.slice(0, 2)) * 60 + Number(gap.start.slice(3));
      expect(startMinutes).toBeGreaterThanOrEqual(21 * 60);
    }
  });

  it("clips to a before-time and renders end-of-day as 24:00, never 00:00", () => {
    const bounded = findFreeTime(japan, wholeTrip, { after: "09:00", before: "12:00" }) as FreeTimeReadout;
    expect(bounded.window).toEqual({ after: "09:00", before: "12:00" });
    for (const gap of bounded.gaps) {
      expect(gap.end <= "12:00").toBe(true);
    }
    const openEnded = findFreeTime(japan, wholeTrip, { after: "23:00" }) as FreeTimeReadout;
    for (const gap of openEnded.gaps) expect(gap.end).toBe("24:00");
  });

  // The emitter says "24:00"; the schema must accept it back. A model that
  // reads `end: "24:00"` and passes `before: "24:00"` was getting a validation
  // failure for using the tool's own vocabulary, which costs it a step and
  // reads like the model's mistake.
  it("accepts back every boundary it emits, 24:00 included", () => {
    const emitted = new Set(
      [
        ...(findFreeTime(japan, wholeTrip, {}) as FreeTimeReadout).gaps,
        ...(findFreeTime(japan, wholeTrip, { after: "22:00" }) as FreeTimeReadout).gaps,
      ].flatMap((gap) => [gap.start, gap.end]),
    );
    expect(emitted.has("24:00")).toBe(true);
    for (const time of emitted) {
      expect(FindFreeTimeInputSchema.safeParse({ before: time }).success, `before: ${time}`).toBe(true);
      expect(FindFreeTimeInputSchema.safeParse({ after: time }).success, `after: ${time}`).toBe(true);
    }
    // And it means end-of-day, not the start of one.
    const wholeDay = findFreeTime(japan, wholeTrip, { before: "24:00" }) as FreeTimeReadout;
    expect(wholeDay.window.before).toBe("24:00");
    expect(wholeDay.gaps.length).toBeGreaterThan(0);
  });

  // A malformed time used to yield `window: { after: "NaN:NaN" }` and zero
  // gaps — a confidently well-formed wrong answer, which is the failure class
  // this milestone exists to remove.
  it("refuses a malformed time out loud instead of answering NaN", () => {
    for (const bad of ["9pm", "25:00", "09:60", "9:00", "", "0900", "24:01"]) {
      const readout = findFreeTime(japan, wholeTrip, { after: bad });
      expect(readout, `after: ${JSON.stringify(bad)}`).toHaveProperty("error");
      expect(JSON.stringify(readout)).not.toContain("NaN");
      expect(FindFreeTimeInputSchema.safeParse({ after: bad }).success, `schema: ${bad}`).toBe(false);
    }
    expect(findFreeTime(japan, wholeTrip, { before: "half past nine" })).toHaveProperty("error");
  });

  it("drops gaps shorter than minMinutes", () => {
    const readout = findFreeTime(japan, wholeTrip, { minMinutes: 120 }) as FreeTimeReadout;
    for (const gap of readout.gaps) expect(gap.durationMinutes).toBeGreaterThanOrEqual(120);
  });

  // Scope narrowing is a DEFAULT, not a lie: omitting `day` on a day-scoped
  // turn means that day, and naming another day still works.
  it("defaults to the scoped day, and still answers about a day the model names", () => {
    const scope = { kind: "day", dayIndex: 2 } as const;
    const defaulted = findFreeTime(japan, scope, {}) as FreeTimeReadout;
    expect(defaulted.searched).toBe("day 3");
    expect(new Set(defaulted.gaps.map((gap) => gap.day))).toEqual(new Set([3]));

    const named = findFreeTime(japan, scope, { day: 5 }) as FreeTimeReadout;
    expect(named.searched).toBe("day 5");
    expect(new Set(named.gaps.map((gap) => gap.day))).toEqual(new Set([5]));
  });

  // "Which day is most free?" asked from day 3's chat is about every day; the
  // scope default alone would rank day 3 against nothing (CodeRabbit, PR 326).
  it("searches every day from a day-scoped turn when asked for the whole trip", () => {
    const scope = { kind: "day", dayIndex: 2 } as const;
    const readout = findFreeTime(japan, scope, { wholeTrip: true }) as FreeTimeReadout;
    expect(readout.searched).toBe("the whole trip");
    expect(readout.days).toHaveLength(JAPAN_TRIP_DAY_COUNT);
    const named = findFreeTime(japan, scope, { wholeTrip: true, day: 5 }) as FreeTimeReadout;
    expect(named.searched).toBe("day 5");
  });

  // M32. Mitchell's live turn (2026-10-04) asked "which day has the most free
  // time?", called this tool once per day for nine days, and answered "Day 8,
  // 21 hours" because sleep counted. One call has to carry the whole answer.
  it("ranks every day most free first in one whole-trip call, and its totals are its own gaps", () => {
    const readout = findFreeTime(japan, wholeTrip, {}) as FreeTimeReadout;
    expect(readout.days.map((row) => row.day).sort((a, b) => a - b)).toEqual(
      Array.from({ length: JAPAN_TRIP_DAY_COUNT }, (_, i) => i + 1),
    );
    for (let i = 1; i < readout.days.length; i += 1) {
      expect(readout.days[i - 1]!.freeMinutes).toBeGreaterThanOrEqual(readout.days[i]!.freeMinutes);
    }
    for (const row of readout.days) {
      const own = readout.gaps.filter((gap) => gap.day === row.day);
      expect(row.freeMinutes, `day ${row.day}`).toBe(own.reduce((sum, gap) => sum + gap.durationMinutes, 0));
      expect(row.freeMinutes).toBeLessThanOrEqual(14 * 60);
      expect(row.morningMinutes + row.afternoonMinutes + row.eveningMinutes).toBe(row.freeMinutes);
    }
    // The Japan demo is not uniformly busy, so the ranking says something.
    expect(readout.days[0]!.freeMinutes).toBeGreaterThan(readout.days.at(-1)!.freeMinutes);
  });

  it("names each day's longest gap in the tool's own HH:mm", () => {
    const readout = findFreeTime(japan, wholeTrip, {}) as FreeTimeReadout;
    const top = readout.days[0]!;
    expect(top.longestGap).not.toBeNull();
    expect(top.longestGap!.start).toMatch(/^\d{2}:\d{2}$/);
    expect(readout.gaps).toContainEqual(expect.objectContaining({ day: top.day, ...top.longestGap }));
  });

  // A named bound past one edge of the waking day opens that edge to the
  // clock, so late and early questions still have answers.
  it('runs "after 23:00" to 24:00 and "before 07:00" from 00:00', () => {
    expect((findFreeTime(japan, wholeTrip, { after: "23:00" }) as FreeTimeReadout).window).toEqual({
      after: "23:00",
      before: "24:00",
    });
    expect((findFreeTime(japan, wholeTrip, { before: "07:00" }) as FreeTimeReadout).window).toEqual({
      after: "00:00",
      before: "07:00",
    });
    expect((findFreeTime(japan, wholeTrip, { after: "13:00" }) as FreeTimeReadout).window).toEqual({
      after: "13:00",
      before: "22:00",
    });
  });

  it("reports an out-of-range day instead of silently widening to the trip", () => {
    const readout = findFreeTime(japan, wholeTrip, { day: JAPAN_TRIP_DAY_COUNT + 1 });
    expect(readout).toHaveProperty("error");
  });
});

describe("the tool schemas", () => {
  const tools = readToolSet();

  // ADR-022 §3, asserted STRUCTURALLY rather than by reading the prompt: trip
  // and actor identity arrive through `toolsContext`, so "read a different
  // trip" must not be expressible in any tool's input schema. Walking the
  // schemas rather than naming the three tools is what makes a fourth tool
  // inherit the check instead of dodging it.
  //
  // Walked over the BUILT set rather than over a `READ_TOOL_INPUT_SCHEMAS`
  // manifest, which is what this used to read: the manifest needed a second
  // test to assert it covered every offered tool, and the pair could only ever
  // agree with each other. Every offered tool is now covered by construction.
  // Read off the JSON Schema the model is actually sent, so the assertion is
  // about what a model can EXPRESS rather than about the zod object behind it.
  it("declares no tripId — nor any other id — in any tool's input schema", async () => {
    for (const [name, tool] of Object.entries(tools)) {
      const schema = await asSchema(tool.inputSchema).jsonSchema;
      const keys = Object.keys(schema.properties ?? {});
      expect(keys, `${name} input keys`).not.toContain("tripId");
      // ADR-042 Decision 2's second half, spelled out rather than left to the
      // `/id$/i` sweep below: `search_playbooks` reads a corpus that belongs to
      // OTHER PEOPLE, so "search on behalf of someone else" must be as
      // inexpressible as "read another trip". The visibility set is decided by
      // the `readerId` that arrives through `contextSchema` and by nothing a
      // model can type.
      expect(keys, `${name} input keys`).not.toContain("ownerId");
      expect(keys.filter((key) => /id$/i.test(key)), `${name} id-shaped keys`).toEqual([]);
    }
  });

  it("gives every tool a context schema, so identity can only come from context", () => {
    for (const [name, tool] of Object.entries(tools)) {
      expect((tool as { contextSchema?: unknown }).contextSchema, `${name} contextSchema`).toBeDefined();
    }
  });
});
