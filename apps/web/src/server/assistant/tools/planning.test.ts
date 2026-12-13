// The id-field transform, asserted on the DEFINITIONS.
//
// These four claims were `planningTools.test.ts`'s, made against
// `buildPlanningTools()` — a builder whose only remaining caller was that test
// (P3 deleted it, F-F02 one level down). Made against `PLANNING_TOOLS` they are
// claims about what a turn actually holds: `toolsFor(grant)` filters these same
// constants, so a schema that is right here cannot be wrong at the door.
//
// The rule they guard is ADR-015 Invariant 5 as it reaches a model: **the AI
// never handles a UUID.** `type` is dropped (implied by the tool name),
// `inject` fields (tripId) are dropped, `mint` fields (new ids) are dropped,
// and `ref` fields — an EXISTING day, activity or conflict — are swapped for a
// human `<entity>Ref` that `resolveBatch` resolves server-side. A schema that
// leaked one of those back would let a model write an id, which is the whole
// thing the manifest exists to prevent.
import { describe, expect, it } from "vitest";
import type { ZodTypeAny } from "zod";
import { witness } from "@/test-support/witness";
import { haversineKm, transferMinutes } from "@tc/domain";
import { newPlaceCache, newProposalBuffer } from "../deps";
import { aiToolsFor } from "../registry";
import { PLANNING_TOOLS, scheduleDayTool } from "./planning";

function byName(name: string) {
  const definition = PLANNING_TOOLS.find((tool) => tool.name === name);
  if (!definition) throw new Error(`${name} is missing from PLANNING_TOOLS`);
  return definition;
}

function shapeOf(name: string): Record<string, unknown> {
  return (byName(name).input as unknown as { shape: Record<string, unknown> }).shape;
}

// `registry.test.ts` already owns "one tool per BatchableCommand member" —
// asserting it here too would be the second statement of one fact, which is
// what F-F02 is about.
describe("the planning tools", () => {
  it("drops mint + inject id fields and swaps ref fields for <entity>Ref", () => {
    // AddActivity: activityId (mint) + dayId (ref) gone; dayRef present; no tripId/type.
    const add = shapeOf("AddActivity");
    expect(add).not.toHaveProperty("activityId");
    expect(add).not.toHaveProperty("dayId");
    expect(add).not.toHaveProperty("tripId");
    expect(add).toHaveProperty("dayRef");
    expect(add).toHaveProperty("title");
    // AddDay: dayId (mint) gone — nothing id-bearing left.
    expect(shapeOf("AddDay")).not.toHaveProperty("dayId");
    // MoveActivity: activityRef + dayRef, not activityId/toDayId.
    const move = shapeOf("MoveActivity");
    expect(move).toHaveProperty("activityRef");
    expect(move).toHaveProperty("dayRef");
    expect(move).toHaveProperty("position");
    expect(move).not.toHaveProperty("activityId");
    expect(move).not.toHaveProperty("toDayId");
    // RemoveDay -> dayRef; DismissConflict -> conflictRef; RemoveActivity -> activityRef.
    expect(shapeOf("RemoveDay")).toHaveProperty("dayRef");
    expect(shapeOf("DismissConflict")).toHaveProperty("conflictRef");
    expect(shapeOf("RemoveActivity")).toHaveProperty("activityRef");
  });

  // **What the transform must NOT drop.** `placeRef` (M9, KI-81) is the one
  // field the model is meant to supply *instead of* inventing a place, and the
  // transform above is subtractive — `omit` per id field — so the way it gets
  // lost is someone adding it to that list. It is not an id and it is not
  // server-supplied: the model cites a candidate number and the server resolves
  // it, which is the opposite direction from `dayRef`.
  it("keeps placeRef on the activity tools — the ref the model is asked FOR", () => {
    expect(shapeOf("AddActivity")).toHaveProperty("placeRef");
    expect(shapeOf("UpdateActivity")).toHaveProperty("placeRef");
  });

  // The cases above name the six commands that HAVE id fields, and naming them
  // is what makes them readable. It is also their limit: a thirteenth
  // `BatchableCommand` becomes a thirteenth planning tool with no edit in
  // `planning.ts` and none here, so an id field it exposed would sit outside
  // every assertion above with this file still green. The rule itself —
  // **the AI never handles a UUID** — is a claim about the whole set, so it is
  // asserted over the whole set.
  it("exposes no id-shaped field on any planning tool, including one added later", () => {
    const checked = witness("planning tool shapes");

    for (const tool of PLANNING_TOOLS) {
      const keys = Object.keys((tool.input as unknown as { shape: Record<string, unknown> }).shape);
      // `/Id$/` rather than the four field names spelled out: `MoveActivity`'s
      // ref field is `toDayId`, which a `(tripId|dayId|activityId|conflictId)`
      // list misses, and the rule is about the SHAPE of an id rather than about
      // today's vocabulary.
      expect(keys.filter((key) => /Id$/.test(key)), `${tool.name} must expose no id field`).toEqual([]);
      checked.tick();
    }

    // A loop over an empty (or mis-imported) registry asserts nothing and
    // passes — the vacuity this whole test is here to replace. The exact count
    // is `registry.test.ts`'s claim, not a second statement of it here.
    checked.atLeast(1);
  });

  // Built the way a turn builds it — `aiToolsFor` over the definitions, which
  // is what `buildPlanningTools()` was a second spelling of.
  it("records the model's raw intent (type + args), resolving nothing", async () => {
    const proposalBuffer = newProposalBuffer();
    const tools = aiToolsFor(PLANNING_TOOLS, { proposalBuffer });
    await tools.MoveActivity!.execute!({ activityRef: "Colosseum tour", dayRef: "day 2", position: 0 }, {
      toolCallId: "c1",
      messages: [],
      context: undefined,
    } as never);
    expect(proposalBuffer.collected()).toEqual([
      { type: "MoveActivity", args: { activityRef: "Colosseum tour", dayRef: "day 2", position: 0 } },
    ]);
  });

  // The trip's refusal reaches the model when it calls, not only the card at
  // the end — and the call is still collected, which the ledger's per-name
  // reconciliation depends on (askAnalytics.ts, `AskCollectedWrite`).
  it("answers a call the trip would refuse with the refusal, and still collects it", async () => {
    const proposalBuffer = newProposalBuffer((intents) =>
      intents.flatMap((intent, index) =>
        intent.type === "RemoveActivity" ? [{ index, noOp: false, message: "This trip has been deleted." }] : [],
      ),
    );
    const removed = await byName("RemoveActivity").invoke({ activityRef: "Colosseum tour" }, { proposalBuffer } as never);
    const added = await byName("AddDay").invoke({}, { proposalBuffer } as never);

    expect(removed).toEqual({ error: expect.stringMatching(/^Not queued/), reason: expect.stringContaining("This trip has been deleted.") });
    expect(added).toEqual({ queued: true, type: "AddDay" });
    expect(proposalBuffer.collected().map((intent) => intent.type)).toEqual(["RemoveActivity", "AddDay"]);
  });

  // ADR-060: a price is per person, and the model is told so where it writes
  // one. Derived, not hand-written: the text is the contract's `cost`
  // description, so a tool and the public API cannot describe it differently.
  it.each(["AddActivity", "UpdateActivity"])("tells the model %s's `cost` is the price for one person", (name) => {
    const cost = shapeOf(name)["cost"] as ZodTypeAny;
    expect(cost.description).toMatch(/^Price for one person\b/);
  });

  // The assistant's kindless AddActivity is stored as `pending` (`withDefaultKind`),
  // so the contract's "Omitted = `planned`", true on the public API, is wrong here:
  // a model that wants a settled stop would omit `kind` and flag every stop pending.
  it("tells the model an AddActivity without a kind is pending, not planned", () => {
    const add = shapeOf("AddActivity");
    const kind = (add["kind"] as ZodTypeAny).description ?? "";
    const mode = (add["mode"] as ZodTypeAny).description ?? "";
    expect(kind).toContain("Omitted = `pending`");
    expect(kind).not.toContain("Omitted = `planned`");
    // The contract's warning about the retired kinds stays: without it a model
    // sends `booked` or `travel` and spends a step on the refusal.
    expect(kind).toContain("`idea`, `hold`, `booked` — are refused on write");
    expect(kind).toContain("There is no `travel` kind");
    expect(mode).not.toMatch(/omitted `kind` is `planned`/);
  });

  it("AddActivity accepts a validated payload with no ids", () => {
    const parsed = (byName("AddActivity").input as unknown as ZodTypeAny).safeParse({
      title: "Lunch",
      dayRef: "day 1",
    });
    expect(parsed.success).toBe(true);
  });
});

// Decision 17: the model orders the places, the server sets the times. The
// failure this guards: a day whose stops are timed without regard to the
// meal slots, the transfer a hop needs, or the end of the day, so the plan
// comes back with a Tight transfer flag on every hop.
describe("schedule_day", () => {
  const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

  // Kyoto stops two kilometres apart, then Osaka (~43 km), then a place back in Osaka.
  const PLACES = [
    { name: "Kinkaku-ji", lat: 35.0394, lng: 135.7292 },
    { name: "Nishiki Market", lat: 35.005, lng: 135.7649 },
    { name: "Osaka Castle", lat: 34.6873, lng: 135.5262 },
    { name: "Dotonbori", lat: 34.6687, lng: 135.5013 },
    { name: "Universal Studios", lat: 34.6654, lng: 135.4323 },
  ];

  // What `deps.trip` holds of a day: the ids it lists and the activities by id.
  function tripOf(pace: "slow" | "balanced" | "packed" | null, existing: { start: string; end: string }[] = []) {
    const activities = Object.fromEntries(existing.map((timeWindow, i) => [`fixed-${i}`, { timeWindow }]));
    return { pace, days: [{ activityIds: Object.keys(activities) }, { activityIds: [] }], activities };
  }

  async function scheduled(pace: "slow" | "balanced" | "packed") {
    const placeCache = newPlaceCache();
    placeCache.add(PLACES);
    const proposalBuffer = newProposalBuffer();
    const result = await scheduleDayTool.invoke(
      {
        dayRef: "day 1",
        stops: [
          { placeRef: 1, kind: "visit", minutes: 120 },
          { placeRef: 2, kind: "meal", minutes: 60 },
          { placeRef: 3, kind: "visit", minutes: 90 },
          { placeRef: 4, kind: "meal", minutes: 90 },
          { placeRef: 5, kind: "visit", minutes: 240 },
        ],
      },
      { proposalBuffer, placeCache, trip: tripOf(pace) } as never,
    );
    const windows = proposalBuffer.collected().map((intent) => (intent.args as { timeWindow: { start: string; end: string } }).timeWindow);
    return { result, windows, intents: proposalBuffer.collected() };
  }

  it("sets times that hold the meal slots, leave the transfer each hop needs, and end by the day's end", async () => {
    const { result, windows } = await scheduled("balanced");

    // The fifth stop (4 h) cannot end by 22:00 after dinner, so it is left out and said so.
    expect(windows).toHaveLength(4);
    expect(result).toMatchObject({ queued: true, dropped: [5] });

    // Lunch is a midday stop, dinner an evening one.
    expect(minutesOf(windows[1]!.start)).toBeGreaterThanOrEqual(12 * 60);
    expect(minutesOf(windows[1]!.start)).toBeLessThanOrEqual(14 * 60);
    expect(minutesOf(windows[3]!.start)).toBeGreaterThanOrEqual(18 * 60 + 30);

    // Each hop leaves what the tight-transfer rule needs, at the rule's own speeds.
    for (let i = 0; i + 1 < windows.length; i++) {
      const km = haversineKm(PLACES[i]!, PLACES[i + 1]!);
      const gap = minutesOf(windows[i + 1]!.start) - minutesOf(windows[i]!.end);
      expect(gap, `hop ${i + 1}`).toBeGreaterThanOrEqual(transferMinutes(km, null));
    }
    // Kyoto to Osaka is rail: over an hour door to door, which a flat 15-minute gap would miss.
    expect(minutesOf(windows[2]!.start) - minutesOf(windows[1]!.end)).toBeGreaterThanOrEqual(64);

    // Nothing passes the day's end.
    expect(minutesOf(windows[3]!.end)).toBeLessThanOrEqual(22 * 60);
  });

  // Its own case, with a day that fits, so the slot bound is what fails and not
  // the stop count the full day above asserts first.
  it("holds a lunch to the midday slot even when the day reaches it early", async () => {
    const placeCache = newPlaceCache();
    placeCache.add(PLACES);
    const proposalBuffer = newProposalBuffer();
    await scheduleDayTool.invoke(
      { dayRef: "day 1", stops: [{ placeRef: 1, kind: "visit", minutes: 60 }, { placeRef: 2, kind: "meal", minutes: 60 }] },
      { proposalBuffer, placeCache, trip: tripOf("balanced") } as never,
    );
    const lunch = (proposalBuffer.collected()[1]!.args as { timeWindow: { start: string } }).timeWindow;
    expect(minutesOf(lunch.start)).toBeGreaterThanOrEqual(12 * 60);
  });

  it("starts a slow day later than a packed one", async () => {
    const slow = await scheduled("slow");
    const packed = await scheduled("packed");
    expect(minutesOf(slow.windows[0]!.start)).toBeGreaterThan(minutesOf(packed.windows[0]!.start));
  });

  it("queues each stop as an AddActivity on the day, titled by the place the server found", async () => {
    const { intents } = await scheduled("balanced");
    expect(intents[1]).toMatchObject({
      type: "AddActivity",
      args: { title: "Nishiki Market", dayRef: "day 1", kind: "planned", placeRef: 2, tags: ["meal"] },
    });
  });

  it("refuses a place the turn never searched, queueing nothing", async () => {
    const proposalBuffer = newProposalBuffer();
    const result = await scheduleDayTool.invoke(
      { dayRef: "day 1", stops: [{ placeRef: 9, kind: "visit", minutes: 60 }] },
      { proposalBuffer, placeCache: newPlaceCache(), trip: tripOf(null) } as never,
    );
    expect(result).toMatchObject({ error: expect.stringContaining("9") });
    expect(proposalBuffer.collected()).toEqual([]);
  });

  const VISIT = (placeRef: number) => ({ placeRef, kind: "visit" as const, minutes: 60 });

  // The failure this guards: a day with a Shinkansen or a check-in on it got
  // stops timed from the pace start, on top of the fixed point.
  it("starts after a timed stop the day already holds", async () => {
    const placeCache = newPlaceCache();
    placeCache.add(PLACES);
    const proposalBuffer = newProposalBuffer();
    await scheduleDayTool.invoke(
      { dayRef: "day 1", stops: [VISIT(1), VISIT(2)] },
      { proposalBuffer, placeCache, trip: tripOf("balanced", [{ start: "09:00", end: "11:00" }]) } as never,
    );
    const [first] = proposalBuffer.collected().map((intent) => (intent.args as { timeWindow: { start: string } }).timeWindow);
    expect(minutesOf(first!.start)).toBeGreaterThanOrEqual(11 * 60);
  });

  // A dropped stop or a refusal invites a retry of the day; the second call
  // must go after the first's stops, not restart at the pace start on top of them.
  it("times a second call for the same day after the stops the first one queued", async () => {
    const placeCache = newPlaceCache();
    placeCache.add(PLACES);
    const proposalBuffer = newProposalBuffer();
    const deps = { proposalBuffer, placeCache, trip: tripOf("balanced") } as never;
    await scheduleDayTool.invoke({ dayRef: "day 1", stops: [VISIT(1)] }, deps);
    await scheduleDayTool.invoke({ dayRef: "day 1", stops: [VISIT(2)] }, deps);
    const [a, b] = proposalBuffer.collected().map((intent) => (intent.args as { timeWindow: { start: string; end: string } }).timeWindow);
    expect(minutesOf(b!.start)).toBeGreaterThan(minutesOf(a!.end));
    // Another day is not held back by it.
    await scheduleDayTool.invoke({ dayRef: "day 2", stops: [VISIT(3)] }, deps);
    expect(proposalBuffer.collected()[2]!.args).toMatchObject({ timeWindow: { start: "09:00" } });
  });

  // The failure this guards: the retry's stop after an earlier stop got only
  // the pace buffer, so an hour of rail was left 15 minutes and the
  // tight-transfer rule flagged the assistant's own plan.
  it("leaves a second call's stop the travel from the first call's stop", async () => {
    const placeCache = newPlaceCache();
    placeCache.add(PLACES);
    const proposalBuffer = newProposalBuffer();
    const deps = { proposalBuffer, placeCache, trip: tripOf("balanced") } as never;
    await scheduleDayTool.invoke({ dayRef: "day 1", stops: [VISIT(1)] }, deps);
    await scheduleDayTool.invoke({ dayRef: "day 1", stops: [VISIT(3)] }, deps);
    const [a, b] = proposalBuffer.collected().map((intent) => (intent.args as { timeWindow: { start: string; end: string } }).timeWindow);
    const km = haversineKm(PLACES[0]!, PLACES[2]!);
    expect(minutesOf(b!.start) - minutesOf(a!.end)).toBeGreaterThanOrEqual(transferMinutes(km, null));
  });

  // The failure this guards: a refused stop is still collected, so its window
  // pushed the retry past a slot the proposal will not hold.
  it("does not count a refused stop's window as busy on the retry", async () => {
    const placeCache = newPlaceCache();
    placeCache.add(PLACES);
    // Refuses only the first collected intent.
    const proposalBuffer = newProposalBuffer(() => [{ index: 0, noOp: false, message: "overlaps the train" }]);
    const deps = { proposalBuffer, placeCache, trip: tripOf("balanced") } as never;
    const first = await scheduleDayTool.invoke({ dayRef: "day 1", stops: [VISIT(1)] }, deps);
    expect(first).toMatchObject({ error: expect.stringContaining("overlaps the train") });
    await scheduleDayTool.invoke({ dayRef: "day 1", stops: [VISIT(2)] }, deps);
    expect(proposalBuffer.collected()[1]!.args).toMatchObject({ timeWindow: { start: "09:00" } });
  });

  // The failure this guards: the result named only counts, so the model could
  // not place the transit leg it is asked for in a gap, and guessed a window.
  it("returns each kept stop's server-set times", async () => {
    const { result, windows } = await scheduled("balanced");
    expect(result).toMatchObject({
      queued: true,
      stops: windows.map((timeWindow, i) => ({ placeRef: i + 1, ...timeWindow })),
    });
  });

  // The failure this guards: stops 1..k-1 queued, the call answered with only
  // the refusal, and the retry the answer invites sent them a second time.
  it("names the stops already queued when the trip refuses one, so a retry does not repeat them", async () => {
    const placeCache = newPlaceCache();
    placeCache.add(PLACES);
    const proposalBuffer = newProposalBuffer((intents) => [{ index: 1, noOp: false, message: "overlaps the train" }].filter(() => intents.length > 1));
    const result = await scheduleDayTool.invoke(
      { dayRef: "day 1", stops: [VISIT(1), VISIT(2), VISIT(3)] },
      { proposalBuffer, placeCache, trip: tripOf("balanced") } as never,
    );
    expect(result).toMatchObject({ error: expect.stringContaining("overlaps the train") });
    expect((result as { error: string }).error).toMatch(/already queued[^.]*1[^.]*3/i);
    expect(proposalBuffer.collected()).toHaveLength(3);
  });

  it("does not take the backlog for a day", () => {
    expect(scheduleDayTool.input.safeParse({ dayRef: null, stops: [VISIT(1)] }).success).toBe(false);
    expect(scheduleDayTool.input.safeParse({ dayRef: "backlog", stops: [VISIT(1)] }).success).toBe(false);
    expect(scheduleDayTool.input.safeParse({ dayRef: "day 2", stops: [VISIT(1)] }).success).toBe(true);
  });
});
