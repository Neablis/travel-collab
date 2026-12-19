// The pre-turn intent classification: is this turn a QUESTION about the trip,
// or a request to CHANGE it?
//
// **Why this exists — the measurement, so nobody has to re-derive it.**
// Taken live on 2026-08-29 against the real /ask endpoint:
//
//   * The system instruction is ~570 tokens.
//   * Step 1's input, measured, is ~4,900 tokens.
//   * So the TOOL SCHEMAS are ~4,200 of the fixed per-step cost — roughly 85%
//     of it — and 12 of the 15 offered tools are write tools, ~3,400 tokens of
//     that.
//   * That cost is re-sent on EVERY step of EVERY turn, including the turns
//     that never write. Two turns the same evening ("How is the trip looking?",
//     "Which day has the most free time?") called zero write tools while
//     `uncalledTools` listed all twelve.
//   * On a real 3-step turn from that session: 4,827 + 5,539 + 8,039 = 18,405
//     input tokens today, against ~150 + 1,427 + 2,139 + 4,639 ≈ 8,355 with
//     classification — the extra ~150 being this call. About 55% of input
//     tokens on the common case.
//
// **Four rules, and the first one is load-bearing.**
//
//   1. **Bias to write on ANY uncertainty.** The two errors are not
//      symmetric. A question wrongly given write tools costs ~3,400 tokens. A
//      change request wrongly DENIED them cannot act at all — the user asks
//      for something to be added and gets prose about why nothing happened,
//      which is a broken interaction, not an expensive one. So anything
//      ambiguous, unparseable or errored gets the full set.
//
//      **The same bias, on the tier axis, since P5.** The verdict widened from
//      `question | write` to a task class (`question | edit | plan`, spec §5),
//      and every uncertainty resolves to `plan` — the strongest tier as well as
//      the full tool set. A misrouted `plan` answered on a cheap model is a
//      quality regression rather than a dead end, and the cheap direction is
//      the one that hurts, so the two biases point the same way and are one
//      value (`FAIL_OPEN_TASK_CLASS`). The EFFECT axis the tool filter reads is
//      derived from the class (`intentOf`), so gating behaviour is unchanged:
//      `edit` and `plan` both propose, exactly as `write` did.
//   2. **It never widens access.** This selects WITHIN what the guard already
//      allows: it is one of four caps `grantFor` takes the minimum of, and
//      `minimumRoleFor` still has the final word (assistant/grants.ts);
//      `handleAskRequest` does not even call this for a viewer, because there
//      is no write half to withhold and paying for the call would be pure
//      waste.
//   3. **It fails open, toward the full tool set.** Throw, timeout, abort, a
//      structured field the model never filled — all of them proceed with
//      read + write. A cost optimisation must never be able to break a turn,
//      so this function is total: it does not throw, and every caller can
//      treat it as such.
//   4. **It goes through a model `selectAiModel()` handed the caller** —
//      `ModelSelection.classifierModel`, which may be a DIFFERENT model id
//      from the one that answers (`AI_CLASSIFIER_MODEL`) but is still built at
//      the one kill-switch chokepoint, with no second gateway client (ADR-019's
//      2026-08-25 amendment, enforced by the lint wall in
//      apps/web/eslint.config.mjs).
//
// The extra round-trip is accepted (Mitchell raised it himself: "it would mean
// every call adds one extra step"). It is kept cheap the only way that works —
// no tools at all, and a minimal instruction.
//
// **The verdict is a SCHEMA, not a parsed string, and that is the correctness
// fix (KI-88).** It used to be free text capped at 8 output tokens, which made
// this function's correctness depend on the configured model's output *style*.
// Observed live on 2026-08-29 with `ai-live` on and `AI_MODEL` pointed at
// `deepseek/deepseek-v4-flash-0731`: "What day risks being too draining or
// complicated?" — an unambiguous question — came back `intent: "write"`,
// `verdict: ""`, `failedOpen: true`, because the model spent the whole 8-token
// budget on reasoning and emitted no text at all. Step 1 then cost 4,906
// tokens: the full 15-tool payload, the entire saving gone, and no error
// anywhere. A reasoning model still populates structured output *after* it
// reasons, which is the whole point of asking for a typed field instead of a
// word.
import { z } from "zod";
import { generateText, Output, type LanguageModel } from "ai";
import { modelIdOf } from "@/server/assistant/admission";
import { sanitizeForLog, usageOf, type AskIntentRecord, type AskUsage } from "@/server/assistant/askAnalytics";
import type { TaskClass } from "@/server/assistant/taskClass";
import { continueDaysOf } from "@/lib/planDays";

export type AskIntent = AskIntentRecord["intent"];

/**
 * **What the classifier is actually asked for, since P5** (spec §5).
 *
 * These are the BOARD's classes. `compose` is absent because it is not a board
 * intent; the page surface has its own variant (`ClassifierSurface`,
 * `PAGE_INTENT_INSTRUCTION`), which chooses between `compose` and `question`.
 *
 * `intent` is derived from this (`intentOf` below) rather than asked for
 * separately — one verdict, two axes. The effect axis is what gates tools; the
 * task class is what picks a tier.
 */
export type AskTaskClass = Exclude<TaskClass, "compose">;

/**
 * Which set of intents the classifier chooses between (ADR-058). The board —
 * the trip and day surfaces — chooses between `question`, `edit` and `plan`, as
 * it always has. A notebook page chooses between `compose` and `question`: it
 * used to be `compose` by construction and never classified, which is how
 * *"how much are we spending on food?"* asked beside a notebook got a turn
 * holding insert tools and no way to read a day.
 */
export type ClassifierSurface = "board" | "page" | "account" | "playbook";

/**
 * **How sure the classifier is — the widened band** (M9 design §1a).
 *
 * Until this existed, *"confidently a question"* and *"unsure, defaulting to
 * plan"* arrived as the same value, so the classifier's guess rate was
 * structurally unobservable. Splitting them makes the fail-open rate measurable
 * for the first time, which is what the eval harness needs and what nobody
 * could have produced by reading the old records.
 *
 * It also does work. Uncertainty resolves upward on BOTH axes and always has —
 * that is rule 1 — but the old spelling could only express it by lying about
 * the class: an unsure question had to become `plan` to get the write tools,
 * which threw away what the classifier actually thought. Now `question` +
 * `unsure` keeps the class, keeps the write tools (`intentOf`) and takes the
 * `mid` tier (`tierFor`), and the record says which of the two it was.
 *
 * **It is an enum, never a float**, and KI-88 is the precedent. The verdict used
 * to be free text capped at 8 output tokens; a reasoning model spent the whole
 * budget reasoning, emitted nothing, and the classifier failed open on every
 * turn with no error anywhere. The fix was to demand a typed field instead of a
 * word. A self-reported probability is that mistake's cousin — and a threshold
 * over it is a knob nobody can defend a value for.
 */
export type AskCertainty = "sure" | "unsure";

/**
 * What an absent, unparseable or errored `certainty` means.
 *
 * `"unsure"`, which preserves rule 3's fail-open direction: a classifier that
 * could not tell us how sure it was is, by that very fact, not sure.
 */
export const FAIL_OPEN_CERTAINTY: AskCertainty = "unsure";

// The line that tells `simulatedModel` this is a classification call and not a
// turn — the same trick, and the same reasoning, as `ASK_SCOPE_PREFIX` in
// context.ts: the instruction is the only channel that reaches both a real
// model and the simulated one, so writer and reader live in one module and
// cannot drift apart. Without it the flag-off path (which is every deployed
// environment) would answer a classification call with `read_trip`, fail open
// on every turn, and quietly buy nothing.
const ASK_INTENT_MARKER = "Set intent to question, edit, plan or off_topic.";

/**
 * **The off-topic line, the same on both surfaces** (decided 2026-10-10).
 *
 * In scope is this trip AND travel help for it — packing, visas, customs,
 * getting around — because that is what people ask a trip app, and refusing
 * it would be the worse mistake. What is out is a message with no bearing on
 * travel at all: *"what's better, a Phillips or a flat head?"* was answered in
 * full in production, on the mid tier with every write tool, because the
 * classifier had no other place to put it.
 *
 * Only a `sure` verdict refuses (`classifyAskIntent`); an `unsure` one runs as
 * a question and meets the instruction's own off-topic rule instead.
 */
const OFF_TOPIC_LINE =
  'Use "off_topic" if it has nothing to do with this trip or with travel (packing, visas, customs and getting around are travel).';

/**
 * The whole instruction. Deliberately short — it is re-sent on every turn, and
 * its entire job is a binary verdict.
 *
 * The tie-break is spelled out to the model rather than left to the schema,
 * because `intent` is a required enum: a model that has no rule for "unsure"
 * picks one anyway, and we would rather it picked the safe one than the
 * likelier one.
 */
export const ASK_INTENT_INSTRUCTION = [
  "You classify the LAST message sent to a trip-planning assistant. You do not answer it.",
  "Earlier messages are context only. A short reply like \"yes\" means whatever was just offered, so classify what it agrees to.",
  'Use "question" if it only asks about the trip as it already is.',
  'Use "edit" if it asks to add, move, remove or replace something, or agrees to listed changes.',
  'Use "plan" if it asks for a whole itinerary or several days, or agrees to have one drafted.',
  OFF_TOPIC_LINE,
  // **Replaces the old tie-break line, never sits beside it** (design §1a).
  // That line was `If you are unsure, use "plan".` — the same bias, expressed
  // as a forced choice. Keeping both would count the bias twice: the model
  // would round up to `plan` AND report `unsure`, and the turn would take the
  // strong tier for a question it merely hesitated over.
  'Still pick the closest one when it is ambiguous, and set certainty to "unsure" — otherwise "sure".',
  ASK_INTENT_MARKER,
].join("\n");

/** True for the classification instruction above. Read by `simulatedModel`. */
export function isAskIntentCall(instructions: string): boolean {
  return (
    instructions.includes(ASK_INTENT_MARKER) ||
    instructions.includes(PAGE_INTENT_MARKER) ||
    instructions.includes(ACCOUNT_INTENT_MARKER)
  );
}

// The page classifier's marker — the same trick as `ASK_INTENT_MARKER`, so the
// simulated model can tell which of the two questions it is being asked.
const PAGE_INTENT_MARKER = "Set intent to compose, question or off_topic.";


/**
 * The page surface's classification instruction (ADR-058). Short for the same
 * reason the board's is, and biased the same way: when in doubt, the intent
 * the surface is for — and the turn can still `switch_intent` if it was wrong.
 */
export const PAGE_INTENT_INSTRUCTION = [
  "You classify the LAST message sent to the assistant on one page of a trip's Notebook. You do not answer it.",
  "Earlier messages are context only. A short reply like \"yes\" means whatever was just offered, so classify what it agrees to.",
  'Use "compose" if it asks to build, add to, write or change something on the page — a notebook about a topic, a section, a widget, some text.',
  'Use "question" if it asks something about the trip and wants the answer in the chat, not on the page.',
  OFF_TOPIC_LINE,
  'Still pick the closest one when it is ambiguous, and set certainty to "unsure" — otherwise "sure".',
  PAGE_INTENT_MARKER,
].join("\n");

// The account classifier's marker, for the reason the other two have one.
const ACCOUNT_INTENT_MARKER = "Set intent to question or off_topic.";

/**
 * The account surface's classification instruction (M45). Its only choice is
 * the off-topic gate: a turn across every trip asks and never changes, so
 * there is no class to pick between. `certainty` still does the work it does
 * on the other surfaces: an unsure `off_topic` is answered rather than
 * refused, and an unsure question (a bare "yes", or a failed-open call) runs
 * on the `mid` tier, as doubt does everywhere (`tierFor`).
 */
export const ACCOUNT_INTENT_INSTRUCTION = [
  "You classify the LAST message sent to an assistant that answers questions about all of a person's trips. You do not answer it.",
  "Earlier messages are context only.",
  'Use "question" if it asks about their trips, where they have been, what they spent, or where to travel next.',
  OFF_TOPIC_LINE,
  'Still pick the closest one when it is ambiguous, and set certainty to "unsure" — otherwise "sure".',
  ACCOUNT_INTENT_MARKER,
].join("\n");

/**
 * The playbook pages' classification instruction (M45 D9): the account's
 * gate, told what these pages are, so a question about a day of Kyoto temples
 * or a request to take it into a trip is not read as off the subject. Its
 * marker and verdict are the account's, since its choices are.
 */
export const PLAYBOOK_INTENT_INSTRUCTION = [
  "You classify the LAST message sent to an assistant on a page of a library of travel playbooks: days, and runs of days, that travelers planned and published. You do not answer it.",
  'Earlier messages are context only. A short reply like "yes" means whatever was just offered, so classify what it agrees to.',
  'Use "question" if it asks about the playbooks on the page, about travelling where they go, or asks to add one to a trip or start a trip with it.',
  OFF_TOPIC_LINE,
  'Still pick the closest one when it is ambiguous, and set certainty to "unsure" — otherwise "sure".',
  ACCOUNT_INTENT_MARKER,
].join("\n");

/** True for the PAGE classification instruction specifically. Read by `simulatedModel`. */
export function isPageIntentCall(instructions: string): boolean {
  return instructions.includes(PAGE_INTENT_MARKER);
}

/**
 * The verdict, as a typed field the model fills rather than a word we parse.
 *
 * `Output.choice` asks the provider for JSON matching `{ result: enum }` and
 * validates the answer against that enum before `generateText` returns, so an
 * off-enum or unparseable answer arrives here as a THROW — which is already
 * the fail-open branch. Nothing downstream normalises casing or strips
 * punctuation any more, because nothing downstream sees prose.
 *
 * Exported so `simulatedModel` can emit a verdict in the same shape rather
 * than hard-coding the SDK's wire format at a second site — the same
 * writer-and-reader-in-one-module rule `ASK_INTENT_MARKER` follows.
 */
const INTENT_CHOICES: AskTaskClass[] = ["question", "edit", "plan"];

/**
 * **What the classifier may answer that is not a task class**: a message with
 * no bearing on the trip or on travel. Kept out of `TaskClass` on purpose — a
 * refused turn runs on no tier and is offered no tool, so it has no row in
 * `TIER_FOR` or in any tool's `taskClasses` to need. It lives on the record as
 * `offTopic` and on the ledger's `task_class` as `"off_topic"`.
 */
export const OFF_TOPIC = "off_topic";

/**
 * **Two fields, not one, since M9's `certainty`** — which is why this is
 * `Output.object` rather than the `Output.choice` it was.
 *
 * The KI-88 property is unchanged and is the reason the shape moved rather than
 * a second call being added: the SDK validates the whole object against this
 * schema before `generateText` returns, so a missing or off-enum `certainty`
 * arrives here as a THROW, which is already the fail-open branch. Nothing
 * downstream normalises anything, because nothing downstream sees prose.
 */
const IntentVerdict = z.object({
  intent: z.enum([OFF_TOPIC, ...INTENT_CHOICES] as [string, ...string[]]),
  certainty: z.enum(["sure", "unsure"]),
});

const PAGE_INTENT_CHOICES: TaskClass[] = ["compose", "question"];

const PageIntentVerdict = z.object({
  intent: z.enum([OFF_TOPIC, ...PAGE_INTENT_CHOICES] as [string, ...string[]]),
  certainty: z.enum(["sure", "unsure"]),
});

const PAGE_INTENT_OUTPUT = Output.object({
  schema: PageIntentVerdict,
  name: "verdict",
  description:
    "Whether the last message asks to build or change something on the notebook page (compose), asks a question about the trip to be answered in the chat (question), or has nothing to do with the trip or travel (off_topic) — and whether that reading is clear (sure) or could reasonably be another (unsure).",
});

const ACCOUNT_INTENT_OUTPUT = Output.object({
  schema: z.object({ intent: z.enum([OFF_TOPIC, "question"]), certainty: z.enum(["sure", "unsure"]) }),
  name: "verdict",
  description:
    "Whether the last message asks about the person's trips or travel (question) or has nothing to do with travel (off_topic) — and whether that reading is clear (sure) or could reasonably be another (unsure).",
});

const INTENT_OUTPUT = Output.object({
  schema: IntentVerdict,
  name: "verdict",
  description:
    "Whether the last message asks about the trip (question), asks for a bounded change to it (edit), asks for a whole itinerary to be generated (plan), or has nothing to do with the trip or travel (off_topic) — and whether that reading is clear (sure) or could reasonably be another (unsure).",
});

/**
 * One classification verdict, in the wire shape `INTENT_OUTPUT` parses.
 *
 * Exported so `simulatedModel` emits a verdict in the same shape rather than
 * hard-coding the SDK's wire format at a second site — writer and reader in one
 * module, the same rule `ASK_INTENT_MARKER` follows. The shape changed here
 * when `certainty` arrived and the simulated model needed no edit to keep
 * PARSING, which is the whole value of the rule.
 */
export function askIntentVerdictText(taskClass: TaskClass | typeof OFF_TOPIC, certainty: AskCertainty = "sure"): string {
  return JSON.stringify({ intent: taskClass, certainty });
}

/**
 * The effect axis, derived from the task class rather than asked for.
 *
 * `edit` and `plan` are indistinguishable here and that is the point: both
 * propose, so both get the write half of the tool set, and the gating behaviour
 * is byte-for-byte what a `question | write` classifier produced. What the wider
 * verdict buys is upstream of the gate — which tier answers — and nothing
 * downstream of this function can tell the two classifiers apart.
 */
export function intentOf(taskClass: TaskClass, certainty: AskCertainty = "sure"): AskIntent {
  // **An unsure question does not withhold** (design §1a). Rule 1's bias, said
  // on the axis it is actually about: a change request wrongly denied write
  // tools cannot act at all, and "probably a question" is not a good enough
  // reason to risk that. The class stays `question` — that is what the
  // classifier said, and throwing it away is what the old forced `plan` did.
  if (certainty === "unsure") return "write";
  return taskClass === "question" ? "question" : "write";
}

/**
 * What every uncertainty resolves to.
 *
 * Rule 1's bias, now on two axes at once and still one value. On the effect
 * axis it is `write`, because a change request wrongly denied write tools
 * cannot act at all. On the tier axis it is `strong`, because a `plan`
 * answered on a cheap model is a quality regression — and both are the SAME
 * verdict, which is why the widening did not need a second fail-open branch.
 */
const FAIL_OPEN_TASK_CLASS: AskTaskClass = "plan";

/** What a bare agreement on the board resolves to — see `classifyAskIntent`. */
const AFFIRMATION_TASK_CLASS: AskTaskClass = "edit";

// The output budget, and it is NOT a one-word ceiling any more.
//
// The old value was 8 — one word plus slack — and that is precisely what
// KI-88 turned out to be: a reasoning model spends its output budget on
// reasoning tokens before it emits anything, so it hit the ceiling having said
// nothing and the classifier failed open on every turn. A budget that only
// fits the answer cannot survive a model that thinks first, and which model is
// configured is one environment variable away from changing.
//
// So this is a COST ceiling rather than a style ceiling: generous enough for a
// short reasoning preamble plus the ~10 tokens of `{"result":"question"}`, and
// still a bound so a runaway model cannot bill without limit. The real bound
// on both spend and latency is `CLASSIFY_TIMEOUT_MS` below; output tokens at
// this scale are a rounding error against the ~3,400 input tokens a narrowed
// step saves. Hitting the ceiling mid-answer is still safe — the step ends on
// `length`, the structured field is never populated, and rule 1 applies.
const MAX_VERDICT_TOKENS = 512;

// A ceiling on how long a cost optimisation may delay an answer. Beyond this
// the classification is worth less than the latency it is adding, so the turn
// proceeds with the full tool set — the same fail-open branch a throw takes.
const CLASSIFY_TIMEOUT_MS = 4_000;

/**
 * One earlier message, as the classifier is shown it.
 */
export interface AskIntentContextMessage {
  role: "user" | "assistant";
  text: string;
}

// How much of one earlier message the classifier is shown.
//
// The context exists to resolve an affirmation, and what resolves one is the
// SUBJECT of what was just offered — which is in the opening sentence of the
// assistant's answer ("I've drafted 2 changes for day 3…") and of the user's
// own request. So: the head of each message, two messages, 300 characters
// each. At the ~3 chars/token this payload measures at, that is ~200 tokens
// worst case on top of the ~150-token call — about 10% of the ~3,378 tokens a
// narrowed step saves, and only on follow-up turns. Whole turns would have
// eaten the saving outright: the assistant's answers run to paragraphs.
const MAX_CONTEXT_CHARS_PER_MESSAGE = 300;

// Short, bare agreement — the belt to the classifier's braces.
//
// The 2026-08-29 live thread is the case: a long request that read the trip
// and proposed nothing, then "Yes go ahead", which did all ten writes. Three
// bare words are not classifiable in isolation, and a model answering
// "question" to them is being reasonable, not broken — so fail-open does not
// cover it, because nothing failed. A rule does.
//
// Deliberately a word SET and a length ceiling rather than a parser: every
// word must be an agreement word and there may be at most six of them, so
// "Yes go ahead" matches and "yes, but move the temple to day 4 first" does
// not (it is longer, and `move`/`temple` are not in the set — it would reach
// the model, which is the right place for it).
//
// The cost of being wrong here is tokens and nothing else, which is why the
// set is allowed to be loose. Extend it by adding words.
const AGREEMENT_WORDS = new Set([
  "yes",
  "yeah",
  "yep",
  "yup",
  "ya",
  "ok",
  "okay",
  "k",
  "sure",
  "please",
  "do",
  "it",
  "that",
  "them",
  "all",
  "go",
  "ahead",
  "for",
  "sounds",
  "looks",
  "good",
  "great",
  "perfect",
  "nice",
  "lovely",
  "thanks",
  "thank",
  "you",
  "confirm",
  "confirmed",
  "approve",
  "approved",
  "apply",
  "proceed",
  "continue",
  "and",
  "then",
  "lets",
  "let",
  "us",
  // "Go ahead with those" (2026-10-10) reached the model, which read it as
  // agreeing to a plan and sent it to the strong tier.
  "with",
  "those",
  "these",
  "this",
]);

const MAX_AGREEMENT_WORDS = 6;

/** True for a short, bare agreement — see `AGREEMENT_WORDS`. */
export function isBareAgreement(message: string): boolean {
  const words = message
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  return words.length > 0 && words.length <= MAX_AGREEMENT_WORDS && words.every((word) => AGREEMENT_WORDS.has(word));
}

/**
 * What the classifier is shown, as one user message.
 *
 * Inlined into a single message rather than sent as a real multi-message
 * prompt, for two reasons: the SDK call shape stays identical (one system,
 * one user), and `simulatedModel` — which reads the latest user message —
 * sees the context too, so the flag-off path classifies a follow-up with the
 * same information a live model gets.
 */
function askIntentPrompt(question: string, context: readonly AskIntentContextMessage[]): string {
  if (context.length === 0) return question;
  return [
    "Earlier in the conversation:",
    ...context.map((message) => `${message.role}: ${truncate(message.text, MAX_CONTEXT_CHARS_PER_MESSAGE)}`),
    "",
    "The message to classify:",
    question,
  ].join("\n");
}

function truncate(text: string, max: number): string {
  const flat = text.trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * Each surface's classifier, as data: what it is told, what it may answer, and
 * what every uncertainty resolves to. The board's fails open to `plan` (rule 1,
 * above). The page's fails open to `compose` — the intent the surface is FOR —
 * rather than to the widest set: a page turn can pivot (`switch_intent`), so a
 * wrong guess costs a step, never a dead end.
 */
const VARIANTS = {
  board: { instruction: ASK_INTENT_INSTRUCTION, output: INTENT_OUTPUT, failOpen: FAIL_OPEN_TASK_CLASS as TaskClass },
  page: { instruction: PAGE_INTENT_INSTRUCTION, output: PAGE_INTENT_OUTPUT, failOpen: "compose" as TaskClass },
  // Questions only (M45), so a doubt is a question too.
  account: { instruction: ACCOUNT_INTENT_INSTRUCTION, output: ACCOUNT_INTENT_OUTPUT, failOpen: "question" as TaskClass },
  // The account's gate over the playbook pages (M45 D9), with their own words.
  playbook: { instruction: PLAYBOOK_INTENT_INSTRUCTION, output: ACCOUNT_INTENT_OUTPUT, failOpen: "question" as TaskClass },
} as const;

/**
 * Classify one turn. Never throws; never widens what the caller may offer.
 *
 * @param model  The classifier model `selectAiModel()` chose for this turn
 *   (`ModelSelection.classifierModel`) — possibly a different, cheaper model
 *   id than the one answering, never a second gateway client.
 * @param question  The user's latest message, verbatim.
 * @param context  The messages immediately before it, oldest first. An
 *   affirmation ("Yes go ahead") is unclassifiable without them, and that turn
 *   is exactly the one that writes.
 * @param signal  The request's own signal, so a client that hangs up during
 *   classification stops it rather than paying for it. Combined with the
 *   timeout, not replaced by it.
 */
export async function classifyAskIntent(
  model: LanguageModel,
  question: string,
  context: readonly AskIntentContextMessage[] = [],
  signal?: AbortSignal,
  now: () => number = Date.now,
  surface: ClassifierSurface = "board",
): Promise<AskIntentRecord> {
  const startedAt = now();
  const variant = VARIANTS[surface];
  const failOpen = variant.failOpen;

  // The rule runs FIRST, and skips the call entirely — it is both safer than
  // the model (it cannot answer "question" to "Yes go ahead") and cheaper
  // (no round-trip at all on the turn that agrees).
  if (isBareAgreement(question)) {
    return {
      // **An agreement is `edit` on the board, not the fail-open `plan`.**
      // What it agrees to has already been spelled out — by the user, or by
      // the assistant offering it — so the turn executes rather than designs,
      // and `unsure` (below) still lifts it to `mid` and keeps every write
      // tool (`grantTools` never narrows an affirmation). Resolving to `plan`
      // sent every "yes" to the strong tier: on 2026-10-10 a "go ahead" for six
      // small, already-listed writes took 166 s and ~$0.07 there, against
      // 36 s and ~$0.005 on `mid` for the request it agreed to. A page turn
      // keeps its surface's own class.
      taskClass: surface === "board" ? AFFIRMATION_TASK_CLASS : failOpen,
      // **`unsure`, and it is the truest use of the field in this module.**
      // This rule's own comment says so: "Yes go ahead" can be agreeing to a
      // single stop or to a six-day itinerary, and the rule is deliberately not
      // a parser. Before `certainty` existed, that admission could only be
      // expressed by resolving to `plan` and flagging nothing — which is why
      // `grantTools` has to special-case `source: "affirmation"` beside
      // `failedOpen` to avoid narrowing on it. The flag now says it directly.
      certainty: FAIL_OPEN_CERTAINTY,
      intent: intentOf(surface === "board" ? AFFIRMATION_TASK_CLASS : failOpen, FAIL_OPEN_CERTAINTY),
      offTopic: false,
      source: "affirmation",
      model: null,
      verdict: "bare agreement — no model call",
      context: null,
      failedOpen: false,
      latencyMs: now() - startedAt,
      usage: NO_USAGE,
    };
  }

  // **The card's *Continue with days 12–14*** is a plan turn by construction
  // (M68 decision 6), so the rule answers it, like the agreement above, and
  // for the same reason: a model read of those few words is a guess we can
  // skip. Its own `source`, not `affirmation`: that one is a class nobody
  // determined, which admission does not narrow on, while this class is
  // determined by the sentence, so the turn gets the plan tools a plan turn has.
  if (surface === "board" && continueDaysOf(question) !== null) {
    return {
      taskClass: "plan",
      certainty: "sure",
      intent: intentOf("plan", "sure"),
      offTopic: false,
      source: "continuation",
      model: null,
      verdict: "plan continuation — no model call",
      context: null,
      failedOpen: false,
      latencyMs: now() - startedAt,
      usage: NO_USAGE,
    };
  }

  const prompt = askIntentPrompt(question, context);
  // The WHOLE prompt, question included, rather than the context alone. It
  // duplicates `question` on the record by a few hundred characters, and that
  // is the point: this field's job is to show the classifier's exact input,
  // and an input reassembled at read time from two fields is a reconstruction
  // that can be wrong about ordering, truncation and framing — which is
  // exactly what a reader is trying to rule out.
  const loggedContext = prompt === question ? null : sanitizeForLog(prompt, MAX_LOGGED_CONTEXT_CHARS);
  const timeout = AbortSignal.timeout(CLASSIFY_TIMEOUT_MS);
  // Hoisted out of the try so the fail-open branch can still report what the
  // model said and what it cost. A verdict the schema rejected is exactly the
  // case a reader needs the raw text for, and a reasoning model that burned
  // its budget without answering is exactly the case that must not report
  // zero spend (KI-88 read as free precisely because it did).
  let emitted: string | null = null;
  let usage: AskUsage = NO_USAGE;
  try {
    const result = await generateText({
      model,
      system: variant.instruction,
      prompt,
      // No `tools` key at all, which is the entire point: an empty tool set is
      // not the same message as no tool set, and the ~4,200 tokens this is
      // here to avoid are the schemas. Adding context did not change that —
      // the context is prose, and prose is cheap. The output schema is tens of
      // tokens, not thousands.
      output: variant.output,
      maxOutputTokens: MAX_VERDICT_TOKENS,
      // **The least thinking a verdict needs.** A reasoning model left at its
      // provider's default spends the output budget thinking before it answers
      // — KI-88, which failed every turn open to the full tool set and the
      // strong tier. Haiku 5.5 (the classifier from 2026-10-10) thinks by
      // default at medium effort. `low` rather than `none`: a provider that
      // cannot turn thinking off would refuse `none`, and a refused classifier
      // fails open on every turn, which is the expensive direction.
      reasoning: "low",
      abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      // Names this call in Sentry's AI Agents view (ADR-032). It matters more
      // here than anywhere else in the app: this is a SECOND round-trip on
      // every editor turn, possibly on a different model id
      // (`AI_CLASSIFIER_MODEL`), and unnamed it is indistinguishable from the
      // turn it is supposed to be saving money on — which makes the one
      // comparison this whole file exists to enable impossible to draw.
      telemetry: { functionId: "classify_intent" },
    });
    emitted = result.text.trim();
    usage = usageOf(result);
    // Read INSIDE the try, deliberately: `result.output` throws when the step
    // did not finish cleanly enough to populate the field — a budget consumed
    // by reasoning tokens ends on `length` and lands here — so "the model
    // never filled it in" joins the throw, the timeout and the abort in one
    // fail-open branch rather than needing a second one.
    const { intent: verdict, certainty } = result.output as { intent: TaskClass | typeof OFF_TOPIC; certainty: AskCertainty };
    // **Off-topic is a question that will not be answered**, on every axis but
    // one. `question` is the cheapest class and the read-only effect, so an
    // off-topic verdict can never widen what a turn holds; `offTopic` is the
    // one axis that says the turn is refused. Only a SURE verdict refuses: an
    // unsure one is a question like any other, and the instruction's own rule
    // declines it if it really is unrelated — a wrongly refused trip question
    // is the worse mistake.
    const offTopic = verdict === OFF_TOPIC;
    const taskClass: TaskClass = offTopic ? "question" : verdict;
    return {
      taskClass,
      certainty,
      intent: intentOf(taskClass, certainty),
      offTopic: offTopic && certainty === "sure",
      source: "model",
      model: modelIdOf(model),
      // The raw JSON the model returned, not the parsed enum: `intent` already
      // carries the parsed value, and this field's job is to stay diagnosable
      // when the two disagree.
      verdict: sanitizeForLog(emitted, MAX_LOGGED_VERDICT_CHARS),
      context: loggedContext,
      failedOpen: false,
      latencyMs: now() - startedAt,
      usage,
    };
  } catch (err) {
    return {
      taskClass: failOpen,
      certainty: FAIL_OPEN_CERTAINTY,
      intent: intentOf(failOpen, FAIL_OPEN_CERTAINTY),
      offTopic: false,
      source: "model",
      model: modelIdOf(model),
      verdict: failureVerdict(err, emitted),
      context: loggedContext,
      failedOpen: true,
      latencyMs: now() - startedAt,
      usage,
    };
  }
}

const NO_USAGE: AskUsage = { inputTokens: null, outputTokens: null, totalTokens: null };

/**
 * Why the classifier failed open, and — when it can be recovered — what the
 * model actually emitted.
 *
 * The text is worth the trouble because it is the whole diagnosis of a model
 * whose output style broke this. `generateText` validates the structured field
 * before it returns, so on a schema failure there is no result to read it from;
 * the SDK's `NoObjectGeneratedError` carries the offending text instead.
 */
function failureVerdict(err: unknown, emitted: string | null): string {
  const reason = err instanceof Error ? err.message : safeString(err);
  const text = emitted || textOfError(err);
  return sanitizeForLog(
    text ? `classification failed: ${reason} — model emitted: ${text}` : `classification failed: ${reason}`,
    MAX_LOGGED_VERDICT_CHARS,
  );
}

function textOfError(err: unknown): string | null {
  const text = (err as { text?: unknown } | null | undefined)?.text;
  return typeof text === "string" && text.trim().length > 0 ? text.trim() : null;
}

// The whole classifier input, so a reader can see exactly what produced a
// verdict. Bounded by what it already is: two messages of 300 characters plus
// the question, which cannot reach 1000 without the question being long — and
// a long question is not the case this field exists to explain.
const MAX_LOGGED_CONTEXT_CHARS = 1000;

// Long enough to see the whole `{"result":"…"}` object, and enough of a
// failure's message plus the text that caused it to name the problem — which
// is the failure this field is for — while staying a field rather than a
// payload.
const MAX_LOGGED_VERDICT_CHARS = 120;

// `String(err)` can itself throw — a null-prototype rejection has no
// `toString`. The catch above exists so a classification failure cannot break
// a turn; it would be a poor joke if describing the failure did.
function safeString(err: unknown): string {
  try {
    return String(err);
  } catch {
    return "unknown error";
  }
}
