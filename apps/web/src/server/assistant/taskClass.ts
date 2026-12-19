// **What a turn is FOR, and which model slot answers it** (ADR-043 decision 4,
// spec §5 and §5b).
//
// Two vocabularies and one table between them. Keeping them apart is the whole
// point: a task class is a fact about the REQUEST, a tier is a name for a SLOT
// in the deployment's configuration, and the model id filling that slot is an
// input nobody in the kernel is allowed to know.
import type { LanguageModel } from "ai";

/**
 * What this turn is for.
 *
 * Three of the four come from the classifier (askIntent.ts). `compose` does
 * not, and that asymmetry is load-bearing rather than an accident of where the
 * code sits:
 *
 *   * `question` — asks about the trip as it already is.
 *   * `edit`     — a bounded change to a trip that exists.
 *   * `plan`     — "plan me a 6 day trip": multi-day generation.
 *   * `compose`  — a page turn, decided by **the surface**.
 *
 * A page turn used to be `compose` by construction and never classified. Since
 * ADR-058 the page surface is classified too, between the two intents it allows
 * — `compose` and `question` — by the page variant of the classifier, and can
 * `switch_intent` between them mid-turn. `compose` is the page's default.
 */
export type TaskClass = "question" | "edit" | "plan" | "compose";

/** Every task class, for exhaustiveness in tests and in a generator. */
export const TASK_CLASSES: readonly TaskClass[] = ["question", "edit", "plan", "compose"];

/**
 * **A tier is the name of a slot, not a model.**
 *
 * Mitchell, 2026-09-10: *"that cost is not forever, and the model we use might
 * change, so that needs to be a variable input in the system."* So no model id
 * is ever a literal in kernel code — these three names resolve through
 * configuration (`serverConfig.aiModelTiers`), through `selectAiModel()`, which
 * stays ADR-019's single chokepoint and keeps its lint wall and its kill
 * switch. Swapping a model is a configuration change plus a rate entry; no
 * kernel code moves.
 */
export type ModelTier = "cheap" | "mid" | "strong";

export const MODEL_TIERS: readonly ModelTier[] = ["cheap", "mid", "strong"];

/**
 * The whole of §5's routing table, as data.
 *
 * `compose` is `mid` for the same reason `edit` is: a page turn writes a
 * bounded amount into one page. It is a decision about the surface, not about
 * the sentence, which is why it is a row here and not a classifier verdict.
 *
 * `plan` is `mid` too (M68 decision 11): the top tier's model is gone (decision 15),
 * and a plan turn is bounded by its step budget, not by a heavier model.
 */
const TIER_FOR: Readonly<Record<TaskClass, ModelTier>> = {
  question: "cheap",
  edit: "mid",
  plan: "mid",
  compose: "mid",
};

/**
 * The tier a task class proposes.
 *
 * Spec §7e calls this a **proposal**, not a decision: M20's entitlements may
 * cap it (`capTier` below), the same cap-an-upper-bound shape as §2's surface
 * grant and §7c's effect intersection.
 */
export function tierFor(taskClass: TaskClass, certainty: "sure" | "unsure" = "sure"): ModelTier {
  // **An unsure verdict raises the FLOOR to `mid`; it does not jump to
  // `strong`** (M9 design §1a). Uncertainty resolves upward — rule 1, and
  // `strongerTier` below is the arithmetic — but only by as much as the doubt
  // warrants. The old spelling could only express "unsure" by forcing the class
  // to `plan`, which took the strongest model for a question the classifier had
  // merely hesitated over; that is the double-counting the instruction change
  // removed, and this is the other half of it.
  //
  // `strongerTier` rather than a literal, so a verdict already above the floor
  // is never quietly downgraded by it.
  return certainty === "unsure" ? strongerTier(TIER_FOR[taskClass], "mid") : TIER_FOR[taskClass];
}

/**
 * **How many agent steps a turn may take** (M68 decision 6).
 *
 * A plan turn works in passes, a few days at a time, and eight steps cannot
 * read a trip, look places up and write fourteen days. 16 is the number to
 * tune on the eval (decision 10); every other turn keeps the 8 that bounded an
 * edit. Not a function of the class alone: `handleAskRequest` gives the plan
 * budget only to a plan turn that can propose and whose class was determined,
 * and only once the extra steps are reserved.
 */
export const DEFAULT_STEP_BUDGET = 8;
export const PLAN_STEP_BUDGET = 16;

/**
 * What one step of a plan turn re-sends, on average: a 16-step plan turn
 * measured 180k to 190k input tokens (M68 part 11), about 11.5k a step, and
 * the history only grows. That is the average over a full-length turn, so the
 * cap is conservative for a short one. Rounded up so it errs toward fewer steps.
 */
export const PLAN_STEP_INPUT_TOKENS = 12_000;

/**
 * **A plan turn's steps, sized to the days it has left to plan** (M68 part 11):
 * about one step per three days, plus three to read the trip, look places up
 * and answer. A turn that needs fewer steps stops asking for more, which is
 * what keeps it under the input ceiling instead of ending on it.
 *
 * Never below `DEFAULT_STEP_BUDGET`, because a plan turn is not only "fill the
 * empty days": "redo day 2" has no day missing and still reads the trip,
 * searches and writes, which three steps cannot do. Bounded above by
 * `PLAN_STEP_BUDGET`, and by how many steps of `PLAN_STEP_INPUT_TOKENS` fit in
 * `inputCeiling`, which wins over the floor: a ceiling that cannot hold eight
 * steps is the harder limit. The ceiling is a parameter because its home,
 * `handleAskRequest`, imports this file.
 */
export function planStepBudget(missingDays: number, inputCeiling: number): number {
  const needed = Math.max(DEFAULT_STEP_BUDGET, Math.ceil(Math.max(0, missingDays) / 3) + 3);
  return Math.max(1, Math.min(needed, PLAN_STEP_BUDGET, Math.floor(inputCeiling / PLAN_STEP_INPUT_TOKENS)));
}

/**
 * How hard each tier's model is asked to think before it answers — the AI
 * SDK's `reasoning` call setting, which the Gateway forwards to whichever
 * provider serves the step.
 *
 * Left at the provider's default, a reasoning model spent ~8,000 output tokens
 * and 144 s on ONE step whose tool calls were ~300 tokens: six small writes,
 * already spelled out by the user (2026-10-10, `zai/glm-5.3` on the strong
 * tier, ~$0.04 of the turn's ~$0.07). Output is the dearest token, and most of
 * a turn's steps are reading the trip and emitting calls. `strong` keeps
 * `medium` because a whole itinerary is what it is for.
 */
export const REASONING_FOR: Readonly<Record<ModelTier, "low" | "medium">> = {
  cheap: "low",
  mid: "low",
  strong: "medium",
};

const TIER_RANK: Readonly<Record<ModelTier, number>> = { cheap: 0, mid: 1, strong: 2 };

// `strongerTier` is used by `tierFor` above and declared below it. A function
// declaration hoists, so the order is legibility rather than a dependency: the
// routing table and the thing that reads it come first.

/**
 * **Uncertainty resolves UPWARD**, toward the stronger model — the same bias
 * `askIntent` already applies, for the same reason stated one level up: a
 * question wrongly given a strong model costs tokens, and a `plan` wrongly
 * given a cheap one answers badly. Only one of those two is recoverable by
 * asking again.
 *
 * So this is `max`, not `min`. It is here rather than inlined because it is the
 * one arithmetic in this file that would read as harmless spelled the other
 * way round.
 */
export function strongerTier(a: ModelTier, b: ModelTier): ModelTier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

/**
 * A ceiling on the tier a turn may reach.
 *
 * `null` means **no cap** — which is what the default resolver answers, so
 * today every turn gets the tier its class proposes and behaviour is unchanged.
 * M20 is where a plan starts capping it; nothing here invents a tier, a plan or
 * a price (spec §7e, "not decided here").
 *
 * Deliberately a `min` against a ceiling and NOT a rank comparison between
 * plans: the ordering here is over MODEL SLOTS, which really are ordered by
 * capability, and it must never be mistaken for an ordering over plans. M20's
 * rule — *"a plan is a set, not a rank"* — is enforced on the other side of the
 * port, in `ResolvedEntitlements`, which exposes `has()` and no comparison at
 * all (entitlements.ts).
 */
export function capTier(proposed: ModelTier, ceiling: ModelTier | null): ModelTier {
  if (ceiling === null) return proposed;
  return TIER_RANK[proposed] <= TIER_RANK[ceiling] ? proposed : ceiling;
}

/**
 * One model per tier, resolved — what `selectModel` hands the pipeline.
 *
 * **Why the whole map rather than the one model the turn needs.** The tier a
 * turn needs is a function of its task class, and the class is not known until
 * `classifyTask`, which is the LAST stage; `selectModel` is the sixth, and that
 * order is a recorded incident rather than a preference. Handing back every
 * slot resolves the tension without moving a stage: selection still owns the
 * entitlement check, the kill switch and the single gateway chokepoint, and
 * `grantTools` picks a slot out of what selection already decided.
 *
 * The kernel holds `LanguageModel` handles it never constructs and model ids it
 * never spells — the slot names above are the whole of its vocabulary.
 */
export type TierModels = Readonly<Record<ModelTier, LanguageModel>>;
