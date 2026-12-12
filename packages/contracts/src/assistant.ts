import { z } from "zod";
import { ActivityTagDescribed } from "./activity.ts";
import { PageDoc } from "./pageDoc.ts";
import { BatchableCommand } from "./trip.ts";
import { TRIP_VIEWS } from "./tripViews.ts";

// ---------------------------------------------------------------------------
// The `/ask` stream's envelope (KI-22, M9 Phase 0 P6).
//
// A turn's OUTCOME rides out on the stream's final chunk as the AI SDK's
// `messageMetadata`. Until this file existed it was an object literal in
// `handleAskRequest.ts` and a set of `typeof` guards in `apiClient.ts`, which
// is not a contract: it is two files agreeing, with nothing that fails when
// they stop. The key names and the `composeError` string cross the wire, so
// they live here (AGENTS.md invariant 5), the server builds against them and
// the client PARSES through them.
//
// Parse, not cast, and the reason is sharper than tidiness: `commands` go
// straight back to `/ask/apply` and `content` goes straight into the editor.
// This is the rule `defineTool`'s required `output` schema applies to tool
// results (KI-9), at the one boundary in the `/ask` path that P1–P5 left.
//
// **`simulated` is deliberately NOT a member of this union.** KI-22 named it
// as part of the old `/api/trips/:id/ai` envelope, and on `/ask` it is a
// response HEADER (`SIMULATED_HEADER` below) set before a byte of the stream —
// so a turn that fails mid-answer is still badged. A stream-metadata field
// rides the FINAL chunk, which on that failure path never arrives; folding
// `simulated` into this schema would reintroduce exactly the bug the header
// exists to prevent. What KI-22 was really complaining about is ownership, not
// transport, and the header's NAME gets the same treatment as the keys below.
// ---------------------------------------------------------------------------

/**
 * The header `/ask` sets on every turn, naming the `simulated` verdict on the
 * wire so the client stops deriving it from the model's own prose.
 *
 * Task 5's client matched the sentence "AI is switched off on this deployment"
 * to decide whether to show the Simulated badge, because the stream carried no
 * flag. That is a display concern derived from generated text — the same
 * anti-pattern `docs/milestones/M18-stop-kind.md` rejects for parsing `kind`
 * out of note text — and it breaks silently the first time the sentence is
 * reworded. A header is honest, is set on the same three lines that already
 * know the answer, and survives a turn that fails before it says anything.
 *
 * It is a constant and not a schema because there is nothing to parse: a
 * header value is `string | null`, the client compares it to `"true"`, and an
 * absent header reads `false` rather than "unknown" — an unbadged answer
 * claims a model wrote it, and that is the wrong way to be wrong. What it
 * needed was one owner. It had two: `handleAskRequest.ts` declared it and
 * `apiClient.ts` re-declared the same literal, with a comment saying it could
 * not import the server's copy (the UI may not import `@/server/*`). This file
 * is the third place both may import from.
 */
export const SIMULATED_HEADER = "x-tc-ai-simulated";

// Mitchell / the lead, 2026-09-24: users do not see raw provider text. `/ask`
// used to send `model call failed: <provider message>` on its 503 and the bare
// provider message as the stream's error chunk, and the rail printed both
// verbatim — a gateway's JSON, a rate-limit id, a stack-shaped string, all in
// the red line under the composer. The real cause is still recorded, with the
// error, by `recorder.abandon("error", err)` in `handleAskRequest.ts`; only the
// person reading the rail gets this sentence instead.
//
// Here rather than in `@/server/ai` because it crosses the wire and the UI may
// not import `@/server/*` — the same reason `SIMULATED_HEADER` above moved.
/**
 * What `/ask` tells the person when the model failed: the `error` of its 503
 * body when the turn could not start, and the text of the stream's `error`
 * chunk when it failed mid-answer. One fixed sentence on both paths; the
 * provider's own message never reaches the client.
 */
export const ASK_FAILED_MESSAGE = "The assistant couldn't answer just now. Try again in a moment.";

// The lead, 2026-09-24: `ASK_FAILED_MESSAGE` says "try again", which is true of
// a provider outage, a rate limit or a dropped connection and false of a bug
// in our own code — `buildProposal` throwing on the final chunk fails the same
// way on every retry. So a failure that did not come from the model, its
// provider or the network gets this sentence instead. Same rule as above: a
// fixed string, never the error's own text; the cause goes to the turn's
// `ai.ask` record.
/**
 * What `/ask` tells the person when the turn failed in OUR code rather than the
 * model's: the `error` of its 500 body, or the text of the stream's `error`
 * chunk. Deliberately does not suggest retrying.
 */
export const ASK_INTERNAL_ERROR_MESSAGE = "The assistant hit a problem on our side, and it has been logged.";

/**
 * **The ask route's wall, in seconds** — the value `route.ts` exports as
 * `maxDuration`. Next.js reads that export statically, so it has to be a
 * literal there; this is the same number for code to derive from, and
 * `askDeadline.test.ts` asserts the two agree (the chat route's too, which
 * runs an `@assistant` turn under it). A client reads a chat message's
 * `asksAssistant` as pending only this long after its `createdAt` (M52).
 *
 * 300 is what the deployment already enforced without saying so: on
 * 2026-09-26 a page turn died at `Task timed out after 300 seconds`, wrote no
 * `ai.ask` record, and delivered nothing it had drafted (KI-2026-09-26-s).
 */
export const ASK_MAX_DURATION_SECONDS = 300;

/**
 * What a turn stopped at its hard deadline says when it produced nothing
 * (KI-2026-09-26-s): the Ask tab's rail adds it to an empty answer, and the
 * chat's `@assistant` posts it as the reply (M52). The stream's `abort` chunk
 * carries no text of its own.
 */
export const STOPPED_EMPTY = "This took too long and was stopped before it finished. Nothing was changed — try asking for less at once.";

/**
 * What `/ask` tells the person when the answer streamed but the proposal could
 * not be built (KI-2026-09-24-w): the answer stands, and the turn's final
 * chunk carries this where the proposal would have. Same rule as the two
 * above: a fixed string, never the error's own text; the cause goes to the
 * server's logs and the turn's `ai.ask.outcome` record. Deliberately does not
 * suggest retrying — a bug in our own proposal code fails the same way on
 * every retry.
 */
export const ASK_PROPOSAL_FAILED_MESSAGE =
  "The assistant couldn't prepare that change for approval, and it has been logged.";

// M45 part 5 (KI-2026-10-12-e): `finalStepText.ts` sends it, `apiClient.ts`
// applies it and the eval's `grade.ts` replays it. Here because the UI may not
// import `@/server/*`, the reason `SIMULATED_HEADER` above moved: three hand
// copies meant a server that renamed `ids` would leave notes on screen with
// nothing failing to compile.
/**
 * The `/ask` stream chunk that takes text back: the text parts, by id, that a
 * step wrote beside a tool call. Transient, so it is never part of a stored
 * message; the client removes those parts from what it shows and keeps.
 */
export const ASK_RETRACT_CHUNK = "data-retract";

/** The `data` of an `ASK_RETRACT_CHUNK` chunk. */
export const AskRetractData = z.object({ ids: z.array(z.string()) });
export type AskRetractData = z.infer<typeof AskRetractData>;

// Derived from `BatchableCommand`'s own options rather than spelled again, for
// the reason `describeProposedChange`'s exhaustive switch exists: a thirteenth
// command joins this for free and can never drift from the union it describes.
// `.options` straight off the union: zod 4 keeps a `.superRefine` (the
// travel-leg refinement, trip.ts) on the schema itself rather than wrapping it.
const COMMAND_TYPES = BatchableCommand.options.map((option) => option.shape.type.value) as [
  BatchableCommand["type"],
  ...BatchableCommand["type"][],
];

/**
 * One change, as the user reads it before deciding.
 *
 * `type` is the command type, so a client can group or icon them without
 * parsing prose; `text` is the server's own conditional-mood sentence — "Add
 * “Coffee at Fuglen” to day 2" — written where the commands are
 * (`writeTools.ts`) so the UI never has to interpret a command to describe one.
 * Nothing has happened yet, and the mood is the whole point.
 */
export const ProposedChange = z.object({
  type: z.enum(COMMAND_TYPES),
  text: z.string().min(1),
});
export type ProposedChange = z.infer<typeof ProposedChange>;

/**
 * A day the proposal would insert, BY REFERENCE (ADR-042 Decision 1) — never as
 * commands.
 *
 * The obvious implementation is to expand the day into `AddDay + AddActivity[]`
 * and let it ride `commands`. That silently bypasses the adds ledger:
 * `recordAdd` runs only inside an `alsoInSameTransaction` hook, so an
 * assistant-inserted day would never reach `saved_day_adds` and SPEC §15's *"a
 * build that counts raw inserts will produce a different and gameable order"*
 * would be exactly what we shipped.
 *
 * So the reference travels and the server expands it: the apply door re-reads
 * each row and mints the commands itself, which is what puts the insert through
 * the same code the manual "Add to a trip" dialog goes through. `name` is here
 * for the card and for nothing else — the door takes the name from the row,
 * because a ledger credit is not something a client may mint.
 */
export const ProposedInsert = z.object({
  savedDayId: z.string().min(1),
  name: z.string(),
  /**
   * Who wrote the day, as the public library names them (`publicNameFor`), so
   * the card can say whose day this is (KI-2026-09-08-c): a library insert is
   * a sourced fact, and the card should not draw it like a stop the model made
   * up. For the card only, like `name`; the apply door never reads it.
   * Optional: a proposal drafted before this field existed carries none.
   */
  author: z.string().min(1).optional(),
});
export type ProposedInsert = z.infer<typeof ProposedInsert>;

/**
 * A turn's proposal: what WOULD change, said before it is true (M9).
 *
 * `commands` are the resolved, contract-parsed commands — the same objects the
 * apply endpoint re-parses and submits — so the batch that commits is the batch
 * that was REVIEWED, not a second resolution of the same intents against
 * different state. A command that has gone stale in the meantime aborts the
 * whole batch atomically (ADR-013) rather than applying a subset nobody saw.
 *
 * **Parsed all-or-nothing, on every field, and that is not symmetry for its own
 * sake.** `changes` — the sentences the card renders — and `skipped` are
 * SEPARATE server-provided arrays from `commands` and `inserts`. Dropping one
 * malformed entry from `inserts` while keeping its sentence in `changes` shows
 * the user "Add “A day in Kyoto” from the library" and then commits an approval
 * that no longer carries it; dropping a malformed `changes` entry is the same
 * mistake pointing the other way, a command approved with no sentence
 * describing it. A malformed entry anywhere makes the whole proposal fail to
 * parse, and the client renders no card.
 */
export const AssistantProposal = z
  .object({
    proposalId: z.string().min(1),
    changes: ProposedChange.array(),
    commands: BatchableCommand.array(),
    /**
     * A missing `inserts` is an empty one — a proposal drafted before this
     * field existed, or a turn that made no library call — but a
     * present-and-malformed one is not. Same for `skipped`.
     */
    inserts: ProposedInsert.array().default([]),
    /**
     * Changes the resolver dropped — the ones it could not match to this trip
     * — as sentences. `no-op` drops are excluded —
     * the domain simply had nothing to do, which is not something to warn
     * about. `droppedWriteCalls` filters it the same way.
     */
    skipped: z.string().array().default([]),
    /**
     * Why a proposal of more than one change is a card and not suggestions on
     * the board (ADR-067 decision 4): storing it was refused — the trip's open
     * suggestions are at their cap, say — so the turn falls back to ADR-022's
     * card and the user loses nothing. The card says this sentence. Absent on
     * every proposal that was never meant to be stored.
     */
    notSuggested: z.string().min(1).optional(),
    /**
     * Which trip the proposal lands in when it was drafted on no trip's page
     * (M45 D9): the playbook pages' assistant, whose one write is taking the
     * playbook on screen into a trip the person named, on a day, or into a new
     * trip. Absent on every proposal drafted inside a trip, which lands in
     * that trip as before.
     *
     * `startingAt` is the id of the trip's day the playbook's first day merges
     * onto, the day the person named; absent appends, as the page's own *Add
     * to trip* does. A new trip takes the playbook's name, as that button's
     * *Start a new trip* does. Both are approved through the button's own
     * calls, so this names a target and nothing else.
     */
    target: z
      .discriminatedUnion("kind", [
        z.object({ kind: z.literal("trip"), tripId: z.string().guid(), startingAt: z.string().guid().optional() }),
        z.object({ kind: z.literal("new-trip"), name: z.string().min(1).max(200) }),
      ])
      .optional(),
  })
  // A proposal with nothing in it is not a proposal: there is nothing to
  // review, so the client renders no card and the answer stands on its own
  // prose. **An inserts-only turn is not that case** — a turn whose one write
  // call was `insert_playbook_day` resolves to zero commands by construction
  // (ADR-042 Decision 1), and refusing it would produce no card at all for the
  // only thing the user asked for. `buildProposal` returns `null` under exactly
  // this condition; stating it here is what keeps the two ends agreeing.
  .refine((proposal) => proposal.commands.length > 0 || proposal.inserts.length > 0, {
    message: "a proposal carries at least one command or one insert",
  });
export type AssistantProposal = z.infer<typeof AssistantProposal>;

/**
 * A planning turn of more than one change, stored as ONE suggestion on the
 * board instead of returned as a card (ADR-067 decision 4). Authored by the
 * person who asked, `via: "assistant"`, so the ghosts, the chip and *Accept
 * all* are its review — the chat only says where to look.
 *
 * `snapshotId` and `snapshotName` are the snapshot saved before it (decision
 * 6), or null when none was; `snapshotSkipped` then says why (the trip is at
 * its snapshot cap), in a sentence the chat can show as it stands.
 */
export const AssistantSuggested = z.object({
  suggestionId: z.string().guid(),
  changeCount: z.number().int().positive(),
  snapshotId: z.string().guid().nullable(),
  snapshotName: z.string().min(1).nullable(),
  snapshotSkipped: z.string().min(1).optional(),
  /**
   * The proposal's `skipped`, carried across: changes the resolver could not
   * match to this trip, as sentences. They are in no stored change, so the
   * chat note is the only place they are said. Defaulted, like the
   * proposal's, so an outcome from before this field still parses.
   */
  skipped: z.string().array().default([]),
});
export type AssistantSuggested = z.infer<typeof AssistantSuggested>;

/** One insert a page turn did not land: the widget's name (`text` for prose) and why. */
export const DroppedInsert = z.object({ name: z.string().min(1), reason: z.string().min(1) });
export type DroppedInsert = z.infer<typeof DroppedInsert>;

// ---------------------------------------------------------------------------
// The palette commands a turn names (M45, ADR-072).
//
// The assistant moves you around by naming ⌘K commands, never by sending a
// URL or a handler name (§1). Which ids it may name is an allowlist by family
// (§3), and it is one predicate here because both ends hold it: the server
// refuses to queue anything else, and the client drops anything else it reads
// off the wire, so a URL in a reply cannot navigate even if a server sent one.
// ---------------------------------------------------------------------------

/** The trip page's views, as `?view=` and the palette's `view:` commands name them. The list lives in `tripViews.ts`, so a client that only needs the names stays zod-free. */
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const VIEW = TRIP_VIEWS.join("|");

// Whole-id matches, never prefixes. Palette ids are not namespaced, so a
// prefix rule would let a sibling through: `people` is on the list and
// `settings`, `share` and `undo` are not (ADR-072 §3). `go:trip:` takes
// exactly the two shapes §6 names and nothing else under it.
const ASSISTANT_COMMAND_ID = new RegExp(
  `^(?:view:(?:${VIEW})|go:(?:day|stop|notebook):${UUID}|go:trip:${UUID}(?::view:(?:${VIEW}))?|people|notebook-editing)$`,
);

/** Whether the assistant may name the palette command `id` (ADR-072 §3 and §6). */
export function isAssistantCommandId(id: string): boolean {
  return ASSISTANT_COMMAND_ID.test(id);
}

// The commands that change app state rather than where you are, which run only
// on Approve (ADR-072 §4). The client holds this rule as well as the flag on
// the wire, so a reply that left the flag off still cannot turn editing on.
const CHANGES_STATE: ReadonlySet<string> = new Set(["notebook-editing"]);

/**
 * A palette command a turn named, and whether it waits for Approve. `on` is
 * the state a toggle was asked for: the command itself has no direction, so
 * without it a card cannot tell "turn editing on" from a page already editing.
 */
export const PaletteCommandRef = z.object({ id: z.string().min(1), needsApproval: z.boolean(), on: z.boolean().optional() });
export type PaletteCommandRef = z.infer<typeof PaletteCommandRef>;

/**
 * The turn's commands as a reader may act on them: an entry that is not a
 * well-formed ref to an allowlisted id is DROPPED, not fatal. A bad entry costs
 * itself and never the proposal or the page the same chunk carries.
 */
const PaletteCommands = z.array(z.unknown()).transform((entries): PaletteCommandRef[] =>
  entries.flatMap((entry) => {
    const ref = PaletteCommandRef.safeParse(entry);
    if (!ref.success || !isAssistantCommandId(ref.data.id)) return [];
    const { id, needsApproval, on } = ref.data;
    return [{ id, needsApproval: needsApproval || CHANGES_STATE.has(id), ...(on !== undefined && { on }) }];
  }),
);

// ---------------------------------------------------------------------------
// Asking, showing and handing off (M56, ADR-084 §2).
//
// Three outcomes a turn ends in where prose alone would strand the person: a
// closed question (`ask`), real places or days to choose from (`options`), and
// a task this surface cannot do, with where it is done (`handOff`). The answer
// to an `ask` comes back as DATA on the user message (`AskAnswer`), so nothing
// the person picked is ever parsed out of text.
// ---------------------------------------------------------------------------

/**
 * An option's id as the model writes it: a short lowercase slug the answer
 * names it by (`food`, `two-weeks`), or a saved day's uuid on a card. Readable
 * on purpose: the next turn reads the ids back in the answer, and by then the
 * model no longer sees the question it asked.
 */
const ASK_OPTION_ID = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);

/** One choice of an `ask`: the id the answer names, what it says, and an optional line under it. */
export const AskOption = z.object({
  id: ASK_OPTION_ID,
  label: z.string().min(1).max(80),
  detail: z.string().min(1).max(160).optional(),
});
export type AskOption = z.infer<typeof AskOption>;

/**
 * The constrained *other* an `ask` may offer. Never free text: each kind
 * answers in its own shape (`AskAnswer`). A number's range has to hold one
 * value, or the picker could show a question nobody can answer.
 */
export const AskOther = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("place"), label: z.string().min(1).max(80) }),
    z.object({
      kind: z.literal("number"),
      label: z.string().min(1).max(80),
      min: z.number().int(),
      max: z.number().int(),
      unit: z.object({ one: z.string().min(1).max(20), many: z.string().min(1).max(20) }),
    }),
    z.object({ kind: z.literal("date"), label: z.string().min(1).max(80) }),
    z.object({ kind: z.literal("tags"), label: z.string().min(1).max(80) }),
  ])
  .refine((other) => other.kind !== "number" || other.min <= other.max, "A number's min cannot be above its max.");
export type AskOther = z.infer<typeof AskOther>;

/**
 * The most cards, or a question's options, a turn shows: past four the list
 * reads as a wall. Mitchell, 2026-10-30, on cards, then "same cap everywhere"
 * for `ask_user` (M56 part 15).
 */
export const MAX_OPTION_CARDS = 4;

/** A closed question the turn ended on (`ask_user`). `id` is the server's: the call that asked it. */
export const AssistantAsk = z.object({
  id: z.string().min(1).max(100),
  question: z.string().min(1).max(200),
  options: z.array(AskOption).min(2).max(MAX_OPTION_CARDS),
  multi: z.boolean(),
  allowNone: z.boolean().default(false),
  other: AskOther.optional(),
});
export type AssistantAsk = z.infer<typeof AssistantAsk>;

/** The data part's name on the user message, `data-ask-answer` on the wire. */
export const ASK_ANSWER_PART = "ask-answer";

/**
 * **What the person picked, as data** (ADR-084 §2): the question it answers,
 * the option ids in the options' order, and the *other* when one was chosen.
 * No ids and no other is "none of these". The ask route validates it with the
 * thread and turns it into the model's text itself.
 *
 * `question` is the words it answers (a question, or cards' prompt), carried
 * because the turn that asked often has no text of its own to send back as
 * history, and slugs alone leave the next turn guessing what was asked.
 * Optional, so an answer stored before it existed still reads.
 */
export const AskAnswer = z.object({
  answeredAsk: z.string().min(1).max(100),
  question: z.string().min(1).max(200).optional(),
  optionIds: z.array(ASK_OPTION_ID).max(6),
  other: z
    .discriminatedUnion("kind", [
      z.object({
        kind: z.literal("place"),
        value: z.object({ id: z.string().min(1).max(200), label: z.string().min(1).max(200) }),
      }),
      z.object({ kind: z.literal("number"), value: z.number().int() }),
      z.object({ kind: z.literal("date"), value: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
      z.object({ kind: z.literal("tags"), value: z.array(ActivityTagDescribed).max(12) }),
    ])
    .nullable(),
});
export type AskAnswer = z.infer<typeof AskAnswer>;

/**
 * One card a `show_options` turn ended on. **Every field but the id is the
 * server's**: the model names a place by the number `search_places` gave it, or
 * a day by the id `search_playbooks` returned, and the server fills the rest
 * from that result, so a card cannot show an invented place or count.
 */
export const AssistantOptionCard = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("place"),
    id: ASK_OPTION_ID,
    name: z.string().min(1),
    area: z.string().min(1).optional(),
    city: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal("day"),
    id: ASK_OPTION_ID,
    name: z.string().min(1),
    cities: z.array(z.string()),
    stopCount: z.number().int().nonnegative(),
  }),
]);
export type AssistantOptionCard = z.infer<typeof AssistantOptionCard>;

/**
 * The cards in the model's order, and the line above them. `id` is the call's,
 * as an ask's is. One card is drawn as a yes or no about it, so its `prompt`
 * is that question.
 */
export const AssistantOptions = z.object({
  id: z.string().min(1).max(100),
  prompt: z.string().min(1).max(200),
  cards: z.array(AssistantOptionCard).min(1).max(MAX_OPTION_CARDS),
});
export type AssistantOptions = z.infer<typeof AssistantOptions>;

/**
 * Where a task this surface cannot do is done (ADR-084 §2): New trip, an
 * existing trip's plan page, an upgrade (only where a person whose plan has no
 * changes can reach the surface), or nowhere.
 */
export const HAND_OFF_TARGETS = ["new_trip", "plan_page", "upgrade", "nowhere"] as const;
export const HandOffTo = z.enum(HAND_OFF_TARGETS);
export type HandOffTo = z.infer<typeof HandOffTo>;

/** The longest trip New trip's length page counts to. Two months is past any trip that flow is for. */
export const NEW_TRIP_DAYS_MAX = 60;

/**
 * **The picker's fields a hand-off may fill** (ADR-084 §5). `place` is search
 * text for Where, never a pick: Where still takes only a result the person
 * chooses (§7). Length and tags are answers, held to what the pages can show.
 */
export const NewTripPrefill = z.object({
  place: z.string().min(1).max(200).optional(),
  days: z.number().int().min(1).max(NEW_TRIP_DAYS_MAX).optional(),
  tags: z.array(ActivityTagDescribed).max(ActivityTagDescribed.options.length).optional(),
});
export type NewTripPrefill = z.infer<typeof NewTripPrefill>;

/**
 * What a carried ask needs the trip for: its plan, a published day, or a
 * notebook page. The three things a trip's rail changes that no surface about
 * no trip can.
 */
export const CARRIED_ASK_KINDS = ["itinerary", "library", "pages"] as const;
export const CarriedAskKind = z.enum(CARRIED_ASK_KINDS);

/** The most asks one hand-off carries: each is a chip on the new trip's rail. */
export const MAX_CARRIED_ASKS = 6;

/**
 * An ask only a trip can do, made before the trip existed: what was said, run
 * on the new trip's rail as an ordinary turn, and only when pressed (M56 D5).
 */
export const CarriedAsk = z.object({ said: z.string().min(1).max(200), kind: CarriedAskKind });
export type CarriedAsk = z.infer<typeof CarriedAsk>;
export const CarriedAsks = z.array(CarriedAsk).max(MAX_CARRIED_ASKS);

/**
 * A decline with a way forward. `command` is the palette command a `plan_page`
 * button runs; it is held to the `paletteCommands` allowlist and dropped from
 * any other target, so a hand-off cannot carry a URL either. `prefill` and
 * `asks` ride only to `new_trip`, the one target with a picker to fill.
 */
export const AssistantHandOff = z
  .object({
    task: z.string().min(1).max(200),
    to: HandOffTo,
    command: z.string().min(1).optional(),
    prefill: NewTripPrefill.optional(),
    asks: CarriedAsks.optional(),
  })
  .transform(({ command, prefill, asks, ...rest }) => ({
    ...rest,
    ...(command !== undefined && rest.to === "plan_page" && isAssistantCommandId(command) ? { command } : {}),
    ...(prefill !== undefined && rest.to === "new_trip" ? { prefill } : {}),
    ...(asks !== undefined && rest.to === "new_trip" ? { asks } : {}),
  }));
export type AssistantHandOff = z.infer<typeof AssistantHandOff>;

/**
 * Not outcomes: siblings any outcome may carry, and the silent one too, so a
 * turn can answer, propose or write AND take you somewhere. They sit in every
 * branch below rather than beside the union, and `OUTCOME_KEYS` leaves them
 * out, so the one-outcome rule is untouched.
 *
 * `turnId` is the server's id for the turn (M57): the key of its ledger rows,
 * on the final chunk, so the client can name the turn a later outcome belongs
 * to. Optional, because a server before M57 sends none.
 *
 * `draftDropped` (M68 part 5) says the waiting card the asker sent as this
 * turn's draft was not carried into the outcome beside it (stale, malformed),
 * so that card still holds changes nothing else does and must stay waiting.
 * Only ever `true`, and only beside a `proposal` or `suggested`.
 *
 * `missingDays` (M68 part 7) names the days a plan turn was asked to plan that
 * still have no timed activity when it ended, 1-based and ascending; absent
 * when every day is covered, and on every turn that is not a plan. The card
 * offers *Continue with days…* for them.
 */
const WITH_SIBLINGS = {
  paletteCommands: PaletteCommands.optional(),
  turnId: z.string().guid().optional(),
  draftDropped: z.literal(true).optional(),
  missingDays: z.array(z.number().int().min(1)).min(1).optional(),
};

/**
 * What the stream's final chunk carries, and the only ten shapes it may take.
 *
 * A proposal OR a page, never both: the two tool sets are disjoint server-side
 * — the page surface caps the `itinerary` domain at `read` and no other surface
 * grants `pages` at all (`assistant/grants.ts`) — so the scope that asked
 * decides which arrives. The union says so rather than leaving it to a
 * convention two files hold. A planning turn ends in `proposal` or
 * `suggested`, never both, by its command count (ADR-067 decisions 4 and 5).
 *
 * `{}` is the tenth shape and is a real one: a page-scoped turn that inserted
 * nothing is silence, not a failure — a turn can legitimately answer a question
 * about the page without editing it, which is most of what a conversation does.
 * A turn that only takes you somewhere is this shape with `paletteCommands`.
 * A turn with no outcome at all sends no `messageMetadata` key instead.
 *
 * **The empty branch is strict and the other nine are not, and the asymmetry
 * is load-bearing both ways.** A permissive `z.object({})` matches ANY object,
 * so `{ proposal: <garbage> }` would parse as "nothing" and the union would
 * accept every malformed payload rather than rejecting it — it would assert
 * nothing at all. The nine payload branches are deliberately NOT strict for
 * the opposite reason: the stream is a superset the server may grow, and a key
 * added beside a valid `proposal` by a newer deployment must not cost an older
 * client the proposal. It strips the key and renders the card.
 *
 * That forward compatibility is not a hole on the producing side. The inferred
 * type is still exactly these ten shapes, so a server literal with an eleventh or
 * misspelled key fails to compile — the key set is pinned by the type, and the
 * parse is what protects the consumer.
 *
 * A reader that cannot parse a chunk drops it, exactly as it drops an unknown
 * stream part; an unreadable envelope must never break a conversation.
 */
const AskStreamShape = z.union([
  z.object({ proposal: AssistantProposal, ...WITH_SIBLINGS }),
  /**
   * A planning turn of more than one change, already stored as a suggestion
   * (ADR-067). The same turn never also carries `proposal`: storing it is what
   * replaced the card.
   */
  z.object({ suggested: AssistantSuggested, ...WITH_SIBLINGS }),
  /**
   * A planning turn that called write tools and had EVERY one refused when
   * resolved against the trip, so there is no proposal to show — with the
   * server's reason for each (deduplicated, never empty). Without it such a
   * turn ended on the model's own prose, which reads as if the changes were
   * made (2026-10-10: a deleted trip, three turns, nothing changed, no word why).
   */
  z.object({ notApplied: z.object({ skipped: z.array(z.string().min(1)).min(1) }), ...WITH_SIBLINGS }),
  /**
   * What a `page`-scoped turn wants INSERTED. Validated server-side against the
   * macro registry before a byte leaves — which this side cannot see — so this
   * is the other half of the same rule, not a substitute for it.
   *
   * `PageDoc`, not `PageContent`, and the difference is the whole point:
   * `PageDoc` is what `CreatePageInput`/`UpdatePageInput` validate against since
   * ADR-038, so "a doc that would not survive a save never reaches the editor
   * either". Under `PageContent` — a doc node wrapping `z.array(z.unknown())` —
   * that sentence was true when it was written and stopped being true the moment
   * the write path got a real schema, because `PageContent` accepts documents
   * the write path now rejects.
   *
   * Inserted, not composed (ADR-035 decision 5). It carries no title because it
   * is not a whole page any more — a turn adds to the document the reader is
   * looking at, which is what lets a second turn mean something.
   */
  z.object({
    pageInserts: z.object({
      content: PageDoc,
      /**
       * What the turn asked for and did NOT get: a widget call refused and
       * never corrected, or a node the final check dropped. The rest of
       * `content` still lands — one bad widget no longer costs the batch
       * (KI-2026-09-26-r) — and the client says each of these out loud, because
       * the model's own sentence may claim it added them.
       */
      dropped: z.array(DroppedInsert).optional(),
    }),
    ...WITH_SIBLINGS,
  }),
  /**
   * A page turn whose assembled nodes failed validation, with the server's own
   * reason. The endpoint this replaced answered a bad doc with a 422; a stream
   * has already sent its 200, so the refusal rides out as data the client
   * renders — the nodes themselves still never reach it.
   */
  z.object({ composeError: z.string().min(1), ...WITH_SIBLINGS }),
  /**
   * A planning turn whose answer streamed but whose proposal could not be
   * built (KI-2026-09-24-w): the answer stands, and the final chunk carries
   * the server's fixed note where the proposal would have — the throw's own
   * text never reaches the client. The one-outcome rule covers it like the
   * others, so it never rides beside a `proposal`.
   */
  z.object({ proposalFailed: z.object({ message: z.string().min(1) }), ...WITH_SIBLINGS }),
  /** A closed question (ADR-084 §2), drawn as a picker. Its answer is the person's next message. */
  z.object({ ask: AssistantAsk, ...WITH_SIBLINGS }),
  /** Cards for places or published days, filled by the server from this turn's tool results. */
  z.object({ options: AssistantOptions, ...WITH_SIBLINGS }),
  /** The one decline: a sentence and a button to where the task is done. */
  z.object({ handOff: AssistantHandOff, ...WITH_SIBLINGS }),
  /**
   * Silence, or only somewhere to go (ADR-072). Strict at runtime for the
   * reason above: it still parses `{}` and still rejects `{ anything: 1 }`.
   *
   * It used to be typed `Record<string, never>`, because the `{}` zod infers
   * for an empty object is assignable FROM every object, and one such member
   * would let a producer's `{ proposalTypo: ... }` compile. With
   * `paletteCommands` in it the inferred type is no longer `{}`: an object
   * literal with any other key is an excess property, and one that shares no
   * key with it fails as a weak type, so the type pins the producer as before.
   */
  z.strictObject(WITH_SIBLINGS),
]);

// Derived from the branches rather than spelled again. `paletteCommands` is in
// every branch and is not an outcome, so the empty branch contributes none.
const OUTCOME_KEYS = AskStreamShape.options.flatMap((branch) =>
  Object.keys(branch.shape).filter((key) => !(key in WITH_SIBLINGS)),
);

/**
 * One outcome per chunk.
 *
 * The union above says what a single outcome looks like; this says a chunk
 * carries one. Zod returns the FIRST branch that matches and a permissive
 * `z.object` strips what it does not name, so two recognised keys in one chunk
 * lose information silently: `{ proposal, composeError }` renders a card and
 * drops the server's refusal, and `{ proposal: <invalid>, composeError }` falls
 * through to the refusal — a valid sibling key hiding a broken one rather than
 * surfacing it. Our own `messageMetadata` cannot emit either today, because the
 * tool sets are disjoint; a contract that holds only while the producer is
 * correct is not the one KI-22 moved this here for.
 *
 * **Recognised keys only, and this must never become `.strict()`.** An
 * unrecognised key beside a single outcome is still stripped, deliberately —
 * that is the forward compatibility the docstring above defends. What is
 * narrowed here is ambiguity between the shapes this file already knows.
 */
export const AskStreamMetadata = z
  .unknown()
  .superRefine((chunk, ctx) => {
    // Not an object at all is the union's answer to give, with its own message.
    if (typeof chunk !== "object" || chunk === null) return;
    const outcomes = OUTCOME_KEYS.filter((key) => key in chunk);
    if (outcomes.length > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `a chunk carries one outcome, not ${outcomes.join(" and ")}`,
      });
    }
  })
  .pipe(AskStreamShape);
export type AskStreamMetadata = z.infer<typeof AskStreamMetadata>;
