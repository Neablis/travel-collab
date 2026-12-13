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
import { toolCallValidity } from "./grade";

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

/** One model's bake-off result on one tier: its quality, its tool-call validity and its price per turn. */
export interface BakeOffResult {
  model: string;
  /** The eval's score for the tier's cases, 0 to 1. */
  score: number;
  validCalls: number;
  totalCalls: number;
  /** Mean micro-dollars per turn; null when any turn could not be priced. */
  meanMicroUsd: number | null;
  /** Why turns failed, verbatim and in turn order: the provider's own message, a failed check, or the thrown reason. Empty when nothing went wrong. */
  errors: string[];
  /** Every model that served a step of these turns, as the ledger recorded it, once each; a model other than this one is a leak. */
  servedBy: string[];
}

export interface BakeOffRow extends BakeOffResult {
  validShare: number;
  passes: boolean;
}

/**
 * **One tier's bake-off table, and its winner** (M68 decisions 13 and 14). A
 * candidate passes on a score within 5% of the tier's current model (`baseline`)
 * and at least 98% valid tool calls; the cheapest passing model wins, the
 * baseline included. A candidate with no price cannot be ranked, so it never
 * wins. When nothing passes the baseline stays: a bake-off does not move a
 * tier it cannot justify moving.
 */
export function bakeOffTable(
  tier: string,
  baseline: BakeOffResult,
  candidates: readonly BakeOffResult[],
): { tier: string; rows: BakeOffRow[]; winner: string } {
  const row = (result: BakeOffResult, isBaseline: boolean): BakeOffRow => {
    // No call is nothing to validate, so it passes only where the baseline made
    // none either (a case that needs no tool): never as a perfect record.
    const validShare = result.totalCalls === 0 ? (baseline.totalCalls === 0 ? 1 : 0) : result.validCalls / result.totalCalls;
    const passes =
      isBaseline ||
      (result.score >= baseline.score * (1 - SCORE_TOLERANCE) && validShare >= MIN_VALID_CALL_SHARE && result.meanMicroUsd !== null);
    return { ...result, validShare, passes };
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
  /** `turnSpend`'s figure; null where a model had no rate. */
  microUsd: number | null;
  /** Why the turn failed, verbatim: see `BakeOffResult.errors`. */
  errors: string[];
  /** The models the ledger records as serving any step of the turn, once each, in first-served order. */
  servedBy: string[];
}

/**
 * One model's turn, from what that model itself served (M68 part 12). A turn
 * can hold other models' steps: OpenRouter's fallback, another tier after an
 * escalation. Their calls and their cost are not this model's, so only the
 * steps whose recorded model is `model` count, and the classifier does not. A
 * step recorded under the model's dated canonical slug (OpenRouter's reply)
 * is the model's own: `ratedModelOf` reads it back. A turn
 * the model served no step of, or with no ledger, is a failed, unpriced turn
 * however its checks went: it cannot win on someone else's output.
 */
export function bakeOffTurnOf(
  ledger: TurnLedger | undefined,
  checks: { passed: number; total: number },
  model: string,
  at: Date,
  /** What the caller knows went wrong, verbatim: the turn's own cause, its failed checks, the reason it threw. */
  errors: readonly string[] = [],
): BakeOffTurn {
  const servedBy = [...new Set(ledger?.stepSpend.map((step) => step.model) ?? [])];
  const own = new Set(ledger?.stepSpend.filter((step) => ratedModelOf(step.model) === model).map((step) => step.index));
  if (ledger === undefined || own.size === 0) {
    // A bare 0/1 says a model failed and nothing of why, which cost a paid run its diagnosis (2026-12-13).
    const why = ledger === undefined ? " (no ledger was written)" : `; served by ${servedBy.join(", ") || "no model"}`;
    return { checksPassed: 0, checks: 1, validCalls: 0, totalCalls: 0, microUsd: null, errors: errors.length > 0 ? [...errors] : [`${model} served no step of the turn${why}`], servedBy };
  }
  const calls = toolCallValidity(ledger.toolCalls.filter((call) => call.stepIndex !== null && own.has(call.stepIndex)));
  const ownCost = turnSpend({ ...ledger, stepSpend: ledger.stepSpend.filter((step) => own.has(step.index)), cost: { ...ledger.cost, classifier: null } }, at);
  return { checksPassed: checks.passed, checks: checks.total, validCalls: calls.valid, totalCalls: calls.total, microUsd: ownCost.microUsd, errors: [...errors], servedBy };
}

/**
 * A candidate's turns as one `BakeOffResult`: the score is the mean share of
 * each turn's checks that passed (a turn with none counts as passed), the
 * calls are pooled, and the cost per turn is the mean of the ledger's own
 * prices, null when any turn had none.
 */
export function bakeOffResult(model: string, turns: readonly BakeOffTurn[]): BakeOffResult {
  const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
  const prices = turns.map((turn) => turn.microUsd);
  return {
    model,
    score: turns.length === 0 ? 0 : sum(turns.map((turn) => (turn.checks === 0 ? 1 : turn.checksPassed / turn.checks))) / turns.length,
    validCalls: sum(turns.map((turn) => turn.validCalls)),
    totalCalls: sum(turns.map((turn) => turn.totalCalls)),
    meanMicroUsd: turns.length === 0 || prices.some((price) => price === null) ? null : Math.round(sum(prices as number[]) / turns.length),
    errors: turns.flatMap((turn) => turn.errors),
    servedBy: [...new Set(turns.flatMap((turn) => turn.servedBy))],
  };
}

/** One tier's table as lines for the run's log, the winner last; a model with errors or servers gets one more line under it. */
export function bakeOffReport(table: ReturnType<typeof bakeOffTable>): string[] {
  const percent = (share: number) => `${(share * 100).toFixed(1)}%`;
  return [
    `bake-off, ${table.tier} tier:`,
    ...table.rows.flatMap((row) => [
      `  ${row.passes ? "PASS" : "FAIL"} ${row.model}  score ${percent(row.score)}  valid calls ${percent(row.validShare)}  ` +
        `${row.meanMicroUsd === null ? "unpriced" : dollars(row.meanMicroUsd)} a turn`,
      // One line a model, only where there is something to say; the report JSON keeps every error verbatim.
      ...(row.servedBy.length > 0 || row.errors.length > 0
        ? [`    served by: ${row.servedBy.join(", ") || "no model"}${row.errors.length > 0 ? `; errors: ${[...new Set(row.errors)].join(" | ")}` : ""}`]
        : []),
    ]),
    `  winner: ${table.winner}`,
  ];
}
