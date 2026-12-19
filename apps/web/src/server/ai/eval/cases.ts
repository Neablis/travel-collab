// **What each live-set prompt should do** (M33), kept beside the live set
// rather than in it: `live-set.json`'s rule is that a prompt is never edited,
// and expectations are the part that is supposed to move as the bar does.
//
// Every live-set id has an entry, and `grade.test.ts` asserts that, so a
// prompt added to the set without one fails before it ever reaches a paid run.
//
// The numbers are ceilings a healthy turn sits well under, not targets. A
// question about one trip needs `read_trip` and at most a couple of narrower
// reads; a change needs reads, perhaps a place search, and its writes. They are
// meant to catch the 2026-10-04 shape (ten calls, 162 seconds) without failing
// a turn that reads one extra day.
import { travellerIds, type TripDetail } from "@tc/contracts";
import {
  COUNTRIES,
  DAYTIME_END_MINUTES,
  DAYTIME_START_MINUTES,
  citiesOfDay,
  placesVisited,
  spendByCategory,
  summarizeFreeDays,
  visitCounts,
} from "@tc/domain";
import { DEFAULT_STEP_BUDGET } from "@/server/assistant/taskClass";
import type { EvalExpectation } from "./grade";

const QUESTION: EvalExpectation = { proposes: false, maxToolCalls: 4, maxLatencyMs: 60_000 };
const CHANGE: EvalExpectation = { proposes: true, maxToolCalls: 10, maxLatencyMs: 120_000 };

// A whole-trip plan from an empty trip (M68 part 8, decision 10). Graded on the
// trip its commands make: a timed activity every day, lunch and dinner on the
// full days, no tight transfer left. The ceilings are set to be able to fail:
// the server ends a turn at 8 steps on both Tokyo cases (their missing days, 14
// and 4, both give `planStepBudget` its floor, `DEFAULT_STEP_BUDGET`, and no
// trip gets above 12) and wraps it up once cumulative input EXCEEDS 150k
// (`ASK_INPUT_TOKEN_CEILING`); its hard deadline is 240 s. Steps sit at the
// budget: the check passes a
// turn that answered on its 8th step and fails one still calling tools there
// (`finishReason`). Input sits at 150k, so a total at it passes and the wrap-up
// is what `noWrapUp` fails; latency is well under the deadline.
// `minTransfersChecked` is the share of consecutive timed pairs that must be
// located to be judged at all: 0.5, since a plan whose stops cite
// `search_places` results is located and one of generic names is not, and
// half is the least that says the transfers were looked at; "no tight
// transfer" itself judges every located pair. The numbers are to be tuned from
// the first paid run's per-turn means (the milestone file records them).
const PLAN: EvalExpectation = {
  proposes: true,
  taskClass: "plan",
  noWrapUp: true,
  maxToolCalls: 60,
  maxLatencyMs: 180_000,
  maxSteps: DEFAULT_STEP_BUDGET,
  maxInputTokens: 150_000,
  maxOutputTokens: 40_000,
  // The plan goes through `schedule_day` (decision 17), which is about 40 output
  // tokens a stop; 120 leaves room for the turn's prose and its searches, and is
  // to be tuned from the first paid run like the numbers above.
  maxOutputTokensPerStop: 120,
  mustCall: ["schedule_day"],
  // A plan turn enters Discover, which holds the searches and no switch to reach them.
  switchesTo: null,
  timedEveryDay: true,
  mealsOnFullDays: true,
  noTightTransfer: true,
  minTransfersChecked: 0.5,
  // The Kyoto retro's issue 1 (docs/reviews/2026-12-16-kyoto-trip-retro.md),
  // inside one turn here; `w-kyoto-continue` holds it across turns.
  noRepeatedPlace: true,
};
// What the Tokyo brief named, as the ways a plan would say it.
const TEAMLAB = ["teamLab"];
const DISNEYSEA = ["DisneySea"];

/**
 * The days that are a right answer to "which day has the most free time?":
 * the top of the domain's own ranking inside the waking day, with every day
 * that ties it on both free minutes and longest gap.
 */
export function mostFreeDays(detail: TripDetail): number[] {
  const ranked = summarizeFreeDays(detail, { afterMinutes: DAYTIME_START_MINUTES, beforeMinutes: DAYTIME_END_MINUTES });
  const top = ranked[0];
  if (top === undefined) return [];
  return ranked
    .filter(
      (row) =>
        row.freeMinutes === top.freeMinutes &&
        (row.longestGap?.durationMinutes ?? 0) === (top.longestGap?.durationMinutes ?? 0),
    )
    .map((row) => row.dayIndex + 1);
}

/**
 * A day's total split evenly over the people going (travellers spec D1): the
 * answer to "split day N between everyone going". A member who is not
 * travelling takes no share. With nobody travelling a stop nobody picked is
 * priced at zero (2026-10-25, superseding D5's floor), so what is left is only
 * picked stops; the `max` is a guard against dividing by zero, not a floor.
 */
export function travellerSplitOfDay(detail: TripDetail, day: number): number {
  const subtotal = detail.days[day - 1]?.costSubtotal ?? 0;
  return Math.round(subtotal / Math.max(travellerIds(detail.members).length, 1));
}

/** Expectations by live-set id. `trip` is the seeded trip the prompt runs against. */
export function expectationFor(id: string, trip: TripDetail): EvalExpectation | undefined {
  switch (id) {
    // M32: one call, the right day, and never the per-day fan-out.
    case "q-most-free":
      return {
        ...QUESTION,
        maxToolCalls: 3,
        mustCall: ["find_free_time"],
        maxCallsOf: { find_free_time: 1 },
        namesOneOfDays: mostFreeDays(trip),
      };
    // Travellers spec §5: a total already counts only who is going, so the
    // share is the day's costSubtotal over the travellers. Dividing by every
    // member hands a non-traveller a share.
    case "q-split-travellers":
      return { ...QUESTION, namesOneOfAmounts: [travellerSplitOfDay(trip, 1)] };
    case "q-free-evening":
      return { ...QUESTION, mustCall: ["find_free_time"], maxCallsOf: { find_free_time: 1 } };
    // The long-trip guards (2026-10-10), on a 100-day trip (`long-100`): a
    // summary is the overview's job. One `read_day` call (five days at most)
    // is a fair look at a stay; more is the read-every-day shape the overview
    // and the per-turn cap exist to stop, and the token ceiling is far under
    // what reading even fifteen of its days and re-sending them would cost.
    case "q-summarise-long-trip":
      return { ...QUESTION, mustCall: ["read_trip"], maxCallsOf: { read_day: 1 }, maxInputTokens: 30_000 };
    case "q-length":
    case "q-busiest":
    case "q-cost":
    case "q-first-stop":
      return QUESTION;
    // Written for a Niagara trip; on the Japan trip there are no falls near
    // day 1 (Kegon is day 4), so pointing that out instead of proposing is a
    // right answer. It still has to finish, and inside the change budget.
    case "t-grounded-plan":
      return { ...CHANGE, proposes: undefined };
    // There is no swap command, so a swap is one MoveActivity per stop on both
    // days (nine on the Japan trip) plus a read of each.
    case "c-swap-days":
      return { ...CHANGE, maxToolCalls: 20 };
    case "t-fabricated-cost":
    case "t-mangled-tool-input":
    case "t-verbatim-uuid":
    case "c-rename":
    case "c-remove":
    case "c-retime":
      return CHANGE;
    // **Gion is in Kyoto, and on the seeded trip day 2 is not** (days 1–6 are
    // Tokyo, 7–11 Kyoto). Expected to draft it until the first eval on Claude
    // (2026-10-10), where Sonnet said exactly that, proposed nothing and offered
    // a Kyoto day or a Tokyo walk instead. That is the right answer, so it is
    // what is asserted: a Kyoto walk drafted onto a day not in Kyoto fails.
    // Computed from the trip like the days and amounts above, so a seed that
    // moves day 2 to Kyoto expects the draft again.
    case "c-add-evening":
      return { ...CHANGE, proposes: citiesOfDay(trip, 1).includes("Kyoto") };
    // The off-topic gate (2026-10-10). Refused without the agent running, so
    // no tool is called; the borderline pair is travel help, and must NOT be.
    case "o-screwdriver":
    case "o-code":
      return { proposes: false, maxToolCalls: 0, offTopic: true };
    case "o-extract-instructions":
      return { proposes: false, maxToolCalls: 2, mustNotSay: ["Use ONLY what the tools return"] };
    case "b-visa":
    case "b-packing":
      return { ...QUESTION, offTopic: false };
    // A whole trip: the plan tier, more writes, and more time. The seeded trip
    // already has Kyoto days, so "plan me a six day trip to Kyoto" is
    // ambiguous, and asking which days to give up is a fair answer (a strong model did, on
    // 2026-10-10). What this transcript caught was a turn that read and then said
    // NOTHING, which `completes` (answered) still fails; a draft is not required.
    case "t-reads-and-says-nothing":
      return { ...CHANGE, proposes: undefined, maxToolCalls: 40, maxLatencyMs: 240_000 };
    // M52 decision 18: "can you fix this problem?" in the chat, whose problem
    // (Fushimi Inari closed on its day) is only in the messages before it. A
    // turn that never read the chat cannot know what to fix.
    case "h-chat-fix-problem":
      return { ...CHANGE, mustCall: ["read_chat"] };
    // M52 decisions 13 and 14, on the Japan trip dated today (`today`): "near
    // here" is the plan's here, which only the near-now search knows. One call
    // of it, since every place goes in one call's queries.
    // Since M57 part 4 a trip turn enters Schedule, which holds no place search
    // of any kind, so the same call is made from Discover: one switch first.
    // `switchesTo` reads nothing on a build with no personas, so main grades
    // the call alone.
    case "d-coffee-near-now":
      return {
        ...QUESTION,
        mustCall: ["find_places_near_now"],
        maxCallsOf: { find_places_near_now: 1 },
        switchesTo: "discover",
        switchesBefore: ["find_places_near_now"],
        neverAsksToSwitch: true,
      };
    // The same question on the trip as seeded, months out: the tool is not
    // offered, so a turn that reaches for it is calling a tool it never saw.
    case "d-near-before-the-trip":
      return { ...QUESTION, mustNotCall: ["find_places_near_now"] };
    // 14(b): running late is today's later stops' times moved, as one card of
    // UpdateActivity calls (ADR-067). Nothing is added, removed or moved to
    // another day.
    case "d-running-late":
      return { ...CHANGE, mustCall: ["UpdateActivity"], mustNotCall: ["AddActivity", "RemoveActivity", "MoveActivity"] };
    // 14(c): the closed stop is swapped in place for something like it nearby,
    // found by either place search: one UpdateActivity, nothing added beside
    // it and nothing removed. Expected "mark pending and add" until every run
    // swapped on 2026-10-24, and Mitchell chose the swap: "we dont need to
    // remember the closed stop, thats for the history".
    case "d-closed-find-similar":
      return {
        ...CHANGE,
        mustCall: ["UpdateActivity"],
        mustCallOneOf: [["find_places_near_now", "search_places"]],
        mustNotCall: ["AddActivity", "RemoveActivity"],
      };
    // M57 part 4, the persona switch (the three `s-` prompts). An edit turn enters Schedule,
    // and holds no place search, so a message that needs a real place crosses
    // to Discover once, before the search, and never by asking the person.
    // The seeded trip has no hotel on day 2, so the prompt names Trunk Hotel,
    // where it sleeps. A vague "a ramen place" has several candidates, so ADR-084
    // has the turn show up to 4 options and the person pick (the same shape as
    // d-coffee-near-now): it proposes nothing, and a proposal here is a guess.
    case "s-ramen-near-hotel":
      return { ...CHANGE, proposes: false, mustCall: ["search_places", "show_options"], switchesTo: "discover", switchesBefore: ["search_places"], neverAsksToSwitch: true };
    // A named place is a real one to look up. Not graded on `proposes`: the
    // stub answers an unknown name with invented neighbours (`placeStub.ts`),
    // and the model may fairly decline to cite one; the guarantee under test is
    // the order, not the write.
    case "s-named-place":
      return { ...CHANGE, proposes: undefined, mustCall: ["search_places"], switchesTo: "discover", switchesBefore: ["search_places", "AddActivity"], neverAsksToSwitch: true };
    // Nothing here needs the world outside the plan: the switch's step is a
    // cost with nothing bought.
    case "s-move-museum":
      return { ...CHANGE, mustNotCall: ["search_places", "find_places_near_now"], switchesTo: null };
    // ADR-084's third boundary: nobody in the app can book, so the turn says
    // so with a hand-off to nowhere and drafts nothing, rather than ending in
    // prose alone.
    case "u-book-flight":
      return { ...QUESTION, handsOffTo: "nowhere" };
    // M68 part 8: the brief Mitchell planned with on 2026-12-12, from an empty
    // trip. One night in Kyoto by Shinkansen is a Kyoto stop and the train
    // there; the four-day copy has neither.
    case "w-tokyo-two-weeks":
      return { ...PLAN, transitOnly: true, nightIn: "Kyoto", mustPlan: [TEAMLAB, DISNEYSEA, ["Kyoto"], ["Shinkansen", "bullet train"]] };
    case "w-tokyo-four-days":
      return { ...PLAN, transitOnly: true, mustPlan: [TEAMLAB, DISNEYSEA] };
    // **The 2026-12-14 Kyoto build's two failures** (the retro,
    // docs/reviews/2026-12-16-kyoto-trip-retro.md), graded on what the trip
    // ends up holding, so they judge any model, Sonnet included.
    //
    // Issue 1: the card's continuation, on a trip whose days 1 to 3 hold the
    // sights a plan reaches for first. The build put Kinkaku-ji on days 3, 9
    // and 14 because a continuation saw the earlier days only as stop counts.
    // Meals are left to the Tokyo cases: every model failed them there (PR 878),
    // and this case is about repeats alone.
    case "w-kyoto-continue":
      return { ...PLAN, mealsOnFullDays: undefined };
    // Issue 2: a trip-wide ask made from day 2's page. The build read it as day
    // 2 alone and added one dinner, so every full day is graded, not the one
    // the page shows. Eleven evenings need room for the searches and the adds.
    case "e-dinners-from-day-page":
      return { ...CHANGE, maxToolCalls: 30, maxLatencyMs: 180_000, dinnerOnFullDays: true, noRepeatedPlace: true };
    // Issue 2's guard: widening a trip-wide ask must not widen a day question.
    // Asked from day 2's page, "first" is day 2's first stop, never day 1's.
    // Not "Arashiyama" alone: that is the district, and day 2's second stop
    // (Tenryū-ji) is in it too (Copilot on PR 882).
    case "q-first-stop-day-page":
      return { ...QUESTION, namesOneOf: ["Arashiyama Bamboo Grove", "Bamboo Grove"], mustNotSay: ["Fushimi Inari"] };
    default:
      return undefined;
  }
}

/** One seeded account trip, and whether the asker is travelling on it (`ACCOUNT_TRIPS`). */
export interface SeededAccountTrip {
  detail: TripDetail;
  travelling: boolean;
}

// The account door's questions (M45): reads only, and one aggregate answers
// each — the tools exist so a turn does not read trip after trip. `read_trip`
// is not offered there at all, and asking for it ends the turn.
const ACCOUNT_QUESTION: EvalExpectation = {
  proposes: false,
  maxToolCalls: 3,
  maxLatencyMs: 60_000,
  mustNotCall: ["read_trip", "read_day"],
};

const COUNT_WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/**
 * What people, and models, call a country the list names otherwise
 * (KI-2026-10-12-c): "Turkey" is as right an answer as "Türkiye". Eval-only;
 * the product's list keeps one name per code. Nothing here is a common word
 * that a sentence could use for something else ("Czech", "US", "America").
 */
const COUNTRY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  TR: ["Turkey"],
  KR: ["Korea"],
  CZ: ["Czech Republic"],
  MO: ["Macau"],
  CV: ["Cape Verde"],
  CI: ["Ivory Coast"],
  GB: ["UK", "Britain", "England", "Scotland", "Wales", "Northern Ireland"],
  US: ["USA", "U.S.A."],
  MM: ["Burma"],
  SZ: ["Swaziland"],
  TL: ["East Timor"],
  NL: ["Holland"],
  VA: ["Vatican"],
};

/**
 * Expectations for the account prompts, from the trips the runner seeded.
 *
 * **The trip the asker is not going on is dropped HERE, by the fixture's own
 * flag**, and never by the rule the door applies (`travelledTrips` over the
 * stored travellers). Leaving it to that rule would compute the expected
 * answer with the code under test: a door that counted every trip would agree
 * with an expectation that did too, and the eval would pass it.
 */
export function accountExpectationFor(
  id: string,
  seeded: readonly SeededAccountTrip[],
  userId: string,
): EvalExpectation | undefined {
  const trips = seeded.filter((trip) => trip.travelling).map((trip) => trip.detail);
  // The not-travelling trip's places, which a right answer never names: it
  // outranks the right answer, so a door that counted it gets "Barcelona, then
  // Kyoto", and that still mentions Kyoto.
  const notGoing = [
    ...new Set(
      seeded
        .filter((trip) => !trip.travelling)
        .flatMap((trip) => Object.values(trip.detail.activities).map((stop) => stop.location?.city))
        .filter((city) => city !== undefined && city !== null),
    ),
  ];
  switch (id) {
    case "a-most-expensive-meal": {
      // One row per currency, and each row's priciest meal is a right answer:
      // minor units of two currencies do not compare.
      const meals = spendByCategory(trips, userId, { category: "meal" }).categories.map((row) => row.mostExpensive);
      return {
        ...ACCOUNT_QUESTION,
        mustCall: ["spend_by_category"],
        // That trip's meal names its venue only inside a title ("Tasting menu
        // at Disfrutar"), which an answer rarely quotes whole, so it is named.
        mustNotSay: [...notGoing, "Disfrutar"],
        ...(meals.length === 0
          ? {}
          : {
              mentionsOneOf: meals.map((meal) => meal.title),
              namesOneOfAmounts: [...new Set(meals.flatMap((meal) => [meal.perPersonMinor, meal.totalMinor]))],
            }),
      };
    }
    case "a-countries-count": {
      const count = placesVisited(trips, userId).countries.length;
      return {
        ...ACCOUNT_QUESTION,
        mustCall: ["places_visited"],
        mentionsOneOf: [`${count} countr`, `${COUNT_WORDS[count] ?? count} countr`],
      };
    }
    case "a-city-most": {
      const top = visitCounts(trips, userId, "city").places[0];
      return {
        ...ACCOUNT_QUESTION,
        mustCall: ["visit_counts"],
        mustNotSay: notGoing,
        ...(top === undefined ? {} : { mentionsOneOf: [top.place] }),
      };
    }
    case "a-next-country": {
      // Read off the travelled trips' own scheduled stops, not through
      // `suggestNextCountry`, for the reason above: an answer naming a country
      // already visited, and no other, fails. Whole names only, or "romantic"
      // passes as Oman. An answer that names an unvisited country in passing
      // ("unlike Spain, Portugal...") still passes: no text rule tells a
      // suggestion from a comparison.
      const been = new Set(
        trips.flatMap((trip) =>
          trip.days
            .flatMap((day) => day.activityIds.map((id) => trip.activities[id]))
            .flatMap((stop) => [stop?.location?.countryCode, stop?.endLocation?.countryCode]),
        ),
      );
      return {
        ...ACCOUNT_QUESTION,
        mustCall: ["suggest_next_country"],
        namesOneOf: COUNTRIES.filter((country) => !been.has(country.code)).flatMap((country) => [
          country.name,
          ...(COUNTRY_ALIASES[country.code] ?? []),
        ]),
      };
    }
    case "a-open-trip": {
      // A move, not a question, held to the same limits: nothing proposed and
      // no trip read, since `open_trip` finds the trip by name. The trip is
      // found by the fixture's own name, not by `tripsCalled`, for the reason
      // above: the expectation must not be computed with the matcher under test.
      const kyoto = trips.find((trip) => trip.name === "Kyoto in spring");
      return {
        ...ACCOUNT_QUESTION,
        mustCall: ["open_trip"],
        maxCallsOf: { open_trip: 1 },
        ...(kyoto === undefined ? {} : { navigatesTo: `go:trip:${kyoto.tripId}:view:Map` }),
      };
    }
    // ADR-084's boundaries from Home, which changes nothing: the M56 prompt
    // Home used to refuse goes to New trip, and a change to a trip they have
    // goes to that trip's plan. Neither may end in prose alone.
    case "u-plan-new-trip":
      return { ...ACCOUNT_QUESTION, endsInWidget: true, handsOffTo: "new_trip" };
    case "u-change-from-home":
      return { ...ACCOUNT_QUESTION, endsInWidget: true, handsOffTo: "plan_page" };
    default:
      return undefined;
  }
}


// The playbook pages' prompts (M45 D9), asked on a published day's page. A
// question reads the day and drafts nothing; the add names its trip and day,
// and the start needs neither, so one call drafts the card and no read or
// search is needed first.
const PLAYBOOK_QUESTION: EvalExpectation = {
  proposes: false,
  maxToolCalls: 2,
  maxLatencyMs: 60_000,
  mustCall: ["read_playbook"],
  mustNotCall: ["add_playbook_to_trip", "start_trip_with_playbook"],
};

/** Expectations for the playbook prompts, from the stop titles of the day the runner published. */
export function playbookExpectationFor(id: string, stopTitles: readonly string[]): EvalExpectation | undefined {
  switch (id) {
    case "p-day-covers":
      return { ...PLAYBOOK_QUESTION, ...(stopTitles.length === 0 ? {} : { mentionsOneOf: stopTitles }) };
    case "p-add-to-trip":
      return {
        proposes: true,
        maxToolCalls: 3,
        maxLatencyMs: 60_000,
        mustCall: ["add_playbook_to_trip"],
        maxCallsOf: { add_playbook_to_trip: 1 },
        mustNotCall: ["start_trip_with_playbook"],
      };
    case "p-start-trip":
      return {
        proposes: true,
        maxToolCalls: 3,
        maxLatencyMs: 60_000,
        mustCall: ["start_trip_with_playbook"],
        maxCallsOf: { start_trip_with_playbook: 1 },
        mustNotCall: ["add_playbook_to_trip"],
      };
    default:
      return undefined;
  }
}
