// AI planning tools derived from @tc/contracts command schemas (ADR-015,
// Invariant 5: tool schemas must be DERIVED, never hand-written duplicates).
//
// Each BatchableCommand member becomes one `defineTool` call. Its input schema
// is that command's schema TRANSFORMED by the id-field manifest (idFields.ts)
// so the AI never handles a UUID: `type` is dropped (implied by the tool name);
// `inject` fields (tripId) are dropped (server-injected); `mint` fields (new
// ids) are dropped (server-generated); `ref` fields (an EXISTING
// day/activity/conflict) are swapped for a human `<entity>Ref`. A tool call
// records the model's raw intent only — resolveBatch (batchResolver.ts) turns
// the ordered batch into concrete commands in one batch-aware pass, then
// commitProposal submits them as ONE atomic batch (ADR-013).
//
// `defineTool` is the envelope and this loop is the body: a thirteenth
// BatchableCommand becomes a thirteenth tool with no hand edit here, and
// therefore a thirteenth entry in the registry — and, since P2, a thirteenth
// member of every grant that reaches `itinerary`/`propose`. There is no list of
// command names in this file and there must never be one.
//
// The loop is a pass-through, deliberately: wrapping these definitions in
// anything that alters a schema or a `run` would be the reimplementation
// ADR-022 §4 rules out. `hiddenFromModel` below is not that: the command schema
// and its validation are untouched, and only the model's view of it is shorter.
import { z } from "zod";
import { BatchableCommand, type BatchableCommand as BatchableCommandType, type TimeWindow } from "@tc/contracts";
import { scheduleDay, type BusyWindow } from "@tc/domain";
import { ID_FIELDS, refParamName, type IdRole } from "@/server/assistant/idFields";
import { defineTool, type AnyAssistantTool } from "@/server/assistant/defineTool";
import { untrusted } from "@/server/assistant/prompt";
import type { TaskClass } from "@/server/assistant/taskClass";

// How to WRITE a money amount is said once per turn, in the instruction
// (`handleAskRequest.ts`, on every posture that can write or escalate to
// writing), not here. It used to be appended to AddActivity, UpdateActivity and
// SetTripBudget, so an edit turn read it three times on top of the
// instruction's own rule, on every step (contextBudget.test.ts).

const DESCRIPTIONS: Record<BatchableCommandType["type"], string> = {
  AddDay: "Add a new day to the trip (the server assigns its id).",
  RemoveDay: 'Remove an existing day (dayRef: "day N" or its dayId); its activities return to the backlog.',
  SetTripStartDate: "Set (or clear, with null) the trip's start date.",
  SetTripName: "Rename the trip.",
  SetTripDates: "Set the trip's date range; the server reconciles day count to match it.",
  AddActivity: `Add a new activity; place it on a day via dayRef ("day N") or leave it in the backlog.`,
  UpdateActivity: `Update fields on an existing activity (activityRef — its title or id). Omitted fields are unchanged, except that a new kind clears the details only another kind may carry (pendingReason off pending; mode, endLocation and flightNumber off transit).`,
  MoveActivity:
    'Move an activity (activityRef) to a different day (dayRef: "day N", a dayId, or null/backlog) and position.',
  RemoveActivity: "Remove an activity from the trip (activityRef — its title or id).",
  DismissConflict:
    "Dismiss an active conflict by its number in the context's `conflicts` list (conflictRef: e.g. 1). Only conflicts shown there can be dismissed.",
  SetTripCurrency: "Set the trip's currency (ISO 4217 code).",
  SetTripBudget: `Set (or clear, with null) the trip's budget.`,
};

/**
 * **What the model is not shown of a stop's place** (ADR-022 amendment
 * 2026-10-03). A confirmed coordinate arrives through `placeRef`, which the
 * server turns into `{ lat, lng, precision: "venue" }` itself, and a
 * model-claimed `precision` is stripped by `groundCitedPlaces` regardless. A
 * coordinate the model writes is NOT simply discarded, though: enrichment uses
 * it as a search HINT (`resolveOne` centres the geocoder on it when it sits in
 * the trip's region) and keeps it as the FALLBACK pin, reported `unverified`,
 * when the lookup finds nothing. Hiding them is a measured trade, so it is made
 * per place (Mitchell, 2026-10-04, on CodeRabbit's #312 finding):
 *
 * - **`location` — hidden.** A stop has a verified path (`search_places` →
 *   `placeRef`), and a place that path cannot find is usually one the model
 *   does not know either; no pin is more honest than a guessed one there.
 * - **`booking` — hidden (M44).** A confirmation code is the one field the
 *   assistant has no reason to read or write, and its schema alone took the
 *   edit step past the pre-split budget (contextBudget.test.ts). Still accepted if sent.
 * - **`endLocation` — `lat`/`lng` shown.** A transit leg's end has no
 *   `placeRef`, so the model's coordinate is its only fallback, and the ends
 *   are stations and airports a model mostly does know. ~120 tokens a step.
 *
 * `precision` is hidden on both: it is stripped from anything the model sends
 * regardless. So is `verified`, which enrichment writes and the model has no
 * business claiming either way (2026-11-03). `address` stays on both — it is how a place search cannot find
 * reaches the stop at all (the first live session's brewery). Everything here
 * is still accepted if sent.
 */
const HIDDEN_FROM_MODEL: Partial<Record<BatchableCommandType["type"], readonly string[]>> = {
  AddActivity: ["location.lat", "location.lng", "location.precision", "location.verified", "endLocation.precision", "endLocation.verified", "booking"],
  UpdateActivity: ["location.lat", "location.lng", "location.precision", "location.verified", "endLocation.precision", "endLocation.verified", "booking"],
};

/**
 * **Which planning commands a turn of each class is offered.**
 *
 * Absent from this map means every class, so a command earns a restriction and
 * never earns its way in — a new `BatchableCommand` member is offered
 * everywhere until somebody decides otherwise, which is the direction that
 * fails safe.
 *
 * **Only `plan` is narrowed, and now only by three commands.** A planning turn
 * is "fill out my days"; it has no business setting the trip's currency or
 * budget, or dismissing a conflict. Everything a plan might plausibly need is
 * kept, including both date commands — "plan me six days from March 3" is a
 * planning turn that has to set dates.
 *
 * **`SetTripName` was the fourth, and M9's KI-12 is why it is not.** This
 * comment used to end: *"A user who says 'plan me a trip and rename it to Japan
 * 2027' in one turn gets the plan and no rename… If it proves annoying, the fix
 * is to delete an entry here and nothing else."* It did not prove annoying; it
 * proved to be a **gate box**. KI-12 is *"the AI cannot leave a trip
 * half-planned"* — the headline flow finishing the job it advertises — and a
 * planning turn that cannot name the trip it just planned is precisely that
 * flow not finishing. The prediction was right and so was the remedy: one
 * deleted entry, and nothing else here.
 *
 * It does not, on its own, make a plan turn NAME anything. Being offered a tool
 * is not being told to use it; the instruction that does that lives in
 * `handleAskRequest.ts`, is conditioned on the trip being empty, and is why an
 * assistant does not rename a trip somebody has already put stops into (see
 * `TripStanding`).
 *
 * **What this does NOT claim.** Three fewer tools (17 -> 14) is a move within
 * the 10-30 band the published measurements call degraded, not out of it. The
 * larger lever would be the twelve-way command split itself, and that is
 * `@tc/contracts`' closed action space (ADR-015) — the property that makes the
 * model structurally unable to invent an operation — so it is not something to
 * trade away for a token count. This is the cut that costs nothing.
 *
 * **The dead end the fourth entry bought is still real for the other three**,
 * and still handled: the `propose` posture tells the model to say what it
 * cannot draft this turn and to ask again — the same branch a viewer's turn
 * uses — so a request to set a budget mid-plan degrades to one extra turn
 * rather than to a silent omission.
 */
const TASK_CLASSES_FOR: Partial<Record<BatchableCommandType["type"], readonly TaskClass[]>> = {
  SetTripCurrency: ["question", "edit", "compose"],
  SetTripBudget: ["question", "edit", "compose"],
  DismissConflict: ["question", "edit", "compose"],
};

const activityRefSchema = z
  .string()
  .min(1)
  .describe("An existing activity's exact title (as shown in the context) or its id.");

const conflictRefSchema = z
  .union([z.string(), z.number().int()])
  .describe("The conflict to dismiss, by its `ref` number in the context's `conflicts` list (e.g. 1). Never a raw conflict id.");

/**
 * What a `ref` day field is swapped for: a day as a person names one — "day 2",
 * a dayId, or the backlog.
 */
function dayRefSchema(backlog: "null" | "omit" | undefined): z.ZodTypeAny {
  const base = z
    .union([z.string(), z.number().int()])
    .nullable()
    .describe('A day as "day N" (1-based, e.g. "day 2"), a dayId, or "backlog"/null for the backlog.');
  // `omit` backlog fields are truly optional (a bare add = backlog); `null`
  // backlog fields must be stated (choose a day or the backlog).
  return backlog === "omit" ? base.optional() : base;
}

/**
 * The `ref` half of the id-field manifest: one field naming an EXISTING entity,
 * as the human reference the model is asked for in place of its id.
 */
function refSchemaFor(role: Extract<IdRole, { role: "ref" }>): z.ZodTypeAny {
  switch (role.entity) {
    case "activity":
      return activityRefSchema;
    case "day":
      return dayRefSchema(role.backlog);
    case "conflict":
      return conflictRefSchema;
  }
}

// Every write tool answers the same receipt, so the shape is stated once. It
// is a `literal(true)`, not a boolean: "queued" is the only thing a collect-only
// tool can truthfully say, and a schema that could also carry `false` would be
// a schema that admits a tool having done something.
//
// **Or the trip's refusal, as a result the model can act on** — the shape
// `insert_playbook_day` already answers with. A call the trip would refuse
// (an activity it does not have, a deleted trip) used to be told "queued" like
// any other, so the model went on as if it had worked and the proposal came
// back without it. Six writes on a deleted trip, each "queued", and nothing
// to show (2026-10-10).
const QueuedReceipt = z.union([
  z.object({ queued: z.literal(true), type: z.string() }),
  z.object({ error: z.string(), reason: z.string() }),
]);

const REFUSED =
  "Not queued: the trip refuses this change, for the reason given. Fix the call and try again, or tell the user why it can't be done.";

// **What the assistant's path does differently from the public API's**, said
// where the model reads it. A kindless AddActivity from the assistant is stored
// as `pending` (`withDefaultKind`, KI-86), so the contract's "Omitted =
// `planned`", true for an API caller, would have a model omit `kind` for a
// settled stop and flag it pending. The contract text stays the API's.
const ASSISTANT_FIELD_DOCS: Partial<Record<BatchableCommandType["type"], Record<string, string>>> = {
  AddActivity: {
    kind: "`planned` (settled: needs no booking, or is booked), `pending` (not settled yet; see `pendingReason`) or `transit` (a travel leg; see `mode`). There is no `travel` kind — travel is `kind: \"transit\"` plus `mode`. The kinds retired in M28 — `idea`, `hold`, `booked` — are refused on write: send `pending` for the first two and `planned` for `booked`. Omitted = `pending`, so send `planned` for every stop that is settled.",
    mode: "How a travel leg travels. Only allowed when `kind` is `transit`, so send `kind: \"transit\"` with it.",
  },
};

/**
 * One `BatchableCommand` member as one tool — the derivation ADR-015
 * invariant 5 requires, performed per command.
 *
 * The contract's own schema, with `type` and the server-supplied ids dropped
 * and each `ref` field swapped for a human reference, and a `run` that records
 * the model's raw intent in the turn's buffer. Nothing here names a command,
 * which is what makes the thirteenth one free.
 */
function planningToolFor(optionSchema: z.ZodObject<{ type: z.ZodLiteral<string> } & z.ZodRawShape>): AnyAssistantTool {
  const type = optionSchema.shape.type.value as BatchableCommandType["type"];

  let schema = optionSchema.omit({ type: true, tripId: true }) as unknown as z.ZodObject<z.ZodRawShape>;
  for (const [field, role] of Object.entries(ID_FIELDS[type]) as [string, IdRole][]) {
    const drop = { [field]: true } as Record<string, true>;
    if (role.role === "mint") {
      schema = schema.omit(drop) as unknown as z.ZodObject<z.ZodRawShape>;
    } else if (role.role === "ref") {
      schema = schema
        .omit(drop)
        .extend({ [refParamName(role.entity)]: refSchemaFor(role) }) as unknown as z.ZodObject<z.ZodRawShape>;
    }
  }

  for (const [field, doc] of Object.entries(ASSISTANT_FIELD_DOCS[type] ?? {})) {
    schema = schema.extend({ [field]: (schema.shape[field] as z.ZodType).describe(doc) }) as unknown as z.ZodObject<z.ZodRawShape>;
  }

  return defineTool({
    name: type,
    description: DESCRIPTIONS[type],
    domain: "itinerary",
    // Collect-only, and that is what `propose` means: the intent is recorded
    // and the loop ends. Nothing in the agent loop has a reachable path to an
    // event.
    effect: "propose",
    spend: "none",
    input: schema,
    output: QueuedReceipt,
    needs: ["proposalBuffer"] as const,
    minimumRole: "editor",
    taskClasses: TASK_CLASSES_FOR[type],
    hiddenFromModel: HIDDEN_FROM_MODEL[type],
    // The reason names what the model asked for and what the trip holds —
    // titles a collaborator wrote — so it reaches the model fenced, like every
    // other read of the trip. The instruction beside it is ours, and is not.
    taint: (result) => ("error" in result ? { ...result, reason: untrusted(result.reason) } : result),
    run: (args: Record<string, unknown>, deps) => {
      // Asked before collecting, and collected either way: a call that always
      // collects is what lets the ledger reconcile these calls by name
      // (askAnalytics.ts, `AskCollectedWrite`), and a refused intent is
      // dropped when the proposal is built, exactly as it always was.
      const refusal = deps.proposalBuffer.refusalOf({ type, args });
      deps.proposalBuffer.collect({ type, args });
      if (refusal !== null) {
        return { error: REFUSED, reason: refusal };
      }
      return { queued: true as const, type };
    },
  }) as unknown as AnyAssistantTool;
}

/**
 * One tool per `BatchableCommand` union member, keyed by type — MEASURED from
 * the contract rather than listed, which is what makes a thirteenth command a
 * thirteenth tool for free.
 *
 * Built once at module load rather than per turn. That is the second thing the
 * collector-as-dependency rule bought: with the collection injected, a
 * definition holds no per-turn state, so it is a constant.
 */
export const PLANNING_TOOLS: readonly AnyAssistantTool[] = (
  BatchableCommand.options as unknown as z.ZodObject<{ type: z.ZodLiteral<string> } & z.ZodRawShape>[]
).map(planningToolFor);

const SCHEDULE_DAY = "schedule_day";

const DAY_N = /^(?:day\s*)?(\d+)$/i;

/** The 1-based day a model's ref names, or null for any other kind of ref (an id, the backlog). */
function dayNumberOf(ref: unknown): number | null {
  const text = typeof ref === "number" ? String(ref) : typeof ref === "string" ? ref.trim() : "";
  const match = DAY_N.exec(text);
  return match === null ? null : Number(match[1]);
}

// The positions in a turn's buffer whose stop the trip refused. Such a stop
// stays collected (the retry must know what is queued), but its window is not
// the day's: the dry run drops it from the proposal, so a retry that counted it
// would be pushed past a slot nothing holds.
const refusedPositions = new WeakMap<object, Set<number>>();

const ScheduleDayInput = z.object({
  // Not `dayRefSchema`: that one also takes the backlog, and a timed stop on the backlog is no plan.
  dayRef: z.union([z.string().regex(DAY_N), z.number().int().positive()]).describe('The day to plan, as "day N" (1-based, e.g. "day 2").'),
  stops: z
    .array(
      z.object({
        placeRef: z.number().int().positive().describe("The `ref` of a candidate search_places returned this turn."),
        kind: z.enum(["visit", "meal"]).describe("`meal` for a lunch or dinner (it is timed into the meal slot); `visit` for anything else."),
        minutes: z.number().int().min(15).max(480).describe("How long the stop takes."),
      }),
    )
    .min(1)
    .max(12)
    .describe("The day's places in the order they are visited. Never write a time: the server sets every start and end."),
});

const ScheduleDayOutput = z.union([
  z.object({
    queued: z.literal(true),
    scheduled: z.number(),
    dropped: z.array(z.number()),
    // The times the server set, so a leg the model adds (a train, a flight) goes in a gap and not over a stop.
    stops: z.array(z.object({ placeRef: z.number(), start: z.string(), end: z.string() })),
  }),
  z.object({ error: z.string() }),
]);

/**
 * **The model orders a day's places and the server sets the times** (M68
 * decision 17): about 40 output tokens a stop where an `AddActivity` with its
 * own `timeWindow` costs about 200, and no plan the model times by hand can
 * trip `tight-transfer`, because `scheduleDay` leaves each hop what
 * `transferMinutes` says it needs.
 *
 * Hand-written, and not a second route to the trip: each stop is collected as
 * the same `AddActivity` intent the derived tool records, so grounding, the
 * trip's refusals and the approval card are the ones every write already has.
 * Its input carries no command field the contract owns — a ref, a kind and a
 * length — so there is nothing for it to drift from (`insert_playbook_day`'s
 * argument, ADR-042 decision 3).
 *
 * A stop the day has no room for is returned in `dropped` by its `placeRef`
 * and not queued, so the model tells the person rather than the day running
 * past its end.
 */
export const scheduleDayTool = defineTool({
  name: SCHEDULE_DAY,
  description:
    "Plan one day: give its places IN ORDER, each as a placeRef from search_places, a kind and how many minutes it takes. The server sets every time from the trip's pace, the meal slots and the travel each hop needs. It works around what the day already holds and returns each stop's times. Call it once per day; use AddActivity only for a stop with no place to search.",
  domain: "itinerary",
  effect: "propose",
  spend: "none",
  input: ScheduleDayInput,
  output: ScheduleDayOutput,
  needs: ["trip", "placeCache", "proposalBuffer"] as const,
  minimumRole: "editor",
  taskClasses: ["plan"],
  run: ({ dayRef, stops }, deps) => {
    const found = stops.map((stop) => deps.placeCache.get(stop.placeRef));
    const missing = stops.filter((_, index) => found[index] === null).map((stop) => stop.placeRef);
    if (missing.length > 0) {
      return { error: `Not queued: place ${missing.join(", ")} was not one of this turn's search results. Search for it first, then cite its ref.` };
    }
    // What the day already holds: its timed stops, and the ones this turn has
    // queued for it (a second call for the day goes after the first's).
    const day = dayNumberOf(dayRef);
    const busy: BusyWindow[] = [];
    for (const id of deps.trip.days[(day ?? 0) - 1]?.activityIds ?? []) {
      const timeWindow = deps.trip.activities[id]?.timeWindow;
      if (timeWindow) busy.push(timeWindow);
    }
    const refusedAt = refusedPositions.get(deps.proposalBuffer);
    for (const [position, intent] of deps.proposalBuffer.collected().entries()) {
      if (refusedAt?.has(position)) continue;
      const args = intent.args as { dayRef?: unknown; timeWindow?: TimeWindow | null; placeRef?: number };
      if (intent.type === "AddActivity" && args.timeWindow && dayNumberOf(args.dayRef) === day) {
        // The place it was queued at, so a stop after it is owed the travel.
        busy.push({ ...args.timeWindow, at: args.placeRef === undefined ? null : deps.placeCache.get(args.placeRef) });
      }
    }
    const windows = scheduleDay(
      stops.map((stop, index) => ({ kind: stop.kind, minutes: stop.minutes, at: found[index]! })),
      deps.trip.pace,
      busy,
    );
    const dropped: number[] = [];
    const kept: { placeRef: number; start: string; end: string }[] = [];
    let refused: string | null = null;
    for (const [index, stop] of stops.entries()) {
      const timeWindow = windows[index];
      if (timeWindow === null || timeWindow === undefined) {
        dropped.push(stop.placeRef);
        continue;
      }
      const args = {
        title: found[index]!.name,
        dayRef,
        kind: "planned",
        timeWindow,
        placeRef: stop.placeRef,
        ...(stop.kind === "meal" ? { tags: ["meal"] } : {}),
      };
      const refusal = deps.proposalBuffer.refusalOf({ type: "AddActivity", args });
      if (refusal !== null) refusedPositions.set(deps.proposalBuffer, (refusedPositions.get(deps.proposalBuffer) ?? new Set()).add(deps.proposalBuffer.collected().length));
      deps.proposalBuffer.collect({ type: "AddActivity", args });
      // Every stop is still collected: the ones before it are already in the
      // buffer, and the model's retry must know not to send them again.
      if (refusal !== null) refused ??= refusal;
      else kept.push({ placeRef: stop.placeRef, ...timeWindow });
    }
    if (refused !== null) {
      const queued = kept.map((stop) => stop.placeRef).join(", ");
      return { error: `${REFUSED} ${refused} Already queued, do not send again: ${queued === "" ? "none" : queued}.` };
    }
    return { queued: true as const, scheduled: kept.length, dropped, stops: kept };
  },
});
