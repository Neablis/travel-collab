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
import { newProposalBuffer } from "../deps";
import { aiToolsFor } from "../registry";
import { PLANNING_TOOLS } from "./planning";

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
