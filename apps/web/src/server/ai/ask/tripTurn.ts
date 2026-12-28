// The trip door: `handleAskRequest`, one turn about one trip — admission,
// then build the agent, then stream (ADR-043 decision 3). The shared agent
// wiring lives in `ask/agent.ts`, prompt construction in
// `ask/instructions.ts`, stream shaping in `ask/streaming.ts`; what is
// left here is this door's own orchestration: escalation, persona
// switches, page pivots, plan steering and settlement. Split out of
// `handleAskRequest.ts` (2026-12-27 review).
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  experimental_createSteering,
  isStepCount,
  safeValidateUIMessages,
} from "ai";
import {
  reserveAiSteps,
  settleAiSteps,
  type StepReservation,
} from "@/server/entitlements/quota";
import { OFF_TOPIC } from "@/server/ai/askIntent";
import {
  nowBlocks,
  turnNowOf,
  type TurnNow,
} from "@/server/assistant/context";
import { buildTripGlobals } from "@/server/platform/tripGlobals";
import { readPreferences } from "@/server/identity/users";
import { MAX_DAYS_READ_PER_TURN } from "@/server/assistant/limits";
import {
  buildProposal,
  diagnosticDrops,
  droppedWrites,
} from "@/server/ai/writeTools";
import {
  pageInsertsMetadata,
  pageOutcomeOf,
} from "@/server/ai/pageTools";
import {
  applyDraft,
  withDraft,
} from "@/server/ai/proposalDraft";
import { retractTextBesideTools } from "@/server/ai/finalStepText";
import {
  detectUsedExamples,
  getPlanExamples,
  planRetrievalEnabled,
  selectPromptExamples,
} from "@/server/ai/planExamples";
import {
  askOutcomeRecord,
  recordAskOutcome,
  storesAsSuggestion,
  storesFromChat,
  suggestProposal,
} from "@/server/ai/suggestProposal";
import {
  chatLogFor,
  notebookDirectory,
  placeSearchPort,
  playbookLibrary,
  savedDayLibrary,
} from "@/server/ai/assistantPorts";
import { typedAddressesIn } from "@/server/assistant/typedAddresses";
import {
  capabilitiesOf,
  switchedBlock,
  type ChangeLimit,
} from "@/server/assistant/capabilities";
import { type PersonaId } from "@/server/assistant/personas";
import { hasAtLeast } from "@/server/platform/accessPolicy";
import {
  newDayReadBudget,
  newEscalationBuffer,
  newNotebookRefs,
  newPageBuffer,
  newPaletteCommandBuffer,
  newPlaceCache,
  newProposalBuffer,
  newUiOutcomeBuffer,
} from "@/server/assistant/deps";
import {
  renderMessage,
  renderPrompt,
  untrusted,
} from "@/server/assistant/prompt";
import {
  aiToolsFor,
  ambientContextFor,
} from "@/server/assistant/registry";
import { listGuests } from "@/server/access/guests";
import type { TurnOrigin } from "@/server/assistant/defineTool";
import {
  badRequest,
  evaluateAiGrant,
  modelIdOf,
} from "@/server/assistant/admission";
import { admissionPorts } from "@/server/ai/admissionPorts";
import {
  endStoppableTurn,
  endsStoppableTurn,
  registerStoppableTurn,
} from "@/server/ai/askStop";
import {
  ASK_PROPOSAL_FAILED_MESSAGE,
  SIMULATED_HEADER,
  type AskStreamMetadata,
  type AssistantProposal,
} from "@tc/contracts";
import type {
  LanguageModel,
  ModelMessage,
} from "ai";
import {
  createAskRecorder,
  type AskAnalyticsSink,
  type AskStepPlan,
  type AskWrapUp,
} from "@/server/assistant/askAnalytics";
import {
  newTurnMeter,
} from "@/server/assistant/ledger";
import { recordTurnLedger } from "@/server/entitlements/usage";
import { recordAskMetrics } from "@/server/ai/aiMetrics";
import { INSERT_PLAYBOOK_DAY } from "@/server/assistant/tools/insertPlaybookDay";
import {
  ASK_HARD_DEADLINE_MS,
  ASK_STEP_DEADLINE_MS,
  AskDeadlineError,
  type AskDeadlines,
} from "@/server/ai/askDeadline";
import { newIntentLatch } from "@/server/assistant/intents";
import {
  DEFAULT_STEP_BUDGET,
  planStepBudget,
} from "@/server/assistant/taskClass";
import {
  continueDaysOf,
  formatDays,
  keptFreeDaysOf,
  requestedDaysOf,
} from "@/lib/planDays";
import {
  missingDays,
  PLAN_NOTE_PREFIX,
  planScope,
  tightTransfers,
} from "@/server/ai/planCoverage";
import {
  MAX_ASK_STEPS,
  OFF_TOPIC_REPLY,
  CLASSIFIER_ROUND_TRIPS,
  ASK_INPUT_TOKEN_CEILING,
  inputTokensSpent,
  quotaUnitsOf,
  logAskAnalyticsIsolated,
} from "@/server/ai/ask/shared";
import {
  instructionsFor,
  instructionBlocks,
  standingOf,
  turnContextBlocks,
  withTurnContext,
} from "@/server/ai/ask/instructions";
import {
  replyStream,
  suggestOnFinish,
  withPaletteCommands,
  withTurnId,
  withUiOutcome,
  ASK_DATA_SCHEMAS,
  askAnswerPart,
  shownDaysOf,
  notAppliedMetadata,
  isModelSideFailure,
  askFailureMessage,
  pivotsOf,
  dedupeTools,
  briefFor,
} from "@/server/ai/ask/streaming";
import { buildAskAgent } from "@/server/ai/ask/agent";
const MAX_TIGHT_LISTED = 5;

/**
 * The first day a plan turn may still plan, 1-based: today on an under-way
 * trip (`TurnNow.dayIndex`, `tripNow`'s day on its own clock), one past the
 * last day on an ended one, and day 1 before the trip starts or when the trip
 * has no dates to tell.
 */
function firstOpenDay(now: TurnNow | null, dayCount: number): number {
  if (now?.phase === "ended") return dayCount + 1;
  if (now?.phase === "underway" && now.dayIndex !== null) return now.dayIndex + 1;
  return 1;
}

/**
 * `sink` and `model` are test seams: an injected model is used as-is and the
 * flag is never consulted, and an injected sink lets a test read the analytics
 * record instead of the console. `handleApplyProposalRequest` (`ask/applyProposal.ts`) takes a
 * `geocoder` on the same terms.
 *
 * `afterResponse` is how the turn's ledger writes outlive the response
 * (KI-2026-09-14-b). The route passes Next's `after()`; the handler hands it
 * one task, registered before the stream starts, that awaits whatever writes
 * the recorder's latch started — on every end path, including the abort and
 * error paths that used to be best-effort. A test passes a collector and
 * awaits it. Omitted, the completed path still awaits in `onEnd`, as before.
 *
 * `origin` is `chat` only from `runChatAskTurn` (`ask/chatTurn.ts`) (M52 decision 18):
 * the turn is offered `read_chat`, is recorded as `ask.chat`, and stores any
 * change it proposes as a suggestion only the asker may accept.
 */
export async function handleAskRequest(
  request: Request,
  tripId: string,
  model?: LanguageModel,
  sink?: AskAnalyticsSink,
  deadlines: AskDeadlines = { stepMs: ASK_STEP_DEADLINE_MS, hardMs: ASK_HARD_DEADLINE_MS },
  afterResponse?: (task: () => Promise<void>) => void,
  origin: TurnOrigin = "ask",
): Promise<Response> {
  // The clock the deadlines run on starts HERE, before admission: the
  // classifier's round-trip and every read admission makes are inside the
  // same 300 seconds the platform counts.
  const startedAt = Date.now();
  // **One call, one verdict, one audit line** (ADR-043 decision 3). Every step
  // that could refuse this turn — the demo trip, the guard, the byte cap, the
  // request shape, the verified surface, model selection, the quota and the
  // classifier — runs inside `evaluateAiGrant`, in a declared order that a test
  // asserts (assistant/admission.ts). What comes back is either the refusal's own Response,
  // unchanged in status, code and wording, or everything this turn is allowed
  // to hold.
  const admission = await evaluateAiGrant({
    request,
    tripId,
    model,
    ports: admissionPorts,
    // **`+ CLASSIFIER_ROUND_TRIPS`, because the classifier is a provider call
    // too.** `MAX_ASK_STEPS` bounds the AGENT loop; `classifyTask` runs one
    // more round-trip before it, inside `evaluateAiGrant`. Reserving only the
    // loop's bound meant a classified turn could make 9 calls against an
    // 8-step reservation, and `settleAiSteps` clamps what it settles to what
    // was reserved — so the ninth was silently dropped from quota accounting
    // on every classified turn. `stepQuotaUnits` counts it, so the
    // reservation has to as well. (CodeRabbit, PR #178.)
    //
    // **Every turn's budget, not a plan turn's** (M68 decision 6). The class
    // is not known here: `classifyTask` runs after `admitQuota`, and it has to,
    // or an actor already over their ceiling would still spend a classifier
    // round-trip. Reserving a plan turn's budget for every turn refused a question
    // that fit in the 9 steps it needs, so a plan turn reserves the rest once
    // it is known to be one (`planTopUp` below).
    stepBudget: MAX_ASK_STEPS + CLASSIFIER_ROUND_TRIPS,
    origin,
    // Where the trip is at the turn's own start (M52 decision 14a): the tool
    // set, the *now* line and `find_places_near_now` all read this one value.
    now: (trip, deviceZone) => turnNowOf(trip, buildTripGlobals(trip), startedAt, deviceZone),
  });
  if (!admission.ok) return admission.refusal.response;
  const { grant } = admission;
  const { userId, scope, page, messages, question, turn, classification } = grant;
  // **The trip this turn reads and proposes against is the saved one with the
  // waiting card's changes applied** (M68 decision 3), so a follow-up plans on
  // what the person is looking at. `grant.detail` stays the saved trip, which
  // is what an approval commits against.
  const draft = applyDraft(grant.detail, tripId, grant.draft ?? undefined);
  const detail = draft.detail;
  // **A plan turn** (M68 decisions 5 to 7): its own instruction, a step
  // budget sized to the days it has left, and a server count of the days it
  // has not planned. Only a class
  // somebody determined: a classifier that failed open answers `plan` to get
  // the widest tools, and must not also turn a question into a long draft
  // of the whole trip. A viewer or an unentitled actor cannot propose, so has
  // no plan to draft and no plan budget.
  const planTurn = grant.taskClass === "plan" && grant.posture === "propose" && classification?.failedOpen !== true;
  // The days the request named, in the card's *Continue with days…* or in its
  // own words ("plan days 2 and 3"); null when it named none.
  const namedDays = planTurn ? (continueDaysOf(question) ?? requestedDaysOf(question)) : null;
  // **The days the turn is checked against**: the named ones, or the whole
  // trip, less days the trip does not have, days already past and days the
  // person keeps free ("keep day 3 free"). A kept-free day counted as missing
  // would be steered over and offered as *Continue with day 3*. "Past" is
  // before today on an under-way trip, where today is the day whose own
  // midnight, in that day's time zone, has come (`tripNow`); every day on an
  // ended trip. A past day cannot be planned, and asking for it would hold
  // the turn open for nothing.
  const scopeDays = planTurn
    ? planScope(detail.days.length, namedDays, firstOpenDay(grant.now, detail.days.length), keptFreeDaysOf(question))
    : null;
  // **How many steps the turn plans on** (M68 part 11): about a step per three
  // days still missing, under the input ceiling, rather than a fixed 16 that
  // re-sent 180k tokens. Counted before the reservation because it sizes it.
  const wantedBudget = planTurn ? planStepBudget(missingDays(detail, [], scopeDays).length, ASK_INPUT_TOKEN_CEILING) : DEFAULT_STEP_BUDGET;
  // **The steps beyond the eight every turn has, reserved once it is known to
  // want them.** A second reservation, settled on its own (`settleSteps`),
  // because it may land in a later window than admission's. Refused, the turn
  // plans on the eight: a ceiling close enough to refuse it is no reason to
  // refuse the turn.
  const planTopUp: StepReservation | null =
    wantedBudget > DEFAULT_STEP_BUDGET && grant.stepReservation
      ? (await reserveAiSteps(grant.stepReservation.policies, userId, undefined, new Date(), wantedBudget - DEFAULT_STEP_BUDGET))
          .reservation
      : null;
  const stepBudget = wantedBudget > DEFAULT_STEP_BUDGET && planTopUp === null ? DEFAULT_STEP_BUDGET : wantedBudget;
  // Admission's reservation takes the first round-trips, the top-up the rest.
  const settleSteps = (steps: number): Promise<unknown> => {
    const first = grant.stepReservation;
    return Promise.all([
      first ? settleAiSteps(first, steps) : null,
      planTopUp ? settleAiSteps(planTopUp, Math.max(0, steps - (first?.reserved ?? 0))) : null,
    ]);
  };
  const fromChat = origin === "chat";
  // The trip's guests, read beside the turn's detail — `commands.ts`' pattern
  // from guests spec P2: a committed read, not in the admission transaction,
  // with the same freshness story `accessRev` gives every other reader. The
  // read tools count travellers over members AND guests, while the overlaid
  // detail carries the members alone.
  const guests = await listGuests(tripId);
  // Refused before anything below is built for it (see `OFF_TOPIC_REPLY`).
  const offTopic = classification?.offTopic === true;
  // The asker's clock, for `clockTimesLine`. Read AFTER admission, so the step
  // budget is already reserved — and nothing settles it until the recorder's
  // sink exists below. A throw here would strand that reservation, so a failed
  // read answers the default clock instead: the turn loses a preference, never
  // quota, and "12h" is what every account starts on.
  const clock = await readPreferences(userId).then(
    (prefs) => prefs.timeFormat,
    () => "12h" as const,
  );

  // The two halves the run's final chunk can carry, read off the GRANT rather
  // than tracked beside it. They stay mutually exclusive by construction: a
  // page scope caps `itinerary` at `read`, so a page turn cannot propose a
  // planning change, and no other surface names `pages` at all.
  // **Read as a function, because escalation can change the answer mid-turn.**
  //
  // `grant.grants` is the truth about the turn as ADMITTED, and on a withheld
  // turn it says `itinerary: read` — which is exactly right until the model
  // escalates, and a lie afterwards. Both call sites run at the END of the run
  // (`onEnd` and `messageMetadata`), by which time the buffer knows, so this
  // reads the grant that was actually in force rather than the one the turn
  // started with. A boolean captured here would drop the proposal an escalated
  // turn just built.
  const proposesPlan = () => servingNow().grants.itinerary === "propose";
  const proposesPage = grant.grants.pages === "propose";
  // **This turn's numbered search results, and the reason a `placeRef` means
  // anything** (M9 grounding). Minted per turn beside the two collectors and
  // never shared: a ref that outlived its turn would resolve to a place from a
  // different question. Read below by `buildProposal`, which turns each
  // citation into the location that actually commits.
  const placeCache = newPlaceCache();
  // The dry run is the one the proposal is built with, so a write tool's
  // answer and the card cannot disagree about what the trip refuses.
  const proposalBuffer = newProposalBuffer(
    (intents) =>
      droppedWrites(intents, detail, { tripId, actorId: userId, placeCache }).map(({ index, noOp, call }) => ({
        index,
        noOp,
        message: call.message,
      })),
    draft.inserts.map((insert) => insert.savedDayId),
  );
  const pageBuffer = newPageBuffer();
  // **The turn's escalation latch** (M9 design §1b). Minted whether or not the
  // turn can escalate: a buffer nothing can reach costs one object, and making
  // it conditional would put "can this turn escalate?" in two places.
  const escalation = newEscalationBuffer();
  // **A link's two guards, minted per turn** (ADR-057). The notebook numbers
  // `get_widget` prints and `insert_widget` resolves are this turn's alone —
  // a number that outlived it could name a different notebook. The addresses
  // are the ones in THIS message, the asker's own words: an address the model
  // read anywhere else, or in an earlier message, is not in the set.
  const notebooks = newNotebookRefs(
    () => notebookDirectory.list(tripId),
    scope.kind === "page" ? scope.pageId : null,
  );
  const typedAddresses = typedAddressesIn(question);
  // **The turn's read budget** (2026-10-10): how many distinct days `read_day`
  // has returned in full, against `MAX_DAYS_READ_PER_TURN`. Per turn for the
  // reason every collector here is — a count that outlived its turn would
  // refuse the next question for what the last one read.
  const readBudget = newDayReadBudget(MAX_DAYS_READ_PER_TURN);
  // Where the turn takes the person (ADR-072): palette ids, carried on the
  // final chunk beside whatever outcome the turn has.
  const paletteCommands = newPaletteCommandBuffer();
  // The widget the turn ends in, if any (ADR-084), and where this surface may
  // hand off to. A plan page from here is this trip's own; the trip and day
  // surfaces are the plan page, so their block never names it. The limit is
  // the same rule `grantTools` caps the role by, so the block and the tools
  // agree on whether this person may change the trip at all.
  const limit: ChangeLimit =
    detail === null || !hasAtLeast(userId, detail.members, "editor") ? "role" : grant.entitlements.has("ai.command") ? null : "plan";
  const uiOutcome = newUiOutcomeBuffer(
    capabilitiesOf(grant.surface, limit).targets,
    async () => ({ command: `go:trip:${tripId}:view:Plan` }),
    () => proposalBuffer.collected().length > 0 || proposalBuffer.inserts().length > 0 || pageBuffer.inserted().nodes.length > 0,
  );
  // **The turn's intent, and the one way it changes** (ADR-058). A board turn
  // holds a latch with nowhere to go — its pivot is the escalation above — so
  // `switch_intent` is never offered there and the latch is never asked.
  let stepsTaken = 0;
  // It also holds the turn's persona (M57): the entry one until `switch_persona`
  // crosses an edge, which the latch re-checks against the turn's own caps.
  const intent = newIntentLatch(grant.taskClass, grant.intents?.reachable ?? [grant.taskClass], () => stepsTaken, {
    entry: grant.persona,
    caps: grant.turnCaps,
  });

  // **What the step about to run holds** (M57): the entry persona's set, the
  // escalated one once the model escalates, or either of a persona the turn
  // switched to. One lookup, read by `prepareStep` and by whatever asks what
  // the turn may do now, so the two cannot disagree about which persona it is.
  const servingNow = () => {
    const persona = intent.persona();
    const switched = persona === grant.persona ? undefined : grant.switches[persona];
    const base = switched ?? {
      tools: grant.tools,
      grants: grant.grants,
      classWithheld: grant.classWithheld,
      tier: grant.tier,
      model: grant.model,
      escalation: grant.escalation,
    };
    const escalated = escalation.escalated() !== null && base.escalation !== null;
    return { ...(escalated ? base.escalation! : base), classWithheld: base.classWithheld, escalated, persona };
  };

  // The turn's meter: one object, handed to the tool set that fills it and to
  // the recorder that reads it. It is minted here rather than inside either,
  // because "this turn's tool calls" is a fact about the turn and both halves
  // have to agree on which turn that is.
  const meter = newTurnMeter();
  // **The turn's id** (M31 Phase 1): the `ai_usage` row's key and the parent
  // of its step and tool-call rows, minted here because no id for a turn
  // existed anywhere on the server before.
  const turnId = crypto.randomUUID();
  // What `prepareStep` chose for each step, read by the recorder for the
  // per-step row. The admitted model and tier unless a step says otherwise.
  const admittedPlan: AskStepPlan = { model: grant.modelId, tier: grant.tier, escalated: false, pivoted: false };
  const stepPlans = new Map<number, AskStepPlan>();
  // The persona the last step ran as, so the step that first runs as another can say it crossed an edge.
  let servedPersona: PersonaId = grant.persona;
  // The positions in `proposalBuffer.collected()` that the dry run dropped,
  // written in `onEnd` and read by the recorder at the latch it fires there.
  let droppedIndices: ReadonlySet<number> = new Set();

  // **Every tool the turn could hold, BUILT — and only the ones it holds NOW,
  // ACTIVE.** The distinction is the whole of how escalation stays cheap.
  //
  // A tool's SCHEMA is what costs: ~85% of a step's fixed input is tool schemas
  // and ~3,400 tokens of that is the write half (askIntent.ts's measurement),
  // which is the entire reason the classifier call exists. `activeTools` is
  // what decides which schemas go on the wire, so building the escalated set up
  // front and leaving it inactive costs nothing on a turn that never escalates
  // — which is almost all of them.
  //
  // Building it up front is what lets `prepareStep` widen without re-minting
  // tools mid-stream against a different set of collectors.
  const buildable = dedupeTools([
    ...grant.tools,
    ...(grant.escalation?.tools ?? []),
    // Every intent a page turn can pivot to, built now for the reason the
    // escalated set is: `prepareStep` only chooses among tools that exist.
    ...Object.values(grant.intents?.byIntent ?? {}).flatMap((entry) => entry.tools),
    // And every persona a switch can reach, with its escalated set, for the same reason.
    ...Object.values(grant.switches).flatMap((entry) => [...entry.tools, ...(entry.escalation?.tools ?? [])]),
  ]);
  const tools = aiToolsFor(
    buildable,
    {
      proposalBuffer,
      pageBuffer,
      playbooks: playbookLibrary,
      savedDays: savedDayLibrary,
      placeSearch: placeSearchPort,
      placeCache,
      escalation,
      notebooks,
      typedAddresses,
      intent,
      readBudget,
      paletteCommands,
      uiOutcome,
      // Only where `read_chat` can be offered, which is only here.
      ...(fromChat ? { chatLog: chatLogFor(detail, userId) } : {}),
      // Null only on a turn about no trip, where nothing that reads it is offered.
      ...(grant.now === null ? {} : { now: grant.now }),
    },
    meter,
  );
  // **What the model was actually handed this step**, which is the measurement
  // `uncalledTools` is arithmetic over. It is the ACTIVE set, not the built
  // one: a schema that never went on the wire was not offered, and counting it
  // would make the number this endpoint's whole cost story rests on a fiction.
  const offeredNames = grant.tools.map((tool) => tool.name);
  // **The escalated set ALONE, which excludes the escalation tool itself.**
  // Once the turn holds the change tools there is nothing left to escalate to,
  // and leaving it active would let a model spend a second charged step asking
  // for what it already has. `escalate.ts`'s latch would refuse it; not
  // offering it is cheaper and clearer.
  const escalatedNames = grant.escalation === null ? [] : grant.escalation.tools.map((tool) => tool.name);

  // The step settlement's promise, so the end-of-turn path below can AWAIT it.
  //
  // The sink is synchronous — it is the AI SDK's own callback dispatch — but a
  // counter write is not, and a `void`ed one races the response: the serverless
  // function is free to stop once the stream closes, which would silently drop
  // the settlement and put this endpoint back where KI-67 found it. `onEnd` is
  // awaited by the SDK (`notify`, ai/dist), so awaiting there keeps the write
  // inside the request's own lifetime.
  //
  // The abort and error paths still settle, and still do not await: the
  // response is already gone or already failing, and best-effort is the honest
  // guarantee there. `settleAiSteps` never throws, so an unawaited one cannot
  // become an unhandled rejection.
  let settled: Promise<void> = Promise.resolve();
  // **And on every path, once the response has gone** (KI-2026-09-14-b). The
  // task reads `settled` when it RUNS, after the response closes — by which
  // point the latch has fired on whichever path the turn ended, and `settled`
  // is that path's writes. Registered now, inside the request's own scope,
  // because `after()` throws when called from outside one.
  afterResponse?.(() => settled);
  // A write started before the latch fires (the capability gap, from the final
  // chunk's metadata) joins `settled`, and the latch keeps what is already on it.
  const track = (write: Promise<unknown>): void => {
    settled = Promise.all([settled, write]).then(() => undefined);
  };

  // Why the run wrapped up early — the step deadline or the input-token
  // ceiling — for the record, which reads it. Declared BEFORE the recorder,
  // not beside `wrapUpStep` below: a turn can end before the agent exists
  // (the off-topic refusal finishes the recorder straight away), and reading
  // a `let` declared further down is a TDZ throw on exactly that path.
  let wrapUpReason: AskWrapUp | null = null;
  // The plan turn's example count for the ledger, set once retrieval has run
  // further down; declared here for the same reason as `wrapUpReason`.
  let planExampleCount: number | null = null;
  const recorder = createAskRecorder({
    turnId,
    entryPersona: grant.persona,
    // The request's own start, read before admission, so the turn's latency
    // includes admission and the classifier's round-trip (Copilot on #301).
    startedAt,
    ...(fromChat ? { endpoint: "ask.chat" as const } : {}),
    tier: grant.tier,
    stepPlan: (index) => stepPlans.get(index),
    // **Which write calls reached the proposal**: a call whose collected
    // intent survived the dry run, or whose playbook insert was collected.
    // Read at the latch of a completed turn, which `onEnd` fires after it has
    // set `droppedIndices` from the same dry run the proposal is built from.
    reachedCalls: () => {
      const reached = new Set<string>();
      if (!proposesPlan()) return reached;
      proposalBuffer.collectedBy().forEach((callId, index) => {
        if (callId !== null && !droppedIndices.has(index)) reached.add(callId);
      });
      for (const callId of proposalBuffer.insertsBy()) if (callId !== null) reached.add(callId);
      return reached;
    },
    tripId,
    userId,
    scope,
    question,
    turn,
    simulated: grant.simulated,
    model: grant.modelId,
    // What was actually handed to the agent, not what a constant says was —
    // "offered" has to be a measurement for `uncalledTools` to mean anything.
    // It is now the same array the grant's role check was computed from,
    // rather than a second one tied to it by a test.
    // A refused off-topic turn is offered nothing: the agent never runs.
    offeredTools: offTopic ? [] : offeredNames,
    // Read at write time, like `collectedWrites`: the escalation happens
    // mid-stream, several frames after this recorder is built, so a value
    // captured here would always be null.
    escalation: () => escalation.escalated(),
    // What the user was shown as not added — the same computation the stream's
    // final chunk makes, so the record and the rail cannot disagree.
    droppedInserts: () => (proposesPage ? pageOutcomeOf(pageBuffer.inserted()).dropped : []),
    // Page pivots from the latch, and a board escalation as the pivot it is.
    pivots: () => pivotsOf(intent.pivots(), escalation.escalated(), grant.taskClass),
    // Set in `prepareStep`, several frames after this recorder is built.
    wrapUp: () => wrapUpReason,
    planExamples: () => planExampleCount,
    // **Read at write time, so an aborted step's writes are still in the
    // record.** Both buffers hand back copies, so this cannot mutate the turn's
    // own account of what the model asked for. The insert carries the saved
    // day's id rather than its name: `name` is author-written and this record
    // is not a place for unfenced user text.
    collectedWrites: () => [
      ...proposalBuffer.collected().map((intent) => ({ name: intent.type, input: intent.args })),
      // **`keyField`, because this is the one write tool that can be observed
      // without collecting.** `insert_playbook_day` returns an error before
      // `addInsert` on a full proposal or an id it cannot open, so a turn that
      // calls it once with a bad id and once in a step that aborts has one of
      // each — and counting by name alone would call that square and drop the
      // insert the user then approved. Keyed on `savedDayId`, the counts are
      // compared within one identity and the missing call is added.
      ...proposalBuffer.inserts().map((insert) => ({
        name: INSERT_PLAYBOOK_DAY,
        input: { savedDayId: insert.savedDayId },
        keyField: "savedDayId",
      })),
    ],
    // Beside `question` and `offeredTools`, which is what makes a
    // misclassification diagnosable after the fact rather than only visible as
    // an assistant that would not act.
    classification,
    // What the turn was FOR, and which plan version was in force — the two
    // fields the ledger carries that the recorder cannot observe for itself.
    // `compose` is a fact about the surface, so only admission knows it.
    taskClass: offTopic ? OFF_TOPIC : grant.taskClass,
    planVersionRef: grant.entitlements.planVersionRef,
    // The per-tool timings and any vendor lookup, collected by the tool set
    // below and read at the latch.
    meter,
    // **One writer, and now four readers** (ADR-043 decision 4, spec §6).
    // `createAskRecorder`'s single-writer latch already guarantees this fires
    // exactly once per turn, on all three end paths (`onEnd`, abort, error) —
    // which makes it the right place to emit the metrics too, rather than
    // repeating that once-only logic at each of the three call sites and
    // getting it subtly wrong at one of them.
    //
    // The fourth reader is the `TurnLedger` itself, built by the recorder
    // inside that same latch, so *"written on all three end paths, including
    // failure"* costs nothing: the round-trips already made were already paid
    // for, and this is the one place that knows about all of them.
    //
    // The injected `sink` stays a pure test seam: a test that passes one reads
    // the record instead of the console, exactly as before, and
    // `recordAskMetrics` is a no-op without a Sentry client.
    sink: (record, ledger) => {
      // The ledger goes to the injected sink too: a test asserting what a turn
      // cost should read the same value production settles against, not a
      // reconstruction of it.
      (sink ?? logAskAnalyticsIsolated)(record, ledger);
      recordAskMetrics(record, ledger);
      // **The fifth reader of the same latch: M20 link 9's durable row.**
      //
      // The log is not a ledger. `console.info("ai.ask", …)` already carries
      // every field this row needs and is still not sufficient — runtime logs
      // are retained briefly and are not queryable as a series (on Vercel, the
      // host then, `M16-assistant-read-agent.md` records finding exactly ONE `ai.ask`
      // entry across seven days). The table exists because the log cannot
      // answer a question about last month, which is the question a price has
      // to be set from.
      //
      // Here rather than at three call sites, for the reason the metrics and
      // the settlement are here: this latch already fires exactly once per
      // turn on all three end paths, so *"every AI request writes one row,
      // INCLUDING a request that fails partway"* costs nothing. The
      // round-trips were still paid for.
      //
      // **Tracked on `settled`, not fire-and-forget.** It was
      // `void recordTurnLedger(ledger)`, which reads as harmless beside a
      // never-throwing writer — but "never throws" is not "finishes", and a
      // serverless invocation (Vercel's, the host before M59) could stop once the
      // streaming response closed. See
      // `settled`'s own comment. Neither writer throws, so the combined promise
      // cannot reject and the abort and error paths, which still do not await,
      // cannot produce an unhandled rejection.
      const recorded = recordTurnLedger(ledger);
      // The other half of KI-94 (KI-67 before it): admission reserved the FULL
      // step budget, and this refunds what the turn did not use. A third
      // consumer of the same single-writer latch, for the same reason the
      // metrics are — the provider was paid for those steps on all three end
      // paths (`onEnd`, abort, error), and repeating once-only logic at each of
      // them is how one gets it subtly wrong at one.
      //
      // Not awaited, and it cannot be: this fires from inside the agent's own
      // callback dispatch, long after the Response was returned. `settleAiSteps`
      // never refuses and never throws (see its comment) — a counter write must
      // not turn an answer the user already has into an error.
      //
      // **The classifier's own round-trip is a LEDGER LINE, not a `+ 1` added
      // here.** `record.steps` is observed from `agent.onStepEnd`, so it can
      // only ever see steps the agent took; `classifyAskIntent` runs BEFORE the
      // agent exists and spends `classifierModel` on the same key. Settling the
      // agent's steps alone under-meters every classified turn by exactly one —
      // an editor turn can cost nine round-trips and settle eight, which is the
      // same shape as KI-67 itself (a control that does not bound the thing it
      // exists to bound) reintroduced inside the fix for it. This used to be a
      // hand-written term with a comment explaining why it must never be
      // dropped. It is now structural: `stepQuotaUnits` weighs the ledger's
      // `cost.classifier`, which exists if and only if a classification
      // round-trip was actually made — a bare "yes" short-circuits it and a
      // viewer's turn is never classified, so neither has a line and neither
      // adds one. A page turn is classified (ADR-058) and pays for it.
      //
      // **Settled against the SAME reservation admission made**, not a fresh
      // `aiStepQuotas()` call: `grant.stepReservation` carries the exact
      // policies and window starts `reserveAiSteps` charged, so a window that
      // rolled between admission and settlement still refunds the window that
      // was actually charged (see `StepReservation`'s own comment). Falling
      // back to the default ceilings here would settle against a different
      // plan than the admission charge, which is a silent mis-charge on
      // exactly the accounts M20 exists to bill.
      //
      // `stepReservation` is only ever null when `admitQuota` itself never ran
      // — unreachable on this path, since a turn that reached the agent
      // already cleared admission — but a defensive skip is cheaper than a
      // throw for a turn the user is already being served.
      settled = Promise.all([
        settled,
        settleSteps(quotaUnitsOf(ledger)),
        recorded,
      ]).then(() => undefined);
    },
  });

  // **A message with nothing to do with the trip or travel is not answered**
  // (2026-10-10). In production, "what's better, a Phillips or a flat head
  // screwdriver?" was answered in full, on the mid tier, holding every write
  // tool — the classifier had nowhere else to put it, and an assistant that
  // answers anything is a free chatbot on the operator's key for every
  // account. A SURE off-topic verdict ends the turn here: the agent never
  // runs, so it costs the classifier's round-trip and nothing else.
  //
  // **Through the recorder, like every turn**, so the refusal still writes its
  // `ai_usage` row (`task_class = 'off_topic'`, zero steps) and the step
  // reservation admission made is settled back to the one round-trip actually
  // spent. And as a stream with the reply as its text, not an error: an error
  // would drop the user's message from the thread, and the person should see
  // what they asked and why it was not answered.
  if (offTopic) {
    recorder.finish({ text: OFF_TOPIC_REPLY, finishReason: "stop", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } });
    return replyStream(OFF_TOPIC_REPLY, grant.simulated);
  }

  // **The two deadlines** (KI-2026-09-26-s). `wrapUpStep` is the step the soft
  // one fired on; the hard one is a timer that aborts the run outright. Both
  // are measured from `startedAt`, so admission's own time counts.
  let wrapUpStep: number | null = null;
  const deadline = new AbortController();
  const untilHard = deadlines.hardMs - (Date.now() - startedAt);
  // Already past it — admission alone can take that long on a bad day — is an
  // abort NOW, not a timer: the run must not start a step it has no time for.
  if (untilHard <= 0) deadline.abort(new AskDeadlineError(deadlines.hardMs));
  const hardDeadline: ReturnType<typeof setTimeout> = setTimeout(
    () => deadline.abort(new AskDeadlineError(deadlines.hardMs)),
    Math.max(0, untilHard),
  );
  // A timer must never be what keeps a process alive; every end path clears it anyway.
  hardDeadline.unref?.();

  // **RAG stack Part 4: example days for plan turns** (M48), behind the
  // RAG_PLAN_RETRIEVAL flag. Runs on turns already classified `plan`
  // (commitment 7: not a classifier change) and nowhere else.
  //
  // `getPlanExamples` is fail-open and never throws, so this line can only
  // ADD optional context: with the flag off it returns [] without an
  // embedding call or a database query, and the instruction below is
  // byte-identical to today's.
  const planExamples = grant.taskClass === "plan" ? await getPlanExamples({ question, userId }) : [];
  if (planExamples.length > 0) {
    console.info("rag: plan examples", {
      turnId,
      retrieved: planExamples.map((example) => example.id),
      count: planExamples.length,
    });
  }
  // The prompt's share: the top few by retrieval rank, not the whole
  // candidate set. The retrieved log above keeps the wider picture; the
  // model and the used-detection only ever see these.
  const promptExamples = selectPromptExamples(planExamples);
  // Null unless retrieval ran, so a flag-off plan turn and one that found
  // nothing do not read the same in the ledger.
  if (grant.taskClass === "plan" && planRetrievalEnabled()) planExampleCount = promptExamples.length;

  // **The plan turn's coverage note** (M68 decisions 6 and 8): which days still
  // have no timed activity, and which transfers on its days are too tight,
  // counted over the trip the turn sees (the draft applied) plus the changes it
  // has collected so far. Sent as a message at the END of the history, never as
  // a change to the instruction: the instruction and everything before the note
  // stay byte-identical, so the provider's prompt cache keeps paying off.
  let lastCoverageNote: string | null = null;
  const collectedCommands = () => {
    try {
      return buildProposal(proposalBuffer.collected(), detail, { tripId, actorId: userId, placeCache }, proposalBuffer.inserts())?.commands ?? [];
    } catch {
      // A note is advice; a throw building it must not end the turn.
      return [];
    }
  };
  // Each note stays in the history for every later step, so it is kept short
  // and the tight list is capped: a long imported trip can carry dozens.
  const coverageNote = (missing: number[], tight: string[], lastStep: boolean): string =>
    [
      PLAN_NOTE_PREFIX,
      namedDays === null ? null : `Asked for ${namedDays.length === 1 ? "day" : "days"} ${formatDays(namedDays)}.`,
      scopeDays?.length === 0
        ? "None of those days is still ahead in this trip, so there is nothing to plan: say so."
        : missing.length === 0
          ? "Every day asked for has a timed activity."
          : `No timed activity yet on ${missing.length === 1 ? "day" : "days"} ${formatDays(missing)}. Plan ${missing.length === 1 ? "it" : "them"} next, three days a pass.`,
      tight.length === 0
        ? null
        : `Too tight for the time between the stops, so fix these: ${tight.slice(0, MAX_TIGHT_LISTED).map(untrusted).join(" ")}${tight.length > MAX_TIGHT_LISTED ? ` And ${tight.length - MAX_TIGHT_LISTED} more.` : ""}`,
      lastStep && missing.length > 0
        ? "This is the turn's last step: answer now, and name the days still unplanned. The person can continue them from the card."
        : null,
    ]
      .filter((line) => line !== null)
      .join(" ");
  // The note for where the turn stands now, and whether a day in scope is still missing.
  const coverage = (lastStep: boolean): { note: string; missing: number[] } => {
    const commands = collectedCommands();
    const missing = missingDays(detail, commands, scopeDays);
    return { note: coverageNote(missing, tightTransfers(detail, commands, scopeDays), lastStep), missing };
  };
  // What a plan step adds: a fresh note at the end of the history when the
  // count changed since the last one. An unchanged count adds nothing, so the
  // carried-forward history grows only when there is news.
  const planStep = (messages: ModelMessage[], stepNumber: number, wrapUp = false): { messages?: ModelMessage[] } => {
    if (!planTurn) return {};
    const { note } = coverage(wrapUp || stepNumber >= stepBudget - 1);
    if (note === lastCoverageNote) return {};
    lastCoverageNote = note;
    return { messages: [...messages, { role: "user", content: note }] };
  };
  // **The server, not the model, keeps a plan turn going** (ADR-095 section
  // 4). The loop ends on the first step with no tool call, so a model that
  // answers "here are your first four days" would end the turn with days
  // missing and most of its steps unspent. When such a step leaves a day in
  // scope unplanned, the note is steered in as the next message, and the SDK
  // runs another step for it (`experimental_steering`), up to the budget.
  // Steering rather than `toolChoice: "required"`: a forced tool call is
  // refused by a provider whose model is thinking, and the SDK throws when a
  // model answers without one.
  //
  // **Again only after progress**: the first steer is free, and each later one
  // needs fewer days missing than at the steer before it. A model that only
  // narrated its plan ("I would add three stops… Shall I?") gets one push to
  // write it; a day it will not plan ("keep day 3 free"), or a question it
  // keeps asking, is not steered over to the budget, each time a whole step of
  // history for nothing. The turn then ends, and the card names the days left.
  const steering = experimental_createSteering();
  let missingAtLastSteer = Number.POSITIVE_INFINITY;
  const continuePlan = (step: { toolCalls: readonly unknown[] }, stepsSoFar: number) => {
    if (!planTurn || step.toolCalls.length > 0 || wrapUpStep !== null || stepsSoFar >= stepBudget) return;
    const { note, missing } = coverage(stepsSoFar >= stepBudget - 1);
    if (missing.length === 0 || missing.length >= missingAtLastSteer) return;
    missingAtLastSteer = missing.length;
    lastCoverageNote = note;
    void steering.steer(note);
  };

  const agent = buildAskAgent({
    model: grant.model,
    tier: grant.tier,
    meter,
    // Three-way, not `offerWrites` alone: the instruction has to describe the
    // tools the model was actually handed AND stay true about what the user
    // may do. An editor whose turn classified as a question is told the turn
    // is retryable; a viewer is told what is actually true of them.
    instructions: instructionsFor(
      scope,
      detail.days.length,
      grant.posture,
      briefFor(page, grant.taskClass, detail),
      grant.classWithheld,
      standingOf(detail),
      limit,
      grant.persona,
      planTurn,
    ),
    tools,
    // The narrow set is what step 1 sends. `prepareStep` below is the only
    // thing that widens it, and only after the model has said — through a
    // charged tool call — that the classifier was wrong about this turn.
    activeTools: offeredNames,
    // Keyed by tool name, and DERIVED from the same definitions: every tool
    // that declared an ambient dep gets the context, and nothing else does.
    // Over the BUILT set, not the active one: a tool activated mid-turn by
    // `prepareStep` needs its context channel already attached, and attaching
    // one to a tool that is never called costs nothing.
    toolsContext: ambientContextFor(buildable, { tripId, userId, detail, scope, guests }),
    /**
     * **The escalation, applied** (M9 design §1b).
     *
     * Not a turn restart and not a client retry: the read results already in
     * the message history are kept, and only the tools and the slot change. The
     * model that just said "this needed a change tool" gets one on its very
     * next step, in the same conversation, having spent one step to say so.
     *
     * Read off the buffer rather than off the steps, because the buffer is
     * where the once-per-turn latch lives — scanning the history for a tool
     * call would reimplement it, one frame later and with a second answer.
     */
    prepareStep: ({ stepNumber, steps, messages }) => {
      // **The persona the latch holds now, and the edge into it if this step is
      // the first to run as it** (M57). Read before the wrap-up below, so a switch
      // made on the step that tripped a limit still reaches the ledger and the
      // wrap-up row names the persona the thread is in, not the one it entered.
      const persona = intent.persona();
      const from = servedPersona;
      const asPersona = (plan: AskStepPlan): AskStepPlan =>
        persona === grant.persona ? plan : { ...plan, persona, ...(persona !== from ? { fromPersona: from, edgeKind: "switch" as const } : {}) };
      servedPersona = persona;
      // Recorded as the admitted plan first, and overwritten below by a pivot
      // or an escalation — so every step has an entry and the wrap-up step,
      // which sets no model and so runs on the admitted one, says so truly.
      stepPlans.set(stepNumber, asPersona(admittedPlan));
      // **Past the step deadline, or past the input-token ceiling, one last
      // step with no tools** — so the model says what it has rather than the
      // turn ending mid-thought, and `stopWhen` below ends the run after it.
      // The same step for both, because the answer to either is the same: stop
      // reading, and answer with what is already in the history.
      if (wrapUpStep === null) {
        if (Date.now() - startedAt >= deadlines.stepMs) wrapUpReason = "deadline";
        else if (inputTokensSpent(steps) > ASK_INPUT_TOKEN_CEILING) wrapUpReason = "input-tokens";
        if (wrapUpReason !== null) wrapUpStep = stepNumber;
      }
      if (wrapUpStep !== null) return { ...planStep(messages, stepNumber, true), activeTools: [], toolChoice: "none" as const };
      // **A persona switch** (M57): the persona the latch holds now serves the
      // step, with its own tools and instruction. Escalating inside it is the
      // same lookup, so a switched persona is not a third special case.
      if (persona !== grant.persona) {
        const serving = servingNow();
        stepPlans.set(
          stepNumber,
          asPersona({ model: modelIdOf(serving.model), tier: serving.tier, escalated: serving.escalated, pivoted: false }),
        );
        return {
          activeTools: serving.tools.map((tool) => tool.name),
          model: serving.model,
          instructions: renderPrompt([
            ...instructionBlocks(
              scope,
              detail.days.length,
              // Re-rendered on every step, so an escalation inside the persona is
              // told the truth too: it holds the change tools, and nothing is withheld.
              serving.escalated ? "propose" : grant.posture,
              briefFor(page, grant.taskClass, detail),
              serving.classWithheld && !serving.escalated,
              standingOf(detail),
              limit,
              persona,
              planTurn,
            ),
            ...switchedBlock(persona),
          ]),
          ...planStep(messages, stepNumber),
        };
      }
      // **A page pivot** (ADR-058): the intent the latch holds now, with its
      // own tools, model and instruction. Unchanged intent returns nothing, so
      // a turn that never pivots sends exactly what it was admitted with.
      const current = intent.current();
      const pivoted = grant.intents?.byIntent[current];
      if (current !== grant.taskClass && pivoted !== undefined) {
        stepPlans.set(stepNumber, { model: modelIdOf(pivoted.model), tier: pivoted.tier, escalated: false, pivoted: true });
        return {
          activeTools: pivoted.tools.map((tool) => tool.name),
          model: pivoted.model,
          instructions: instructionsFor(
            scope,
            detail.days.length,
            grant.posture,
            briefFor(page, current, detail),
            grant.classWithheld,
            standingOf(detail),
            limit,
          ),
        };
      }
      if (escalation.escalated() === null || grant.escalation === null) return planStep(messages, stepNumber);
      stepPlans.set(stepNumber, {
        model: modelIdOf(grant.escalation.model),
        tier: grant.escalation.tier,
        escalated: true,
        pivoted: false,
      });
      return { activeTools: escalatedNames, model: grant.escalation.model, ...planStep(messages, stepNumber) };
    },
    stopWhen: [
      isStepCount(stepBudget),
      ({ steps }) => wrapUpStep !== null && steps.length > wrapUpStep,
    ],
    functionId: "ask",
    onStepEnd: (step) => {
      stepsTaken += 1;
      recorder.observeStep(step);
      uiOutcome.noteDays(shownDaysOf(step));
      continuePlan(step, stepsTaken);
    },
    // `proposalBuffer` is the SAME collection `messageMetadata`'s `buildProposal`
    // reads below — `onEnd` just runs first, before the stream's `finish`
    // part exists to build the actual proposal from. A second, cheap
    // `resolveBatch` dry run (`droppedWriteCalls`) is how the drop reaches
    // THIS record instead of only the client-facing proposal — see the
    // comment on `droppedWriteCalls` in writeTools.ts for why it isn't
    // shared with the call below instead.
    onEnd: async (end) => {
      clearTimeout(hardDeadline);
      const dropped = proposesPlan()
        ? droppedWrites(proposalBuffer.collected(), detail, { tripId, actorId: userId, placeCache })
        : [];
      droppedIndices = new Set(dropped.map((entry) => entry.index));
      recorder.finish(end, diagnosticDrops(dropped));
      // **RAG stack Part 4 bookkeeping, best-effort.** Which retrieved
      // examples the turn's final text appears to lean on, for the serving
      // logs. `detectUsedExamples` is a heuristic and never throws, but the
      // try/catch is the belt: this runs after the answer is recorded and
      // must never break a turn's stream. Only logged when examples were
      // retrieved, so a flag-off turn emits nothing new here.
      if (planExamples.length > 0) {
        try {
          const finalText = typeof end.text === "string" ? end.text : "";
          console.info("rag: plan examples used", { turnId, used: detectUsedExamples(promptExamples, finalText) });
        } catch (error) {
          console.error("rag: plan example usage logging failed", { turnId, error });
        }
      }
      // `finish` ran the sink, which started the settlement. See `settled`.
      await settled;
    },
  });
  const validated = await safeValidateUIMessages({
    messages,
    // The same cast the SDK makes at its own `validateUIMessages` call site
    // (`createAgentUIStream`, ai/dist/index.js): "tools are compatible; the
    // casting is required because the context param is not available in ui
    // messages". Our tool set is context-typed, UI messages are not.
    tools: tools as unknown as Parameters<typeof safeValidateUIMessages>[0]["tools"],
    dataSchemas: ASK_DATA_SCHEMAS,
  });
  if (!validated.success) {
    // **The one reservation leak in this file (final review, CRITICAL 2).**
    // Admission already reserved the full step budget before this line ever
    // runs — this is a validation failure on the caller's BODY, not on
    // admission — and every OTHER refusal/failure path settles through
    // `recorder.abandon` → `finish` → the sink that starts `settled` (see its
    // own comment). This one returns directly, before `settled` is ever
    // assigned anything but its `Promise.resolve()` default, so without this
    // the reservation is stranded: `AI_MAX_STEPS_PER_REQUEST` (or the caller's
    // real budget) charged forever for a request that never reached a
    // provider, and `safeValidateUIMessages` failing is entirely
    // caller-controlled — repeatable in a loop. `steps: 0` is the honest
    // count here, not an approximation: zero round-trips happened.
    clearTimeout(hardDeadline);
    await settleSteps(0);
    return badRequest(`malformed thread: ${validated.error.message}`);
  }

  try {
    // `createAgentUIStreamResponse` would do these three steps for us, and it
    // is what this used to call — but it forwards only `onStepEnd` to
    // `agent.stream`, so there is no way to reach `onAbort` or to hand the
    // agent the request's own `AbortSignal` through it. Both matter: without
    // the signal a client that disconnects mid-answer leaves the loop running
    // to completion on the operator's key, and without the callback that turn
    // is never measured. The three lines are the SDK's own, in the same order.
    // A turn the user walked away from still spent steps and still made tool
    // calls, and it is one of the two turns most worth measuring. Wired to the
    // request's own signal rather than to an SDK callback: `ToolLoopAgent`
    // exposes `onStepEnd`/`onEnd` but no `onAbort` on its call parameters, and
    // the signal IS the event — no plumbing in between to be wrong about.
    const noteAbandoned = () => {
      clearTimeout(hardDeadline);
      recorder.abandon("abort");
    };
    if (request.signal.aborted) noteAbandoned();
    else request.signal.addEventListener("abort", noteAbandoned, { once: true });
    // **The deadline's abort is recorded WITH its cause**, which is the whole
    // difference between it and a user leaving: this one is the server ending
    // the turn, and it must show up wherever failures are counted.
    //
    // Mirrors the request signal's check above (#252's review, N4): this runs
    // after an await, and a deadline that fired during it would otherwise never
    // be heard by a listener added afterwards.
    const noteDeadline = () => recorder.abandon("abort", deadline.signal.reason);
    if (deadline.signal.aborted) noteDeadline();
    else deadline.signal.addEventListener("abort", noteDeadline, { once: true });
    // **Stop (M68 decision 2)** is the person ending the turn while still
    // listening: recorded as an abort with no cause, like a person leaving, and
    // unlike the deadline. See `askStop.ts` for why it is a request of its own.
    const stopped = new AbortController();
    stopped.signal.addEventListener("abort", noteAbandoned, { once: true });
    registerStoppableTurn(turnId, { tripId, userId, stop: () => stopped.abort() }, deadlines.hardMs);
    // A client that hung up has no response left to end the entry.
    request.signal.addEventListener("abort", () => endStoppableTurn(turnId), { once: true });

    const modelMessages = await convertToModelMessages(validated.data, { tools, convertDataPart: askAnswerPart });
    // A page turn writes a document every member reads on their own clock, and
    // it was never told the asker's: it has no per-turn context to send.
    const turnContext = page === null ? renderMessage(turnContextBlocks(clock, nowBlocks(grant.now, detail), promptExamples)) : null;
    const result = await agent.stream({
      prompt: withTurnContext(modelMessages, turnContext),
      // Without this the loop runs to completion on the operator's key after
      // the client has already hung up.
      abortSignal: AbortSignal.any([request.signal, deadline.signal, stopped.signal]),
      experimental_steering: steering,
    });
    // The proposal `messageMetadata` built for the final chunk, when it is one
    // ADR-067 stores on the board instead. `messageMetadata` is synchronous and
    // storing is not, so the swap happens one stage downstream, in
    // `suggestOnFinish`, on the same chunk.
    let finalProposal: AssistantProposal | null = null;
    // At most one of these is true — the grant caps `itinerary` at `read` on
    // the surface that grants `pages` — so the final chunk carries a proposal
    // or a page, never both.
    const finalOutcome = (): AskStreamMetadata | undefined => {
      if (proposesPage) return pageInsertsMetadata(pageBuffer.inserted());
      if (!proposesPlan()) return undefined;
      let proposal: AssistantProposal | null;
      try {
        proposal = withDraft(
          buildProposal(proposalBuffer.collected(), detail, { tripId, actorId: userId, placeCache }, proposalBuffer.inserts()),
          draft,
        );
      } catch (error) {
        // KI-2026-09-24-w: a throw here used to error the response body — the
        // answer had already streamed, so the person got neither it nor a
        // proposal. The turn keeps its answer and carries this note instead.
        // The `ai.ask` record already finished in `onEnd` (first writer wins),
        // so the failure is re-emitted on the `ai.ask.outcome` line, which is
        // written after it and joined by `turnId` — and the cause goes to the
        // server's logs, the same channel `suggestProposal`'s own catch uses.
        console.error("ask: building the proposal failed", { tripId, turnId, error });
        recordAskOutcome(
          askOutcomeRecord({ turnId, tripId, userId }, proposalBuffer.collected().length, { kind: "buildFailed" }),
        );
        return { proposalFailed: { message: ASK_PROPOSAL_FAILED_MESSAGE } };
      }
      if (proposal === null) return notAppliedMetadata(proposalBuffer.collected(), detail, { tripId, actorId: userId, placeCache });
      finalProposal = proposal;
      // The old card is the only place a dropped draft's changes still live, so
      // the client is told to keep it waiting (`WITH_SIBLINGS`, contracts).
      return { proposal, ...(draft.dropped === null ? {} : { draftDropped: true as const }) };
    };
    // **A plan turn that ends short says which days it left**, for the card's
    // *Continue with days…* (M68 decision 6). Beside whatever outcome the turn
    // has, and beside none: a turn that proposed nothing, or had every write
    // refused, is the shortest a plan turn can stop.
    const withMissingDays = (outcome: AskStreamMetadata | undefined): AskStreamMetadata | undefined => {
      const missing = planTurn ? missingDays(detail, collectedCommands(), scopeDays) : [];
      return missing.length === 0 ? outcome : ({ ...outcome, missingDays: missing } as AskStreamMetadata);
    };
    const stream = result.toUIMessageStream({
      originalMessages: validated.data,
      // **The proposal rides out on the run's final chunk.**
      //
      // `messageMetadata` is called for every stream part; `finish` is the
      // last part of the whole loop, which is the first moment
      // `getCollected()` is complete — every write tool call the model made,
      // in emission order, which is the order `resolveBatch` depends on.
      // Emitting it earlier would ship a proposal missing the calls from the
      // step still running.
      //
      // Nothing is committed here. `buildProposal` resolves and describes;
      // the only caller of `commitProposal` is the apply endpoint below, and
      // it runs after a human clicked Approve. A proposal of more than one
      // command is noted for `suggestOnFinish`, which stores it as a pending
      // suggestion (ADR-067) — still not a trip change until someone accepts.
      //
      // Typed `AskStreamMetadata` (`@tc/contracts`) since P6, so the keys are
      // the contract's rather than this literal's: a misspelled `pageInserts`
      // or a sixth key now fails to compile here instead of arriving at a
      // client that quietly ignores it.
      messageMetadata: ({ part }): AskStreamMetadata | undefined => {
        // **The turn failed: an `error` part, and only an `error` part, says
        // so** (2026-10-05). This used to live in `onError` below, which the
        // SDK also calls to word a recoverable TOOL error (an invented tool
        // name, unreadable arguments, a tool that threw) for the UI stream.
        // Every such call latched the record as `error`, dropped its steps,
        // and cleared the hard deadline, while the model read the tool error
        // and went on to answer. M33's eval measured it: "how long is this
        // trip?" recorded as failed 4 times in 5 on the cheap tier, each with
        // a correct answer (KI-2026-10-05-a, KI-2026-09-16-a).
        // The turn's id, on the first chunk: Stop names it, and the final chunk
        // that used to be its only carrier is too late for a turn that is stopped.
        if (part.type === "start") return { turnId };
        if (part.type === "error") {
          clearTimeout(hardDeadline);
          recorder.abandon("error", part.error);
        }
        // **A page turn's drafts survive a turn that does not finish**
        // (KI-2026-09-26-s). An aborted or failed run has no `finish` part, so
        // everything it had inserted used to be dropped with it — the SDK
        // sends metadata returned for `abort` or `error` as its own
        // `message-metadata` chunk, and the client reads that the same way.
        if (proposesPage && (part.type === "abort" || part.type === "error")) {
          const outcome = pageInsertsMetadata(pageBuffer.inserted());
          return Object.keys(outcome).length === 0 ? undefined : outcome;
        }
        // **A board turn's abort keeps what it had collected** (M68 decision 2),
        // by the same branch. No `finish` follows an abort, so the proposal is
        // never stored as a suggestion: it is the card Stop promised. Nothing
        // collected is no outcome at all, as it is for a turn that finishes so.
        // A plan turn stopped before it wrote anything still names its days.
        if (part.type === "abort" && !proposesPage) {
          const outcome = withMissingDays(finalOutcome());
          if (proposalBuffer.collected().length > 0 || outcome !== undefined) return withTurnId(outcome, turnId);
        }
        if (part.type !== "finish") return undefined;
        return withTurnId(
          withPaletteCommands(
            withMissingDays(withUiOutcome(finalOutcome(), uiOutcome, { turnId, surface: grant.surface, persona: grant.persona, track })),
            paletteCommands,
          ),
          turnId,
        );
      },
      onError: (error) => {
        // **This only words an error; it does not decide the turn failed.**
        // The SDK calls it for the stream's `error` part AND for every
        // recoverable tool error (`tool-input-error`, `tool-output-error`),
        // which the model reads and recovers from. Recording the failure,
        // WITH the error, happens on the `error` part in `messageMetadata`
        // above (2026-10-05). Passing the error itself there, not only a
        // reason, is still the 2026-08-29 fix: the cause goes on the record.
        //
        // **The client sees a fixed sentence, never the error's text**
        // (2026-09-24). This used to return `errorMessage(error)` so the rail
        // said something better than the SDK's default "An error occurred.",
        // which reads like a dropped connection — but what it printed was
        // whatever was thrown: gateway JSON, request ids, stack-shaped
        // strings. The real reason goes where diagnosis happens: the `abandon`
        // call above puts the error itself on the turn's `ai.ask` record as
        // its `cause`.
        //
        // **Which sentence depends on whose failure it was** (the lead, same
        // day). This callback also receives errors from OUR code — anything
        // `prepareStep` or a step callback throws arrives here exactly as a
        // provider's outage does — and "try again in a moment" is false of a
        // bug that fails the same way every time. See `isModelSideFailure`.
        return askFailureMessage(error);
      },
    });
    return createUIMessageStreamResponse({
      // Text written beside a tool call is taken back (KI-2026-10-12-e). Upstream
      // of `suggestOnFinish`, so the `finish` chunk it swaps is unchanged.
      stream: stream.pipeThrough(retractTextBesideTools()).pipeThrough(
        suggestOnFinish(
          () => finalProposal,
          fromChat ? storesFromChat : storesAsSuggestion,
          (proposal) => suggestProposal(proposal, { tripId, userId, question, turnId, ...(fromChat ? { requestedBy: userId } : {}) }),
          (proposal, outcome) => recordAskOutcome(askOutcomeRecord({ turnId, tripId, userId }, proposal.commands.length, outcome)),
        ),
      // Last, so the entry outlives the final proposal chunk a Stop is waiting for.
      ).pipeThrough(endsStoppableTurn(turnId)),
      // Ruling B. Set once, before a byte of the stream, so it is readable on
      // the failure path too — a half-written simulated answer still gets
      // badged, which sniffing the closing sentence could not manage.
      headers: { [SIMULATED_HEADER]: String(grant.simulated) },
    });
  } catch (err) {
    // Nothing in the body is left to be wrong — the messages validated above
    // and the caps passed. What remains is the agent failing to start. When
    // that is a model that could not be reached: 503, the same shape model
    // SELECTION failing returns above, so a client sees one code for "no model
    // answered". But `convertToModelMessages` and the agent's own setup are
    // code too, and a bug there is not an outage: 500, with the sentence that
    // does not promise a retry will help. Either way the body carries the same
    // fixed sentence the stream's error chunk would, and the cause is recorded
    // by `abandon`.
    clearTimeout(hardDeadline);
    // Registered before the throw, and no response is left to end it.
    endStoppableTurn(turnId);
    recorder.abandon("error", err);
    const modelSide = isModelSideFailure(err);
    return Response.json(
      { error: askFailureMessage(err), simulated: grant.simulated },
      { status: modelSide ? 503 : 500 },
    );
  }
}
