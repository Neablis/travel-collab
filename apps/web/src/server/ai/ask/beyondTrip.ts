// The beyond-trip door: `handleBeyondTripAskRequest`, the assistants about
// no one trip — the account's and a playbook page's (M45). A sibling of
// the trip turn through the same admission and the same agent wiring
// (`ask/agent.ts`), with no escalation or pivot to apply. Split out of
// `handleAskRequest.ts` (2026-12-27 review).
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  isStepCount,
  safeValidateUIMessages,
} from "ai";
import { settleAiSteps } from "@/server/entitlements/quota";
import { OFF_TOPIC } from "@/server/ai/askIntent";
import { readPreferences } from "@/server/identity/users";
import { retractTextBesideTools } from "@/server/ai/finalStepText";
import {
  readAccountTrips,
  readPlaybookList,
  savedDayLibrary,
} from "@/server/ai/assistantPorts";
import {
  capabilitiesOf,
  type ChangeLimit,
} from "@/server/assistant/capabilities";
import {
  newAccountTrips,
  newPaletteCommandBuffer,
  newPlaceCache,
  newPlaybookPageReads,
  newPlaybookProposalBuffer,
  newUiOutcomeBuffer,
} from "@/server/assistant/deps";
import {
  renderMessage,
  renderPrompt,
} from "@/server/assistant/prompt";
import { aiToolsFor } from "@/server/assistant/registry";
import {
  badRequest,
  evaluateAiGrant,
} from "@/server/assistant/admission";
import { admissionPorts } from "@/server/ai/admissionPorts";
import {
  SIMULATED_HEADER,
  type AskStreamMetadata,
} from "@tc/contracts";
import type { LanguageModel } from "ai";
import {
  createAskRecorder,
  type AskAnalyticsSink,
  type AskStepPlan,
  type AskWrapUp,
} from "@/server/assistant/askAnalytics";
import { newTurnMeter } from "@/server/assistant/ledger";
import { recordTurnLedger } from "@/server/entitlements/usage";
import { recordAskMetrics } from "@/server/ai/aiMetrics";
import {
  ASK_HARD_DEADLINE_MS,
  ASK_STEP_DEADLINE_MS,
  AskDeadlineError,
  type AskDeadlines,
} from "@/server/ai/askDeadline";
import {
  MAX_ASK_STEPS,
  CLASSIFIER_ROUND_TRIPS,
  ASK_INPUT_TOKEN_CEILING,
  inputTokensSpent,
  quotaUnitsOf,
  logAskAnalyticsIsolated,
} from "@/server/ai/ask/shared";
import {
  accountInstructionBlocks,
  playbookInstructionBlocks,
  turnContextBlocks,
  withTurnContext,
} from "@/server/ai/ask/instructions";
import {
  replyStream,
  withPaletteCommands,
  withTurnId,
  withUiOutcome,
  planPageOf,
  ASK_DATA_SCHEMAS,
  askAnswerPart,
  isModelSideFailure,
  askFailureMessage,
} from "@/server/ai/ask/streaming";
import { buildAskAgent } from "@/server/ai/ask/agent";
/**
 * What an account turn refused as off-topic says (M45) — `OFF_TOPIC_REPLY`'s
 * twin, pointing at what this assistant is for: every trip, not one.
 */
export const ACCOUNT_OFF_TOPIC_REPLY =
  "I can only help with your trips — try asking where you've been, what you've spent, or where to go next.";

/** What a playbook page's turn refused as off-topic says (M45 D9), pointing at the page. */
export const PLAYBOOK_OFF_TOPIC_REPLY =
  "I can only help with the playbooks on this page — try asking what one covers, or to add one to a trip.";

/**
 * `POST /api/ask` — **the assistants about no one trip** (M45): the account's,
 * across every trip the asker travelled on, and a playbook page's (D9), about
 * what that page shows and taking its playbook into a trip.
 *
 * **A sibling of `handleAskRequest`, through the same admission.** Admission
 * is one path — `evaluateAiGrant` with no trip, so the session, the caps, the
 * model, the quota, the off-topic gate and the `ai.grant` record are the trip
 * door's own (ADR-043 decision 3). What is NOT shared is everything the trip
 * handler builds around a trip: proposals, pages, escalation and pivots. An
 * account turn holds none of them (the surface grants `account` at `read` and
 * nothing else), so rather than thread "no trip" through each, this is the
 * part of that handler a read-only turn uses — the recorder, the deadlines,
 * the agent and the stream — and nothing more.
 *
 * `model`, `sink`, `deadlines` and `afterResponse` are the trip handler's
 * seams, on the same terms.
 */
export async function handleBeyondTripAskRequest(
  request: Request,
  model?: LanguageModel,
  sink?: AskAnalyticsSink,
  deadlines: AskDeadlines = { stepMs: ASK_STEP_DEADLINE_MS, hardMs: ASK_HARD_DEADLINE_MS },
  afterResponse?: (task: () => Promise<void>) => void,
): Promise<Response> {
  const startedAt = Date.now();
  const admission = await evaluateAiGrant({
    request,
    tripId: null,
    model,
    ports: admissionPorts,
    stepBudget: MAX_ASK_STEPS + CLASSIFIER_ROUND_TRIPS,
  });
  if (!admission.ok) return admission.refusal.response;
  const { grant } = admission;
  const { userId, scope, messages, question, turn, classification } = grant;
  const offTopic = classification?.offTopic === true;
  // The playbook door's ledger value, telemetry name, instruction, off-topic
  // reply and outcome; everything else is the account's.
  const playbookPage = scope.kind === "playbook" ? scope.page : null;
  const endpoint = playbookPage === null ? "ask.account" : "ask.playbook";
  const offTopicReply = playbookPage === null ? ACCOUNT_OFF_TOPIC_REPLY : PLAYBOOK_OFF_TOPIC_REPLY;
  // As the trip handler reads it, and for its reason: a failed read costs a
  // preference, never the reservation admission just made.
  const clock = await readPreferences(userId).then(
    (prefs) => prefs.timeFormat,
    () => "12h" as const,
  );

  const meter = newTurnMeter();
  const turnId = crypto.randomUUID();
  const admittedPlan: AskStepPlan = { model: grant.modelId, tier: grant.tier, escalated: false, pivoted: false };
  const stepPlans = new Map<number, AskStepPlan>();
  // Where `open_trip` queues the trip it opens (ADR-072), for the final chunk.
  const paletteCommands = newPaletteCommandBuffer();
  // Where a shared day's write lands (M45 D9), for the same chunk.
  const playbookProposal = newPlaybookProposalBuffer();
  const trips = newAccountTrips(userId, readAccountTrips);
  // The widget the turn ends in (ADR-084). About no trip, so a plan page is a
  // trip the person names, found the way `open_trip` finds one.
  // No trip role here: a role is the trip's, so `planPageOf` checks it on the
  // trip named, and a viewer's change is handed nowhere.
  const limit: ChangeLimit = grant.entitlements.has("ai.command") ? null : "plan";
  const uiOutcome = newUiOutcomeBuffer(
    capabilitiesOf(grant.surface, limit).targets,
    (trip) => planPageOf(trips, trip),
    () => playbookProposal.collected() !== null,
  );
  const tools = aiToolsFor(
    grant.tools,
    {
      trips,
      paletteCommands,
      uiOutcome,
      // `show_options` cites what a tool returned this turn; nothing here
      // searches places, so it stays empty and a place card is refused.
      placeCache: newPlaceCache(),
      playbookProposal,
      ...(playbookPage === null
        ? {}
        : {
            playbookPage: newPlaybookPageReads(playbookPage, {
              day: (savedDayId) => savedDayLibrary.readable(savedDayId, userId),
              list: (page) => readPlaybookList(page, userId),
            }),
          }),
    },
    meter,
  );
  const offeredNames = grant.tools.map((tool) => tool.name);

  // The trip handler's settlement, on the same latch and for the same
  // reasons (see `settled` there): the record, the metrics, the ledger row and
  // the step refund, written once on whichever path the turn ends.
  let settled: Promise<void> = Promise.resolve();
  afterResponse?.(() => settled);
  // A write started before the latch fires (the capability gap, from the final
  // chunk's metadata) joins `settled`, and the latch keeps what is already on it.
  const track = (write: Promise<unknown>): void => {
    settled = Promise.all([settled, write]).then(() => undefined);
  };
  let wrapUpReason: AskWrapUp | null = null;
  const recorder = createAskRecorder({
    turnId,
    entryPersona: grant.persona,
    startedAt,
    tier: grant.tier,
    stepPlan: (index) => stepPlans.get(index),
    tripId: null,
    endpoint,
    userId,
    scope,
    question,
    turn,
    simulated: grant.simulated,
    model: grant.modelId,
    offeredTools: offTopic ? [] : offeredNames,
    wrapUp: () => wrapUpReason,
    classification,
    taskClass: offTopic ? OFF_TOPIC : grant.taskClass,
    planVersionRef: grant.entitlements.planVersionRef,
    meter,
    sink: (record, ledger) => {
      (sink ?? logAskAnalyticsIsolated)(record, ledger);
      recordAskMetrics(record, ledger);
      settled = Promise.all([
        settled,
        grant.stepReservation ? settleAiSteps(grant.stepReservation, quotaUnitsOf(ledger)) : Promise.resolve(),
        recordTurnLedger(ledger),
      ]).then(() => undefined);
    },
  });

  if (offTopic) {
    recorder.finish({ text: offTopicReply, finishReason: "stop", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } });
    return replyStream(offTopicReply, grant.simulated);
  }

  let wrapUpStep: number | null = null;
  const deadline = new AbortController();
  const untilHard = deadlines.hardMs - (Date.now() - startedAt);
  if (untilHard <= 0) deadline.abort(new AskDeadlineError(deadlines.hardMs));
  const hardDeadline: ReturnType<typeof setTimeout> = setTimeout(
    () => deadline.abort(new AskDeadlineError(deadlines.hardMs)),
    Math.max(0, untilHard),
  );
  hardDeadline.unref?.();

  const agent = buildAskAgent({
    model: grant.model,
    tier: grant.tier,
    meter,
    instructions: renderPrompt(
      playbookPage === null ? accountInstructionBlocks(scope, limit)
        : playbookInstructionBlocks(scope, grant.surface, limit),
    ),
    tools,
    activeTools: offeredNames,
    // The wrap-up step alone: an account turn has no escalation or pivot to
    // apply, so the deadline and the token ceiling are all a step can change.
    prepareStep: ({ stepNumber, steps }) => {
      stepPlans.set(stepNumber, admittedPlan);
      if (wrapUpStep === null) {
        if (Date.now() - startedAt >= deadlines.stepMs) wrapUpReason = "deadline";
        else if (inputTokensSpent(steps) > ASK_INPUT_TOKEN_CEILING) wrapUpReason = "input-tokens";
        if (wrapUpReason !== null) wrapUpStep = stepNumber;
      }
      return wrapUpStep === null ? {} : { activeTools: [], toolChoice: "none" as const };
    },
    stopWhen: [isStepCount(MAX_ASK_STEPS), ({ steps }) => wrapUpStep !== null && steps.length > wrapUpStep],
    // Its own name in Sentry's AI Agents view, so each door's runs are not
    // folded into another's.
    functionId: endpoint,
    onStepEnd: (step) => recorder.observeStep(step),
    onEnd: async (end) => {
      clearTimeout(hardDeadline);
      recorder.finish(end);
      await settled;
    },
  });

  const validated = await safeValidateUIMessages({
    messages,
    tools: tools as unknown as Parameters<typeof safeValidateUIMessages>[0]["tools"],
    dataSchemas: ASK_DATA_SCHEMAS,
  });
  if (!validated.success) {
    clearTimeout(hardDeadline);
    if (grant.stepReservation) await settleAiSteps(grant.stepReservation, 0);
    return badRequest(`malformed thread: ${validated.error.message}`);
  }

  try {
    const noteAbandoned = () => {
      clearTimeout(hardDeadline);
      recorder.abandon("abort");
    };
    if (request.signal.aborted) noteAbandoned();
    else request.signal.addEventListener("abort", noteAbandoned, { once: true });
    const noteDeadline = () => recorder.abandon("abort", deadline.signal.reason);
    if (deadline.signal.aborted) noteDeadline();
    else deadline.signal.addEventListener("abort", noteDeadline, { once: true });

    const result = await agent.stream({
      prompt: withTurnContext(
        await convertToModelMessages(validated.data, { tools, convertDataPart: askAnswerPart }),
        renderMessage(turnContextBlocks(clock, [], [])),
      ),
      abortSignal: AbortSignal.any([request.signal, deadline.signal]),
    });
    const stream = result.toUIMessageStream({
      originalMessages: validated.data,
      // An account turn ends on an answer, and a shared day's may end on the
      // one card its write drafted (M45 D9); either with where it takes the
      // person, as the trip door's does.
      messageMetadata: ({ part }): AskStreamMetadata | undefined => {
        if (part.type === "error") {
          clearTimeout(hardDeadline);
          recorder.abandon("error", part.error);
        }
        if (part.type !== "finish") return undefined;
        const proposal = playbookProposal.collected();
        const outcome = withUiOutcome(proposal === null ? undefined : { proposal }, uiOutcome, { turnId, surface: grant.surface, persona: grant.persona, track });
        return withTurnId(withPaletteCommands(outcome, paletteCommands), turnId);
      },
      onError: askFailureMessage,
    });
    return createUIMessageStreamResponse({
      stream: stream.pipeThrough(retractTextBesideTools()),
      headers: { [SIMULATED_HEADER]: String(grant.simulated) },
    });
  } catch (err) {
    clearTimeout(hardDeadline);
    recorder.abandon("error", err);
    return Response.json(
      { error: askFailureMessage(err), simulated: grant.simulated },
      { status: isModelSideFailure(err) ? 503 : 500 },
    );
  }
}
