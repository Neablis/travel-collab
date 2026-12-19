// **What an eval turn cost, in the ledger's own arithmetic** (M33).
//
// Every eval turn is a paid model call, and a run is a loop of them; on
// 2026-10-05 a day of runs spent $0.25 without one saying so first (Mitchell:
// "we should be really clear when we are running eval loops"). The runner caps
// a run on this number and prints it, so it must be the same price the cost
// console would put on the same turn: `microUsdForSteps` for the agent's steps
// at the model each ran on, and `microUsdFor` for the classifier's round-trip.
// No second pricing rule lives here.
//
// **A part that reported no usage is charged an estimate, never nothing**
// (KI-2026-10-13-c). The ledger's own price is null for it — unmeasured is not
// free — but the cap is the run's one guard on paid spend, and a null used to
// add $0 to it: a 3-step turn on a dear model went by as "unpriced" and the run reported
// $0.38 against about $0.47 spent. Here such a part is priced at the model's
// rate on a generous guess, and the turn says which part it guessed.
import type { TurnLedger } from "@/server/assistant/ledger";
import { ASK_INPUT_TOKEN_CEILING, MAX_STEP_OUTPUT_TOKENS } from "@/server/ai/handleAskRequest";
import { microUsdFor, rateAt, ratedModelOf, UNRATED_MODEL_STAND_IN } from "@/server/entitlements/modelRates";
import { invalidCallsOf, toolCallValidity } from "./grade";

/**
 * The input charged to a part that reported none, when the turn offers
 * nothing better to go on: no step reported its input, and neither did the
 * turn. Above any turn the live set has measured (the long trip's ceiling is
 * 30,000), so a guess errs towards stopping the run early.
 */
export const UNREPORTED_INPUT_TOKENS = 100_000;

/** What one eval turn is charged against the cap. */
export interface TurnSpend {
  /**
   * Micro-dollars: exact where every part reported its usage, an estimate
   * where one did not (`estimated`). Null only where a part's model has no
   * rate, which a run must opt into (`EVAL_ALLOW_UNPRICED`).
   */
  microUsd: number | null;
  /** One line per part that reported no usage, naming it and what it was charged. Empty when all were measured. */
  estimated: string[];
}

/**
 * One turn's spend. A step that reported no input is charged the most the
 * turn could have spent on it: the larger of the turn's input no step accounts
 * for and the largest input any step reported (a later step re-reads every
 * earlier one, so steps only grow), or `UNREPORTED_INPUT_TOKENS` when neither
 * exists. No output is charged as the agent's per-step ceiling,
 * `MAX_STEP_OUTPUT_TOKENS`. A guessed input is priced as fresh, never cached.
 */
export function turnSpend(ledger: TurnLedger, at: Date): TurnSpend {
  const estimated: string[] = [];
  const reportedIn = ledger.stepSpend.flatMap((step) => (step.tokensIn === null ? [] : [step.tokensIn]));
  const turnIn = ledger.cost.turn.tokensIn;
  const unattributedIn = turnIn === null ? 0 : Math.max(0, turnIn - reportedIn.reduce((sum, n) => sum + n, 0));
  const largestIn = Math.max(unattributedIn, ...reportedIn);
  const guessIn = largestIn > 0 ? largestIn : UNREPORTED_INPUT_TOKENS;

  const charge = (part: string, model: string, tokensIn: number | null, tokensOut: number | null, inputGuess: number, cacheRead: number | null, cacheWrite: number | null) => {
    const chargedIn = tokensIn ?? inputGuess;
    const chargedOut = tokensOut ?? MAX_STEP_OUTPUT_TOKENS;
    if (tokensIn === null || tokensOut === null) {
      const missing = tokensIn === null && tokensOut === null ? "no usage" : tokensIn === null ? "no input tokens" : "no output tokens";
      estimated.push(`${part} (${model}) reported ${missing}; charged ${chargedIn} in / ${chargedOut} out`);
    }
    return microUsdFor(model, chargedIn, chargedOut, at, undefined, tokensIn === null ? 0 : cacheRead, tokensIn === null ? 0 : cacheWrite);
  };

  let total = 0;
  for (const step of ledger.stepSpend) {
    const cost = charge(`step ${step.index + 1}`, step.model, step.tokensIn, step.tokensOut, guessIn, step.cacheReadTokens, step.cacheWriteTokens);
    if (cost === null) return { microUsd: null, estimated };
    total += cost;
  }
  const classifier = ledger.cost.classifier;
  if (classifier !== null) {
    // Its input is its own prompt, not the agent's, so the agent's steps say nothing of it.
    const cost = charge("the classifier", classifier.model, classifier.tokensIn, classifier.tokensOut, UNREPORTED_INPUT_TOKENS, null, null);
    if (cost === null) return { microUsd: null, estimated };
    total += cost;
  }
  return { microUsd: total, estimated };
}

/**
 * What the intent classifier's round-trip cost on one turn, apart from the
 * agent's steps; zero when it made no call, null when its model has no rate.
 * A bake-off keeps the classifier on production's model for every row (PR 868
 * review), so this is reported on its own and never charged to a candidate.
 */
export function classifierSpendOf(ledger: TurnLedger | undefined, at: Date): number | null {
  return ledger === undefined ? 0 : turnSpend({ ...ledger, stepSpend: [] }, at).microUsd;
}

/**
 * Why a bake-off turn failed, verbatim and in order: the provider's own
 * failure, a classifier that failed open (the surface's fail-open default then
 * classed the turn `taskClass`: plan on the board, compose on a page, question
 * at the account and playbook doors; no tier's table should read it as
 * ordinary), then each failed check. The board's fail-open `plan` is not a plan
 * turn: `handleAskRequest`'s `planTurn` excludes a failed-open class, so it gets
 * no plan instruction or budget, only tools that were not narrowed.
 */
export function bakeOffErrorsOf(input: {
  cause: { name: string; statusCode: number | null; message: string } | null;
  classification: { failedOpen: boolean; verdict: string; taskClass: string } | null;
  failedChecks: readonly { name: string; detail: string }[];
  promptId: string;
}): string[] {
  const { cause, classification, failedChecks, promptId } = input;
  return [
    ...(cause === null ? [] : [`${cause.name}${cause.statusCode === null ? "" : ` ${cause.statusCode}`}: ${cause.message}`]),
    ...(classification?.failedOpen
      ? [
          `${promptId}: the intent classifier failed open (${classification.verdict || "no verdict"}), so the surface's fail-open default classed it ${classification.taskClass}` +
            (classification.taskClass === "plan" ? ": its tools were not narrowed, and it was not a plan turn (no plan instruction or budget)" : ""),
        ]
      : []),
    ...failedChecks.map((check) => `${promptId}: ${check.name}: ${check.detail}`),
  ];
}

/**
 * Whether a bake-off turn went wrong of its own: the provider's failure or a
 * failed check. Production's classifier failing open is not one: it is
 * reported (`bakeOffErrorsOf`) but charged to no candidate, though its
 * fail-open class may route the turn to another tier (fifth review of PR 868).
 * A turn that threw never reaches here: `bakeOffTurnOf` fails it as unserved.
 */
export function bakeOffTurnFailed(input: { cause: unknown; failedChecks: readonly unknown[] }): boolean {
  return input.cause !== null || input.failedChecks.length > 0;
}

/** The configured models that have no rate as of `at`: a run on any of them cannot be capped. */
export function unpricedModels(models: readonly string[], at: Date): string[] {
  return [...new Set(models)].filter((model) => rateAt(model, at) === null);
}

/**
 * What a turn that may throw is charged, and what must still fit under the cap
 * before one starts (M68 part 12). A turn that throws after paying for steps has
 * no ledger to price, so it is charged the most a turn can cost: the server's
 * input ceiling, all fresh, and one step's output ceiling, at the dearest of
 * the models in play. A model with no rate counts as Sonnet, never as free.
 */
export function turnReserveMicroUsd(models: readonly string[], at: Date): number {
  const one = (model: string) =>
    microUsdFor(model, ASK_INPUT_TOKEN_CEILING, MAX_STEP_OUTPUT_TOKENS, at) ??
    microUsdFor(UNRATED_MODEL_STAND_IN, ASK_INPUT_TOKEN_CEILING, MAX_STEP_OUTPUT_TOKENS, at)!;
  return Math.max(0, ...models.map(one));
}

/** Whether another turn may start: what is spent plus its reserve fits the cap. An invalid cap (null) starts nothing. */
export function canStartTurn(capMicroUsd: number | null, spentMicroUsd: number, reserveMicroUsd: number): boolean {
  return capMicroUsd !== null && spentMicroUsd + reserveMicroUsd <= capMicroUsd;
}

/** The cap a run starts with when `EVAL_MAX_USD` is not set: ten cents. */
export const DEFAULT_CAP_MICRO_USD = 100_000;

/**
 * `EVAL_MAX_USD` as micro-dollars, or null when it is not a finite, non-negative
 * number. Null refuses the run: `Number("abc")` is NaN, and `spent >= NaN` is
 * never true, so a typo would otherwise be a run with no cap at all.
 */
export function capMicroUsdFrom(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return DEFAULT_CAP_MICRO_USD;
  const usd = Number(raw);
  return Number.isFinite(usd) && usd >= 0 ? Math.round(usd * 1_000_000) : null;
}

/** Micro-dollars as dollars, to the cent's hundredth, for a person to read. */
export function dollars(microUsd: number): string {
  return `$${(microUsd / 1_000_000).toFixed(4)}`;
}

/** The fields of a run's row that a cost comparison reads. */
export interface SpendRow {
  inputTokens: number | null;
  outputTokens: number | null;
  steps: number;
  microUsd: number | null;
}

/**
 * A turn's tokens on the basis `turnSpend` prices: the agent's steps plus the
 * classifier call. The two sit in different ledger fields, so a token mean
 * taken from the agent alone moves apart from the cost mean. Null stays null
 * (unmeasured is not zero); a classifier that reported nothing adds nothing.
 */
export function turnTokens(
  agent: { inputTokens: number | null; outputTokens: number | null },
  ledger: TurnLedger | undefined,
): { inputTokens: number | null; outputTokens: number | null } {
  const classifier = ledger?.cost.classifier ?? null;
  const add = (base: number | null, extra: number | null | undefined) => (base === null ? null : base + (extra ?? 0));
  return { inputTokens: add(agent.inputTokens, classifier?.tokensIn), outputTokens: add(agent.outputTokens, classifier?.tokensOut) };
}

/** A run's per-turn means: the numbers two runs (main, then a branch) are laid side by side on. */
export interface RunSummary {
  turns: number;
  /** Means over the turns that reported the figure; null where none did. */
  meanInputTokens: number | null;
  meanOutputTokens: number | null;
  meanSteps: number | null;
  meanMicroUsd: number | null;
  /** How many turns each mean is over; they differ where a turn did not report a figure. */
  counts: { inputTokens: number; outputTokens: number; steps: number; microUsd: number };
}

/**
 * The mean tokens, steps and spend per turn, tokens and spend on one basis
 * (the row's tokens include the classifier, see `turnTokens`). A turn with no reported figure
 * is left out of that figure's mean rather than counted as zero, so an
 * unpriced turn cannot make a run look cheaper (the ledger's own rule:
 * unmeasured is not free).
 */
export function summariseRows(rows: readonly SpendRow[]): RunSummary {
  const known = (values: readonly (number | null)[]) => values.filter((value): value is number => value !== null);
  const mean = (values: readonly (number | null)[]): number | null => {
    const present = known(values);
    return present.length === 0 ? null : Math.round(present.reduce((sum, value) => sum + value, 0) / present.length);
  };
  return {
    turns: rows.length,
    meanInputTokens: mean(rows.map((row) => row.inputTokens)),
    meanOutputTokens: mean(rows.map((row) => row.outputTokens)),
    meanSteps: mean(rows.map((row) => row.steps)),
    meanMicroUsd: mean(rows.map((row) => row.microUsd)),
    counts: {
      inputTokens: known(rows.map((row) => row.inputTokens)).length,
      outputTokens: known(rows.map((row) => row.outputTokens)).length,
      steps: rows.length,
      microUsd: known(rows.map((row) => row.microUsd)).length,
    },
  };
}

/** The share of a candidate's tool calls that must parse and apply (M68 decision 14). */
export const MIN_VALID_CALL_SHARE = 0.98;

/** How far below the tier's current model a candidate's score may fall and still pass. */
export const SCORE_TOLERANCE = 0.05;

/**
 * The largest share of a table's turns a candidate may leave out as routed
 * differently. A dropped turn says nothing of the model on the tier, so a row
 * that drops many is ranked on the few it kept (fourth review of PR 868: one
 * compared turn in ten won the mid table). The bar is `dropped <= turns * share`,
 * so a table of 1 to 9 cases lets a row drop none: stricter on a small table by
 * design, since there one case is more than a tenth of the evidence.
 */
export const MAX_ROUTE_DIFFERED_SHARE = 0.1;

/** One case of a row, in the order the table played them, so two rows can be compared on the same cases. */
export interface BakeOffCase {
  /** The case's share of checks passed, 0 to 1; 0 for a route-differed turn that failed (see `bakeOffResult`). Kept for a dropped case too, so a baseline that dropped one can still be paired on it. */
  score: number;
  /** Its steps above the tier that count toward the escalation bar. */
  escalatedSteps: number;
  /** False where the turn was routed differently and left out of the row. */
  compared: boolean;
}

/** One model's bake-off result on one tier: its quality, its tool-call validity and its price per turn. */
export interface BakeOffResult {
  model: string;
  /** The eval's score for the tier's cases, 0 to 1. */
  score: number;
  validCalls: number;
  totalCalls: number;
  /** Mean micro-dollars per turn of the scored slice (see `bakeOffTurnOf`); null when any turn could not be priced. */
  meanMicroUsd: number | null;
  /**
   * Mean micro-dollars per turn of every agent step, whatever its tier (the
   * classifier apart): reported beside the slice, never ranked on, since a
   * candidate's steps above the tier run on the candidate here and on the
   * tier above in production. Null when any turn could not be priced.
   */
  meanAgentMicroUsd: number | null;
  /** Agent steps over the compared turns, and how many of them ran on a tier above the table's (an escalation). */
  steps: number;
  escalatedSteps: number;
  /**
   * Turns the model answered on another tier than the one the baseline reached
   * (`BakeOffTurn.routeDiffered`) and that did not fail of their own (`BakeOffTurn.failed`). They are left out of the
   * score, the calls, both prices and the steps: such a turn says nothing of the
   * model on this tier. One that failed is kept as a failed turn instead.
   */
  routeDiffered: number;
  /** The turns the row is ranked on: every turn but the `routeDiffered` ones. */
  compared: number;
  /** Every turn, in play order, so `bakeOffTable` can read the baseline on the cases a candidate was compared on. */
  cases: readonly BakeOffCase[];
  /** Why turns failed, verbatim and in turn order: the provider's own message, a failed check, or the thrown reason. Empty when nothing went wrong. */
  errors: string[];
  /** Each call `validCalls` does not count, over the compared turns, in turn order (`invalidCallsOf`). Empty when every call was valid. */
  invalidCalls: string[];
  /**
   * Every model that served a step of these turns, as the ledger recorded it, once each. A model that
   * `ratedModelOf` does not read back as this one is not a leak by itself: the baseline row lists the
   * other tiers' models, and a candidate row lists its own dated slug (`qwen/qwen3.7-flash-20260727`).
   * It is a leak only where a candidate row lists a model that is neither its own slug nor a tier's.
   */
  servedBy: string[];
}

export interface BakeOffRow extends BakeOffResult {
  validShare: number;
  /** The share of the turns' agent steps that ran on a tier above the table's; reported, not a bar (see `bakeOffTable`). */
  escalatedShare: number;
  passes: boolean;
  /** Each bar a candidate failed, as a person reads it; empty when it passes. */
  failedBars: string[];
}

/**
 * **One tier's bake-off table, and its winner** (M68 decisions 13 and 14). A
 * candidate passes on a score within 5% of the tier's current model (`baseline`),
 * at least 98% valid tool calls, and no more steps escalated above the tier
 * than the baseline's; the cheapest passing model wins, the baseline included.
 * The score is the whole turn's but the price is the tier's slice, so without
 * the escalation bar a candidate that hands its work up a tier looks cheap here
 * and is dear in production, where that work runs on the tier above (PR 868
 * review). The bar counts steps, not their share: a share let a candidate that
 * took three times the steps escalate three times the work (third review).
 *
 * The score and escalation bars read the baseline on exactly the cases the
 * candidate was compared on: a candidate's dropped turn would otherwise leave
 * its share of the allowance, and of the score, in the baseline's figure only
 * (fourth review). A candidate may drop at most `MAX_ROUTE_DIFFERED_SHARE` of
 * the turns, and one that compared none fails on that alone. A candidate with
 * no price cannot be ranked, so it never wins. A candidate that played other
 * cases than the baseline fails as not comparable rather than throwing: the
 * table is built after the tier's money is spent, and the live runner keeps
 * only candidates that played every case (live.eval.ts). When nothing passes the baseline
 * stays: a bake-off does not move a tier it cannot justify moving.
 */
export function bakeOffTable(
  tier: string,
  baseline: BakeOffResult,
  candidates: readonly BakeOffResult[],
): { tier: string; rows: BakeOffRow[]; winner: string } {
  const percent = (share: number) => `${(share * 100).toFixed(1)}%`;
  /** The baseline's score and escalated steps on the cases `result` was compared on. */
  const baselineOn = (result: BakeOffResult): { score: number; escalatedSteps: number; paired: boolean } => {
    // Nothing dropped on either side: both rows are over every case already.
    if (result.routeDiffered === 0 && baseline.routeDiffered === 0) return { ...baseline, paired: false };
    const same = baseline.cases.filter((_, index) => result.cases[index]!.compared);
    return {
      score: same.length === 0 ? 0 : same.reduce((total, entry) => total + entry.score, 0) / same.length,
      escalatedSteps: same.reduce((total, entry) => total + entry.escalatedSteps, 0),
      paired: true,
    };
  };
  const row = (result: BakeOffResult, isBaseline: boolean): BakeOffRow => {
    // No call is nothing to validate, so it passes only where the baseline made
    // none either (a case that needs no tool): never as a perfect record.
    const validShare = result.totalCalls === 0 ? (baseline.totalCalls === 0 ? 1 : 0) : result.validCalls / result.totalCalls;
    const escalatedShare = result.steps === 0 ? 0 : result.escalatedSteps / result.steps;
    const turns = result.compared + result.routeDiffered;
    const bars = (): string[] => {
      // Rows over other cases cannot be paired: one bar, never a throw (see above).
      if (result.cases.length !== baseline.cases.length) return [`played ${result.cases.length} case(s), the baseline ${baseline.cases.length}: not comparable`];
      // A row with nothing compared has no score, calls or price to fail: say so once.
      if (result.compared === 0) return [`no turn compared on ${tier} (route differed on ${result.routeDiffered} of ${turns})`];
      const base = baselineOn(result);
      const minScore = base.score * (1 - SCORE_TOLERANCE);
      const sameCases = base.paired ? " on the same cases" : "";
      return [
        ...(result.routeDiffered <= turns * MAX_ROUTE_DIFFERED_SHARE
          ? []
          : [`route differed on ${result.routeDiffered} of ${turns} turns, over ${percent(MAX_ROUTE_DIFFERED_SHARE)}`]),
        ...(result.score >= minScore ? [] : [`score ${percent(result.score)} under ${percent(minScore)}`]),
        ...(validShare >= MIN_VALID_CALL_SHARE ? [] : [`valid calls ${percent(validShare)} under ${percent(MIN_VALID_CALL_SHARE)}`]),
        ...(result.escalatedSteps <= base.escalatedSteps
          ? []
          : [`${result.escalatedSteps} step(s) above ${tier}, more than the baseline's ${base.escalatedSteps}${sameCases}`]),
        ...(result.meanMicroUsd !== null ? [] : ["no price"]),
      ];
    };
    const failedBars = isBaseline ? [] : bars();
    return { ...result, validShare, escalatedShare, passes: failedBars.length === 0, failedBars };
  };
  const rows = [row(baseline, true), ...candidates.map((candidate) => row(candidate, false))];
  // The baseline's own price may be unknown; it then ranks last among the passers.
  const price = (r: BakeOffRow) => r.meanMicroUsd ?? Number.POSITIVE_INFINITY;
  const winner = rows.filter((r) => r.passes).reduce((best, r) => (price(r) < price(best) ? r : best));
  return { tier, rows, winner: winner.model };
}

/** One graded turn of a candidate: its checks, its tool calls and its price. */
export interface BakeOffTurn {
  checksPassed: number;
  checks: number;
  validCalls: number;
  totalCalls: number;
  /** `turnSpend`'s figure for the scored slice; null where a model had no rate. */
  microUsd: number | null;
  /** `turnSpend`'s figure for every agent step of the turn, the classifier apart; null where a model had no rate or the model served nothing. */
  agentMicroUsd: number | null;
  /** The turn's agent steps, and how many ran on a tier above the table's. */
  steps: number;
  escalatedSteps: number;
  /** The model served the turn, but on no step of the table's tier: it took another route than the baseline did. */
  routeDiffered: boolean;
  /** The turn went wrong of its own (`bakeOffTurnFailed`), or the model served none of it; never for the classifier failing open alone. */
  failed: boolean;
  /** Why the turn failed, verbatim: see `BakeOffResult.errors`. */
  errors: string[];
  /** The scored calls `validCalls` does not count, one line each (`invalidCallsOf`), led by the turn's label where one was given. */
  invalidCalls: string[];
  /** The models the ledger records as serving any step of the turn, once each, in first-served order. */
  servedBy: string[];
}

const TIER_ORDER: readonly string[] = ["cheap", "mid", "strong"];

/** Whether a step ran on a tier above `tier`; a step with no tier, or an unknown one, is not. */
const aboveTier = (stepTier: string | null, tier: string) => stepTier !== null && TIER_ORDER.indexOf(stepTier) > TIER_ORDER.indexOf(tier) && TIER_ORDER.includes(tier);

/**
 * One model's turn on one tier, from the steps that model itself served on that
 * tier (M68 part 12; PR 868 review). Both rows of a tier's table are the same
 * slice of the turn: the baseline's steps of tier `tier` on its own model, and
 * the candidate's steps of tier `tier` on the candidate. Every tier is the
 * candidate while it runs, so a candidate turn can also hold steps of another
 * tier on the candidate (a mid-routed plan step of a cheap-tier candidate):
 * they run on the candidate and count toward its checks and its score, but not
 * toward its calls or its slice cost. They are counted instead as
 * `escalatedSteps` where above the tier, which `bakeOffTable` bars from
 * exceeding the baseline's count, and priced in `agentMicroUsd`, the whole
 * turn's agent cost, reported beside the slice.
 *
 * A model that served the turn but on another tier only took a different
 * route, not a wrong one, and it is marked `routeDiffered` rather than failed.
 * Below the tier (it answered at cheap where the baseline escalated to mid) the
 * candidate never acted as the tier's model; above it (it ran wholly at mid on
 * the cheap table) production's classifier admitted the turn there, not the
 * candidate. Either way the turn says nothing of the model on this tier, so
 * `bakeOffResult` leaves it out of score, calls, price and escalation when it
 * went right (third review of PR 868: a mid candidate had won at $0.003 a turn
 * on cheap work alone), and keeps it as a failed turn when it went wrong of its
 * own, `failed` (fourth and fifth reviews). Its figures here are all of the
 * model's steps: the record for a dropped turn, the row's for a failed one.
 *
 * Other models' steps (OpenRouter's fallback) and the classifier are never the
 * model's. A step recorded under the model's dated canonical slug (OpenRouter's
 * reply) is the model's own: `ratedModelOf` reads it back. A turn with no step
 * of the model at all, or with no ledger, is a failed, unpriced turn however
 * its checks went: it cannot win on someone else's output. Its first error
 * always says so.
 */
export function bakeOffTurnOf(
  ledger: TurnLedger | undefined,
  checks: { passed: number; total: number },
  model: string,
  at: Date,
  /** What the caller knows went wrong, verbatim: the turn's own cause, its failed checks, the reason it threw. */
  errors: readonly string[],
  /** The tier whose slice of the turn is scored: its steps are the model's calls and cost. */
  tier: string,
  /** Whether the turn went wrong of its own (`bakeOffTurnFailed`): `errors` may also hold the classifier's fail-open line, which fails nothing. */
  failed: boolean,
  /** Which case and run this is (`q-first-stop#1`), to lead each of its `invalidCalls` lines. */
  label?: string,
): BakeOffTurn {
  const servedBy = [...new Set(ledger?.stepSpend.map((step) => step.model) ?? [])];
  const steps = ledger?.stepSpend.length ?? 0;
  const escalatedSteps = ledger?.stepSpend.filter((step) => aboveTier(step.tier, tier)).length ?? 0;
  // The exact id is the model's own even with no rate (EVAL_ALLOW_UNPRICED), which once read "served no step; served by" itself.
  const ownSteps = ledger?.stepSpend.filter((step) => step.model === model || ratedModelOf(step.model) === model) ?? [];
  if (ledger === undefined || ownSteps.length === 0) {
    // A bare 0/1 says a model failed and nothing of why, which cost a paid run its diagnosis (2026-12-13).
    const unmapped = servedBy.filter((slug) => slug.startsWith(`${model}-`) && ratedModelOf(slug) !== model);
    const why =
      ledger === undefined
        ? " (no ledger was written)"
        : unmapped.length > 0
          ? `; its steps were recorded as ${unmapped.join(", ")}, which the rate table does not read back as ${model}`
          : `; served by ${servedBy.join(", ") || "no model"}`;
    // The line leads and the caller's errors follow: a failed check on someone else's output must not hide that this model served nothing.
    return {
      checksPassed: 0, checks: 1, validCalls: 0, totalCalls: 0, microUsd: null, agentMicroUsd: null, steps, escalatedSteps, routeDiffered: false, failed: true,
      errors: [`${model} served no step of the turn${why}`, ...errors], invalidCalls: [], servedBy,
    };
  }
  const onTier = ownSteps.filter((step) => step.tier === tier);
  const routeDiffered = onTier.length === 0;
  // A route-differed turn has no on-tier slice, so it scores all its steps: whole-turn calls and cost, kept on purpose for a failed one (conservative; a 0 would let a failure cheapen its row).
  const scored = new Set((routeDiffered ? ownSteps : onTier).map((step) => step.index));
  const scoredCalls = ledger.toolCalls.filter((call) => call.stepIndex !== null && scored.has(call.stepIndex));
  const calls = toolCallValidity(scoredCalls);
  const invalidCalls = invalidCallsOf(scoredCalls).map((line) => (label === undefined ? line : `${label}: ${line}`));
  const agentOnly = { ...ledger.cost, classifier: null };
  const sliceCost = turnSpend({ ...ledger, stepSpend: ledger.stepSpend.filter((step) => scored.has(step.index)), cost: agentOnly }, at);
  const agentCost = turnSpend({ ...ledger, cost: agentOnly }, at);
  return {
    checksPassed: checks.passed, checks: checks.total, validCalls: calls.valid, totalCalls: calls.total, microUsd: sliceCost.microUsd,
    agentMicroUsd: agentCost.microUsd, steps, escalatedSteps, routeDiffered, failed, errors: [...errors], invalidCalls, servedBy,
  };
}

/**
 * A candidate's turns as one `BakeOffResult`, over the turns it is compared on:
 * the score is the mean share of each turn's checks that passed (a turn with
 * none counts as passed), the calls and steps are pooled, and each cost per
 * turn is the mean of the ledger's own prices, null when any turn had none or
 * no turn was compared.
 *
 * A `routeDiffered` turn that went right is dropped: it is counted, and its
 * servers and errors kept, but nothing else. "Right" is the turn's own
 * verdict, `failed`, not its error lines: production's classifier failing open
 * routes a board turn to mid and adds a line, yet it is the classifier's doing
 * and charged to no candidate (fifth review of PR 868: one fail-open in ten
 * failed a cheap candidate that passed every check). One that went wrong of
 * its own (the provider's error, a failed check) stays in as a failed turn,
 * scoring 0 whatever its checks: a mid call that throws leaves only the cheap
 * step in the ledger, so the turn looks routed differently, and dropping it let
 * nine failures in ten win the mid table (fourth review). It keeps its
 * whole-turn calls and cost (see `bakeOffTurnOf`), but its steps above the tier
 * are not counted as escalated, since a turn admitted there was the
 * classifier's doing, not the model's; the baseline's allowance on that case
 * stays, which the 0 more than pays for.
 */
export function bakeOffResult(model: string, allTurns: readonly BakeOffTurn[]): BakeOffResult {
  const dropped = (turn: BakeOffTurn) => turn.routeDiffered && !turn.failed;
  const caseOf = (turn: BakeOffTurn): BakeOffCase => ({
    score: turn.routeDiffered && !dropped(turn) ? 0 : turn.checks === 0 ? 1 : turn.checksPassed / turn.checks,
    escalatedSteps: turn.routeDiffered ? 0 : turn.escalatedSteps,
    compared: !dropped(turn),
  });
  const cases = allTurns.map(caseOf);
  const turns = allTurns.filter((turn) => !dropped(turn));
  const kept = cases.filter((entry) => entry.compared);
  const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
  const meanOf = (prices: readonly (number | null)[]) =>
    turns.length === 0 || prices.some((price) => price === null) ? null : Math.round(sum(prices as number[]) / turns.length);
  return {
    model,
    score: kept.length === 0 ? 0 : sum(kept.map((entry) => entry.score)) / kept.length,
    validCalls: sum(turns.map((turn) => turn.validCalls)),
    totalCalls: sum(turns.map((turn) => turn.totalCalls)),
    meanMicroUsd: meanOf(turns.map((turn) => turn.microUsd)),
    meanAgentMicroUsd: meanOf(turns.map((turn) => turn.agentMicroUsd)),
    steps: sum(turns.map((turn) => turn.steps)),
    escalatedSteps: sum(kept.map((entry) => entry.escalatedSteps)),
    routeDiffered: allTurns.length - turns.length,
    compared: turns.length,
    cases,
    errors: allTurns.flatMap((turn) => turn.errors),
    invalidCalls: turns.flatMap((turn) => turn.invalidCalls),
    servedBy: [...new Set(allTurns.flatMap((turn) => turn.servedBy))],
  };
}

/** One tier's table as lines for the run's log, the winner last; a model with errors or servers gets one more line under it. */
export function bakeOffReport(table: ReturnType<typeof bakeOffTable>): string[] {
  const percent = (share: number) => `${(share * 100).toFixed(1)}%`;
  return [
    `bake-off, ${table.tier} tier:`,
    ...table.rows.flatMap((row) => [
      `  ${row.passes ? "PASS" : "FAIL"} ${row.model}  score ${percent(row.score)}  valid calls ${percent(row.validShare)}  ` +
        `${row.meanMicroUsd === null ? "unpriced" : dollars(row.meanMicroUsd)} a turn  ` +
        `(whole turn ${row.meanAgentMicroUsd === null ? "unpriced" : dollars(row.meanAgentMicroUsd)}, ${row.escalatedSteps} of ${row.steps} steps above ${table.tier}` +
        `${row.routeDiffered > 0 ? `, route differed on ${row.routeDiffered} turn(s), left out of score and price` : ""})` +
        `${row.failedBars.length > 0 ? `  failed on: ${row.failedBars.join("; ")}` : ""}`,
      // One line a model, only where there is something to say; the report JSON keeps every error verbatim.
      ...(row.servedBy.length > 0 || row.errors.length > 0
        ? [`    served by: ${row.servedBy.join(", ") || "no model"}${row.errors.length > 0 ? `; errors: ${[...new Set(row.errors)].join(" | ")}` : ""}`]
        : []),
      // What each invalid call was, so a valid-call share under 100% says which calls and why.
      ...(row.invalidCalls.length > 0 ? [`    invalid calls: ${row.invalidCalls.join(" | ")}`] : []),
    ]),
    `  winner: ${table.winner}`,
  ];
}
