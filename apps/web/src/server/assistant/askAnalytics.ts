// Per-ask observability (M16 Wave 3's foundation, and the start of closing
// KI-11).
//
// One record per /ask turn, written to the structured log — not to a table.
// There is no migration in this plan (a migration needs an explicit production
// dispatch, and an undispatched one is schema drift waiting to happen:
// docs/guidelines/environments-and-deploys.md), and the first question these
// records answer — "which tools does the model actually reach for, and which
// does it never touch?" — is answered by reading a week of logs, not by
// querying rows.
//
// The number that matters most is `uncalledTools`, and it is MEASURED, not
// inferred: the offered set is what was handed to the agent, the called set is
// what `onStepEnd` observed, and the difference is arithmetic. ADR-022's rule
// for earning a tool is only enforceable if a tool nobody calls is visible,
// and "the model probably didn't need it" is not evidence.
import type { DroppedInsert } from "@tc/contracts";
import type { AskScope } from "@/server/assistant/context";
import type { TaskClass } from "@/server/assistant/taskClass";
import type { AskPivot } from "@/server/assistant/intents";
import type { Edge, PersonaId } from "@/server/assistant/personas";
import {
  NO_METER,
  type LedgerTaskClass,
  type StepSpend,
  type TurnCost,
  type TurnLedger,
  type TurnMeter,
  type TurnOutcome,
} from "@/server/assistant/ledger";

/**
 * How a turn ended, as a fact about the TURN rather than about the model.
 *
 * `finishReason` cannot answer this: it carries the model's own word ("stop",
 * "tool-calls", "length") on a completed turn and our own word on an abandoned
 * one, so counting failures out of it means knowing which of its values are
 * ours. And the two abandonments are not the same event — a user navigating
 * away is not a failure, and reading `abort` as one inflates every error rate
 * anyone computes from these lines.
 */
export type AskOutcome = "completed" | "error" | "abort";

/**
 * Why the SERVER gave a turn its last, tool-less step (`wrapUpStep` in
 * handleAskRequest.ts): the step deadline, or the turn's input-token ceiling.
 * Either way the turn still ends `completed`, with an answer — so `outcome`
 * cannot say it happened, and a reader asking "why did this turn stop
 * reading?" needs this.
 */
export type AskWrapUp = "deadline" | "input-tokens";

/**
 * WHY a turn failed. Null on every outcome but `error`.
 *
 * This exists because a live turn failed on 2026-08-29 and nothing anywhere
 * recorded the cause: `onError` returned the message to the client and the
 * record said only `finishReason: "error"`. Vercel's logs held nothing at
 * error, warning or fatal level, so the whole diagnosis was "step 1 finished,
 * step 2 did not".
 *
 * Every field here is derived from an EXTERNAL string (a provider's error) and
 * is treated as such: bounded, and stripped of control characters — see
 * `sanitizeForLog`.
 */
export interface AskFailureCause {
  /**
   * The error's own `name` — `AI_APICallError`, `AI_RetryError`, `TypeError`,
   * `TimeoutError`. The fastest discriminator between a provider refusing us
   * and a bug of ours, and the one field that is usually a short enum-like
   * token rather than prose.
   */
  name: string;
  /** The provider's own text. Sanitized and truncated. */
  message: string;
  /**
   * The HTTP status when the failure was an API call, else null. 429 and 5xx
   * are the two this is here to tell apart — a rate limit and an outage read
   * identically in a message and demand opposite responses.
   */
  statusCode: number | null;
}

/**
 * The pre-turn intent classification (see `askIntent.ts`), or null when no
 * classification ran — a viewer's turn, which has no write tools to withhold.
 *
 * Recorded so a misclassification is diagnosable after the fact: the record
 * already carries `question`, so the verdict beside it is the whole evidence
 * needed to tell a good classification from a bad one, and `offeredTools`
 * shows what the verdict actually cost or saved.
 *
 * `source` and `context` are the other half of that: a bad verdict and a bad
 * INPUT look identical from the verdict alone, and after 2026-08-29 the
 * classifier no longer sees only the latest message. A reader has to be able
 * to tell which of the three inputs produced the answer.
 */
export interface AskIntentRecord {
  /**
   * What the turn was classified as, on the EFFECT axis. `write` is also what
   * every uncertainty resolves to.
   *
   * **Derived from `taskClass` below, never asked for separately** (P5): it is
   * `taskClass === "question" ? "question" : "write"`, computed once where the
   * verdict is read. It stays a field rather than becoming a call site's
   * expression because it is the axis `grantFor` caps on and the dimension
   * every existing `ai.classify.turns` chart is built against — widening its
   * values would silently re-base a month of series.
   */
  intent: "question" | "write";
  /**
   * What the turn is FOR, which is the axis that picks a model tier (spec §5).
   *
   * The classifier is asked for THIS and `intent` follows from it, rather than
   * the other way round: `edit` and `plan` are indistinguishable on the effect
   * axis — both propose — and a router that could not tell them apart would
   * make the whole tier map unreachable. `compose` appears only on a page
   * turn: since ADR-058 the page surface is classified too, between the two
   * intents it allows (`compose` and `question`), and fails open to `compose`.
   *
   * **Uncertainty resolves to `plan`**, the strongest tier, for the same reason
   * rule 1 in `askIntent.ts` resolves it to `write`: a `plan` answered on a
   * cheap model is a quality regression, and the cheap direction is the one
   * that hurts.
   */
  taskClass: TaskClass;
  /**
   * **How sure the classifier was** (M9 design §1a), and the field that makes
   * its guess rate observable at all.
   *
   * Before it, "confidently a question" and "unsure, defaulting to plan"
   * arrived as the same `taskClass`, so the only signal was `failedOpen` —
   * which is about the CALL failing, not about the model hesitating. A run of
   * `question`/`unsure` records is a classifier that needs a better prompt; a
   * run of `question`/`sure` that users then escalate out of is a classifier
   * that is confidently wrong. Those want opposite fixes and used to be the
   * same row.
   *
   * `unsure` is what an absent, unparseable or errored verdict means, which
   * keeps `askIntent.ts` rule 3's fail-open direction: a classifier that could
   * not say how sure it was is, by that fact, not sure.
   */
  certainty: "sure" | "unsure";
  /**
   * **The classifier was SURE the message has nothing to do with the trip or
   * with travel** (2026-10-10), and the turn is refused without running.
   * `taskClass` is then `question`, so nothing it reads can widen the turn; this
   * is the one field that says it was refused. An `unsure` off-topic verdict is
   * `false` here — it runs as a question.
   */
  offTopic: boolean;
  /**
   * What decided it. `affirmation` is the rule that never called a model at
   * all ("Yes go ahead"); `continuation` the rule that reads the card's
   * *Continue with days…* as a plan (M68 decision 6), with no model call
   * either; `model` is the classification call.
   */
  source: "affirmation" | "continuation" | "model";
  /**
   * The classifier's entire prompt, exactly as it was fed in — the earlier
   * messages AND `question` again, already truncated by `askIntent.ts`. Null
   * when the turn opened the thread (the prompt was then just `question`), or
   * when the affirmation rule answered without a call.
   *
   * `question` is therefore repeated inside this field. Deliberate: the value
   * of the field is being the model's own input rather than a reconstruction
   * of it, and a reader stitching two fields back together at read time can
   * be wrong about ordering, truncation and framing.
   *
   * The same deliberate call as `question`'s (see its comment), extended to
   * the two messages before it: user-authored content in a retained log,
   * because tuning this is otherwise guesswork. It carries an assistant
   * message too, which `question` does not.
   */
  context: string | null;
  /**
   * Which model produced the verdict. Null for `affirmation`, which called
   * none.
   *
   * Beside `AskRecord.model` and NOT the same field: `AI_CLASSIFIER_MODEL` can
   * point the classifier at a different, cheaper model than the one answering
   * (modelSelection.ts). Without this, a record from a deployment that has set
   * it names the answer model and silently attributes a classifier's cost,
   * latency and verdict to it — which is the exact measurement the separate
   * var exists to let anyone make.
   */
  model: string | null;
  /**
   * What the classifier actually returned — the raw structured verdict
   * (`{"result":"question"}`), sanitized and truncated, or the failure's
   * description when `failedOpen` is true. Kept verbatim rather than folded
   * into `intent` because "the model returned a verdict the schema rejected"
   * and "the model answered `write`" are different problems.
   */
  verdict: string;
  /** True when the call threw, timed out, was aborted, or never filled in the structured verdict, and the full tool set was handed over regardless. */
  failedOpen: boolean;
  latencyMs: number;
  usage: AskUsage;
}

export interface AskToolCallRecord {
  name: string;
  /** What the model asked for, verbatim — a `find_free_time` nobody constrains reads differently from one with `after`. */
  input: unknown;
}

/**
 * One write the turn's buffer holds, for the reconciliation below.
 *
 * **`keyField` is how a caller declares that counting by name is not safe for
 * this tool**, and it exists because of a reachable case review found after the
 * first cut shipped.
 *
 * Counting by name is exact only while a tool cannot be OBSERVED without also
 * collecting. Every planning command satisfies that — its `run` (planning.ts)
 * collects unconditionally, even a call it answers with the trip's refusal —
 * so for those, "observed more than collected" is impossible and the counts
 * line up.
 *
 * `insert_playbook_day` does NOT: it returns an error before `addInsert` when
 * the proposal is already at `MAX_PROPOSAL_INSERTS`, or when `savedDays
 * .readable()` does not resolve the id (insertPlaybookDay.ts). So a turn can
 * call it once with a bad id — observed, not collected — and again in a step
 * that aborts — collected, not observed. One of each, the name counts agree,
 * and the insert the user went on to approve is missing from the record. That
 * is the same class of hole the reconciliation was written to close.
 *
 * Naming the identifying INPUT FIELD rather than threading a `toolCallId`
 * through `RawToolIntent` keeps the fix off a domain type that `resolveBatch`,
 * `buildProposal` and `droppedWriteCalls` all consume. The caller knows which
 * field identifies its call; this module does not, and should not have a list.
 */
export interface AskCollectedWrite extends AskToolCallRecord {
  /** The input field identifying which call produced this write. Absent means count by name. */
  keyField?: string;
}

/** One request's worth of token counts — the shape both the whole-run total and a single step use. */
export interface AskUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

/**
 * A write call `resolveBatch` dropped, kept for tuning rather than for the
 * user — the proposal card already renders `AssistantProposal.skipped` as
 * prose (writeTools.ts); this is the same drop in a shape a log line can
 * filter and count.
 *
 * `no-op` is never in here — the domain correctly declining to do nothing is
 * not a bug — so what's left is exactly the "was this a real drop" question
 * Mitchell asked for. `buildProposal`'s `skipped` filters it the same way.
 */
export interface AskDroppedCall {
  /** The command type the model tried to emit — "MoveActivity", "RemoveActivity", … */
  type: string;
  /** The domain's own rejection code, or a resolver code (`unresolved-ref`, `invalid-command`). Never `no-op`. */
  code: string;
  /** The human ref(s) the model supplied — e.g. `{ activityRef: "Nope" }` — or null for a command that took none. */
  refs: Record<string, unknown> | null;
  /** The resolver's or domain's own explanation, e.g. `No activity named "Nope".` */
  message: string;
}

export interface AskAnalyticsRecord {
  event: "ai.ask";
  /** Null on an account turn (M45), which is about no one trip. */
  tripId: string | null;
  userId: string;
  scope: AskScope;
  /**
   * The user's own text for this turn, truncated (see `MAX_LOGGED_QUESTION_CHARS`)
   * — not the whole thread, and not the assistant's replies.
   *
   * This is user-authored content going into a retained structured log.
   * That's a deliberate call, made once, for Mitchell's own product on his
   * own explicit request — logging the ask is the only way to tune which
   * tools it needs — not a default any deployment should inherit silently if
   * this module is ever lifted into a different product.
   */
  question: string;
  /**
   * Whether this is the first question in the thread or a later one. A
   * follow-up's tool-call behaviour (what it re-reads, how many steps it
   * takes) is genuinely different from an opening question's, so counting the
   * two as the same turn shape would average away exactly the signal tuning
   * needs.
   */
  turn: "opening" | "follow-up";
  /** True when no provider was contacted — the answer came from simulatedModel. */
  simulated: boolean;
  model: string;
  /** Model round-trips. 1 = answered without a tool call. */
  steps: number;
  toolCalls: AskToolCallRecord[];
  /** How many tool calls it took to reach an answer. */
  toolCallCount: number;
  offeredTools: string[];
  /** Offered and never called. Counted, never guessed. */
  uncalledTools: string[];
  /** What decided `offeredTools`' write half, and what that decision cost. Null when nothing was classified. */
  classification: AskIntentRecord | null;
  /**
   * **A labelled classifier miss** — set when the turn escalated, null
   * otherwise (M9 design §1b).
   *
   * This is the field the eval harness is built out of, and it is the reason
   * escalation records the model's words rather than a boolean. An escalated
   * turn carries, in one row: the sentence (`question`), the verdict that was
   * wrong (`classification`), how sure the classifier was about it
   * (`classification.certainty`), and the model's own statement of what it
   * should have been allowed to do (`intendedChange`). Nobody has to label
   * anything — real use writes the corpus.
   *
   * `certainty` and this field answer different halves of the same question and
   * want opposite fixes: a run of `unsure` verdicts is a classifier that needs
   * a better prompt; a run of escalations out of `sure` verdicts is a
   * classifier that is confidently wrong.
   */
  escalated: { reason: string; intendedChange: string } | null;
  /** False when the run produced no assistant text — a turn that spent steps and said nothing. */
  answered: boolean;
  /** How the turn ended. Count error rates from THIS, not from `finishReason`. */
  outcome: AskOutcome;
  /** Why it failed, when it did — or why the SERVER ended it (the turn deadline). Null on a completed turn and on a user leaving. */
  cause: AskFailureCause | null;
  /** Why the server cut the turn to one tool-less closing step, or null when it did not. */
  wrapUp: AskWrapUp | null;
  finishReason: string;
  /** The whole run's token spend. */
  usage: AskUsage;
  /**
   * The same counts, one entry per step, in step order. `usage` alone hides
   * where the spend comes from — a growing envelope re-sent on every step
   * reads identically to one big first call until it's broken out per step.
   */
  usageByStep: AskUsage[];
  /** Real drops only — see `AskDroppedCall`. Empty on a turn with no write tools, or none dropped. */
  droppedCalls: AskDroppedCall[];
  /**
   * A page turn's inserts that did not land: widget calls refused and never
   * corrected, and nodes the final per-node check dropped (KI-2026-09-26-r).
   * The same list the user is shown. Empty on every other surface.
   */
  droppedInserts: DroppedInsert[];
  /**
   * Every change of intent this turn made mid-run, in order — `switch_intent`
   * on a page, `request_change_tools` on the board (ADR-058). A pivot out of a
   * `sure` verdict is a classifier that was confidently wrong; this is where a
   * reader counts them.
   */
  pivots: AskPivot[];
  /**
   * Request arrival to the end of the turn, admission and the classifier's
   * round-trip included — the same number `ai_usage.latency_ms` stores.
   */
  latencyMs: number;
  /**
   * The turn's id (M31 Phase 1): `ai_usage.id`, and the key of the turn's step
   * and tool-call rows. It is what joins this line — the only place the
   * question and the tool arguments are kept — to the durable ledger. Null
   * only from a caller that minted none.
   */
  turnId: string | null;
}

/**
 * Where a finished turn goes.
 *
 * **The ledger rides beside the record, from the same single writer** (spec §6,
 * §7a). Cost used to be assembled at three points inside this callback — the
 * log line, the Sentry metrics and the step settlement — plus one term (the
 * classifier's own round-trip) added back by hand because `record.steps`
 * structurally cannot see it. `TurnLedger` is the one value that says what the
 * turn cost, built here, where the latch is, and read by all three.
 *
 * A sink written as `(record) => void` is still a valid sink: the second
 * parameter is additive, so every existing test seam keeps working unchanged.
 */
export type AskAnalyticsSink = (record: AskAnalyticsRecord, ledger: TurnLedger) => void;

// Bounded against `MAX_PROMPT_CHARS` (4000, the wire cap on a prompt), not
// picked independently of it. 1000 rather than either extreme: a realistic
// ask ("plan a 7 day trip to Kyoto with meals and something near each stop,
// keep mornings free") lands well under 500, so 1000 captures essentially
// every real prompt whole — including the long, complex ones whose tool-call
// behaviour is the whole reason this field exists — while still bounding one
// log line to about a quarter of the worst case. Going straight to 4000 would
// let a single record dominate the log view for no tuning benefit (Mitchell,
// 2026-08-29). Revisit this number by re-checking those two things — the
// wire cap it's bounded against, and what a realistic ask actually costs —
// not by guessing a new one.
const MAX_LOGGED_QUESTION_CHARS = 1000;

function truncateForLog(text: string): string {
  return text.length > MAX_LOGGED_QUESTION_CHARS ? `${text.slice(0, MAX_LOGGED_QUESTION_CHARS)}…` : text;
}

// A provider's error text is an external string, and it goes into the same
// retained log everything else here does. Two things follow:
//
//   * **Bound it.** A failing gateway answers with an HTML error page, not a
//     sentence; 500 characters is enough to name the failure and not enough
//     for one bad turn to own the log view. The same reasoning (and roughly
//     half the size) as `MAX_LOGGED_QUESTION_CHARS`, which a real question is
//     measured against — an error message has no comparable "realistic" size,
//     so this is bounded by what a reader can use rather than by what a
//     provider might send.
//   * **Strip control characters.** `JSON.stringify` escapes them today, so
//     nothing can forge a second log line through this field — but that is a
//     property of the CURRENT sink, and the guarantee belongs to the string,
//     not to whoever writes it next. C0 and C1 both, because U+0085 is a
//     line break to several log platforms' parsers and U+0000 truncates a
//     line outright in others.
const MAX_LOGGED_CAUSE_CHARS = 500;

/** `text` with control characters flattened to spaces and cut to `max` characters, so a logged string can never break or truncate a log line. */
export function sanitizeForLog(text: string, max = MAX_LOGGED_CAUSE_CHARS): string {
  const flattened = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  return flattened.length > max ? `${flattened.slice(0, max)}…` : flattened;
}

/**
 * What went wrong, from whatever the SDK threw.
 *
 * **Total by construction**, because of where it is called from: `abandon` is
 * reached from the stream's `onError` AND from a raw `request.signal` abort
 * listener that nothing wraps (see `logAskAnalytics`'s comment). The `unknown`
 * it is handed is provider-shaped — it can be a `Proxy` whose getters throw, a
 * null-prototype object with no `toString`, or a `bigint` — so every read is
 * inside the try, not just the obvious ones.
 */
function describeFailure(err: unknown): AskFailureCause {
  try {
    const e = err as { name?: unknown; message?: unknown; statusCode?: unknown; status?: unknown };
    // `statusCode` is what `AI_APICallError` carries; `status` is what a bare
    // `Response`-shaped rejection carries. Both, because the whole value of
    // this field is telling a 429 from a 500 without reading prose.
    const statusCode =
      typeof e?.statusCode === "number" ? e.statusCode : typeof e?.status === "number" ? e.status : null;
    return {
      name: sanitizeForLog(typeof e?.name === "string" ? e.name : typeof err, 100),
      message: sanitizeForLog(typeof e?.message === "string" ? e.message : String(err)),
      statusCode,
    };
  } catch {
    return { name: "unknown", message: "the failure could not be described", statusCode: null };
  }
}

// `console.info` with a message + the record, JSON-serialized rather than
// handed to `console.info` as a live object.
//
// `toolCalls` is an array of `{ name, input }`, and `input` is itself an
// object — depth 3 from the top of `record` — so `console.info("ai.ask",
// record)` renders every tool's input as `[Object]`: Node's `util.inspect`
// (what `console.info` formats a non-string argument with) defaults to depth
// 2, and the WHOLE point of this record is seeing what a tool was actually
// asked with (`AskToolCallRecord.input`'s own comment). `JSON.stringify` has
// no depth limit and produces one self-contained line, which is also the
// friendlier shape for a log platform that greps or parses JSON out of a
// line rather than re-running Node's own formatter on it.
//
// `record.toolCalls[].input` is MODEL-supplied, and `JSON.stringify` throws
// on a circular structure (and drops a `bigint` with a `TypeError`, not
// silently). `createAskRecorder`'s own comment promises this whole path is
// "deliberately total and non-throwing" — a promise this sink has to keep
// itself, not inherit from its caller. Two call sites reach it directly, and
// only one is safety-netted: `handleAskRequest.ts`'s normal end-of-turn path
// runs through the AI SDK's own callback dispatch, which swallows a thrown
// callback silently — no log line, no error, nothing — but `abandon("abort")`
// is wired straight to `request.signal`'s `addEventListener`, a raw listener
// nothing in this codebase wraps. A throw there is an unhandled exception on
// a request's abort path. So: never throw, and never lose the line entirely —
// a fallback that names the tripId, the event and the failure is a debuggable
// log, where a silent drop or an uncaught throw is not.
//
// A FAILED turn is additionally written at error level, and that is a
// discoverability decision rather than a second copy for its own sake. The
// cause belongs on the record — beside the question, the tool trace and the
// per-step usage, which is what makes it diagnosable at all — but the record
// is `console.info`, and on 2026-08-29 the search that found nothing was a
// search of Vercel's error, warning and fatal levels. Whoever triages the next
// failure will filter the same way. So: the diagnosis on the record, and a
// short line at the level people actually look at, naming the cause and
// pointing back at the turn.
// Typed as its own one-parameter signature rather than as `AskAnalyticsSink`,
// which grew a second parameter in P5: the log line reads the record and has no
// use for the ledger, and a `logAskAnalytics(record)` call site should not have
// to invent a ledger to satisfy a type. It is still assignable to the sink,
// which is the direction that matters.
/** The production sink for one `ai.ask` record: a single structured `console.info` line, plus an error line carrying the cause when the turn failed. */
export const logAskAnalytics = (record: AskAnalyticsRecord): void => {
  // An abort with a cause is the server ending the turn (the deadline), and
  // it is exactly as worth finding at error level as a failure.
  if (record.outcome === "error" || record.cause !== null) {
    try {
      // Only server-controlled fields plus `cause`, which `describeFailure`
      // has already bounded and stripped — small enough that this line cannot
      // itself become the thing that buries the log.
      console.error(
        "ai.ask.failed",
        JSON.stringify({
          event: "ai.ask.failed",
          tripId: record.tripId,
          userId: record.userId,
          model: record.model,
          steps: record.steps,
          cause: record.cause,
        }),
      );
    } catch {
      // Same contract as below: this path must not throw. The info line still
      // carries the cause, so losing this one loses discoverability, not
      // information.
    }
  }
  try {
    console.info("ai.ask", JSON.stringify(record));
  } catch (err) {
    // Deliberately minimal — anything derived from `record` itself (a tool's
    // input, again) risks the same failure. `tripId`/`userId`/`scope` are
    // server-controlled strings and a JSON literal, never model output, so
    // this line is safe by construction rather than by another try/catch.
    try {
      console.info(
        "ai.ask",
        JSON.stringify({
          event: "ai.ask",
          tripId: record.tripId,
          userId: record.userId,
          error: `record failed to serialize: ${err instanceof Error ? err.message : String(err)}`,
        }),
      );
    } catch {
      // The fallback's own JSON.stringify call has nothing left in it that
      // could throw — this exists only so "never throw" is true by
      // construction, not by an argument about what the fallback contains.
    }
  }
};

// The step shape this module reads. Structural rather than the SDK's
// `StepResult` generic: threading a ToolSet generic through a recorder buys
// nothing and makes the tests construct a fake step they cannot write. The
// command endpoint's `AiResultLike` was the same trick, for the same reason.
export interface AskStepLike {
  toolCalls?: readonly { toolName: string; input: unknown; toolCallId?: string }[];
  text?: string;
  finishReason?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    // AI SDK 7's breakdown, which eve's instrumentation carries in the same
    // shape (ADR-062 Phase 0 finding (c)). Read for the per-step row only.
    inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number };
  };
  /** Read for `gateway.routing.finalProvider`, `gateway.generationId` and `openrouter.provider` only. */
  providerMetadata?: Readonly<Record<string, unknown>>;
  /** Read for `modelId` only: the model that answered, which OpenRouter's fallback list can make a different one. */
  response?: { modelId?: string };
}

function onOpenRouter(id: string): boolean {
  // `simulated/…` is the no-key stand-in, not a provider.
  return id.includes("/") && !id.startsWith("anthropic/") && !id.startsWith("simulated/");
}

/**
 * The model that served a step, as the rate table knows it (M68 part 12). A
 * step planned on an OpenRouter id can be answered by another model when the
 * primary errors (the `models` list), and OpenRouter bills the one that
 * answered, so the row and the quota must price that one. Anthropic direct
 * answers with its own bare, dated name, which keys no rate, so a planned
 * Anthropic id stands.
 */
export function servedModelOf(planned: string, step: AskStepLike): string {
  const served = step.response?.modelId?.trim();
  if (!served || !onOpenRouter(planned)) return planned;
  return served;
}

/** The upstream host OpenRouter says served a step, from the provider metadata. Null when absent. */
export function openrouterHostOf(metadata: AskStepLike["providerMetadata"]): string | null {
  const record = metadata?.openrouter;
  const host = typeof record === "object" && record !== null ? (record as Record<string, unknown>).provider : undefined;
  return typeof host === "string" && host.length > 0 && host.length <= 64 ? host : null;
}

/**
 * Which provider served a step, and AI Gateway's id for it, from the step's
 * provider metadata. The shape is the Gateway's, not the SDK's typed one, so
 * every field is checked rather than cast: a missing or malformed value is
 * null, never a guess. Capped in length because it is written to a row.
 */
export function gatewayRoutingOf(metadata: AskStepLike["providerMetadata"]): {
  provider: string | null;
  gatewayGenerationId: string | null;
} {
  const gateway = metadata?.gateway;
  const record = typeof gateway === "object" && gateway !== null ? (gateway as Record<string, unknown>) : undefined;
  const routing = record?.routing;
  const finalProvider =
    typeof routing === "object" && routing !== null ? (routing as Record<string, unknown>).finalProvider : undefined;
  const shortString = (value: unknown, max: number) =>
    typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
  return { provider: shortString(finalProvider, 64), gatewayGenerationId: shortString(record?.generationId, 128) };
}

/** What `prepareStep` chose for one step — read by the recorder for the per-step row. */
export interface AskStepPlan {
  model: string;
  tier: string | null;
  escalated: boolean;
  pivoted: boolean;
  /**
   * The persona the step ran as (M57). Absent means the turn's entry persona,
   * which is every step until a persona switch exists (part 4); a step that
   * crossed an edge says where from and by what kind.
   */
  persona?: PersonaId;
  fromPersona?: PersonaId;
  edgeKind?: Edge["kind"];
}

export interface AskRecorderParams {
  /** The persona the page enters this turn at (M57), resolved by admission. */
  entryPersona: PersonaId;
  tripId: string | null;
  /** The ledger's door. Absent is a trip's `ask`; the account door passes `ask.account` (M45). */
  endpoint?: TurnCost["endpoint"];
  userId: string;
  scope: AskScope;
  /** The user's own text for this turn, verbatim — truncated for the log at write time, not here. */
  question: string;
  /** Whether this is the thread's first question or a later one — see `AskAnalyticsRecord.turn`. */
  turn: "opening" | "follow-up";
  simulated: boolean;
  model: string;
  offeredTools: readonly string[];
  /**
   * Whether this turn escalated, read at WRITE time rather than passed as a
   * value — the same reason `collectedWrites` is a thunk. The escalation
   * happens mid-stream, several frames after the recorder is constructed, so a
   * value captured here would always be null.
   */
  escalation?: () => { reason: string; intendedChange: string } | null;
  /** The pre-turn classification that decided the write half of `offeredTools`, or null when none ran. */
  classification?: AskIntentRecord | null;
  /**
   * What this turn was for, and therefore which tier answered it — resolved by
   * the admission pipeline, because `compose` is a fact about the surface and
   * not about the sentence.
   */
  taskClass: LedgerTaskClass;
  /**
   * Which plan version was pinned when this turn ran (spec §7c-note). Null
   * until M20 has versions to pin; carried now so the ledger's shape is the one
   * that ships.
   */
  planVersionRef?: string | null;
  /**
   * The two halves of the turn this recorder cannot observe for itself: how
   * long each tool took, and any vendor lookup. Minted by the turn and handed
   * to `aiToolsFor`; omitted, a turn is simply not measured at that grain.
   */
  meter?: TurnMeter;
  /**
   * The turn's collected WRITE intents, read at write time.
   *
   * **`toolCalls` is observed from `onStepEnd`, and a step that aborts never
   * fires it.** On 2026-09-12 a turn died on a malformed `search_playbooks`
   * argument in a step that had also emitted eleven write calls; those calls
   * had already reached `proposalBuffer`, the user approved the proposal, and
   * all eleven were applied — while this record said `toolCallCount: 3` and
   * listed every write tool under `uncalledTools`. The trace claimed nothing
   * was called by the very turn that changed the trip.
   *
   * `uncalledTools` is documented as measured rather than inferred, and on an
   * aborted turn it was not. This closes the half that is recoverable: the
   * buffer kept the writes, so the record can have them.
   *
   * **What is still lost, and is not pretended otherwise:** READS in an
   * aborted step have no buffer, so on an errored turn `toolCalls` remains a
   * lower bound and `uncalledTools` an upper one. The reconciliation below
   * closes the gap that mattered — the calls that became events.
   */
  collectedWrites?: () => readonly AskCollectedWrite[];
  /** A page turn's undelivered inserts, read at write time — see `AskAnalyticsRecord.droppedInserts`. */
  droppedInserts?: () => readonly DroppedInsert[];
  /** The turn's pivots, read at write time for the reason `escalation` is. */
  pivots?: () => readonly AskPivot[];
  /** Why the turn was wrapped up, read at write time: it is decided mid-run, in `prepareStep`. */
  wrapUp?: () => AskWrapUp | null;
  /** Example days in the prompt, read at write time: retrieval runs after the recorder is built. */
  planExamples?: () => number | null;
  /**
   * The turn's id, minted by the handler (M31 Phase 1) and carried on the
   * ledger, so the `ai.ask` line, the `ai_usage` row and its step and tool-call
   * rows all share one key.
   */
  turnId?: string;
  /**
   * What `prepareStep` chose for step `index`: model, tier, and whether that
   * was an escalation or a pivot. Absent, every step is recorded on `model`
   * and the turn's admitted tier is unknown.
   */
  stepPlan?: (index: number) => AskStepPlan | undefined;
  /** The admitted tier, recorded on any step `stepPlan` says nothing about. */
  tier?: string | null;
  /**
   * The tool calls whose collected writes reached the proposal, read at the
   * latch of a COMPLETED turn. A turn that ended any other way produced no
   * proposal, so it is never asked.
   */
  reachedCalls?: () => ReadonlySet<string>;
  /**
   * When the REQUEST arrived, on `now`'s clock. The handler passes its own
   * start, read before admission, so latency counts admission and the
   * classifier's round-trip too. Omitted, the recorder's construction is the
   * start, which is how a test fixture without a request reads it.
   */
  startedAt?: number;
  /** Injected so a test can read the record instead of the console, and so a clock is never read in a pure path. */
  sink?: AskAnalyticsSink;
  now?: () => number;
}

export interface AskRecorder {
  /** Wire to the agent's `onStepEnd`. Safe to call zero times. */
  observeStep(step: AskStepLike): void;
  /**
   * Wire to the agent's `onEnd`. Writes the record.
   *
   * `dropped` is optional because a turn with no write tools (a viewer's) or
   * with nothing dropped has none — the caller computes it once, from
   * `resolveBatch`'s own errors, and hands it in rather than this module
   * reaching into the write-tool machinery itself (see `writeTools.ts`'s
   * `droppedWriteCalls`).
   */
  finish(final: AskStepLike, dropped?: readonly AskDroppedCall[]): void;
  /**
   * Wire to the agent's `onAbort` and to the stream's `onError`. Writes what
   * was accumulated before the run stopped, under the given outcome.
   *
   * The two turns most worth measuring are the failed one and the abandoned
   * one — a turn nobody waited for and a turn that broke are exactly the
   * turns you want a tool-call trace of. Neither reaches `onEnd`, so without
   * this they wrote nothing at all, and `answered: false` had no production
   * trigger.
   *
   * `error` takes a `cause` — whatever was thrown. It is optional in the type
   * only because `abort` has none; a caller with an error in hand and nothing
   * to pass is the bug this parameter exists to prevent. Whatever is passed is
   * run through `describeFailure`, which is total.
   *
   * First writer wins: an errored run fires `onError` before `onEnd`, so the
   * record carries "error" rather than the tidier reason that follows it.
   */
  abandon(outcome: "abort" | "error", cause?: unknown): void;
}

/**
 * Accumulates one turn's record across the agent's step callbacks and writes it
 * once at the end.
 *
 * Deliberately total and non-throwing: this is telemetry hanging off a
 * streaming response that has already started reaching the user, so a malformed
 * step must never become the reason an answer stops mid-sentence.
 *
 * The accumulation itself (`observeStep`/`write`) is non-throwing by
 * construction — it only ever reads and reshapes what a step handed it, never
 * calls anything that can fail. The guarantee is only as good as what it
 * calls out to, though: with no `sink` override this ends in
 * `logAskAnalytics`, which is why THAT function is non-throwing too (see its
 * own comment) rather than something this module merely hopes is true of it.
 * An injected `sink` (every test's) is the caller's own responsibility — this
 * promise covers the production path, not a test double that chooses to
 * throw.
 */
export function createAskRecorder(params: AskRecorderParams): AskRecorder {
  const sink = params.sink ?? logAskAnalytics;
  const meter = params.meter ?? NO_METER;
  const now = params.now ?? Date.now;
  const startedAt = params.startedAt ?? now();
  const toolCalls: AskToolCallRecord[] = [];
  const usageByStep: AskUsage[] = [];
  const stepSpend: StepSpend[] = [];
  // Which step emitted each tool call, by the SDK's `toolCallId` — the join
  // the per-tool row's `stepIndex` is read from at the latch.
  const stepOfCall = new Map<string, number>();
  // When each step's clock starts (M32): the agent's start for step 0, which
  // is now — this recorder is built after admission and the classifier — and
  // the previous step's end after that.
  let stepClock = now();
  let steps = 0;
  let text = "";
  let written = false;

  return {
    observeStep(step) {
      const index = steps;
      steps += 1;
      for (const call of step.toolCalls ?? []) {
        toolCalls.push({ name: call.toolName, input: call.input });
        if (call.toolCallId !== undefined) stepOfCall.set(call.toolCallId, index);
      }
      const endedAt = now();
      stepSpend.push(stepSpendOf(index, step, params.stepPlan?.(index), endedAt - stepClock));
      stepClock = endedAt;
      if (step.text) text += step.text;
      // Collected even when the model gave nothing (all-null entry) so this
      // array's length always equals `steps` — a reader can zip it against
      // `toolCalls`' emission order without doing arithmetic first.
      usageByStep.push(usageOf(step));
    },
    finish(final, dropped) {
      write(final, dropped ?? [], "completed", null);
    },
    abandon(outcome, cause) {
      // `describeFailure` is total, so this reads no further than the type
      // says. A user leaving passes no cause, and an abort without one records
      // null — it is not a failure and must not read as one to anyone counting
      // error rates. An abort WITH one is the server's own: the turn deadline
      // (`ASK_HARD_DEADLINE_MS`), which is exactly the event that used to leave
      // no record at all (KI-2026-09-26-s).
      write(
        { finishReason: outcome },
        [],
        outcome,
        outcome === "error" || cause !== undefined ? describeFailure(cause) : null,
      );
    },
  };

  /**
   * Adds write calls the buffer kept but no step reported — see
   * `collectedWrites` on the params.
   *
   * Counted per tool name rather than matched by value: two `AddActivity`
   * calls can carry identical arguments, so a set of inputs would collapse
   * them and under-report exactly the turn this exists for. Anything the steps
   * already saw is left alone, so a healthy turn reconciles to a no-op.
   *
   * **Per name is only exact for a tool that cannot be observed without also
   * collecting** — see `AskCollectedWrite.keyField` for the one that can, and
   * for the turn that goes unrecorded when the difference is ignored. A name
   * whose writes declare a `keyField` is counted per key instead, which is the
   * same argument applied one identity down: within a single savedDayId, an
   * observed call did collect, so the counts line up again.
   */
  function reconcileCollectedWrites(): void {
    const collected = params.collectedWrites?.() ?? [];
    if (collected.length === 0) return;
    for (const name of new Set(collected.map((c) => c.name))) {
      const actual = collected.filter((c) => c.name === name);
      const keyField = actual.find((c) => c.keyField !== undefined)?.keyField;
      if (keyField === undefined) {
        const observed = toolCalls.filter((c) => c.name === name).length;
        for (let i = observed; i < actual.length; i += 1) toolCalls.push(actual[i]!);
        continue;
      }
      const keyOf = (input: unknown): unknown =>
        typeof input === "object" && input !== null ? (input as Record<string, unknown>)[keyField] : undefined;
      for (const key of new Set(actual.map((c) => keyOf(c.input)))) {
        const observed = toolCalls.filter((c) => c.name === name && keyOf(c.input) === key).length;
        const forKey = actual.filter((c) => keyOf(c.input) === key);
        for (let i = observed; i < forKey.length; i += 1) toolCalls.push(forKey[i]!);
      }
    }
  }

  // One writer, one latch — a run that both errors and ends still logs once.
  function write(
    final: AskStepLike,
    dropped: readonly AskDroppedCall[],
    outcome: AskOutcome,
    cause: AskFailureCause | null,
  ): void {
    if (written) return;
    written = true;
    reconcileCollectedWrites();
    const called = new Set(toolCalls.map((c) => c.name));
    // `final.text` is the FINAL step's text, which `observeStep` has already
    // seen — read it only when no step was observed at all, so `answered`
    // cannot be decided by counting the same sentence twice.
    if (steps === 0 && final.text) text += final.text;
    // **Built before the record, and the record reads it** (spec §6). The two
    // fields the ledger owns — what the run spent and how many round-trips it
    // took — are taken from here rather than assembled twice, so the log line
    // and the settlement cannot disagree about the same turn.
    // Read once, so the `ai.ask` line and the `ai_usage` row agree on it.
    const latencyMs = now() - startedAt;
    const ledger = ledgerFor(final, outcome, latencyMs);
    sink({
      event: "ai.ask",
      tripId: params.tripId,
      userId: params.userId,
      scope: params.scope,
      question: truncateForLog(params.question),
      turn: params.turn,
      simulated: params.simulated,
      model: params.model,
      // `onEnd` fires once after the last step, so the steps this counted are
      // the run's own round-trips; `final` is that run's summary, not an
      // extra step. Read off the ledger, which is where the count now lives.
      steps: ledger.cost.steps,
      toolCalls,
      toolCallCount: toolCalls.length,
      offeredTools: [...params.offeredTools],
      uncalledTools: params.offeredTools.filter((name) => !called.has(name)),
      classification: params.classification ?? null,
      escalated: params.escalation?.() ?? null,
      answered: text.trim().length > 0,
      outcome,
      cause,
      wrapUp: params.wrapUp?.() ?? null,
      finishReason: final.finishReason ?? "unknown",
      // The turn's own token spend, off the ledger's `cost.turn` — the same two
      // numbers, read once. `totalTokens` is not on the ledger at all: it is
      // the provider's own sum of the two halves, useful in a log line and
      // never a field an `ai_usage` row needs, since a total that disagrees
      // with its parts is a question about the provider rather than about the
      // account.
      usage: {
        inputTokens: ledger.cost.turn.tokensIn,
        outputTokens: ledger.cost.turn.tokensOut,
        totalTokens: final.usage?.totalTokens ?? null,
      },
      usageByStep,
      droppedCalls: [...dropped],
      droppedInserts: [...(params.droppedInserts?.() ?? [])],
      pivots: [...(params.pivots?.() ?? [])],
      latencyMs,
      turnId: params.turnId ?? null,
    }, ledger);
  }

  /**
   * **The `ai_usage` row for this turn** (spec §7a), on all three end paths.
   *
   * `classifier` is non-null if and only if a classification round-trip was
   * actually MADE. A bare affirmation ("Yes go ahead") short-circuits the
   * classifier and spends nothing, and a viewer's turn is not classified at
   * all; neither has a round-trip to bill, and neither gets an entry. (A page
   * turn IS classified since ADR-058, and is billed for it like the board.) That is what
   * makes `billableRoundTrips` structural instead of the hand-added `+ 1` this
   * replaces — a term a later edit could drop, which would under-meter every
   * classified turn by exactly one.
   */
  function ledgerFor(final: AskStepLike, outcome: TurnOutcome, latencyMs: number): TurnLedger {
    const classification = params.classification ?? null;
    const classifierCalled = classification !== null && classification.source === "model";
    // Only a completed turn produced a proposal; any other end path reached
    // nothing, so its write calls record `false` rather than asking.
    const reached = outcome === "completed" ? (params.reachedCalls?.() ?? new Set<string>()) : new Set<string>();
    return {
      cost: {
        turnId: params.turnId ?? null,
        userId: params.userId,
        endpoint: params.endpoint ?? "ask",
        outcome,
        taskClass: params.taskClass,
        // Only a classifier CALL has a certainty: the affirmation rule's
        // stand-in `unsure` would read as a turn the classifier could not decide.
        classifierCertainty: !classifierCalled ? null : classification.failedOpen ? "failed" : classification.certainty,
        turn: {
          // The RESOLVED id of the model that actually answered — never a
          // compiled default (ledger.ts, `ModelSpend.model`).
          model: params.model,
          tokensIn: final.usage?.inputTokens ?? sumObserved("inputTokens"),
          tokensOut: final.usage?.outputTokens ?? sumObserved("outputTokens"),
        },
        classifier:
          classifierCalled && classification.model !== null
            ? {
                model: classification.model,
                tokensIn: classification.usage.inputTokens,
                tokensOut: classification.usage.outputTokens,
              }
            : null,
        steps,
        planVersionRef: params.planVersionRef ?? null,
        latencyMs,
        planExamples: params.planExamples?.() ?? null,
        entryPersona: params.entryPersona,
      },
      capacity: meter.capacity(),
      toolCalls: meter.toolCalls().map((call) => ({
        ...call,
        stepIndex: call.callId === null ? null : (stepOfCall.get(call.callId) ?? null),
        reachedProposal:
          call.callId !== null && meter.proposes(call.callId) ? reached.has(call.callId) : null,
      })),
      stepSpend: stepSpend.map((entry) => ({ ...entry })),
    };
  }

  /** One observed step as the per-step row, on the model `prepareStep` chose for it. */
  function stepSpendOf(
    index: number,
    step: AskStepLike,
    plan: AskStepPlan | undefined,
    durationMs: number,
  ): StepSpend {
    const planned = plan?.model ?? params.model;
    const model = servedModelOf(planned, step);
    const routing = gatewayRoutingOf(step.providerMetadata);
    return {
      index,
      model,
      tier: plan?.tier ?? params.tier ?? null,
      tokensIn: step.usage?.inputTokens ?? null,
      cacheReadTokens: step.usage?.inputTokenDetails?.cacheReadTokens ?? null,
      cacheWriteTokens: step.usage?.inputTokenDetails?.cacheWriteTokens ?? null,
      tokensOut: step.usage?.outputTokens ?? null,
      finishReason: step.finishReason ?? null,
      escalated: plan?.escalated ?? false,
      pivoted: plan?.pivoted ?? false,
      durationMs,
      persona: plan?.persona ?? params.entryPersona,
      fromPersona: plan?.fromPersona ?? null,
      edgeKind: plan?.edgeKind ?? null,
      // Direct Anthropic carries no Gateway routing metadata (M59 part 4), so a
      // live Anthropic step names itself; the simulated model stays null.
      // Spend is computed from these token counts, never read from the Gateway.
      // An OpenRouter step names its upstream host, else just `openrouter`.
      provider:
        routing.provider ??
        (onOpenRouter(planned)
          ? (openrouterHostOf(step.providerMetadata) ?? "openrouter")
          : planned.startsWith("anthropic/")
            ? "anthropic"
            : null),
      gatewayGenerationId: routing.gatewayGenerationId,
    };
  }

  /**
   * The turn's spend as the STEPS measured it — the fallback for the two end
   * paths that have no provider summary to read.
   *
   * `abandon` synthesises its `final` (`{ finishReason }`), so reading only
   * `final.usage` reported null tokens on every aborted and failed turn, even
   * one whose three completed round-trips were already paid for. M20 link 9
   * writes the row on those paths for exactly that reason, and a row saying
   * null there under-reports the bill rather than merely losing detail.
   *
   * **Null still means unknown, never zero** (spec §7a: no field may assert a
   * semantic its arithmetic does not have). So a step the provider reported
   * nothing for contributes nothing rather than a `0`, and a turn where no
   * step was measured at all stays null — summing an empty set to zero would
   * claim a free turn we never observed.
   */
  function sumObserved(field: "inputTokens" | "outputTokens"): number | null {
    let total: number | null = null;
    for (const usage of usageByStep) {
      const value = usage[field];
      if (value !== null) total = (total ?? 0) + value;
    }
    return total;
  }
}

/** One step's token usage, `null` for each count the provider did not report. Also read by the classifier (`askIntent.ts`). */
export function usageOf(step: AskStepLike): AskUsage {
  return {
    inputTokens: step.usage?.inputTokens ?? null,
    outputTokens: step.usage?.outputTokens ?? null,
    totalTokens: step.usage?.totalTokens ?? null,
  };
}
