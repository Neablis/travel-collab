// The ask doors' shared constants and settlement helpers: the step and
// token budgets every door reserves against, the off-topic reply, and the
// Sentry-isolated analytics sink. Split out of `handleAskRequest.ts`
// (2026-12-27 review) so the trip, chat and beyond-trip turns read one
// copy of each number.
import {
  stepQuotaUnits,
} from "@/server/entitlements/quota";
import * as Sentry from "@sentry/nextjs";
import {
  logAskAnalytics,
  type AskAnalyticsSink,
} from "@/server/assistant/askAnalytics";
import { type TurnLedger } from "@/server/assistant/ledger";
import {
  DEFAULT_STEP_BUDGET,
} from "@/server/assistant/taskClass";

// The production `ai.ask` sink, wrapped the way `ai.grant` is in
// `admissionPorts.ts` and for its reason: Sentry's `Console` integration
// copies every `console.info` into a breadcrumb on the current isolation
// scope, and this record carries the question text and the actor's id, so
// unwrapped it rides the next event or transaction of the same request to
// Sentry. It used to escape only because the line was written after the
// request's transaction was captured — timing, not a rule. The wrap lives
// here, in the adapter layer, so the assistant kernel that defines
// `logAskAnalytics` stays free of the Sentry vendor import. The metrics
// beside it stay outside: they are Sentry's own, with id-free attributes.
/** The production `ai.ask` sink, Sentry-isolated (see the block above). */
export const logAskAnalyticsIsolated: AskAnalyticsSink = (record) => {
  Sentry.withIsolationScope(() => {
    logAskAnalytics(record);
  });
};

// The admission pipeline's public names, re-exported so that the one door has
// one module to import: `route.ts`, the client-facing refusal codes and the two
// computed minimum roles were all reached through this file before P3 split the
// decision out of it.
export {
  APPLY_MINIMUM_ROLE,
  ASK_MINIMUM_ROLE,
  DEMO_TRIP_UNSUPPORTED_CODE,
  PAGE_NOT_ON_TRIP_CODE,
} from "@/server/assistant/admission";

// `SIMULATED_HEADER` is a `@tc/contracts` name since P6 (KI-22). It was
// declared here and re-declared as a literal in `apiClient.ts`, which could not
// import this module (the UI may not import `@/server/*`) — the duplication
// KI-22 filed against `simulated`. Why the verdict is a header rather than a
// member of the stream envelope, and why it is a constant rather than a schema,
// moved with it to `packages/contracts/src/assistant.ts`.

// Round-trips one turn may take, and the only step budget left in the app.
//
// Eight is generous for every shape it now covers. A read-only turn is "read
// what you need, then speak", 2-3 steps; a proposing turn adds one; page
// authoring is read, compose, say what you drafted, which is three — the
// command endpoint gave that same work a budget of 3 and a model that wandered
// was the only thing it was guarding against. A turn that has taken eight
// round-trips is not converging.
//
// It carries the step-budget-as-blast-radius reasoning from the endpoint ADR-033
// deleted, which sized a 32-step budget against a worst-case itinerary and gave
// operators an `AI_MAX_STEPS` override for it. Neither the number nor the
// override survived — nothing here can run 32 steps — but the argument did: the
// budget is what bounds what ONE request can spend on the operator's key, which
// is why `settleAiSteps` meters against it rather than against request count
// (KI-67).
//
// **Also the RESERVATION size, since the final review of KI-94's fix
// (2026-09-15).** `reserveAiSteps` (quota.ts) defaults to
// `AI_MAX_STEPS_PER_REQUEST` — a defensive bound on a caller it knows nothing
// about, deliberately above any real budget — so admission used to reserve 32
// against a turn that can never spend more than 8. Passed through as
// `stepBudget` below so in-flight exposure is the real number, not 4x it.
// Exported so a test asserting on the reservation size has one number to
// import rather than a second copy of `8`.
//
// **A plan turn may take up to `PLAN_STEP_BUDGET` (M68 decision 6)**, sized to
// its missing days by `planStepBudget`, and reserves the steps above 8 on top
// once it is known to be one: see `planTopUp` below.
export const MAX_ASK_STEPS = DEFAULT_STEP_BUDGET;

/** The most one agent step may generate, thinking included (see the agent's `maxOutputTokens`). */
export const MAX_STEP_OUTPUT_TOKENS = 8_192;

/**
 * What a turn refused as off-topic says, in place of an answer (2026-10-10).
 * It points back at what the assistant IS for, because the person asked in
 * good faith more often than not.
 */
export const OFF_TOPIC_REPLY =
  "I can only help with planning this trip — try asking about your days, stops or bookings.";

/**
 * The round-trips a turn can spend OUTSIDE the agent loop: the intent
 * classifier, which runs once inside `evaluateAiGrant` before the loop starts.
 * Named rather than a literal `1` so the reservation arithmetic says why it is
 * not simply `MAX_ASK_STEPS`.
 */
export const CLASSIFIER_ROUND_TRIPS = 1;

/**
 * **The turn's input-token ceiling** (2026-10-10): once the agent's steps have
 * spent more than this many input tokens between them, the next step is the
 * wrap-up — no tools, `toolChoice: "none"` — and the run ends after it.
 *
 * Steps and seconds were the only bounds before it, and neither bounds tokens:
 * every step re-sends the whole history, so a turn that read a long trip pays
 * for that read again on every step after it, and eight steps of a 40k-token
 * history is 320k tokens a turn nobody asked to be that big. 150k is far above
 * what a healthy turn spends (a five-step planning turn measured 41,794 —
 * see the caching comment in `ask/agent.ts`), so it ends only the runaway
 * ones; the per-turn read cap (`MAX_DAYS_READ_PER_TURN`) is what keeps most
 * of them from getting here.
 *
 * Measured from the steps the agent has TAKEN, as each reported its usage, so
 * the wrap-up step itself is over the line by however much it re-sends —
 * once, by design: ending a turn mid-air with no answer would spend the same
 * tokens and give the user nothing for them.
 */
export const ASK_INPUT_TOKEN_CEILING = 150_000;

/**
 * What a finished turn settles against the step quotas: its round-trips
 * weighed in dollars at their models' rates (M68 part 11). The classifier's
 * round-trip is in it exactly when the ledger has a `cost.classifier`.
 */
export function quotaUnitsOf(ledger: TurnLedger): number {
  return stepQuotaUnits({ stepSpend: ledger.stepSpend, classifier: ledger.cost.classifier, steps: ledger.cost.steps });
}

/** The input tokens `steps` reported between them; a step that reported none counts as none. */
export function inputTokensSpent(steps: readonly { usage?: { inputTokens?: number | undefined } }[]): number {
  return steps.reduce((sum, step) => sum + (step.usage?.inputTokens ?? 0), 0);
}

// The constants, the schemas and the caps that used to sit here are now in
// `assistant/admission.ts` beside the stage that enforces each of them — `AskRequest` and
// the byte cap with `capRawBody`/`parseRequest`, the two refusal codes with the
// stages that emit them, and `ASK_MINIMUM_ROLE`/`APPLY_MINIMUM_ROLE` with the
// grant computation they are asked of. They are re-exported above.
