import { describe, expect, it } from "vitest";
import type { Guest, TripDetail } from "@tc/contracts";
import { detectConflicts, hydrate, rollupCosts } from "@tc/domain";
import { tripDetailFactory, withCostRollups } from "@tc/factories";
import { newDayReadBudget, type AssistantDeps } from "@/server/assistant/deps";
import { MAX_DAYS_READ_PER_TURN } from "@/server/assistant/limits";
import { untrusted } from "@/server/assistant/prompt";
import {
  OVERVIEW_ABOVE_DAYS,
  findDays,
  readDay,
  readDayTool,
  readTrip,
  readTripForModel,
  readTripOverview,
  readTripTool,
  searchPlaybooksTool,
  type DayReadout,
  type ReadToolProblem,
  type TripOverviewReadout,
  type TripReadout,
} from "./read";

// ADR-060: a price is for one person. The read tools hand the model money, so
// they say so too — a "total cost" read as a group total would be priced
// again by however many people the model thinks are going.
describe("read tools describe money per person", () => {
  it.each([
    ["read_day", readDayTool.description],
    ["search_playbooks", searchPlaybooksTool.description],
  ])("%s says its cost is for one person", (_name, description) => {
    expect(description).toMatch(/for one person/);
  });
});

// Travellers spec §5 (invariant 7): a total prices a stop nobody picked for the
// travellers, so the model is told how many that is — or it would divide the
// total by every member and hand an adviser a share of the hotel.
describe("read_trip says who the totals are for", () => {
  it("reports the travellers alongside the members", () => {
    const trip = tripDetailFactory.build({
      members: [
        { userId: "u1", role: "owner" },
        { userId: "u2", role: "editor" },
        { userId: "u3", role: "suggester", travelling: false },
      ],
    });
    expect(readTrip(trip)).toMatchObject({ members: 3, travellers: 2 });
  });

  it("read_day says a stop nobody picked is priced for the travellers", () => {
    expect(readDayTool.description).toMatch(/travellers/);
  });

  // Mitchell, 2026-10-25 (KI-2026-10-05-e, superseding D5's floor): with
  // nobody travelling, a stop nobody picked costs nothing. Said outright, so
  // the model reads `travellers: 0` and a zero total as the rule and not as a
  // missing price, and does not invent a one-person price.
  it("read_trip says who travels, that a member may not, and that nobody travelling prices at zero", () => {
    expect(readTripTool.description).toMatch(/travellers/);
    expect(readTripTool.description).toMatch(/not travelling/);
    expect(readTripTool.description).toMatch(/at zero when nobody is travelling/);
    expect(readTripTool.description).not.toMatch(/at least one person/);
  });
});

// M56 D4: what the trip was created to feel like reaches the trip's assistant,
// at every length.
describe("read_trip says the trip's pace and tags", () => {
  it("in the per-day readout and in the overview", () => {
    const short = tripDetailFactory.build({ pace: "slow", tags: ["beach", "museum"] });
    expect(readTripForModel(short)).toMatchObject({ pace: "slow", tags: ["beach", "museum"] });
    const long = { ...tripThrough(repeat(OVERVIEW_ABOVE_DAYS + 1, ["Tokyo"])), pace: "packed" as const, tags: ["nightlife" as const] };
    expect(readTripForModel(long)).toMatchObject({ pace: "packed", tags: ["nightlife"] });
  });
});

// Guests spec P2: the totals the read recosts (overlayMembers) price members
// AND guests, so the headcounts the readouts report must count both — a
// `travellers: 2` beside a `tripCostTotal` priced for 3 would make the model
// divide by the wrong headcount (part-2 review M1).
describe("read tools count guests among the travellers", () => {
  const guest = (name: string): Guest => ({
    guestId: `guest_${name.toLowerCase()}`,
    tripId: "00000000-0000-4000-8000-000000000000",
    name,
    travelling: true,
    linkedUserId: null,
    createdBy: "u1",
    createdAt: "2026-10-15T00:00:00.000Z",
  });

  const trip = tripDetailFactory.build({
    members: [
      { userId: "u1", role: "owner" },
      { userId: "u2", role: "editor" },
    ],
  });

  const oneDay = tripDetailFactory.build(
    {
      members: [
        { userId: "u1", role: "owner" },
        { userId: "u2", role: "editor" },
      ],
    },
    { transient: { dayCount: 1, activitiesPerDay: 1, costed: true } },
  );

  it("read_trip counts a guest toward travellers", () => {
    expect(readTrip(trip, [guest("Baby")])).toMatchObject({ members: 2, travellers: 3 });
  });

  it("read_trip's overview counts a guest toward travellers", () => {
    const long = tripThrough(repeat(OVERVIEW_ABOVE_DAYS + 1, ["Tokyo"]));
    const without = readTripOverview(long) as TripOverviewReadout;
    const withGuest = readTripOverview(long, [guest("Baby")]) as TripOverviewReadout;
    expect(withGuest.travellers).toBe(without.travellers + 1);
  });

  it("read_day prices a stop nobody picked for travellers including the guest", () => {
    const day = readDay(oneDay, 1, [guest("Baby")]);
    if ("error" in day) throw new Error(day.error);
    expect(day.stops).toHaveLength(1);
    expect(day.stops[0]!.headcount).toBe(3);
  });

  // The turn's path: the guests ride on the deps the turn loads, and the tool
  // reads them there — this is the assistant's answer, not just the readout.
  it("the read_trip tool counts the turn's guests", async () => {
    const readout = (await readTripTool.invoke(
      {},
      { trip, guests: [guest("Baby")] } as unknown as AssistantDeps,
    )) as TripReadout;
    expect(readout).toMatchObject({ members: 2, travellers: 3 });
  });

  it("the read_day tool counts the turn's guests in a stop's headcount", async () => {
    const readout = (await readDayTool.invoke(
      { days: 1 },
      {
        trip: oneDay,
        guests: [guest("Baby")],
        scope: { kind: "trip" },
        readBudget: newDayReadBudget(15),
      } as unknown as AssistantDeps,
    )) as DayReadout;
    expect(readout.stops).toHaveLength(1);
    expect(readout.stops[0]!.headcount).toBe(3);
  });
});
// used rather than rebuilding it as `cost × travellers` — wrong for any stop
// with picks, and wrong twice when a pick is not travelling (D6: it counts).
describe("read_day reports the headcount each stop is priced for", () => {
  const trip = tripDetailFactory.build(
    {
      members: [
        { userId: "u1", role: "owner" },
        { userId: "u2", role: "editor" },
        { userId: "u3", role: "editor" },
        { userId: "u4", role: "suggester", travelling: false },
      ],
    },
    { transient: { dayCount: 1, activitiesPerDay: 2, costed: true } },
  );
  const [pickedId, nobodyId] = trip.days[0]!.activityIds;
  trip.activities[pickedId!]!.participants = ["u1", "u4"];
  // The factory rolled up before the pick existed; roll up again so
  // `costSubtotal` is what the projection would hold for this trip.
  trip.days[0]!.costSubtotal = rollupCosts(trip, 3).dayCostSubtotals[0]!;
  const day = readDay(trip, 1);
  if ("error" in day) throw new Error(day.error);

  it("counts the picks, a picked non-traveller included, and every traveller when nobody is picked", () => {
    expect(trip.activities[nobodyId!]!.participants).toEqual([]);
    expect(day.stops.map((stop) => stop.headcount)).toEqual([2, 3]);
  });

  it("is the multiplier the day's costSubtotal used", () => {
    const sum = day.stops.reduce((total, stop) => total + stop.cost!.amountMinor * stop.headcount!, 0);
    expect(sum).toBe(day.costSubtotal);
  });

  it("read_day tells the model to read the totals rather than recompute them", () => {
    expect(readDayTool.description).toMatch(/headcount/);
    expect(readDayTool.description).toMatch(/costSubtotal/);
  });
});

// M44 (ADR-086 decision 2): a model's context is a leak path a viewer's
// permissions never see, and an assistant takes only paths the user could, so
// the model learns THAT a stop is booked and with whom, never the code or link
// — whatever role is asking.
describe("read_day on a guessed location", () => {
  // KI-2026-11-04: without it the model gives its own guess back as where the stop is.
  it("says a location no geocoder confirmed is unconfirmed, and says nothing of one that was", async () => {
    const trip = tripDetailFactory.build({}, { transient: { dayCount: 1, activitiesPerDay: 2 } });
    const [guessed, known] = trip.days[0]!.activityIds;
    const at = { name: "Cochon", lat: 29.94, lng: -90.07 };
    trip.activities[guessed!] = {
      ...trip.activities[guessed!]!,
      location: { ...at, verified: false },
      endLocation: { name: "Elsewhere", lat: 30.0, lng: -90.1, verified: false },
    };
    trip.activities[known!] = { ...trip.activities[known!]!, location: at, endLocation: { ...at, name: "Elsewhere" } };
    const { stops } = (await readDayTool.invoke(
      { days: 1 },
      { trip, guests: [], scope: { kind: "trip" }, readBudget: newDayReadBudget(15) } as unknown as AssistantDeps,
    )) as DayReadout;
    expect(stops.map((s) => s.location?.unconfirmed)).toEqual([expect.stringMatching(/a guess/), undefined]);
    // A leg's destination is read through the same `placeReadout`, and a guess
    // there is no more confirmed for being the end of the leg.
    expect(stops.map((s) => s.endLocation?.unconfirmed)).toEqual([expect.stringMatching(/a guess/), undefined]);
  });
});

describe("read_day on a booked stop", () => {
  const trip = tripDetailFactory.build({}, { transient: { dayCount: 1, activitiesPerDay: 1 } });
  const id = trip.days[0]!.activityIds[0]!;
  trip.activities[id] = {
    ...trip.activities[id]!,
    booking: { confirmation: "XK29QP", provider: "Opentable", url: "https://example.com/r/1" },
  };
  const read = async () =>
    (await readDayTool.invoke(
      { days: 1 },
      { trip, guests: [], scope: { kind: "trip" }, readBudget: newDayReadBudget(15) } as unknown as AssistantDeps,
    )) as DayReadout;

  it("says it is booked and with whom, the provider fenced as untrusted", async () => {
    const stop = (await read()).stops[0]!;
    expect(stop.booked).toBe(true);
    expect(stop.provider).toBe(untrusted("Opentable"));
  });

  it("never carries the confirmation code or the link", async () => {
    expect(JSON.stringify(await read())).not.toMatch(/XK29QP|example\.com/);
  });

  it("says not booked, with no provider, for a stop without a booking", async () => {
    const bare = tripDetailFactory.build({}, { transient: { dayCount: 1, activitiesPerDay: 1 } });
    const day = (await readDayTool.invoke(
      { days: 1 },
      { trip: bare, guests: [], scope: { kind: "trip" }, readBudget: newDayReadBudget(15) } as unknown as AssistantDeps,
    )) as DayReadout;
    expect(day.stops[0]).toMatchObject({ booked: false, provider: null });
  });
});

/**
 * A trip whose day N's stops are in the cities `days[N - 1]` names, in time
 * order (the factory's hourly ladder) — `[]` is an empty day. Rolled up again
 * after the edit, so every subtotal is what the projection would hold.
 */
function tripThrough(days: readonly (readonly string[])[]): TripDetail {
  const trip = tripDetailFactory.build(
    {},
    { transient: { dayCount: days.length, activitiesPerDay: 3, located: true, costed: true, startDate: "2027-04-01" } },
  );
  trip.days = trip.days.map((day, index) => {
    const cities = days[index]!;
    day.activityIds.forEach((id, i) => {
      const city = cities[i];
      if (city !== undefined) trip.activities[id] = { ...trip.activities[id]!, location: { name: `${city} stop`, city, lat: 35, lng: 139 } };
      else delete trip.activities[id];
    });
    return { ...day, activityIds: day.activityIds.slice(0, cities.length) };
  });
  const { dayCostSubtotals, tripCostTotal } = rollupCosts(trip, 1);
  trip.days = trip.days.map((day, i) => ({ ...day, costSubtotal: dayCostSubtotals[i] ?? 0 }));
  trip.tripCostTotal = tripCostTotal;
  return trip;
}

const repeat = <T,>(n: number, value: T): T[] => Array.from({ length: n }, () => value);

// 22 days, past the line: Tokyo, a travel day to Kyoto, Kyoto with a Nara day
// trip that comes back for dinner, an empty day, and Tokyo again.
const LONG = tripThrough([
  ...repeat(5, ["Tokyo", "Tokyo"]), // 1-5
  ["Tokyo", "Kyoto"], // 6: travel day
  ...repeat(3, ["Kyoto"]), // 7-9
  ["Kyoto", "Nara", "Kyoto"], // 10: day trip
  ...repeat(2, ["Kyoto"]), // 11-12
  [], // 13: empty
  ...repeat(9, ["Tokyo"]), // 14-22: a repeat visit
]);

describe("read tools on a trip priced in more than one currency", () => {
  const EURO = (amountMinor: number) => [{ amountMinor, currency: "EUR" }];

  it("list other currencies beside every total they are left out of, and sum them across a long trip's stay", () => {
    const priced = (days: number) => {
      const trip = tripThrough(repeat(days, ["Tokyo", "Tokyo"]));
      for (const day of trip.days.slice(0, 2)) {
        const id = day.activityIds[0]!;
        trip.activities[id] = { ...trip.activities[id]!, participants: ["u1"], cost: { amountMinor: 5000, currency: "EUR" } };
      }
      return withCostRollups(trip);
    };
    const short = readTrip(priced(3));
    expect([short.otherCosts, ...short.days.map((d) => d.otherCosts)]).toEqual([EURO(10_000), EURO(5000), EURO(5000), undefined]);
    expect(readDay(priced(3), 1)).toMatchObject({ otherCosts: EURO(5000) });
    const long = readTripOverview(priced(OVERVIEW_ABOVE_DAYS + 1));
    expect([long.otherCosts, long.segments.map((s) => s.otherCosts)]).toEqual([EURO(10_000), [EURO(10_000)]]);
    expect(readTripTool.output.parse(short)).toMatchObject({ otherCosts: EURO(10_000) });
  });
});

describe("read_trip on a long trip", () => {
  // The line itself, from both sides: at OVERVIEW_ABOVE_DAYS the model gets
  // exactly what it always got, one day past it the overview.
  it("is the per-day readout, byte for byte, up to the line, and the overview past it", () => {
    const atLine = tripThrough(repeat(OVERVIEW_ABOVE_DAYS, ["Tokyo"]));
    expect(JSON.stringify(readTripForModel(atLine))).toBe(JSON.stringify(readTrip(atLine)));
    const past = readTripForModel(tripThrough(repeat(OVERVIEW_ABOVE_DAYS + 1, ["Tokyo"])));
    expect(past).not.toHaveProperty("days");
    expect(past).toHaveProperty("segments");
  });

  // The travel-day rule, and the reason it is the rule: a day sits in the city
  // it ENDS in, so a travel day opens the next city, a day trip that comes
  // back does not split the stay, and a repeat visit is its own segment.
  it("cuts the trip into runs of days by the city each day ends in", () => {
    const overview = readTripForModel(LONG) as TripOverviewReadout;
    expect(overview.segments.map(({ days, city, alsoTouches }) => ({ days, city, alsoTouches }))).toEqual([
      { days: "1–5", city: "Tokyo", alsoTouches: [] },
      { days: "6–12", city: "Kyoto", alsoTouches: ["Tokyo", "Nara"] },
      { days: "13", city: null, alsoTouches: [] },
      { days: "14–22", city: "Tokyo", alsoTouches: [] },
    ]);
    expect(overview.emptyDays).toBe("13");
  });

  // One segment per day is what makes the sums honest: a travel day counted in
  // both cities would make the segments add up to more than the trip.
  it("puts every day in exactly one segment, so the segments add up to the trip", () => {
    const overview = readTripForModel(LONG) as TripOverviewReadout;
    const sum = (field: "stops" | "costSubtotal") => overview.segments.reduce((total, s) => total + s[field], 0);
    expect(sum("stops")).toBe(overview.stopCount);
    expect(overview.stopCount).toBe(LONG.days.reduce((n, day) => n + day.activityIds.length, 0));
    expect(sum("costSubtotal")).toBe(LONG.tripCostTotal);
  });

  // A conflict on no day — over-budget's subject is the trip — has no
  // `read_day` to be read from, so the overview is the only place it can be.
  it("carries in full the conflicts that touch no day, and counts the rest", () => {
    const trip = structuredClone(LONG);
    const [onDay8] = trip.days[7]!.activityIds;
    trip.conflicts = [
      { id: "c1", kind: "time-overlap", severity: "warn", subjects: [onDay8!], description: "clash", resolutions: [] },
      { id: "c2", kind: "over-budget", severity: "warn", subjects: [trip.tripId], description: "Trip total exceeds the budget by ¥9,000.", resolutions: ["Raise the budget"] },
    ];
    const overview = readTripForModel(trip) as TripOverviewReadout;
    expect(overview.conflicts).toEqual({ "time-overlap": 1, "over-budget": 1 });
    expect(overview.tripWideConflicts.map(({ kind, description }) => ({ kind, description }))).toEqual([
      { kind: "over-budget", description: "Trip total exceeds the budget by ¥9,000." },
    ]);
  });

  // M68 decision 8: the plan turn reads its own tight transfers here and fixes them.
  // The conflict comes from the real rule, so deleting the rule fails this test.
  it("read_day carries a tight transfer the rule detects on its day, with the minutes the words name", () => {
    const trip = structuredClone(LONG);
    const [first, second] = trip.days[5]!.activityIds;
    const stop = (id: string, name: string, lat: number, lng: number, start: string, end: string) => {
      trip.activities[id] = { ...trip.activities[id]!, anchors: [], location: { name, lat, lng }, timeWindow: { start, end } };
    };
    stop(first!, "Shibuya", 35.658, 139.7016, "10:00", "11:00");
    stop(second!, "Asakusa", 35.7148, 139.7967, "11:10", "12:00");
    trip.conflicts = detectConflicts(hydrate(trip)).filter((c) => c.kind === "tight-transfer");
    const day = readDay(trip, 6, []);
    if ("error" in day) throw new Error(day.error);
    expect(day.conflicts).toEqual([{ ref: 1, kind: "tight-transfer", description: expect.stringContaining("about 34 min by transit") }]);
    expect((readTripForModel(trip) as TripOverviewReadout).conflicts).toEqual({ "tight-transfer": 1 });
  });

  it("tells the model where to go next, in a field nobody can type into", () => {
    const overview = readTripForModel(LONG) as TripOverviewReadout;
    expect(overview.overview).toMatch(/find_days/);
    expect(overview.overview).toMatch(/read_day/);
    expect(readTripTool.description).toMatch(/find_days/);
  });
});

describe("find_days", () => {
  it("names the days that touch a city, a travel day included, however read_trip fenced it", () => {
    expect(findDays(LONG, { city: "Kyoto" })).toEqual({ count: 7, days: [6, 7, 8, 9, 10, 11, 12] });
    expect(findDays(LONG, { city: untrusted("nara") })).toEqual({ count: 1, days: [10] });
  });

  it("ANDs its filters", () => {
    expect(findDays(LONG, { city: "Tokyo", fromDay: 6, toDay: 15 })).toEqual({ count: 3, days: [6, 14, 15] });
    expect(findDays(LONG, { empty: true })).toEqual({ count: 1, days: [13] });
    expect(findDays(LONG, { empty: false, fromDay: 12, toDay: 14 }).days).toEqual([12, 14]);
  });

  it("filters on what a day's stops still need: a tag, a booking, a conflict", () => {
    const trip = structuredClone(LONG);
    const [onDay3] = trip.days[2]!.activityIds;
    const [onDay8] = trip.days[7]!.activityIds;
    trip.activities[onDay3!] = { ...trip.activities[onDay3!]!, tags: ["meal"] };
    trip.activities[onDay8!] = { ...trip.activities[onDay8!]!, kind: "pending", pendingReason: "book" };
    trip.conflicts = [
      { id: "c1", kind: "time-overlap", severity: "warn", subjects: [onDay8!], description: "clash", resolutions: [] },
    ];
    expect(findDays(trip, { tag: "meal" }).days).toEqual([3]);
    expect(findDays(trip, { toBook: true }).days).toEqual([8]);
    expect(findDays(trip, { hasConflicts: true }).days).toEqual([8]);
  });

  it("reads a date range off the days' own dates", () => {
    const trip = structuredClone(LONG);
    trip.days = trip.days.map((day, i) => ({ ...day, date: `2027-05-${String(i + 1).padStart(2, "0")}` }));
    expect(findDays(trip, { fromDate: "2027-05-20", toDate: "2027-05-21" }).days).toEqual([20, 21]);
  });
});

describe("the per-turn read cap", () => {
  const trip = tripThrough(repeat(30, ["Tokyo"]));
  const read = (budget: ReturnType<typeof newDayReadBudget>, days: number | number[]) =>
    readDayTool.invoke({ days }, { trip, scope: { kind: "trip" }, readBudget: budget } as unknown as AssistantDeps);

  // Fifteen distinct days across the turn's calls, and then a refusal the
  // model can act on — a RESULT, never a throw, so the turn carries on.
  it("reads fifteen distinct days across calls, then refuses the next one by name", async () => {
    const budget = newDayReadBudget(MAX_DAYS_READ_PER_TURN);
    for (const batch of [[1, 2, 3, 4, 5], [6, 7, 8, 9, 10], [11, 12, 13, 14, 15]]) {
      const { days } = (await read(budget, batch)) as { days: (DayReadout | ReadToolProblem)[] };
      expect(days.every((entry) => !("error" in entry))).toBe(true);
    }
    const refused = (await read(budget, 16)) as ReadToolProblem;
    expect(refused.error).toMatch(/Day 16 was not read/);
    expect(refused.error).toMatch(/find_days/);
  });

  // A day already read is already in the history: reading it again costs the
  // turn nothing new, and neither does a day that does not exist.
  it("does not count a day twice, or a day out of range at all", async () => {
    const budget = newDayReadBudget(2);
    const outcomes = async (days: number[]) =>
      ((await read(budget, days)) as { days: (DayReadout | ReadToolProblem)[] }).days.map((entry) =>
        "error" in entry ? entry.error.slice(0, 18) : entry.day,
      );
    // Day 99 is out of range: refused for that, and not charged.
    expect(await outcomes([1, 99])).toEqual([1, "This trip has 30 d"]);
    expect(await outcomes([2, 3])).toEqual([2, "Day 3 was not read"]);
    // At the cap, the days already read still come back.
    expect(await outcomes([1, 2])).toEqual([1, 2]);
    expect(budget.read()).toBe(2);
  });
});

// The 2026-12-14 Kyoto build (docs/plans/2026-12-17-no-repeats-and-whole-trip-asks.md,
// part 1): a continuation turn saw the earlier days only as stop counts, and put
// Kinkaku-ji on days 3, 9 and 14. So each day says what is on it.
describe("read_trip names what is on each day", () => {
  /** Day 1: lunch, a train, then a temple, out of time order; day 2: only the hotel; day 3 empty. */
  function kyoto(): TripDetail {
    const trip = tripThrough([["Kyoto", "Kyoto", "Kyoto"], ["Kyoto"], []]);
    const [lunch, train, temple] = trip.days[0]!.activityIds;
    const [hotel] = trip.days[1]!.activityIds;
    const set = (id: string | undefined, over: Record<string, unknown>) => (trip.activities[id!] = { ...trip.activities[id!]!, ...over } as never);
    set(lunch, { title: "Nishiki Market", tags: ["meal"], timeWindow: { start: "12:00", end: "13:00" } });
    set(train, { title: "Kyoto Station", kind: "transit", mode: "train", timeWindow: { start: "08:00", end: "08:30" } });
    set(temple, { title: "Kinkaku-ji", tags: ["sight"], timeWindow: { start: "10:00", end: "11:00" } });
    set(hotel, { title: "Hotel Granvia Kyoto", tags: ["lodging"], timeWindow: null });
    return trip;
  }

  it("lists each day's stops by title in time order, leaving out travel legs and the hotel", () => {
    expect(readTrip(kyoto()).days.map((day) => day.stops)).toEqual([["Kinkaku-ji", "Nishiki Market"], [], []]);
  });

  it("fences every title the model reads, as it fences a city", async () => {
    const readout = (await readTripTool.invoke({}, { trip: kyoto(), guests: [] } as unknown as AssistantDeps)) as TripReadout;
    expect(readout.days[0]!.stops).toEqual([untrusted("Kinkaku-ji"), untrusted("Nishiki Market")]);
  });

  it("says so in its description, so a continuation knows it can see what is planned", () => {
    expect(readTripTool.description).toMatch(/stop titles/);
  });

  // Every turn sees this description, an edit included, and a place the person
  // names stays their call (Mitchell, 2026-12-16): "add Nishiki Market again on
  // day 6" must not meet an absolute rule. Review of PR 884.
  it("asks not to repeat a place unless the person asks, and never forbids it outright", () => {
    expect(readTripTool.description).toMatch(/repeat one only if asked/);
    expect(readTripTool.description).not.toMatch(/never plan/i);
  });

  // Past the line the overview has no days, so it lists the places instead:
  // each once, with the days it is on, capped like its other lists.
  it("lists each place once in the overview, with its days, and counts what the cap left out", () => {
    const long = tripThrough([...repeat(OVERVIEW_ABOVE_DAYS, ["Kyoto"]), ["Kyoto"]]);
    long.days.forEach((day, index) => {
      const id = day.activityIds[0]!;
      long.activities[id] = { ...long.activities[id]!, title: index === 2 || index === 8 ? "Kinkaku-ji" : `Sight ${index + 1}` };
    });
    const overview = readTripForModel(long) as TripOverviewReadout;
    expect(overview.placesOnTrip).toContainEqual({ name: "Kinkaku-ji", days: "3, 9" });
    expect(overview.placesOnTrip.filter((place) => place.name === "Kinkaku-ji")).toHaveLength(1);
    expect(overview.placesOmitted).toBe(0);
  });

  // Copilot on PR 884: the trip above never reaches the cap. Sixty-one places,
  // the first of them planned again after the cap is reached: the sixty kept
  // are the first planned, the one past them is counted, and a kept place
  // still lists every day it is on.
  it("keeps the first sixty places past the cap, counts the rest, and keeps a kept place's later days", () => {
    const long = tripThrough(repeat(62, ["Kyoto"]));
    long.days.forEach((day, index) => {
      const id = day.activityIds[0]!;
      long.activities[id] = { ...long.activities[id]!, title: index === 61 ? "Sight 1" : `Sight ${index + 1}` };
    });
    const overview = readTripForModel(long) as TripOverviewReadout;
    expect(overview.placesOnTrip.map((place) => place.name)).toEqual(Array.from({ length: 60 }, (_, i) => `Sight ${i + 1}`));
    expect(overview.placesOmitted).toBe(1);
    expect(overview.placesOnTrip[0]).toEqual({ name: "Sight 1", days: "1, 62" });
  });
});
