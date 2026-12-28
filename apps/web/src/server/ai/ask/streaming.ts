// The stream-shaping helpers every ask door shares: reply streams, final-
// chunk metadata, failure sentences, and the small readers over a step's
// results. Split out of `handleAskRequest.ts` (2026-12-27 review).
import {
  APICallError,
  createUIMessageStream,
  createUIMessageStreamResponse,
  EmptyResponseBodyError,
  InvalidResponseDataError,
  InvalidToolInputError,
  NoContentGeneratedError,
  NoOutputGeneratedError,
  NoSuchToolError,
  RetryError,
  StreamProviderError,
  type UIMessageChunk,
} from "ai";
import type { SurfaceKind } from "@/server/assistant/grants";
import { PlaybookSearchReadoutSchema } from "@/server/assistant/tools/read";
import { tripsCalled } from "@/server/assistant/tools/navigate";
import {
  diagnosticDrops,
  droppedWrites,
} from "@/server/ai/writeTools";
import { type ProposalOutcome } from "@/server/ai/suggestProposal";
import { type PersonaId } from "@/server/assistant/personas";
import { hasAtLeast } from "@/server/platform/accessPolicy";
import {
  type ShownDay,
  type UiOutcome,
  type UiOutcomeBuffer,
  type AccountTrips,
  type PaletteCommandBuffer,
  type PlaceCache,
} from "@/server/assistant/deps";
import type { RawToolIntent } from "@/server/assistant/batchResolver";
import {
  plain,
} from "@/server/assistant/prompt";
import { logCapabilityGap } from "@/server/ai/admissionPorts";
import {
  ASK_ANSWER_PART,
  ASK_FAILED_MESSAGE,
  AskAnswer,
  ASK_INTERNAL_ERROR_MESSAGE,
  SIMULATED_HEADER,
  type AskStreamMetadata,
  type AssistantProposal,
  type Page,
  type TripDetail,
} from "@tc/contracts";
import { type AskPivot } from "@/server/assistant/intents";
import { type TaskClass } from "@/server/assistant/taskClass";
import {
  tripShapeOf,
  type PageBrief,
} from "@/server/ai/ask/instructions";
/**
 * A reply the server writes itself, as a one-message stream: the off-topic
 * refusal on either door. A stream rather than an error, so the person sees
 * what they asked and why it was not answered.
 */
export function replyStream(text: string, simulated: boolean): Response {
  return createUIMessageStreamResponse({
    stream: createUIMessageStream({
      execute: ({ writer }) => {
        writer.write({ type: "start" });
        writer.write({ type: "text-start", id: "off-topic" });
        writer.write({ type: "text-delta", id: "off-topic", delta: text });
        writer.write({ type: "text-end", id: "off-topic" });
        writer.write({ type: "finish", finishReason: "stop" });
      },
    }),
    headers: { [SIMULATED_HEADER]: String(simulated) },
  });
}

/**
 * The stage that turns a multi-change proposal into a stored suggestion
 * (ADR-067 decision 4), on the stream's `finish` chunk and nowhere else, and
 * records how every proposing turn ended (`ai.ask.outcome`) — here because
 * only here is it known; `ai.ask` was finished before anything was stored.
 *
 * The `finish` chunk is the one `messageMetadata` put the proposal on, and it
 * is the last chunk the client reads, so awaiting the store here holds back
 * nothing but the end of the stream. Every other chunk, and a `finish` with
 * nothing to store, passes through untouched. The swap keeps the one-outcome
 * rule: the chunk carries `suggested` INSTEAD of `proposal`, or the proposal
 * itself with `notSuggested` when storing was refused.
 */
export function suggestOnFinish(
  finalProposal: () => AssistantProposal | null,
  storesAs: (proposal: AssistantProposal) => boolean,
  store: (proposal: AssistantProposal) => Promise<{ metadata: AskStreamMetadata; outcome: ProposalOutcome }>,
  record: (proposal: AssistantProposal, outcome: ProposalOutcome) => void,
): TransformStream<UIMessageChunk, UIMessageChunk> {
  return new TransformStream({
    async transform(chunk, controller) {
      const proposal = chunk.type === "finish" ? finalProposal() : null;
      if (chunk.type !== "finish" || proposal === null) return controller.enqueue(chunk);
      if (!storesAs(proposal)) {
        record(proposal, { kind: "card" });
        return controller.enqueue(chunk);
      }
      const { metadata, outcome } = await store(proposal);
      record(proposal, outcome);
      // Where the turn takes you, which turn it was, and which days it left
      // unplanned are not part of what was stored, so all of them stay.
      const { paletteCommands, turnId, draftDropped, missingDays } = (chunk.messageMetadata as AskStreamMetadata | undefined) ?? {};
      controller.enqueue({
        ...chunk,
        messageMetadata: {
          ...metadata,
          ...(paletteCommands === undefined ? {} : { paletteCommands }),
          ...(turnId === undefined ? {} : { turnId }),
          ...(draftDropped === undefined ? {} : { draftDropped }),
          ...(missingDays === undefined ? {} : { missingDays }),
        },
      });
    },
  });
}

/**
 * The turn's outcome with the palette commands it named beside it (ADR-072),
 * so a turn that only takes you somewhere still ends on a chunk that says so.
 * Only a finished turn carries them: a turn that failed or was stopped goes
 * nowhere.
 */
export function withPaletteCommands(
  outcome: AskStreamMetadata | undefined,
  buffer: PaletteCommandBuffer,
): AskStreamMetadata | undefined {
  const paletteCommands = buffer.collected();
  if (paletteCommands.length === 0) return outcome;
  return { ...(outcome ?? {}), paletteCommands };
}

/**
 * The server's id for the turn, on the final chunk (M57). It is the key of the
 * turn's ledger rows, which is what lets the client name the turn an outcome
 * (a proposal applied, a suggestion accepted) belongs to. Never an outcome
 * itself, so it rides beside whichever one the turn has.
 */
export function withTurnId(outcome: AskStreamMetadata | undefined, turnId: string): AskStreamMetadata {
  return { ...(outcome ?? {}), turnId };
}

/**
 * The turn's outcome, or the widget it ended in where it has none (ADR-084).
 * A change the turn drafted wins, keeping one outcome per chunk: the card is
 * what the turn came to. A hand-off that is the outcome is logged as the
 * capability gap it is.
 */
export function withUiOutcome(
  outcome: AskStreamMetadata | undefined,
  ui: UiOutcomeBuffer,
  gap: { turnId: string; surface: SurfaceKind; persona: PersonaId; track: (write: Promise<unknown>) => void },
): AskStreamMetadata | undefined {
  const widget: UiOutcome | null = ui.outcome();
  if (widget === null) return outcome;
  if (outcome !== undefined && Object.keys(outcome).some((key) => key !== "paletteCommands")) return outcome;
  if ("handOff" in widget) {
    const { track, ...record } = gap;
    track(logCapabilityGap({ ...record, task: widget.handOff.task, to: widget.handOff.to }));
  }
  return widget;
}

/**
 * A trip's plan page, from a surface about no trip: the trip the person named,
 * matched by name as `open_trip` matches one (`tripsCalled`), but over every
 * trip they can open rather than only those they travel on, since a change
 * belongs on a trip they help plan too. Never chosen for them: no name, or
 * more than one fit, is refused so the model asks. A trip they may only read
 * is refused too: its plan page would refuse the change a second time, so the
 * button would lead nowhere they can act.
 */
export async function planPageOf(trips: AccountTrips, name: string | undefined): Promise<{ command: string } | { refused: string }> {
  if (name === undefined) return { refused: "Name the trip they meant, as they said it, or ask them which." };
  const found = tripsCalled(await trips.load(), name);
  if (found.length === 0) return { refused: `They have no trip called “${name}”.` };
  if (found.length > 1) return { refused: `More than one of their trips is called “${name}”. Ask which.` };
  if (!hasAtLeast(trips.userId, found[0]!.members, "editor")) {
    return { refused: `Their role on “${name}” lets them read it, not change it. Say so plainly in one sentence; no page in this app lets them change it.` };
  }
  return { command: `go:trip:${found[0]!.tripId}:view:Plan` };
}

/** The data parts a user message may carry: an answer to an `ask` (ADR-084 §2), and nothing else. */
/** Data-part schemas the thread validation accepts beside tool parts. */
export const ASK_DATA_SCHEMAS = { [ASK_ANSWER_PART]: AskAnswer };

/**
 * An answer, as the model reads it: the ids it chose, in the server's words.
 * Nothing is parsed out of text; the ids were validated by `AskAnswer` with
 * the thread, and the *other* is a labelled JSON value, never a sentence.
 */
export function askAnswerPart(part: { type: string; data: unknown }): { type: "text"; text: string } | undefined {
  if (part.type !== `data-${ASK_ANSWER_PART}`) return undefined;
  const answer = AskAnswer.parse(part.data);
  const picked = answer.optionIds.length === 0 ? "none of the options" : `the options ${JSON.stringify(answer.optionIds)}`;
  const other = answer.other === null ? "" : `, and as the other answer ${JSON.stringify(answer.other)}`;
  const question = answer.question === undefined ? "" : ` ${JSON.stringify(answer.question)}`;
  return { type: "text", text: `(They answered your question${question} by picking ${picked}${other}.)` };
}

const SEARCH_PLAYBOOKS_TOOL_NAME = "search_playbooks";

/** The days `search_playbooks` returned in one step, unfenced, for `show_options` to fill a card from. */
export function shownDaysOf(step: { toolResults?: readonly { toolName: string; output: unknown }[] }): ShownDay[] {
  return (step.toolResults ?? []).flatMap((result) => {
    if (result.toolName !== SEARCH_PLAYBOOKS_TOOL_NAME) return [];
    const parsed = PlaybookSearchReadoutSchema.safeParse(result.output);
    if (!parsed.success) return [];
    return parsed.data.days.map((day) => ({ savedDayId: day.savedDayId, name: plain(day.name), cities: day.cities.map(plain), stopCount: day.stopCount }));
  });
}

/**
 * The final chunk of a planning turn that wrote and has no proposal: every
 * write call it made was refused against the trip. Says why, in the domain's
 * words, rather than ending on the model's prose alone — which was told each
 * call was collected, and so may well say the changes were made.
 *
 * Nothing when the turn wrote nothing, or when every drop was a no-op (the
 * trip already said what was asked: nothing to explain).
 */
export function notAppliedMetadata(
  intents: RawToolIntent[],
  detail: TripDetail,
  opts: { tripId: string; actorId: string; placeCache: PlaceCache },
): AskStreamMetadata | undefined {
  if (intents.length === 0) return undefined;
  const skipped = [...new Set(diagnosticDrops(droppedWrites(intents, detail, opts)).map((drop) => drop.message))];
  return skipped.length === 0 ? undefined : { notApplied: { skipped } };
}

/**
 * The AI SDK's own types for a failure that happened on the far side of the
 * model call — so "try again" is honest about it.
 *
 *   * `APICallError` — the provider's HTTP call failed. Also what
 *     `@ai-sdk/provider-utils` wraps a dropped or refused connection in, so it
 *     is the network case too.
 *   * `RetryError` — the SDK retried a retryable `APICallError` and ran out.
 *   * `StreamProviderError` — the provider reported an error inside an open
 *     stream ("overloaded").
 *   * `EmptyResponseBodyError`, `InvalidResponseDataError` — the provider
 *     answered with nothing, or with something that was not a response.
 *   * `NoContentGeneratedError`, `NoOutputGeneratedError` — the model produced
 *     nothing.
 *   * `NoSuchToolError`, `InvalidToolInputError` — the model called a tool that
 *     does not exist, or with input its schema refuses. The model's mistake,
 *     and a fresh attempt often does not repeat it.
 *
 * Deliberately NOT here: `LoadAPIKeyError` (a missing key is our deployment's
 * fault and retrying cannot fix it) and the parsing and validation errors
 * (`JSONParseError`, `TypeValidationError`), which our own code raises as
 * readily as a provider's response does. Anything not listed is ours.
 */
const MODEL_SIDE_ERRORS = [
  APICallError,
  RetryError,
  StreamProviderError,
  EmptyResponseBodyError,
  InvalidResponseDataError,
  NoContentGeneratedError,
  NoOutputGeneratedError,
  NoSuchToolError,
  InvalidToolInputError,
] as const;

/**
 * Did this failure come from the model, its provider, or the network between
 * us and them — rather than from code in this repo?
 *
 * Checked with each class's own `isInstance`, not `instanceof`: the SDK marks
 * its errors with a symbol precisely so the check survives two copies of a
 * package in one bundle, where `instanceof` silently answers false.
 */
export function isModelSideFailure(error: unknown): boolean {
  return MODEL_SIDE_ERRORS.some((type) => type.isInstance(error));
}

/**
 * The one sentence a person sees for a failed turn: `ASK_FAILED_MESSAGE` ("try
 * again") for a model-side failure, `ASK_INTERNAL_ERROR_MESSAGE` (logged, no
 * retry) for ours. Never the error's own text.
 */
export function askFailureMessage(error: unknown): string {
  return isModelSideFailure(error) ? ASK_FAILED_MESSAGE : ASK_INTERNAL_ERROR_MESSAGE;
}

/**
 * What the model is told about the page it is writing: its own title, read from
 * the row the server just verified rather than from the request body — the same
 * rule the pageId is under.
 *
 * It used to carry the page's day binding too. A page has no day (SPEC §18,
 * ADR-035 decision 1): a day is a widget's own param, so there is nothing at
 * page level left to resolve.
 */
/**
 * The turn's pivots as the record keeps them: a page's from the latch, and a
 * board escalation — M9's question-to-edit move — as the pivot it always was.
 */
export function pivotsOf(
  pivots: readonly AskPivot[],
  escalated: { reason: string } | null,
  taskClass: TaskClass,
): AskPivot[] {
  // The escalation's step is not recorded by its buffer; -1 says "unknown"
  // rather than inventing one.
  return escalated === null ? [...pivots] : [...pivots, { from: taskClass, to: "edit", reason: escalated.reason, step: -1 }];
}

/**
 * Two tool lists as one, keeping the first occurrence of each name.
 *
 * The escalated set is a SUPERSET of the offered one — same grant, one cap
 * lifted — so almost every name appears twice, and `aiToolsFor` keys by name.
 * Building the union rather than concatenating keeps `Object.keys(tools)` in
 * registry order and stops a later definition of the same name silently
 * replacing the one the turn was actually granted.
 */
export function dedupeTools<T extends { name: string }>(tools: readonly T[]): T[] {
  const byName = new Map<string, T>();
  for (const tool of tools) if (!byName.has(tool.name)) byName.set(tool.name, tool);
  return [...byName.values()];
}


/** The page brief the instruction carries, or null off a page. */
export function briefFor(page: Page | null, intent: TaskClass, detail: TripDetail): PageBrief | null {
  return page === null ? null : { title: page.title, intent, shape: tripShapeOf(detail) };
}
