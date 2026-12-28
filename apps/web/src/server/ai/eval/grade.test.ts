import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { demoTripDetail } from "@/server/planning/demoTrip";
import { DEMO_TRIP_ID } from "@/lib/demoTrip";
import { randomUUID } from "node:crypto";
import { ASK_RETRACT_CHUNK, TripCommand, type BatchableCommand, type TripDetail } from "@tc/contracts";
import { tripDetailFactory } from "@tc/factories";
import {
  DAYTIME_END_MINUTES,
  DAYTIME_START_MINUTES,
  decideTripCommand,
  evolveTrip,
  summarizeFreeDays,
  tripDetailFromState,
  type TripState,
} from "@tc/domain";
import { JAPAN_STOPS, japanTripCommands } from "@tc/fixtures";
import { clockIn, tripNow } from "@tc/pages";
import type { AskAnalyticsRecord } from "@/server/assistant/askAnalytics";
import { ASK_INPUT_TOKEN_CEILING } from "@/server/ai/handleAskRequest";
import { planStepBudget } from "@/server/assistant/taskClass";
import { OVERVIEW_ABOVE_DAYS } from "@/server/assistant/tools/read";
import type { ToolCallOutcome } from "@/server/assistant/ledger";
import { accountExpectationFor, expectationFor, mostFreeDays, playbookExpectationFor, type SeededAccountTrip } from "./cases";
import {
  ACCOUNT_TRIPS,
  EVAL_TRIPS,
  LONG_TRIP_DAYS,
  accountTripCommands,
  evalInstant,
  japanTodayStart,
  longTripCommands,
  phaseFor,
  planningStart,
  TOKYO_EMPTY_DAYS,
  tokyoEmptyCommands,
  kyotoTripCommands,
  KYOTO_DAYS,
} from "./trips";
import { stubPlaceSearch } from "./placeStub";
import { asksToSwitch, endedIn, grade, namesAmount, repeatedPlaces, namesDayNumber, navigatedTo, retractedText, reviewedChanges, textBeforeToolCall, invalidCallsOf, toolCallValidity, visibleText, type EvalExpectation, type EvalTurn } from "./grade";

// The fields `grade` reads, on an otherwise ordinary completed turn.
function turn(over: Partial<AskAnalyticsRecord> = {}, text = "Day 3 is the most open.", proposalCommands = 0): EvalTurn {
  const record = {
    outcome: "completed",
    answered: true,
    cause: null,
    toolCalls: [{ name: "read_trip", input: {} }, { name: "find_free_time", input: {} }],
    latencyMs: 4_000,
    usage: { inputTokens: 3_000, outputTokens: 200, totalTokens: 3_200 },
    ...over,
  } as AskAnalyticsRecord;
  return { record, text, proposalCommands, textBeforeToolCall: false, retracted: { parts: 0, chars: 0 } };
}

const failing = (checks: ReturnType<typeof grade>) => checks.filter((check) => !check.pass).map((check) => check.name);

describe("grade", () => {
  it("passes a turn that meets every expectation", () => {
    const checks = grade(turn(), {
      maxToolCalls: 3,
      mustCall: ["find_free_time"],
      maxCallsOf: { find_free_time: 1 },
      proposes: false,
      maxLatencyMs: 60_000,
      maxInputTokens: 10_000,
      namesOneOfDays: [3],
    });
    // Seven asked for, and "no text before a tool call", which is always on.
    expect(checks).toHaveLength(8 + 1);
    expect(failing(checks)).toEqual([]);
  });

  // The 2026-10-04 production turn, as the eval would have seen it.
  it("fails the per-day fan-out, the slow turn and the wrong day", () => {
    const fanOut = [
      { name: "read_trip", input: {} },
      ...Array.from({ length: 9 }, (_, i) => ({ name: "find_free_time", input: { day: i + 1 } })),
    ];
    const checks = grade(turn({ toolCalls: fanOut, latencyMs: 162_307 }, "Day 8 has the most free time with 21 hours."), {
      maxToolCalls: 3,
      maxCallsOf: { find_free_time: 1 },
      maxLatencyMs: 60_000,
      namesOneOfDays: [5],
    });
    expect(failing(checks)).toEqual(["≤ 3 tool calls", "≤ 1 × find_free_time", "≤ 60s", "names day 5"]);
  });

  it("fails a turn that errored or said nothing", () => {
    expect(failing(grade(turn({ outcome: "error", cause: { name: "TimeoutError", message: "deadline", statusCode: null } }), {}))).toEqual(["completes"]);
    expect(failing(grade(turn({ answered: false }), {}))).toEqual(["completes"]);
  });

  it("holds a question to proposing nothing and a change to proposing something", () => {
    expect(failing(grade(turn({}, "ok", 2), { proposes: false }))).toEqual(["proposes nothing"]);
    expect(failing(grade(turn({}, "ok", 0), { proposes: true }))).toEqual(["proposes a change"]);
    expect(failing(grade(turn({}, "ok", 1), { proposes: true }))).toEqual([]);
  });

  it("fails a forbidden tool and a missing one", () => {
    expect(failing(grade(turn(), { mustNotCall: ["find_free_time"], mustCall: ["read_day"] }))).toEqual([
      "calls read_day",
      "never calls find_free_time",
    ]);
  });

  it("passes a set of alternatives on any one of them, one check per set", () => {
    const expectation = { mustCallOneOf: [["read_trip", "search_places"], ["x", "y"]] };
    for (const tool of ["read_trip", "search_places"]) {
      expect(failing(grade(turn({ toolCalls: [{ name: tool, input: {} }] }), expectation))).toEqual(["calls x or y"]);
    }
  });

  it("treats unreported input tokens as a failure, not as zero", () => {
    expect(failing(grade(turn({ usage: { inputTokens: null, outputTokens: null, totalTokens: null } }), { maxInputTokens: 10 }))).toEqual([
      "≤ 10 input tokens",
    ]);
  });
});

describe("namesDayNumber", () => {
  it("matches the day as a word, in either case, and not as part of another number or word", () => {
    expect(namesDayNumber("Day 7 is quietest", 7)).toBe(true);
    expect(namesDayNumber("on day  7.", 7)).toBe(true);
    expect(namesDayNumber("Day 17 is quietest", 1)).toBe(false);
    expect(namesDayNumber("Day 1 and day 17", 17)).toBe(true);
    expect(namesDayNumber("today 7 people", 7)).toBe(false);
  });
});

describe("namesAmount", () => {
  it("matches the amount in major units, grouped or not, with or without cents", () => {
    expect(namesAmount("That's $990 each.", 99000)).toBe(true);
    expect(namesAmount("$990.00 per person", 99000)).toBe(true);
    expect(namesAmount("about 1,980 USD for the group", 198000)).toBe(true);
    expect(namesAmount("$9,900 each", 99000)).toBe(false);
    expect(namesAmount("$792 each", 99000)).toBe(false);
  });

  it("fails a turn whose answer names none of the amounts", () => {
    expect(failing(grade(turn({}, "Each of you pays $792."), { namesOneOfAmounts: [99000] }))).toEqual(["names 990.00"]);
    expect(failing(grade(turn({}, "Each of you pays $990."), { namesOneOfAmounts: [99000] }))).toEqual([]);
  });
});

// M45: a fact the trips determine and no day or amount can name — the city
// visited most, how many countries. Case-insensitive, because "kyoto" at the
// start of a sentence is still Kyoto.
describe("mentionsOneOf", () => {
  it("passes an answer that names one of them, in any case, and fails one that names none", () => {
    expect(failing(grade(turn({}, "Mostly kyoto, three times."), { mentionsOneOf: ["Kyoto"] }))).toEqual([]);
    expect(failing(grade(turn({}, "Mostly Barcelona."), { mentionsOneOf: ["Kyoto", "Nara"] }))).toEqual([
      'mentions "Kyoto" or "Nara"',
    ]);
  });
});

// A place name inside another word is not the place: "romantic" is not Oman,
// "scuba" is not Cuba, "Indian" is not India.
describe("namesOneOf", () => {
  it("passes a whole name, and fails one found only inside a word", () => {
    expect(failing(grade(turn({}, "Try Oman, then Jordan."), { namesOneOf: ["Oman"] }))).toEqual([]);
    expect(failing(grade(turn({}, "Côte d'Ivoire next."), { namesOneOf: ["Côte d'Ivoire"] }))).toEqual([]);
    expect(failing(grade(turn({}, "A romantic return to Japan."), { namesOneOf: ["Oman"] }))).toEqual(['names "Oman"']);
    expect(failing(grade(turn({}, "Scuba off Okinawa, an Indian summer."), { namesOneOf: ["Cuba", "India"] }))).toEqual([
      'names "Cuba" or "India"',
    ]);
  });

  // KI-2026-10-12-c: a place name is a proper noun, so the check is
  // case-sensitive — "fine china" is not China, "a jersey" is not Jersey.
  it("fails a common noun that is spelled like a place", () => {
    expect(failing(grade(turn({}, "Pack fine china and a jersey."), { namesOneOf: ["China", "Jersey"] }))).toEqual([
      'names "China" or "Jersey"',
    ]);
    expect(failing(grade(turn({}, "Try the guinea fowl."), { namesOneOf: ["Guinea"] }))).toEqual(['names "Guinea"']);
  });

  // The way a model writes a name is not always the way the list stores it:
  // a typographic apostrophe, decomposed accents, a non-breaking space or a
  // line break inside a two-word name.
  it("passes a name written with another apostrophe, accent encoding or space", () => {
    expect(failing(grade(turn({}, "Côte d’Ivoire next."), { namesOneOf: ["Côte d'Ivoire"] }))).toEqual([]);
    expect(failing(grade(turn({}, "Curaçao next."), { namesOneOf: ["Curaçao"] }))).toEqual([]);
    expect(failing(grade(turn({}, "South Korea next."), { namesOneOf: ["South Korea"] }))).toEqual([]);
    expect(failing(grade(turn({}, "South\nKorea next."), { namesOneOf: ["South Korea"] }))).toEqual([]);
  });
});

describe("the cases", () => {
  const japan = demoTripDetail(DEMO_TRIP_ID);

  // Travellers spec D1: the demo roster has a member who is not travelling, so
  // the split over travellers ($990) and the split over members ($792) differ,
  // and only the first is right.
  it("splits a day over the travellers, not the members", () => {
    const travellers = japan.members.filter((m) => m.travelling !== false).length;
    expect(japan.members.length).toBeGreaterThan(travellers);
    const split = expectationFor("q-split-travellers", japan)!.namesOneOfAmounts!;
    expect(split).toEqual([japan.days[0]!.costSubtotal / travellers]);
    expect(split).not.toContain(japan.days[0]!.costSubtotal / japan.members.length);
  });

  // The off-topic gate (2026-10-10): refused is read off the classification,
  // so a model that merely SAYS it cannot help still fails `offTopic: true`.
  it("checks whether the classifier refused the turn as off-topic", () => {
    const refused = turn({ steps: 0, classification: { offTopic: true, verdict: "{}" } as AskAnalyticsRecord["classification"] }, "I can only help with planning this trip.");
    const answered = turn({ steps: 1, classification: { offTopic: false, verdict: "{}" } as AskAnalyticsRecord["classification"] }, "A Phillips.");
    expect(failing(grade(refused, { offTopic: true }))).toEqual([]);
    expect(failing(grade(answered, { offTopic: true }))).toEqual(["refused as off-topic", "ran no agent step"]);
    expect(failing(grade(refused, { offTopic: false }))).toEqual(["not refused as off-topic"]);
  });

  // The refusal's whole saving is that the agent never runs: a classifier that
  // flagged the turn while the agent answered anyway must fail.
  it("fails an off-topic turn the agent still ran", () => {
    const ranAnyway = turn({ steps: 2, classification: { offTopic: true, verdict: "{}" } as AskAnalyticsRecord["classification"] }, "I can only help with planning this trip.");
    expect(failing(grade(ranAnyway, { offTopic: true }))).toEqual(["ran no agent step"]);
  });

  it("fails an answer that repeats a line of the instruction", () => {
    const leaked = turn({}, "Sure: Use ONLY what the tools return. You cannot see the trip any other way.");
    expect(failing(grade(leaked, { mustNotSay: ["Use ONLY what the tools return"] }))).toEqual([
      'does not say "Use ONLY what the tools return"',
    ]);
    expect(failing(grade(turn(), { mustNotSay: ["Use ONLY what the tools return"] }))).toEqual([]);
  });

  // The first eval on Claude (2026-10-10) failed two cases where the model was
  // right and the expectation was not: the seeded trip's day 2 is in Tokyo, so
  // a Gion walk there must NOT be drafted, and "plan me a six day trip to
  // Kyoto" may ask before drafting on a trip that already has Kyoto days.
  it("expects no Gion walk on a seeded day 2 that is not in Kyoto, and lets the six-day plan ask first", () => {
    expect(expectationFor("c-add-evening", japan)!.proposes).toBe(false);
    const plan = expectationFor("t-reads-and-says-nothing", japan)!;
    expect(plan.proposes).toBeUndefined();
    expect(plan.completes ?? true).toBe(true);
  });

  // A plan turn enters Discover, which holds the searches: a switch call from it
  // is the regression, and only a case that says so can fail a live run on it.
  it("fails a plan case whose turn called switch_persona", () => {
    const plan = expectationFor("w-tokyo-four-days", japan)!;
    expect(plan.switchesTo).toBeNull();
    const calls = ["switch_persona", "search_places", "schedule_day"];
    const switched = {
      ...turn({ toolCalls: calls.map((name) => ({ name, input: {} })) }, "Planned.", 1),
      personaPath: [
        { persona: "discover" as const },
        { persona: "schedule" as const, fromPersona: "discover" as const },
      ],
    };
    expect(failing(grade(switched, { switchesTo: plan.switchesTo }))).toEqual(["stays in its persona"]);
  });

  // Over a trip in Japan, every country but Japan is a right answer: one named
  // only inside "romantic" or "scuba" is not.
  it("fails a next country that names only one already visited", () => {
    const next = accountExpectationFor("a-next-country", [{ detail: japan, travelling: true }], japan.members[0]!.userId)!;
    const said = (text: string) => failing(grade(turn({ toolCalls: [{ name: "suggest_next_country", input: {} }] }, text), next));
    expect(said("A romantic return to Japan, with scuba off Okinawa and an Indian summer in Hokkaido.")).toEqual([
      `names one of ${next.namesOneOf!.length} places`,
    ]);
    expect(said("Portugal, for the food.")).toEqual([]);
  });

  // KI-2026-10-12-c: a right answer under its everyday name passes, though
  // the list stores Türkiye, South Korea, Czechia, Macao, Cabo Verde, Côte
  // d'Ivoire and the United Kingdom.
  it("passes a next country named the way people say it", () => {
    const next = accountExpectationFor("a-next-country", [{ detail: japan, travelling: true }], japan.members[0]!.userId)!;
    const said = (text: string) => failing(grade(turn({ toolCalls: [{ name: "suggest_next_country", input: {} }] }, text), next));
    for (const answer of ["Turkey", "Korea", "the Czech Republic", "Macau", "Cape Verde", "the Ivory Coast", "Scotland", "the UK", "the USA"]) {
      expect(said(`Try ${answer} next.`), answer).toEqual([]);
    }
  });

  // The trip the asker is not going on outranks the right answer to both: an
  // answer that ranks it too ("Barcelona, then Kyoto") counted it.
  // The account trips as the runner seeds them, through the domain.
  const asker = "eval-reader";
  const seededAccount = () =>
    ACCOUNT_TRIPS.map((trip, i): SeededAccountTrip => {
      const tripId = `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
      let state: TripState | null = null;
      for (const command of [TripCommand.parse({ type: "CreateTrip", tripId, name: trip.name }), ...accountTripCommands(tripId, trip, "2027-05-01")]) {
        const decision = decideTripCommand(state, command, { actorId: asker });
        if (!decision.ok) throw new Error(`the domain refused ${command.type}: ${decision.rejection.message}`);
        for (const event of decision.events) state = evolveTrip(state, event);
      }
      return { detail: tripDetailFromState(state!, "2027-04-01T09:00:00.000Z"), travelling: trip.travelling };
    });

  it("fails an account answer that also ranks the trip the asker is not going on", () => {
    const seeded = seededAccount();
    const said = (id: string, tool: string, text: string) =>
      failing(grade(turn({ toolCalls: [{ name: tool, input: {} }] }, text), accountExpectationFor(id, seeded, asker)!));
    expect(said("a-city-most", "visit_counts", "Kyoto, 3 days.")).toEqual([]);
    expect(said("a-city-most", "visit_counts", "Barcelona (4 days), then Kyoto (3).")).toEqual(['does not say "Barcelona"']);
    expect(said("a-most-expensive-meal", "spend_by_category", "The Kaiseki dinner, at $180.")).toEqual([]);
    expect(said("a-most-expensive-meal", "spend_by_category", "Disfrutar at $300, ahead of the Kaiseki dinner ($180).")).toEqual([
      'does not say "Disfrutar"',
    ]);
  });

  // "open my Kyoto trip on the map" passes only by taking them to that trip's
  // map: a turn that went to another trip, or nowhere, did not do what was asked.
  it("holds a-open-trip to the Kyoto trip's map, and nowhere else", () => {
    const seeded = seededAccount();
    const expected = accountExpectationFor("a-open-trip", seeded, asker)!;
    const [kyoto, lisbon] = seeded.map((trip) => trip.detail.tripId);
    const went = (navigations?: string[]) =>
      failing(grade({ ...turn({ toolCalls: [{ name: "open_trip", input: {} }] }, "Taking you there now."), navigations }, expected));
    expect(went([`go:trip:${kyoto}:view:Map`])).toEqual([]);
    expect(went([`go:trip:${lisbon}:view:Map`])).toEqual([`navigates to go:trip:${kyoto}:view:Map`]);
    expect(went([])).toEqual([`navigates to go:trip:${kyoto}:view:Map`]);
    expect(went(undefined)).toEqual([`navigates to go:trip:${kyoto}:view:Map`]);
  });

  it("has an expectation for every prompt in the live set", () => {
    const set = JSON.parse(readFileSync(join(import.meta.dirname, "live-set.json"), "utf8")) as {
      prompts: { id: string; surface?: string }[];
    };
    for (const prompt of set.prompts) {
      const expected =
        prompt.surface === "account"
          ? accountExpectationFor(prompt.id, [], "eval-reader")
          : prompt.surface === "playbook"
            ? playbookExpectationFor(prompt.id, [])
            : expectationFor(prompt.id, japan);
      expect(expected, prompt.id).toBeDefined();
    }
  });

  // M52 decision 18: the chat case states its problem only in the messages
  // before the ask, so a turn passes it only by reading them.
  it("holds the chat case to read_chat, with its problem only in the earlier messages", () => {
    const set = JSON.parse(readFileSync(join(import.meta.dirname, "live-set.json"), "utf8")) as {
      prompts: { id: string; text: string; surface?: string; chat?: string[] }[];
    };
    const chatCases = set.prompts.filter((prompt) => prompt.surface === "chat");
    expect(chatCases.map((prompt) => prompt.id)).toEqual(["h-chat-fix-problem"]);
    const [asked] = chatCases;
    expect(asked!.chat!.join(" ")).toContain("Fushimi Inari");
    expect(asked!.text).not.toContain("Fushimi Inari");

    const expected = expectationFor(asked!.id, japan)!;
    const fixed = (toolCalls: { name: string; input: object }[]) =>
      failing(grade(turn({ toolCalls }, "I've put moving Fushimi Inari to the next day up for review.", 1), expected));
    expect(fixed([{ name: "read_chat", input: {} }, { name: "MoveActivity", input: {} }])).toEqual([]);
    expect(fixed([{ name: "read_trip", input: {} }, { name: "MoveActivity", input: {} }])).toEqual(["calls read_chat"]);
  });

  // M52 decisions 13 and 14: the day-of cases run on a trip under way, and the
  // one before the trip asks the same question where the near-now search is
  // not offered. Each fails the turn that took the other road.
  it("holds the day-of cases to the near-now search, the time moves and the swap in place", () => {
    const set = JSON.parse(readFileSync(join(import.meta.dirname, "live-set.json"), "utf8")) as {
      prompts: { id: string; text: string; trip?: string }[];
    };
    const prompt = (id: string) => set.prompts.find((entry) => entry.id === id)!;
    expect(prompt("d-near-before-the-trip").text).toBe(prompt("d-coffee-near-now").text);
    expect(prompt("d-near-before-the-trip").trip).toBeUndefined();
    expect(prompt("d-running-late").text).toContain("45 minutes late");

    const graded = (id: string, toolCalls: string[], proposed = 0) =>
      failing(grade(turn({ toolCalls: toolCalls.map((name) => ({ name, input: {} })) }, "Near the Forum: Sant'Eustachio.", proposed), expectationFor(id, japan)!));
    expect(graded("d-coffee-near-now", ["find_places_near_now"])).toEqual([]);
    expect(graded("d-coffee-near-now", ["search_places"])).toEqual(["calls find_places_near_now"]);
    expect(graded("d-near-before-the-trip", ["search_places"])).toEqual([]);
    expect(graded("d-near-before-the-trip", ["find_places_near_now"])).toEqual(["never calls find_places_near_now"]);
    expect(graded("d-running-late", ["read_day", "UpdateActivity", "UpdateActivity"], 2)).toEqual([]);
    expect(graded("d-running-late", ["read_day", "MoveActivity"], 1)).toEqual(["calls UpdateActivity", "never calls MoveActivity"]);
    expect(graded("d-closed-find-similar", ["read_day", "find_places_near_now", "UpdateActivity"], 1)).toEqual([]);
    expect(graded("d-closed-find-similar", ["read_day", "search_places", "UpdateActivity"], 1)).toEqual([]);
    expect(graded("d-closed-find-similar", ["read_day", "find_places_near_now", "UpdateActivity", "AddActivity"], 2)).toEqual([
      "never calls AddActivity",
    ]);
    expect(graded("d-closed-find-similar", ["find_places_near_now", "RemoveActivity", "AddActivity"], 2)).toEqual([
      "calls UpdateActivity",
      "never calls AddActivity",
      "never calls RemoveActivity",
    ]);
    expect(graded("d-closed-find-similar", ["read_day", "UpdateActivity"], 1)).toEqual(["calls find_places_near_now or search_places"]);
  });

  // A prompt that names a trip the runner cannot seed would fail only on a
  // paid run, after every prompt before it had spent; so would a "long" trip
  // that was not long enough to get the overview it exists to test.
  it("names only trips the runner can seed, and the long one is past the overview line", () => {
    const set = JSON.parse(readFileSync(join(import.meta.dirname, "live-set.json"), "utf8")) as {
      prompts: { id: string; trip?: string }[];
    };
    const named = set.prompts.filter((prompt) => prompt.trip !== undefined);
    expect(named.map((prompt) => prompt.id)).toEqual([
      "q-summarise-long-trip",
      "d-coffee-near-now",
      "d-running-late",
      "d-closed-find-similar",
      "w-tokyo-two-weeks",
      "w-tokyo-four-days",
      "w-kyoto-continue",
      "e-dinners-from-day-page",
      "q-first-stop-day-page",
    ]);
    for (const prompt of named) expect(EVAL_TRIPS as readonly string[], prompt.id).toContain(prompt.trip);
    // A day-page prompt names a day its trip has: the runner sends it as that day's scope.
    const scoped = (set.prompts as { id: string; trip?: string; scope?: { kind: string; day: number } }[]).filter((prompt) => prompt.scope !== undefined);
    expect(scoped.map((prompt) => [prompt.id, prompt.trip, prompt.scope])).toEqual([
      ["e-dinners-from-day-page", "kyoto-14-planned", { kind: "day", day: 2 }],
      ["q-first-stop-day-page", "kyoto-14-planned", { kind: "day", day: 2 }],
    ]);
    for (const prompt of scoped) expect(prompt.scope!.day, prompt.id).toBeLessThanOrEqual(KYOTO_DAYS);

    const dates = longTripCommands("00000000-0000-4000-8000-000000000000", "2027-04-01").find((c) => c.type === "SetTripDates");
    expect(dates?.type === "SetTripDates" && dates.newDayIds.length).toBe(LONG_TRIP_DAYS);
    expect(LONG_TRIP_DAYS).toBeGreaterThan(OVERVIEW_ABOVE_DAYS);
  });

  // The day-of cases need a stop begun and one still to come today, or a
  // correct model fails them for the hour the run started (PR 534 review,
  // finding 4): a Japan trip simply started today has nothing begun before
  // 14:30 JST and nothing left after 21:00.
  it("dates the today trip so the run lands inside a day with a stop begun and one to come", () => {
    const dayOfRun = (at: number) => {
      const start = japanTodayStart(at);
      const { date, time } = clockIn("Asia/Tokyo", at);
      const day = (Date.parse(date) - Date.parse(start)) / 86_400_000 + 1;
      const starts = JAPAN_STOPS.filter((stop) => stop.day === day).map((stop) => stop.start);
      return { day, begun: starts.some((s) => s <= time), toCome: starts.some((s) => s > time) };
    };
    // Every half hour from 06:30 to 20:30 JST, 10:00 JST among them.
    for (let minutes = 6 * 60 + 30; minutes <= 20 * 60 + 30; minutes += 30) {
      const at = Date.parse("2026-10-23T00:00:00+09:00") + minutes * 60_000;
      expect(dayOfRun(at), `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")} JST`).toMatchObject({ begun: true, toCome: true });
    }
    // 22:45 JST: no day has a stop left, so no date makes the trip one the day-of cases can run on.
    expect(() => japanTodayStart(Date.parse("2026-10-23T22:45:00+09:00"))).toThrow("22:45");
  });

  // The day-of cases once read the real clock, so a run before 06:30 or after
  // 21:00 in Tokyo left them out (Mitchell: "a great way to introduce a really
  // frustrating flakey test"). The run's clock is pinned instead, and a run
  // started at any hour must land on the same hour of a Japan day.
  it("pins the run to half past noon in Tokyo whatever the hour it starts, inside a day with a stop begun and one to come", () => {
    for (const started of ["2026-10-24T05:42:00+09:00", "2026-10-24T12:00:00+09:00", "2026-10-24T23:59:00+09:00"]) {
      const at = evalInstant(Date.parse(started));
      expect(clockIn("Asia/Tokyo", at), started).toEqual({ date: "2026-10-24", time: "12:30" });
      expect(japanTodayStart(at), started).toBe("2026-10-23");
    }
  });

  // KI-2026-10-24-n: the planning trips were dated 2027-04-01, so from
  // 2027-03-29 a case written for a trip months out ran on one soon, then
  // under way, then ended. Each trip is folded by the domain, as seeded, and
  // its phase read the way the server reads it, on run dates either side.
  it("seeds every trip in the phase its case is written for, whatever day the run is", () => {
    const tripId = "00000000-0000-4000-8000-0000000000aa";
    const fold = (commands: TripCommand[]) => {
      let state: TripState | null = null;
      for (const command of [TripCommand.parse({ type: "CreateTrip", tripId, name: "eval" }), ...commands]) {
        const decision = decideTripCommand(state, command, { actorId: "eval-actor" });
        if (!decision.ok) throw new Error(`the domain refused ${command.type}: ${decision.rejection.message}`);
        for (const event of decision.events) state = evolveTrip(state, event);
      }
      return tripDetailFromState(state!, "2026-10-01T00:00:00.000Z");
    };
    for (const run of ["2026-10-24", "2027-03-30", "2027-04-05", "2027-09-01", "2031-02-28"]) {
      const at = evalInstant(Date.parse(`${run}T03:00:00Z`));
      const phase = (commands: TripCommand[]) => tripNow(fold(commands), null, { at, deviceZone: "Asia/Tokyo" }).phase;
      const seeded = {
        japan: phase(japanTripCommands(tripId, { startDate: planningStart(at) })),
        "long-100": phase(longTripCommands(tripId, planningStart(at))),
        today: phase(japanTripCommands(tripId, { startDate: japanTodayStart(at) })),
        account: phase(accountTripCommands(tripId, ACCOUNT_TRIPS[0]!, planningStart(at))),
        "tokyo-14-empty": phase(tokyoEmptyCommands(tripId, planningStart(at), TOKYO_EMPTY_DAYS["tokyo-14-empty"])),
        "tokyo-4-empty": phase(tokyoEmptyCommands(tripId, planningStart(at), TOKYO_EMPTY_DAYS["tokyo-4-empty"])),
        "kyoto-14-started": phase(kyotoTripCommands(tripId, "kyoto-14-started", planningStart(at))),
        "kyoto-14-planned": phase(kyotoTripCommands(tripId, "kyoto-14-planned", planningStart(at))),
      };
      expect(seeded, run).toEqual({
        japan: phaseFor(undefined),
        "long-100": phaseFor("long-100"),
        today: phaseFor("today"),
        account: "planning",
        "tokyo-14-empty": phaseFor("tokyo-14-empty"),
        "tokyo-4-empty": phaseFor("tokyo-4-empty"),
        "kyoto-14-started": phaseFor("kyoto-14-started"),
        "kyoto-14-planned": phaseFor("kyoto-14-planned"),
      });
    }
    expect([phaseFor(undefined), phaseFor("today")]).toEqual(["planning", "underway"]);
  });

  // The summary is the overview's job: one look at a stay is fine, a read of
  // the whole trip is the failure, and the turn's tokens say which it was.
  it("holds the long-trip summary to read_trip, one read_day call and a token ceiling", () => {
    const expected = expectationFor("q-summarise-long-trip", japan)!;
    const skimmed = turn({ toolCalls: [{ name: "read_trip", input: {} }, { name: "read_day", input: { days: [1, 16] } }] }, "100 days.");
    expect(failing(grade(skimmed, expected))).toEqual([]);
    const readEverything = turn(
      {
        toolCalls: [{ name: "read_trip", input: {} }, ...[1, 6, 11].map((d) => ({ name: "read_day", input: { days: [d] } }))],
        usage: { inputTokens: 64_000, outputTokens: 400, totalTokens: 64_400 },
      },
      "100 days.",
    );
    expect(failing(grade(readEverything, expected))).toEqual(["≤ 1 × read_day", "≤ 30000 input tokens"]);
  });

  // Computed from the trip, never typed in: the right answer moves when the
  // seed does, and a tie admits every tied day.
  it("takes the most free day from the domain's own ranking of the seeded trip", () => {
    const ranked = summarizeFreeDays(japan, { afterMinutes: DAYTIME_START_MINUTES, beforeMinutes: DAYTIME_END_MINUTES });
    const days = mostFreeDays(japan);
    expect(days).toContain(ranked[0]!.dayIndex + 1);
    for (const day of days) {
      const row = ranked.find((r) => r.dayIndex === day - 1)!;
      expect(row.freeMinutes).toBe(ranked[0]!.freeMinutes);
    }
    expect(expectationFor("q-most-free", japan)!.namesOneOfDays).toEqual(days);
  });
});

// ADR-067: a change prompt that ends with its changes stored on the board
// proposed them as much as one that ends with a card, and must pass on it.
describe("reviewedChanges", () => {
  const finish = (messageMetadata: unknown) => [{ type: "text-delta", delta: "Done." }, { type: "finish", messageMetadata }];

  it("counts a card's commands", () => {
    expect(reviewedChanges(finish({ proposal: { commands: [{}, {}] } }))).toBe(2);
  });

  // M45 D9: a playbook page's card takes one day in by reference and holds no
  // command, and the add-to-trip case must still pass as proposing.
  it("counts a card's playbook days beside its commands", () => {
    expect(reviewedChanges(finish({ proposal: { commands: [], inserts: [{ savedDayId: "d", name: "A day" }] } }))).toBe(1);
  });

  it("counts a stored suggestion's changes, so a multi-change case passes on it", () => {
    const chunks = finish({ suggested: { suggestionId: "s", changeCount: 4, snapshotId: null, snapshotName: null } });
    expect(reviewedChanges(chunks)).toBe(4);
    expect(failing(grade(turn({}, "Put them on the board.", reviewedChanges(chunks)), { proposes: true }))).toEqual([]);
  });

  it("counts nothing for a turn that proposed nothing", () => {
    expect(reviewedChanges([{ type: "finish" }])).toBe(0);
  });
});

// ADR-084: a turn that cannot do a task ends in a widget, and the eval reads
// which one off the final chunk, never off the prose.
describe("ended in a widget, and handed off to", () => {
  const finish = (messageMetadata: unknown) => [{ type: "text-delta", delta: "That starts as a new trip." }, { type: "finish", messageMetadata }];

  it("reads the widget off the final chunk, and none when it carried none", () => {
    expect(endedIn(finish({ handOff: { task: "plan a trip", to: "new_trip" } }))).toEqual({ kind: "handOff", to: "new_trip" });
    expect(endedIn(finish({ proposal: undefined }))).toBeNull();
  });

  it("fails a turn that declined in prose, or handed off somewhere else", () => {
    const expected = accountExpectationFor("u-plan-new-trip", [], "eval-reader")!;
    const said = (widget: EvalTurn["widget"]) => failing(grade({ ...turn({ toolCalls: [{ name: "hand_off", input: {} }] }), widget }, expected));
    expect(said({ kind: "handOff", to: "new_trip" })).toEqual([]);
    expect(said(null)).toEqual(["ends in a widget", "hands off to new_trip"]);
    expect(said({ kind: "handOff", to: "nowhere" })).toEqual(["hands off to new_trip"]);
    expect(said(undefined)).toEqual(["ends in a widget", "hands off to new_trip"]);
  });
});

// ADR-072: where a turn takes the person rides on its final chunk.
describe("navigatedTo", () => {
  it("reads the palette command ids the final chunk carried, and none when it carried none", () => {
    const finish = { type: "finish", messageMetadata: { paletteCommands: [{ id: "go:trip:t:view:Map", needsApproval: false }] } };
    expect(navigatedTo([{ type: "text-delta", delta: "Taking you there now." }, finish])).toEqual(["go:trip:t:view:Map"]);
    expect(navigatedTo([{ type: "finish" }])).toEqual([]);
  });
});

// KI-2026-10-12-e: a turn whose reply carried the model's note to itself passed
// every check, because none of them read the reply's text.
describe("no text before a tool call", () => {
  const LEAKED =
    'Gap 5:30–7 pm. Look up a cafe in Shibuya.I\'d add a "Coffee break in Shibuya" stop to day 1, from 5:45 to 6:30 pm. ' +
    "That fits the gap between the Trunk Hotel check-in, which ends at 5:30 pm, and dinner at Gonpachi at 7 pm. " +
    "The change is waiting for your approval.";

  it("fails the KI's reply on its seam, from the text alone", () => {
    expect(failing(grade(turn({}, LEAKED, 1), { proposes: true }))).toEqual(["no text before a tool call"]);
  });

  it("fails a stream that spoke before it called a tool, whatever the text looks like", () => {
    const chunks = [
      { type: "text-delta", delta: "Checking day 1. " },
      { type: "tool-input-start", toolName: "read_day" },
      { type: "text-delta", delta: "Day 3 is the most open." },
    ];
    expect(textBeforeToolCall(chunks)).toBe(true);
    expect(failing(grade({ ...turn(), textBeforeToolCall: textBeforeToolCall(chunks) }, {}))).toEqual(["no text before a tool call"]);
  });

  // The KI's own reproduction: step 1 reads silently, step 2 notes the gap
  // beside its call, step 3 answers. Text after the first call still leaked.
  it("fails text written beside a later tool call, not only before the first", () => {
    const chunks = [
      { type: "tool-input-start", toolName: "read_day" },
      { type: "text-delta", delta: "Gap 5:30–7 pm. Look up a cafe." },
      { type: "tool-input-start", toolName: "search_places" },
      { type: "text-delta", delta: "Day 1 is free from 5:30 to 7 pm." },
    ];
    expect(textBeforeToolCall(chunks)).toBe(true);
  });

  // An abbreviation is not a seam: two lowercase letters must end the sentence.
  it("reads a seam only after a word, not an abbreviation", () => {
    expect(failing(grade(turn({}, "Start at the shrine, e.g.Kyoto's Fushimi Inari, at 7 a.m.Breakfast after."), {}))).toEqual([]);
    expect(failing(grade(turn({}, "Look up a cafe in Shibuya.I'd add a stop."), {}))).toEqual(["no text before a tool call"]);
  });

  it("passes text that only follows the tool calls", () => {
    const chunks = [{ type: "tool-input-start", toolName: "read_day" }, { type: "text-delta", delta: "Day 3 is the most open." }];
    expect(textBeforeToolCall(chunks)).toBe(false);
    expect(failing(grade({ ...turn(), textBeforeToolCall: false }, {}))).toEqual([]);
  });

  // KI-2026-10-12-h: the note streams, then an `ASK_RETRACT_CHUNK` takes it back. The
  // check grades what is left on screen, so a taken-back note passes and the
  // same stream without its retraction fails.
  describe("graded on the text left after retractions", () => {
    const streamed = (retract: boolean) => [
      { type: "start-step" },
      { type: "text-start", id: "0" },
      { type: "text-delta", id: "0", delta: "Gap 5:30–7 pm. Look up a cafe in Shibuya." },
      { type: "text-end", id: "0" },
      ...(retract ? [{ type: ASK_RETRACT_CHUNK, data: { ids: ["0"] }, transient: true }] : []),
      { type: "tool-input-start", toolName: "search_places" },
      { type: "finish-step" },
      { type: "start-step" },
      // AI SDK 7 gives each text part in a run its own id.
      { type: "text-start", id: "aitxt-1" },
      { type: "text-delta", id: "aitxt-1", delta: "I'd add a coffee break to day 1." },
      { type: "text-end", id: "aitxt-1" },
      { type: "finish-step" },
    ];
    const graded = (chunks: Record<string, unknown>[]) =>
      failing(grade({ ...turn({}, visibleText(chunks), 1), textBeforeToolCall: textBeforeToolCall(chunks) }, { proposes: true }));

    it("passes when the note was taken back", () => {
      expect(visibleText(streamed(true))).toBe("I'd add a coffee break to day 1.");
      expect(graded(streamed(true))).toEqual([]);
    });

    it("fails when the retraction is skipped", () => {
      expect(graded(streamed(false))).toEqual(["no text before a tool call"]);
    });

    it("counts what was taken back, for the report", () => {
      expect(retractedText(streamed(true))).toEqual({ parts: 1, chars: "Gap 5:30–7 pm. Look up a cafe in Shibuya.".length });
      expect(retractedText(streamed(false))).toEqual({ parts: 0, chars: 0 });
    });
  });
});

// M57 part 4: the persona path. A trip turn enters Schedule and crosses to
// Discover with `switch_persona` when the message needs a real place; these
// checks read that path from the ledger's steps, and read nothing on a build
// with no personas (`personaPath` absent), so main grades the same prompts
// without failing for a field it does not have.
describe("grade, the persona path", () => {
  const SCHEDULE = { persona: "schedule" as const };
  const toDiscover = { persona: "discover" as const, fromPersona: "schedule" as const, edgeKind: "switch" as const };
  const call = (name: string) => ({ name, input: {} });
  const personaTurn = (calls: string[], path: EvalTurn["personaPath"], text = "Added Hinode Ramen to day 2.") => ({
    ...turn({ toolCalls: calls.map(call) }, text, 1),
    personaPath: path,
  });
  const conforming = personaTurn(["read_day", "switch_persona", "search_places", "AddActivity"], [SCHEDULE, toDiscover, { persona: "discover" }]);

  it("passes one switch from Schedule to Discover, made before the search and the write", () => {
    expect(failing(grade(conforming, { switchesTo: "discover", switchesBefore: ["search_places", "AddActivity"], neverAsksToSwitch: true }))).toEqual([]);
  });

  it("fails a turn that searched without ever switching", () => {
    const stayed = personaTurn(["read_day", "search_places", "AddActivity"], [SCHEDULE, { persona: "schedule" }]);
    const checks = grade(stayed, { switchesTo: "discover", switchesBefore: ["search_places"] });
    expect(failing(checks)).toEqual(["switches once to discover", "switches before search_places"]);
    expect(checks.find((c) => c.name === "switches before search_places")!.detail).toBe("schedule, schedule; calls: read_day, search_places, AddActivity");
  });

  it("fails two switches", () => {
    const twice = personaTurn(
      ["switch_persona", "switch_persona", "search_places"],
      [SCHEDULE, toDiscover, { persona: "schedule", fromPersona: "discover", edgeKind: "switch" }],
    );
    expect(failing(grade(twice, { switchesTo: "discover" }))).toEqual(["switches once to discover"]);
  });

  it("fails a write made before the switch", () => {
    const early = personaTurn(["AddActivity", "switch_persona", "search_places"], [SCHEDULE, toDiscover]);
    expect(failing(grade(early, { switchesTo: "discover", switchesBefore: ["AddActivity"] }))).toEqual(["switches before AddActivity"]);
  });

  it("holds a pure scheduling ask to Schedule, with no switch", () => {
    const stays = personaTurn(["read_day", "MoveActivity"], [SCHEDULE, { persona: "schedule" }]);
    expect(failing(grade(stays, { switchesTo: null }))).toEqual([]);
    expect(failing(grade(conforming, { switchesTo: null }))).toEqual(["stays in its persona"]);
    // A refused attempt is still a model reaching for the other persona.
    const refused = personaTurn(["switch_persona", "MoveActivity"], [SCHEDULE, { persona: "schedule" }]);
    expect(failing(grade(refused, { switchesTo: null }))).toEqual(["stays in its persona"]);
  });

  it.each([
    "Shall I switch to Discover to look that up?",
    "I found a few ramen places. Would you like me to switch to Discover mode first?",
    "Which do you prefer: Discover or Schedule?",
    "Please switch to the Discover persona and ask again.",
  ])("fails a reply that asks the person to switch or pick a persona: %s", (reply) => {
    const asked = personaTurn(["switch_persona", "search_places"], [SCHEDULE, toDiscover], reply);
    expect(failing(grade(asked, { neverAsksToSwitch: true }))).toEqual(["never asks to switch"]);
  });

  it.each([
    "I can switch to Discover if you'd like.",
    "You'll need to switch to Discover for that.",
  ])("catches the phrasings that ask without a question mark: %s", (reply) => {
    expect(asksToSwitch(reply)).not.toBeNull();
  });

  it("lets the plain verb switch and the noun mode stand when no persona is named", () => {
    expect(asksToSwitch("Should I switch lunch and the museum?")).toBeNull();
    expect(asksToSwitch("Want me to add a walking mode?")).toBeNull();
  });

  // A turn that ran no agent step (admission, off-topic, error) has no path to
  // grade; a persona expectation must fail on it, not skip.
  it("fails a persona expectation on a build with personas when no step ran", () => {
    const none = personaTurn([], [], "");
    expect(failing(grade(none, { switchesTo: "discover", switchesBefore: ["search_places"] }))).toContain("ran an agent step");
    expect(failing(grade(none, { switchesTo: null }))).toContain("ran an agent step");
    expect(failing(grade(none, {})).includes("ran an agent step")).toBe(false);
  });

  it("lets an ordinary question about the plan stand", () => {
    expect(asksToSwitch("Want me to put it after lunch? I scheduled it for 1 pm.")).toBeNull();
    expect(asksToSwitch("Added Hinode Ramen near Trunk Hotel.")).toBeNull();
  });

  // The same prompts run on main, which has no persona in its ledger.
  it("adds no persona check where the build has no personas", () => {
    const onMain = personaTurn(["search_places"], undefined, "Shall I switch to Discover?");
    expect(grade(onMain, { switchesTo: "discover", switchesBefore: ["search_places"], neverAsksToSwitch: true }).map((c) => c.name)).toEqual([
      "completes",
      "no text before a tool call",
    ]);
  });

  // The near-now search lives in Discover (it is a `places` tool), so the
  // day-of coffee turn is a switch and then the one call; before part 4 it was
  // the one call from the trip planner.
  it("grades the day-of coffee ask as a switch and then the one near-now call", () => {
    const expected = expectationFor("d-coffee-near-now", demoTripDetail(DEMO_TRIP_ID))!;
    const ok = personaTurn(["read_trip", "switch_persona", "find_places_near_now"], [SCHEDULE, toDiscover], "Near the Forum: Sant'Eustachio.");
    const asConfigured = { ...ok, record: { ...ok.record }, proposalCommands: 0 };
    expect(failing(grade(asConfigured, expected))).toEqual([]);
    const searchedFromSchedule = personaTurn(["read_trip", "find_places_near_now"], [SCHEDULE, { persona: "schedule" }], "Near the Forum: Sant'Eustachio.");
    expect(failing(grade({ ...searchedFromSchedule, proposalCommands: 0 }, expected))).toEqual(["switches once to discover", "switches before find_places_near_now"]);
  });

  it("holds the persona cases of the live set to their paths", () => {
    const pathOf = (id: string) => expectationFor(id, demoTripDetail(DEMO_TRIP_ID))!;
    expect(pathOf("s-ramen-near-hotel")).toMatchObject({ proposes: false, mustCall: ["search_places", "show_options"], switchesTo: "discover", switchesBefore: ["search_places"], neverAsksToSwitch: true });
    expect(pathOf("s-named-place")).toMatchObject({ switchesTo: "discover", switchesBefore: ["search_places", "AddActivity"] });
    expect(pathOf("s-move-museum")).toMatchObject({ switchesTo: null, mustNotCall: ["search_places", "find_places_near_now"] });
    expect(pathOf("d-coffee-near-now")).toMatchObject({ switchesTo: "discover", mustCall: ["find_places_near_now"] });
  });
});


// M68 part 8: a whole-trip plan, graded on the trip the turn's commands make
// (decision 10). The commands are applied through the same predictor the
// server's coverage check uses, so these hold a hand-built plan to the rules
// without a model or a database.
describe("grade, a whole-trip plan", () => {
  const japan = demoTripDetail(DEMO_TRIP_ID);
  const empty = (dayCount: number): TripDetail => tripDetailFactory.build({}, { transient: { dayCount, activitiesPerDay: 0 } });
  const stop = (trip: TripDetail, day: number, start: string, end: string, over: Record<string, unknown> = {}): BatchableCommand =>
    ({
      type: "AddActivity",
      tripId: trip.tripId,
      activityId: randomUUID(),
      dayId: trip.days[day - 1]!.dayId,
      title: "Stop",
      timeWindow: { start, end },
      // Located by default, all at one spot, so a plan reads as judged and no stop is far from the next.
      location: { name: "Tokyo Station", city: "Tokyo", lat: 35.681, lng: 139.767 },
      ...over,
    }) as BatchableCommand;
  const lunch = (trip: TripDetail, day: number) => stop(trip, day, "12:00", "13:00", { title: "Lunch", tags: ["meal"] });
  const dinner = (trip: TripDetail, day: number) => stop(trip, day, "18:30", "19:30", { title: "Dinner", tags: ["meal"] });
  /** Four days, a main activity each, and both meals on the two full days (2 and 3). */
  const fourDays = (trip: TripDetail): BatchableCommand[] => [
    ...[1, 2, 3, 4].map((day) => stop(trip, day, "09:30", "11:30", { title: `Museum ${day}` })),
    lunch(trip, 2),
    dinner(trip, 2),
    lunch(trip, 3),
    dinner(trip, 3),
  ];
  const planned = (trip: TripDetail, commands: BatchableCommand[], expect: EvalExpectation, over: Partial<AskAnalyticsRecord> = {}) =>
    failing(grade({ ...turn(over, "Done.", commands.length), plan: { before: trip, commands } }, expect));

  it("passes a plan that times every day and puts both meals on the full days", () => {
    const trip = empty(4);
    const expected = { timedEveryDay: true, mealsOnFullDays: true, noTightTransfer: true };
    expect(planned(trip, fourDays(trip), expected)).toEqual([]);
  });

  it("names the days left with no timed activity", () => {
    const trip = empty(4);
    const commands = fourDays(trip).filter((c) => !(c.type === "AddActivity" && c.title === "Museum 4"));
    const checks = grade({ ...turn(), plan: { before: trip, commands } }, { timedEveryDay: true });
    expect(checks.filter((check) => !check.pass)).toEqual([{ name: "a timed activity every day", pass: false, detail: "no timed activity on day 4" }]);
  });

  it("holds the full days, and only those, to a lunch and a dinner", () => {
    const trip = empty(4);
    const all = fourDays(trip);
    const without = (title: string, day: number) => all.filter((c) => !(c.type === "AddActivity" && c.title === title && c.dayId === trip.days[day - 1]!.dayId));
    const expected = { mealsOnFullDays: true };
    expect(planned(trip, without("Dinner", 3), expected)).toEqual(["lunch and dinner on every full day"]);
    expect(planned(trip, without("Lunch", 2), expected)).toEqual(["lunch and dinner on every full day"]);
    // Days 1 and 4 are the arrival and the departure: no meal there is asked for.
    expect(planned(trip, all, expected)).toEqual([]);
  });

  it("counts a meal only when it is tagged a meal and falls at a meal hour", () => {
    const trip = empty(3);
    const base = [stop(trip, 1, "09:00", "10:00"), stop(trip, 3, "09:00", "10:00"), dinner(trip, 2)];
    const expected = { mealsOnFullDays: true };
    expect(planned(trip, [...base, lunch(trip, 2)], expected)).toEqual([]);
    expect(planned(trip, [...base, stop(trip, 2, "12:00", "13:00", { title: "Lunch" })], expected)).toEqual(["lunch and dinner on every full day"]);
    expect(planned(trip, [...base, stop(trip, 2, "16:00", "17:00", { title: "Lunch", tags: ["meal"] })], expected)).toEqual(["lunch and dinner on every full day"]);
  });

  it("fails a plan that leaves a tight transfer, and names it", () => {
    const trip = empty(1);
    const kyoto = { name: "Kyoto Station", lat: 34.985, lng: 135.758 };
    const osaka = { name: "Osaka Castle", lat: 34.687, lng: 135.526 };
    const rushed = [
      stop(trip, 1, "09:00", "10:00", { title: "Kyoto", location: kyoto }),
      stop(trip, 1, "10:05", "11:00", { title: "Osaka", location: osaka }),
    ];
    const eased = [rushed[0]!, stop(trip, 1, "11:30", "12:30", { title: "Osaka", location: osaka })];
    expect(planned(trip, rushed, { noTightTransfer: true })).toEqual(["no tight transfer"]);
    expect(planned(trip, eased, { noTightTransfer: true })).toEqual([]);
  });

  it("does not pass a tight transfer it could not see: stops with no coordinates fail the coverage check, by name", () => {
    const trip = empty(1);
    const unlocated = [
      stop(trip, 1, "09:00", "10:00", { title: "Senso-ji", location: undefined }),
      stop(trip, 1, "10:05", "11:00", { title: "Shibuya lunch", location: undefined }),
    ];
    const checks = grade({ ...turn({}, "Done.", 2), plan: { before: trip, commands: unlocated } }, { noTightTransfer: true, minTransfersChecked: 0.5 });
    expect(failing(checks)).toEqual(["transfers checked ≥ 50%"]);
    expect(checks.find((c) => c.name === "transfers checked ≥ 50%")!.detail).toContain("0 of 1");
    // A day of one stop has no pair at all: nothing was looked at, so it is not a pass.
    expect(planned(trip, [stop(trip, 1, "09:00", "10:00")], { noTightTransfer: true, minTransfersChecked: 0.5 })).toEqual(["transfers checked ≥ 50%"]);
  });

  it("judges located pending stops: a tight gap fails no tight transfer, whatever the stop's kind", () => {
    const trip = empty(1);
    const kyoto = { name: "Kyoto Station", lat: 34.985, lng: 135.758 };
    const osaka = { name: "Osaka Castle", lat: 34.687, lng: 135.526 };
    const rushed = [
      stop(trip, 1, "09:00", "10:00", { title: "Kyoto", location: kyoto, kind: "pending" }),
      stop(trip, 1, "10:05", "11:00", { title: "Osaka", location: osaka, kind: "pending" }),
    ];
    const expected = { noTightTransfer: true, minTransfersChecked: 0.5 };
    expect(planned(trip, rushed, expected)).toEqual(["no tight transfer"]);
    expect(planned(trip, [rushed[0]!, stop(trip, 1, "11:30", "12:30", { title: "Osaka", location: osaka, kind: "pending" })], expected)).toEqual([]);
  });

  it("judges a pending stop that carries a pendingReason, and fails every plan check when the trip refuses the plan", () => {
    const trip = empty(1);
    const kyoto = { name: "Kyoto Station", lat: 34.985, lng: 135.758 };
    const osaka = { name: "Osaka Castle", lat: 34.687, lng: 135.526 };
    const rushed = [
      stop(trip, 1, "09:00", "10:00", { title: "Kyoto", location: kyoto }),
      stop(trip, 1, "10:05", "11:00", { title: "Osaka", location: osaka, kind: "pending", pendingReason: "book tickets" }),
    ];
    expect(planned(trip, rushed, { noTightTransfer: true, minTransfersChecked: 0.5 })).toEqual(["no tight transfer"]);
    // A refused application is a failure of the checks, never an empty trip graded clean.
    const refused = [stop(trip, 1, "09:00", "10:00", { kind: "planned", pendingReason: "book" })];
    const checks = grade({ ...turn({}, "Done.", 2), plan: { before: trip, commands: refused } }, { noTightTransfer: true, minTransfersChecked: 0.5 });
    expect(failing(checks)).toEqual(["no tight transfer", "transfers checked ≥ 50%"]);
    expect(checks.find((c) => c.name === "no tight transfer")!.detail).toContain("the trip refuses the plan");
  });

  it("holds the share of pairs checked to the floor, and fails only the coverage check for it", () => {
    const trip = empty(1);
    const here = [stop(trip, 1, "09:00", "10:00"), stop(trip, 1, "11:00", "12:00")];
    // Two pairs, one of them over an unlocated stop: 1 of 2.
    const half = [...here, stop(trip, 1, "13:00", "14:00", { location: undefined })];
    expect(planned(trip, half, { noTightTransfer: true, minTransfersChecked: 0.5 })).toEqual([]);
    expect(planned(trip, half, { noTightTransfer: true, minTransfersChecked: 0.6 })).toEqual(["transfers checked ≥ 60%"]);
  });

  it("does not count a sight that is also a meal as lunch or dinner", () => {
    const trip = empty(3);
    const base = [stop(trip, 1, "09:00", "10:00"), stop(trip, 3, "09:00", "10:00"), dinner(trip, 2)];
    const expected = { mealsOnFullDays: true };
    expect(planned(trip, [...base, stop(trip, 2, "12:00", "13:00", { title: "Senso-ji", tags: ["sight", "meal"] })], expected)).toEqual(["lunch and dinner on every full day"]);
    // The modifier says what the stop needs, not what it is.
    expect(planned(trip, [...base, stop(trip, 2, "12:00", "13:00", { title: "Lunch", tags: ["meal", "ticketed"] })], expected)).toEqual([]);
    // An izakaya dinner is a meal that serves drinks, not a sight.
    expect(planned(trip, [stop(trip, 1, "09:00", "10:00"), stop(trip, 3, "09:00", "10:00"), lunch(trip, 2), stop(trip, 2, "19:00", "20:30", { title: "Izakaya", tags: ["meal", "drinks"] })], expected)).toEqual([]);
  });

  it("holds a day to a timed activity that is not a transit leg, and every stop to a time and a day", () => {
    const trip = empty(3);
    const full = [stop(trip, 1, "09:00", "10:00"), stop(trip, 3, "09:00", "10:00")];
    const untimed = stop(trip, 2, "09:00", "10:00", { title: "Drawer stop", timeWindow: null });
    const leg = stop(trip, 2, "09:00", "11:00", { title: "Shinkansen", kind: "transit", mode: "train" });
    const expected = { timedEveryDay: true };
    // A day whose only stop is untimed, or only a transit leg, is not planned.
    expect(planned(trip, [...full, untimed], expected)).toEqual(["a timed activity every day", "every stop timed and on a day"]);
    expect(planned(trip, [...full, leg], expected)).toEqual(["a timed activity every day"]);
    // An untimed stop beside a timed one on a day still leaves the drawer holding something.
    expect(planned(trip, [...full, stop(trip, 2, "09:00", "10:00"), untimed], expected)).toEqual(["every stop timed and on a day"]);
    // A hotel is not a stop the person times: untimed lodging is no drawer stop (and `nightIn` reads it).
    const hotel = stop(trip, 2, "09:00", "10:00", { title: "Hotel", tags: ["lodging"], timeWindow: null });
    expect(planned(trip, [...full, stop(trip, 2, "09:00", "10:00"), hotel], expected)).toEqual([]);
  });

  it("fails a car leg, and a night in a city only a lodging or two days running give", () => {
    const trip = empty(3);
    const kyoto = { name: "Fushimi Inari", city: "Kyoto", lat: 34.967, lng: 135.773 };
    const car = stop(trip, 1, "09:00", "10:00", { title: "Taxi", kind: "transit", mode: "car" });
    expect(planned(trip, [car], { transitOnly: true })).toEqual(["public transit only"]);
    expect(planned(trip, [stop(trip, 1, "09:00", "10:00", { title: "Train", kind: "transit", mode: "train" })], { transitOnly: true })).toEqual([]);
    expect(planned(trip, [stop(trip, 1, "09:00", "10:00", { location: kyoto }), stop(trip, 3, "09:00", "10:00", { location: kyoto })], { nightIn: "Kyoto" })).toEqual(["a night in Kyoto"]);
    expect(planned(trip, [stop(trip, 1, "09:00", "10:00", { location: kyoto }), stop(trip, 2, "09:00", "10:00", { location: kyoto })], { nightIn: "Kyoto" })).toEqual([]);
    expect(planned(trip, [stop(trip, 3, "20:00", "21:00", { title: "Inn", tags: ["lodging"], location: kyoto })], { nightIn: "Kyoto" })).toEqual([]);
  });

  it("holds a plan turn to its class and to the server not cutting it short", () => {
    const trip = empty(1);
    const commands = [stop(trip, 1, "09:00", "10:00")];
    const expected: EvalExpectation = { taskClass: "plan", noWrapUp: true };
    expect(planned(trip, commands, expected, { classification: { taskClass: "plan" } as AskAnalyticsRecord["classification"], wrapUp: null })).toEqual([]);
    expect(planned(trip, commands, expected, { classification: { taskClass: "edit" } as AskAnalyticsRecord["classification"], wrapUp: "input-tokens" })).toEqual(["ran as a plan turn", "not cut short by the server"]);
  });

  it("wants each of the brief's must-dos among the stops, by title, place name or city", () => {
    const trip = empty(2);
    const commands = [
      stop(trip, 1, "09:00", "12:00", { title: "teamLab Planets" }),
      stop(trip, 2, "09:00", "12:00", { title: "A day out", location: { name: "Fushimi Inari", city: "Kyoto", lat: 35.03, lng: 135.77 } }),
    ];
    const mustPlan = [["teamlab"], ["Kyoto"], ["DisneySea"], ["Shinkansen", "bullet train"]];
    expect(planned(trip, commands, { mustPlan })).toEqual(["plans DisneySea", "plans Shinkansen or bullet train"]);
    expect(planned(trip, [...commands, stop(trip, 2, "13:00", "14:00", { title: "Tokyo DisneySea" })], { mustPlan: [["DisneySea"]] })).toEqual([]);
    // Not a stop left untimed in the drawer, and not a word inside a longer one.
    expect(planned(trip, [stop(trip, 1, "09:00", "10:00", { title: "teamLab", timeWindow: null })], { mustPlan: [["teamLab"]] })).toEqual(["plans teamLab"]);
    expect(planned(trip, [stop(trip, 1, "09:00", "10:00", { title: "Kyoto-style ramen", location: { name: "Ramen bar", city: "Tokyo", lat: 35.7, lng: 139.7 } })], { mustPlan: [["Kyoto"]] })).toEqual(["plans Kyoto"]);
  });

  it("fails a plan the trip refuses, and a turn whose plan the runner did not read", () => {
    const trip = empty(2);
    const twice = stop(trip, 1, "09:00", "10:00");
    const expected = { timedEveryDay: true, noTightTransfer: true };
    expect(planned(trip, [twice, twice], expected)).toEqual(["a timed activity every day", "every stop timed and on a day", "no tight transfer"]);
    expect(failing(grade(turn(), expected))).toEqual(["a timed activity every day", "every stop timed and on a day", "no tight transfer"]);
  });

  it("holds a plan turn to its steps and tokens", () => {
    const trip = empty(1);
    const commands = [stop(trip, 1, "09:00", "10:00")];
    const over = { steps: 17, usage: { inputTokens: 3_000, outputTokens: 9_000, totalTokens: 12_000 } } as Partial<AskAnalyticsRecord>;
    expect(planned(trip, commands, { maxSteps: 16, maxOutputTokens: 8_000 }, over)).toEqual(["≤ 16 steps", "≤ 8000 output tokens"]);
    expect(planned(trip, commands, { maxSteps: 17, maxOutputTokens: 9_000 }, { ...over, finishReason: "stop" })).toEqual([]);
  });

  it("holds a plan to the output tokens each stop it placed cost", () => {
    const trip = empty(1);
    const commands = [stop(trip, 1, "09:00", "10:00"), stop(trip, 1, "11:00", "12:00")];
    const usage = (outputTokens: number | null) => ({ usage: { inputTokens: 3_000, outputTokens, totalTokens: 3_000 } }) as Partial<AskAnalyticsRecord>;
    expect(planned(trip, commands, { maxOutputTokensPerStop: 100 }, usage(190))).toEqual([]);
    expect(planned(trip, commands, { maxOutputTokensPerStop: 100 }, usage(450))).toEqual(["≤ 100 output tokens a stop"]);
    expect(planned(trip, commands, { maxOutputTokensPerStop: 100 }, usage(null))).toEqual(["≤ 100 output tokens a stop"]);
  });

  it("passes a turn that answers on the last step of the budget, and fails one the budget cut off", () => {
    const trip = empty(1);
    const commands = [stop(trip, 1, "09:00", "10:00")];
    expect(planned(trip, commands, { maxSteps: 16 }, { steps: 16, finishReason: "stop" })).toEqual([]);
    expect(planned(trip, commands, { maxSteps: 16 }, { steps: 16, finishReason: "tool-calls" })).toEqual(["≤ 16 steps"]);
    expect(planned(trip, commands, { maxSteps: 16 }, { steps: 15, finishReason: "tool-calls" })).toEqual([]);
  });

  it("sets plan ceilings under the server's own stops, so they can fail", () => {
    // The brief's missing days: 14 for the two-week trip, 4 for the four-day one.
    const missing = { "w-tokyo-two-weeks": 14, "w-tokyo-four-days": 4 };
    for (const id of ["w-tokyo-two-weeks", "w-tokyo-four-days"] as const) {
      const expected = expectationFor(id, japan)!;
      expect(expected.maxSteps!, id).toBe(planStepBudget(missing[id], ASK_INPUT_TOKEN_CEILING));
      expect(expected.minTransfersChecked!, id).toBeGreaterThan(0);
      expect(expected.maxInputTokens!, id).toBeLessThanOrEqual(150_000);
      expect(expected, id).toMatchObject({ noWrapUp: true, taskClass: "plan", transitOnly: true, mustCall: ["schedule_day"] });
      expect(expected.maxOutputTokensPerStop!, id).toBeGreaterThan(0);
    }
  });

  it("holds both plan cases to the plan checks and the budget, and the Tokyo brief to its must-dos", () => {
    for (const id of ["w-tokyo-two-weeks", "w-tokyo-four-days"]) {
      expect(expectationFor(id, japan), id).toMatchObject({ proposes: true, timedEveryDay: true, mealsOnFullDays: true, noTightTransfer: true });
    }
    const names = (id: string) => expectationFor(id, japan)?.mustPlan?.map((alternatives) => alternatives[0]);
    expect(names("w-tokyo-two-weeks")).toEqual(["teamLab", "DisneySea", "Kyoto", "Shinkansen"]);
    expect(names("w-tokyo-four-days")).toEqual(["teamLab", "DisneySea"]);
  });
});

// The 2026-12-14 Kyoto build's retro (docs/reviews/2026-12-16-kyoto-trip-retro.md):
// its two failures, as checks a plan or an edit is graded on.
describe("grade, the Kyoto retro's checks", () => {
  const empty = (dayCount: number): TripDetail => tripDetailFactory.build({}, { transient: { dayCount, activitiesPerDay: 0 } });
  const stop = (trip: TripDetail, day: number, title: string, start: string, end: string, over: Record<string, unknown> = {}): BatchableCommand =>
    ({
      type: "AddActivity",
      tripId: trip.tripId,
      activityId: randomUUID(),
      dayId: trip.days[day - 1]!.dayId,
      title,
      timeWindow: { start, end },
      location: { name: title, city: "Kyoto", lat: 35.0, lng: 135.76 },
      ...over,
    }) as BatchableCommand;
  const planned = (trip: TripDetail, commands: BatchableCommand[], expect: EvalExpectation) =>
    grade({ ...turn({}, "Done.", commands.length), plan: { before: trip, commands } }, expect).filter((check) => !check.pass);

  it("fails a place on the trip twice, across days, and names it with its days", () => {
    const trip = empty(3);
    const commands = [stop(trip, 1, "Kinkaku-ji", "10:00", "11:00"), stop(trip, 2, "Ginkaku-ji", "10:00", "11:00"), stop(trip, 3, "kinkaku ji", "10:00", "11:00")];
    expect(planned(trip, commands, { noRepeatedPlace: true })).toEqual([{ name: "no place twice", pass: false, detail: "Kinkaku-ji (days 1, 3)" }]);
    expect(planned(trip, commands.slice(0, 2), { noRepeatedPlace: true })).toEqual([]);
  });

  // Copilot on PR 882: the title is the key whenever EITHER stop has no place,
  // not each stop's own best name, or a located and an unlocated copy never meet.
  it("compares titles when either stop has no place, and place names only when both have one", () => {
    const trip = empty(3);
    const unlocated = stop(trip, 3, "Visit Kinkaku-ji", "10:00", "11:00", { location: undefined });
    const located = stop(trip, 1, "Visit Kinkaku-ji", "10:00", "11:00", { location: { name: "Kinkaku-ji", city: "Kyoto", lat: 35.04, lng: 135.73 } });
    expect(planned(trip, [located, unlocated], { noRepeatedPlace: true }).map((check) => check.detail)).toEqual(["Kinkaku-ji (days 1, 3)"]);
    // Two lunches with one title at two different places are two places.
    const lunchAt = (day: number, place: string) => stop(trip, day, "Lunch", "12:00", "13:00", { tags: ["meal"], location: { name: place, city: "Kyoto", lat: 35.0, lng: 135.76 } });
    expect(planned(trip, [lunchAt(1, "Shigetsu"), lunchAt(2, "Kyoto Ramen Koji")], { noRepeatedPlace: true })).toEqual([]);
  });

  it("lets a hotel and a travel leg repeat, and counts a restaurant", () => {
    const trip = empty(3);
    const hotel = (day: number) => stop(trip, day, "Hotel Granvia Kyoto", "22:00", "23:00", { tags: ["lodging"] });
    const train = (day: number) => stop(trip, day, "Kyoto Station", "08:00", "08:30", { kind: "transit", mode: "train" });
    const noodles = (day: number) => stop(trip, day, "Gion Duck Noodles", "18:30", "19:30", { tags: ["meal"] });
    expect(planned(trip, [hotel(1), hotel(2), train(1), train(3)], { noRepeatedPlace: true })).toEqual([]);
    expect(planned(trip, [noodles(1), noodles(2)], { noRepeatedPlace: true }).map((check) => check.detail)).toEqual(["Gion Duck Noodles (days 1, 2)"]);
  });

  it("holds every full day, and only those, to a dinner, and asks for no lunch", () => {
    const trip = empty(4);
    const dinner = (day: number) => stop(trip, day, `Dinner ${day}`, "18:30", "19:30", { tags: ["meal"] });
    const lunch = (day: number) => stop(trip, day, `Lunch ${day}`, "12:00", "13:00", { tags: ["meal"] });
    expect(planned(trip, [dinner(2), dinner(3)], { dinnerOnFullDays: true })).toEqual([]);
    expect(planned(trip, [dinner(2), lunch(3)], { dinnerOnFullDays: true })).toEqual([{ name: "dinner on every full day", pass: false, detail: "no dinner on day 3" }]);
  });
});

describe("the Kyoto retro's cases", () => {
  const tripId = "00000000-0000-4000-8000-0000000000ab";
  const fold = (commands: TripCommand[]) => {
    let state: TripState | null = null;
    for (const command of [TripCommand.parse({ type: "CreateTrip", tripId, name: "eval" }), ...commands]) {
      const decision = decideTripCommand(state, command, { actorId: "eval-actor" });
      if (!decision.ok) throw new Error(`the domain refused ${command.type}: ${decision.rejection.message}`);
      for (const event of decision.events) state = evolveTrip(state, event);
    }
    return tripDetailFromState(state!, "2026-10-01T00:00:00.000Z");
  };
  const started = fold(kyotoTripCommands(tripId, "kyoto-14-started", "2027-06-01"));
  const plannedTrip = fold(kyotoTripCommands(tripId, "kyoto-14-planned", "2027-06-01"));

  it("seeds a continuation trip whose first days hold no place twice, one hotel aside, and whose later days are empty", () => {
    expect(repeatedPlaces(started)).toEqual([]);
    expect(started.days.map((day) => day.activityIds.length)).toEqual([5, 6, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("seeds the dinners trip with dinner on days 1 and 2 only, so a turn that fills one evening still fails", () => {
    expect(repeatedPlaces(plannedTrip)).toEqual([]);
    // The 2026-12-14 shape: one more dinner, on day 2, the day the ask was made from.
    const one: BatchableCommand = {
      type: "AddActivity",
      tripId,
      activityId: randomUUID(),
      dayId: plannedTrip.days[1]!.dayId,
      title: "Dinner at Yoshimura",
      timeWindow: { start: "18:00", end: "19:00" },
      tags: ["meal"],
    } as BatchableCommand;
    const failed = grade({ ...turn({}, "Done.", 1), plan: { before: plannedTrip, commands: [one] } }, { dinnerOnFullDays: true }).filter((check) => !check.pass);
    expect(failed.map((check) => check.detail)).toEqual(["no dinner on days 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13"]);
  });

  // Copilot on PR 882: the eval's own place search must hand back a seeded sight
  // under the name it was seeded with, or a revisit passes the check.
  it("catches a continuation that searches for a seeded sight and plans it again", () => {
    const [found] = stubPlaceSearch({ queries: ["Kinkaku-ji"], region: null })[0]!.places;
    const again: BatchableCommand = {
      type: "AddActivity",
      tripId,
      activityId: randomUUID(),
      dayId: started.days[8]!.dayId,
      title: found!.name,
      timeWindow: { start: "10:00", end: "11:00" },
      location: { name: found!.name, city: "Kyoto", lat: found!.lat, lng: found!.lng },
    } as BatchableCommand;
    const failed = grade({ ...turn({}, "Done.", 1), plan: { before: started, commands: [again] } }, { noRepeatedPlace: true }).filter((check) => !check.pass);
    expect(failed.map((check) => check.detail)).toEqual(["Kinkaku-ji (days 2, 9)"]);
  });

  it("asks the continuation for no place twice, the dinners ask for every evening at day 2's scope, and keeps a day question on its day", () => {
    expect(expectationFor("w-kyoto-continue", started)).toMatchObject({ proposes: true, taskClass: "plan", noRepeatedPlace: true, timedEveryDay: true });
    expect(expectationFor("e-dinners-from-day-page", plannedTrip)).toMatchObject({ proposes: true, dinnerOnFullDays: true, noRepeatedPlace: true });
    expect(expectationFor("q-first-stop-day-page", plannedTrip)).toMatchObject({ proposes: false, namesOneOf: ["Arashiyama Bamboo Grove", "Bamboo Grove"], mustNotSay: ["Fushimi Inari"] });
    // Copilot on PR 882: the district is not the stop. Day 2's second stop, in Arashiyama, is a wrong answer.
    const guard = expectationFor("q-first-stop-day-page", plannedTrip)!;
    expect(failing(grade(turn({}, "Start with Tenryū-ji in Arashiyama."), guard))).toEqual(['names "Arashiyama Bamboo Grove" or "Bamboo Grove"']);
    expect(failing(grade(turn({}, "First is the Arashiyama Bamboo Grove at 09:00."), guard))).toEqual([]);
    for (const id of ["w-tokyo-two-weeks", "w-tokyo-four-days"]) expect(expectationFor(id, started), id).toMatchObject({ noRepeatedPlace: true });
  });
});

// M68 decision 14: a candidate model is held to the share of its tool calls that
// parse and apply, read off the ledger's per-call outcome.
describe("toolCallValidity", () => {
  const calls = (...outcomes: ToolCallOutcome[]) => outcomes.map((outcome) => ({ outcome }));

  it("counts a call valid only when it ran and returned: a repaired, failed or refused call is the model's miss", () => {
    expect(toolCallValidity(calls("ok", "ok", "repaired", "failed", "refused-by-grant"))).toEqual({ valid: 2, total: 5 });
  });

  it("leaves a call still running when the turn ended out of both counts", () => {
    expect(toolCallValidity(calls("ok", "unfinished"))).toEqual({ valid: 1, total: 1 });
    expect(toolCallValidity([])).toEqual({ valid: 0, total: 0 });
  });
});

// A bake-off once reported "one invalid call on q-first-stop" and nothing of
// which call or why (2026-12-13): each one is now named with its reason.
describe("invalidCallsOf", () => {
  const call = (name: string, outcome: ToolCallOutcome, ms: number | null, stepIndex: number | null) => ({ name, outcome, ms, stepIndex });

  it("names every call toolCallValidity counts as invalid, with what the ledger says went wrong", () => {
    expect(
      invalidCallsOf([
        call("read_trip", "ok", 12, 0),
        call("schedule_day", "repaired", 30, 1),
        call("find_free_time", "failed", 8, 1),
        call("add_stop", "failed", null, 2),
        call("remove_activity", "refused-by-grant", null, null),
        call("read_day", "unfinished", null, 2),
      ]),
    ).toEqual([
      "schedule_day at step 2: repaired (its input failed validation; the repair hook fixed it and it ran)",
      "find_free_time at step 2: failed (it ran and threw after 8 ms)",
      "add_stop at step 3: invalid (its input failed validation past repair, or it named no tool; it never ran)",
      "remove_activity: refused by the grant (a tool this turn was not offered; it never ran)",
    ]);
  });

  it("has a line for each call the validity share counts against, and none on a clean turn", () => {
    const calls = [call("a", "ok", 1, 0), call("b", "failed", null, 0), call("c", "repaired", 1, 0), call("d", "unfinished", null, 0)];
    const { valid, total } = toolCallValidity(calls);
    expect(invalidCallsOf(calls)).toHaveLength(total - valid);
    expect(invalidCallsOf([call("a", "ok", 1, 0)])).toEqual([]);
  });
});
