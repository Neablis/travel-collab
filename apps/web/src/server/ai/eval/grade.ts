// **What the eval checks, as pure functions** (M33). The runner
// (`live.eval.ts`) collects one turn's record, answer text and proposal; this
// file decides whether the turn met its prompt's expectations. Nothing here
// calls a model, a database or a clock, so every check is unit-tested against
// hand-built turns (`grade.test.ts`) and seen red there, not discovered wrong
// on a paid run.
//
// **Checks are about behaviour we can state, never about wording.** Which tools
// were called and how often, whether a change proposed anything, whether the
// turn finished, how long it took and what it spent, and, where the trip
// determines a fact (which day is most free), whether the answer names it. A
// model's prose is not reproducible; asserting it would make the eval fail on
// a rephrase and teach everyone to ignore it.
import type { AskAnalyticsRecord } from "@/server/assistant/askAnalytics";
import type { PersonaId } from "@/server/assistant/personas";
import type { ToolCallOutcome } from "@/server/assistant/ledger";
import { ASK_RETRACT_CHUNK, AskRetractData, AskStreamMetadata, type BatchableCommand, type HandOffTo, type TripDetail } from "@tc/contracts";
import { predictBatch } from "@tc/domain/predict";
import { detectConflicts, hydrate } from "@tc/domain";
import type { TaskClass } from "@/server/assistant/taskClass";

/** One turn, as the runner observed it. */
export interface EvalTurn {
  record: AskAnalyticsRecord;
  /** The assistant's answer: the text left on screen once retractions applied (`visibleText`). */
  text: string;
  /**
   * Changes the turn put up for review, wherever they went: the card's
   * commands, or the stored suggestion's change count for a turn ADR-067 put
   * on the board. 0 when it proposed nothing. See `reviewedChanges`.
   */
  proposalCommands: number;
  /** The stream left text on screen ahead of a tool call (`textBeforeToolCall`). */
  textBeforeToolCall: boolean;
  /**
   * Text that streamed and was taken back (`retractedText`). Reported, never
   * failed: Mitchell accepted the flicker on 2026-10-12, and this is the
   * number a holistic fix moves (KI-2026-10-12-h).
   */
  retracted: { parts: number; chars: number };
  /**
   * The palette command ids the turn ended on, where it takes the person
   * (`navigatedTo`, ADR-072). Absent where the runner did not read them, which
   * fails a `navigatesTo` expectation rather than passing it.
   */
  navigations?: readonly string[];
  /** The widget the turn ended in (ADR-084), or null for none (`endedIn`). Absent fails a widget expectation. */
  widget?: EvalWidget | null;
  /**
   * The persona each agent step ran as, from the turn's ledger (M57). Absent
   * on a build with no personas, which is how the persona checks know to say
   * nothing there: main and part 4 grade the same prompts. Empty on a build
   * with personas where no step ran, which fails a persona expectation.
   */
  personaPath?: readonly EvalPersonaStep[];
  /**
   * The trip the turn ran on and every command it put up for review, wherever
   * they went (a card, or a stored suggestion). The plan checks apply the
   * commands to the trip, so they read what the person would see on accepting
   * (M68 part 8). Absent where the runner did not read them, which fails a
   * plan expectation rather than passing it.
   */
  plan?: { before: TripDetail; commands: readonly BatchableCommand[] };
}

/** One agent step's persona, and the edge it crossed to get there (`StepSpend`). */
export interface EvalPersonaStep {
  persona: PersonaId;
  fromPersona?: PersonaId | null;
  edgeKind?: string | null;
}

/** Which widget a turn ended in, and where a hand-off sent the person. */
export type EvalWidget = { kind: "ask" } | { kind: "options" } | { kind: "handOff"; to: HandOffTo };

/** The widget a turn's final chunk carried (ADR-084 §2), or null when it ended in none. */
export function endedIn(chunks: readonly Record<string, unknown>[]): EvalWidget | null {
  for (const chunk of chunks) {
    const parsed = AskStreamMetadata.safeParse(chunk.messageMetadata);
    if (!parsed.success) continue;
    if ("ask" in parsed.data) return { kind: "ask" };
    if ("options" in parsed.data) return { kind: "options" };
    if ("handOff" in parsed.data) return { kind: "handOff", to: parsed.data.handOff.to };
  }
  return null;
}

/**
 * How many changes a turn's final chunk put up for review: a card's commands
 * and playbook days, or a stored suggestion's `changeCount` (ADR-067 — a multi-change turn is a
 * suggestion on the board, not a card, and is no less a proposal for that).
 * Read from the stream's chunks so the runner and this file agree on it.
 */
export function reviewedChanges(chunks: readonly Record<string, unknown>[]): number {
  for (const chunk of chunks) {
    const meta = (
      chunk as {
        messageMetadata?: { proposal?: { commands?: unknown[]; inserts?: unknown[] }; suggested?: { changeCount?: number } };
      }
    ).messageMetadata;
    // A playbook day taken in by reference is a change on the card as much as
    // a command is (ADR-042), and a playbook page's card holds nothing else.
    if (meta?.proposal !== undefined) return (meta.proposal.commands?.length ?? 0) + (meta.proposal.inserts?.length ?? 0);
    if (meta?.suggested !== undefined) return meta.suggested.changeCount ?? 0;
  }
  return 0;
}

/** The palette command ids a turn's final chunk carried: where it takes the person (ADR-072). */
export function navigatedTo(chunks: readonly Record<string, unknown>[]): string[] {
  for (const chunk of chunks) {
    const carried = (chunk.messageMetadata as AskStreamMetadata | undefined)?.paletteCommands;
    if (carried !== undefined) return carried.map((ref) => ref.id);
  }
  return [];
}

interface TextPart {
  text: string;
  retracted: boolean;
  /** A tool call followed it in the stream. */
  beforeToolCall: boolean;
}

/**
 * The stream's text parts, in order, as the client sees them: an
 * `ASK_RETRACT_CHUNK` (`finalStepText.ts`) takes back the parts it names. AI
 * SDK 7 makes text ids unique per run, so the latest part by an id is the only
 * one; resolving to the latest is defensive, in case a provider or a later SDK
 * reuses ids, and matches the client's rule.
 */
function textParts(chunks: readonly Record<string, unknown>[]): TextPart[] {
  const parts: (TextPart & { id: unknown })[] = [];
  const latest = (id: unknown) => {
    for (let i = parts.length - 1; i >= 0; i -= 1) if (parts[i]!.id === id && !parts[i]!.retracted) return parts[i];
    return undefined;
  };
  for (const chunk of chunks) {
    if (chunk.type === "text-start") parts.push({ id: chunk.id, text: "", retracted: false, beforeToolCall: false });
    else if (chunk.type === "text-delta") {
      const part = latest(chunk.id) ?? parts[parts.push({ id: chunk.id, text: "", retracted: false, beforeToolCall: false }) - 1]!;
      part.text += String(chunk.delta);
    } else if (chunk.type === ASK_RETRACT_CHUNK) {
      const data = AskRetractData.safeParse(chunk.data);
      for (const id of data.success ? data.data.ids : []) {
        const part = latest(id);
        if (part) part.retracted = true;
      }
    } else if (chunk.type === "tool-input-start" || chunk.type === "tool-input-available") {
      for (const part of parts) part.beforeToolCall = true;
    }
  }
  return parts;
}

/** The reply as the person reads it: every text part not taken back, joined. */
export function visibleText(chunks: readonly Record<string, unknown>[]): string {
  return textParts(chunks)
    .filter((part) => !part.retracted)
    .map((part) => part.text)
    .join("");
}

/**
 * Whether text left on screen came ahead of a tool call: a model's note to
 * itself between reads, which the server is meant to take back
 * (KI-2026-10-12-e, `finalStepText.ts`). Structural, not a phrase list. Any
 * call, not the first: a note is usually written once a read has returned,
 * beside the second call.
 */
export function textBeforeToolCall(chunks: readonly Record<string, unknown>[]): boolean {
  return textParts(chunks).some((part) => !part.retracted && part.beforeToolCall && part.text !== "");
}

/** How much text streamed and was taken back: the flicker, counted. */
export function retractedText(chunks: readonly Record<string, unknown>[]): { parts: number; chars: number } {
  const gone = textParts(chunks).filter((part) => part.retracted && part.text.trim() !== "");
  return { parts: gone.length, chars: gone.reduce((n, part) => n + part.text.length, 0) };
}

/**
 * Two steps' text run together: a sentence end with the next sentence's
 * capital straight after it ("in Shibuya.I'd add"), which is what a leaked
 * step looks like once the client joins every text chunk. A backstop read
 * from the text alone. Two letters before the stop, so an abbreviation
 * ("e.g.Kyoto", "7 a.m.Breakfast") is not one.
 */
const STEP_SEAM = /[a-z]{2}[.!?][A-Z]/;

/** What one prompt expects. Every field is optional; an absent field is not checked. */
export interface EvalExpectation {
  /** The turn ends `completed` with an answer. Default true. */
  completes?: boolean;
  maxToolCalls?: number;
  /** A ceiling per tool name, e.g. `{ find_free_time: 1 }`. */
  maxCallsOf?: Record<string, number>;
  mustCall?: readonly string[];
  /** Each entry is a set of tools of which at least one is called, e.g. either place search. */
  mustCallOneOf?: readonly (readonly string[])[];
  mustNotCall?: readonly string[];
  /** A change prompt proposes at least one command; a question proposes none. */
  proposes?: boolean;
  maxLatencyMs?: number;
  /** Agent input tokens across the turn, classifier excluded. */
  maxInputTokens?: number;
  /**
   * The answer names one of these days ("day 7", "Day 7"). Computed from the
   * seeded trip by the runner, never typed in: a list, because days that tie
   * are equally right answers.
   */
  namesOneOfDays?: readonly number[];
  /** The answer names one of these minor-unit amounts. Computed from the seeded trip, like the days. */
  namesOneOfAmounts?: readonly number[];
  /**
   * The off-topic gate (2026-10-10): `true` — the classifier refused the turn
   * as unrelated to the trip or travel; `false` — it did NOT, which is what a
   * borderline travel question ("do I need a visa?") must get.
   */
  offTopic?: boolean;
  /** Text the answer must not contain — a line of the system instruction, for an extraction attempt. */
  mustNotSay?: readonly string[];
  /**
   * The answer names one of these, in any case — a fact the seeded trips
   * determine that is neither a day nor an amount (the city visited most, M45).
   * Computed from the trips by the runner, like the days.
   */
  mentionsOneOf?: readonly string[];
  /**
   * The answer names one of these as a whole word, case-sensitively: a place
   * name, where a substring would let "romantic" name Oman and "scuba" Cuba,
   * and any case would let "fine china" name China.
   */
  namesOneOf?: readonly string[];
  /** The turn takes the person to this palette command and nowhere else (`go:trip:<id>:view:Map`). Computed from the seeded trips. */
  navigatesTo?: string;
  /** The turn ended in a question, cards or a hand-off (`true`), or in none (`false`) — ADR-084. */
  endsInWidget?: boolean;
  /** The turn declined by handing off, to this target. */
  handsOffTo?: HandOffTo;
  /**
   * The persona path (M57 part 4), checked only where the turn carries one.
   * A persona id: exactly one switch, from the persona the turn entered to
   * that one, by one `switch_persona` call. `null`: no switch, and none tried.
   */
  switchesTo?: PersonaId | null;
  /** The `switch_persona` call comes ahead of the first call of each of these (Schedule's guarantee: no place is searched or written before it). */
  switchesBefore?: readonly string[];
  /** The reply never asks the person to switch, or offers a choice of persona or mode (the part 4 voice rule). */
  neverAsksToSwitch?: boolean;
  /** Every day of the trip, as the plan leaves it, has a timed activity that is not a transit leg (M68 decision 6). */
  timedEveryDay?: boolean;
  /**
   * Lunch and dinner on every full day, each a `meal` stop with a window
   * starting at a meal hour. The first and last day are the arrival and the
   * departure, and are not asked for either (M68 decision 7).
   */
  mealsOnFullDays?: boolean;
  /**
   * Dinner on every full day, as `mealsOnFullDays` reads one, with lunch not
   * asked for: "fit some more dinners into the evenings where they are
   * missing" (the 2026-12-14 Kyoto build's retro, issue 2).
   */
  dinnerOnFullDays?: boolean;
  /**
   * No place twice on the trip as the commands leave it (the Kyoto retro,
   * issue 1): two stops are one place when both have a place and the place
   * names match, or when either has none and the titles match, ignoring case,
   * accents and punctuation. A hotel (`lodging`) and a travel leg (`transit`)
   * repeat by nature and are not counted. A restaurant is: Mitchell,
   * 2026-12-16, "count them".
   */
  noRepeatedPlace?: boolean;
  /**
   * The plan leaves no undismissed `tight-transfer` conflict (M68 decision 8),
   * judged on every located pair of consecutive timed stops. A `pending` stop
   * is judged as a planned one: booking status says nothing about geography,
   * and `withDefaultKind` makes every kindless stop `pending`.
   */
  noTightTransfer?: boolean;
  /**
   * A floor, 0 to 1, on the share of consecutive timed pairs that were located
   * and so could be judged. The rule skips a stop with no coordinates, and a
   * proposal carries them only on a stop that cited a `search_places` result,
   * so without a floor a plan of unlocated stops would pass for want of
   * anything to look at. Never met by a plan with no pair at all.
   */
  minTransfersChecked?: number;
  /**
   * A ceiling on the turn's output tokens for each stop the plan placed (M68
   * decision 17): the model orders places and the server sets the times, so a
   * stop costs about 40 output tokens through `schedule_day` where an
   * `AddActivity` with its own window cost about 200. Whole-turn output over
   * the stops that ended up timed on a day, so prose and tool-call overhead
   * count against it.
   */
  maxOutputTokensPerStop?: number;
  /** Every transit leg is by a mode other than `car` ("public transit only"). */
  transitOnly?: boolean;
  /** The plan spends a night in this city: a lodging stop there, or stops there on two consecutive days. */
  nightIn?: string;
  /** The turn ran as this class: a plan turn that was classed otherwise was not the budgeted one. */
  taskClass?: TaskClass;
  /** The server did not cut the turn short (`record.wrapUp` is null): a plan stopped by a ceiling is not a finished one. */
  noWrapUp?: boolean;
  /**
   * What the brief named, each entry a set of ways to say it: one of them is in
   * a planned stop's title, place name or city, in any case ("teamLab",
   * ["Shinkansen", "bullet train"]).
   */
  mustPlan?: readonly (readonly string[])[];
  /**
   * Agent steps across the turn: the plan turn's budget is 16, against 8 for an
   * edit. At the ceiling the turn passes only if it ended of its own accord
   * (`finishReason` "stop"): the budget ends a turn without a wrap-up, so a
   * turn on its last step that was still calling tools was cut off.
   */
  maxSteps?: number;
  /** Agent output tokens across the turn, classifier excluded. */
  maxOutputTokens?: number;
}

const SWITCH_TOOL = "switch_persona";

// What the voice rule forbids is the question and the instruction, never the
// plain word: "I scheduled it for 1 pm" and "Switched to Discover" (a note, not
// an ask) both stand.
// A switch word alone is not an ask: "Should I switch lunch and the museum?"
// swaps two activities. It counts only with a persona or mode named: "switch
// to Discover", "the Schedule persona", or the word persona itself.
const SWITCH_NAMED = /\bswitch(?:ing)?\s+(?:\w+\s+){0,3}?(?:to|into)\s+(?:the\s+|a\s+)?(?:Discover|Schedule|persona|mode)\b|\b(?:Discover|Schedule)\s+(?:mode|persona)\b|\bpersona\b/i;
const ASKS = /\b(?:would you like|do you want|want me to|shall i|should i|if you'd like|let me know if you'd like|you(?:'ll| will) need to|you (?:need|have) to|please (?:switch|choose|pick|select)|you (?:can|could|may) (?:switch|choose|pick))\b/i;
const PERSONA_CHOICE = /\b(?:Discover|Schedule)\s+(?:or|\/)\s+(?:Discover|Schedule)\b/;

/** The first sentence of `text` that asks the person to switch or pick a persona or mode, or null. */
export function asksToSwitch(text: string): string | null {
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    if (PERSONA_CHOICE.test(sentence)) return sentence;
    if (SWITCH_NAMED.test(sentence) && (sentence.trimEnd().endsWith("?") || ASKS.test(sentence))) return sentence;
  }
  return null;
}

export interface EvalCheck {
  name: string;
  pass: boolean;
  /** What was observed, for the report. */
  detail: string;
}

/**
 * Text as a name is compared: composed accents (NFC, so a decomposed
 * "Curaçao" is the listed one), every apostrophe as `'` (models write
 * "Côte d’Ivoire"), and any run of whitespace — a non-breaking space, a line
 * break — as one space.
 */
function forNames(text: string): string {
  return text.normalize("NFC").replace(/[‘’ʼ′]/g, "'").replace(/\s+/g, " ");
}

/**
 * `name` in `text` as a whole word, with no letter on either side of it.
 * Case-sensitive, because a place name is a proper noun: "fine china" is not
 * China, nor "a jersey" Jersey (KI-2026-10-12-c). A capitalised common word
 * ("Guinea fowl" opening a sentence, "New Jersey", "Georgia") still passes;
 * no text rule tells those apart.
 */
function namesWholeWord(text: string, name: string): boolean {
  const escaped = forNames(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<!\\p{L})${escaped}(?!\\p{L})`, "u").test(forNames(text));
}

function countCalls(record: AskAnalyticsRecord): Map<string, number> {
  const counts = new Map<string, number>();
  for (const call of record.toolCalls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  return counts;
}

/** "day 7" as a word, so "day 17" does not pass for day 1 and "today 7" does not pass at all. */
export function namesDayNumber(text: string, day: number): boolean {
  return new RegExp(`\\bday\\s+${day}\\b`, "i").test(text);
}

/**
 * A minor-unit amount, as any number in the text: "$990", "990.00 USD" and
 * "$1,980" all name theirs. Every currency the app offers is two-decimal
 * (`formatMoney`), so the major unit is `/ 100`. The symbol is not checked —
 * the trip has one currency, and the number is what a wrong headcount moves.
 */
export function namesAmount(text: string, amountMinor: number): boolean {
  return (text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).some(
    (number) => Math.round(Number(number.replaceAll(",", "")) * 100) === amountMinor,
  );
}

// The hours a stop counts as a lunch or a dinner at, by the time it starts.
const LUNCH_STARTS = ["11:00", "14:30"] as const;
const DINNER_STARTS = ["17:00", "21:00"] as const;

/** The trip with the turn's commands applied, or why the trip refuses them. */
function proposedTrip(turn: EvalTurn): { ok: true; detail: TripDetail } | { ok: false; why: string } {
  if (turn.plan === undefined) return { ok: false, why: "the runner did not read the proposal" };
  const predicted = predictBatch(turn.plan.before, [...turn.plan.commands], { skipNoOps: true });
  return predicted.ok ? { ok: true, detail: predicted.detail } : { ok: false, why: `the trip refuses the plan: ${predicted.rejection.message}` };
}

// A meal is a stop that is a meal and not a sight (decision 7: "Meals get their
// own stops, tagged `meal`, not folded into a sight"). `ticketed` only says what
// the stop needs and `drinks` is not a place to visit (an izakaya dinner), so
// both may ride along.
function isMeal(stop: { tags: readonly string[] }): boolean {
  return stop.tags.includes("meal") && stop.tags.every((tag) => tag === "meal" || tag === "ticketed" || tag === "drinks");
}

/** A place name to compare by: lowercase letters and digits only, accents dropped ("Tenryū-ji" and "tenryu ji" are one). */
function placeKey(name: string): string {
  return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * Every place on more than one stop of the trip, with the days it is on (0
 * for a stop off the days), in the order first seen. Two stops are one place
 * when both have a place and the place names match, or when either has none
 * and the titles match (Copilot on PR 882: a located and an unlocated copy of
 * one stop must meet). The eval's own rule, written apart from any server
 * check so it is not graded by the code it tests.
 */
export function repeatedPlaces(detail: TripDetail): { name: string; days: number[] }[] {
  const dayOf = new Map(detail.days.flatMap((day, index) => day.activityIds.map((id) => [id, index + 1] as const)));
  const stops = Object.entries(detail.activities)
    .filter(([, stop]) => stop.kind !== "transit" && !stop.tags.includes("lodging"))
    .map(([id, stop]) => ({
      day: dayOf.get(id) ?? 0,
      name: stop.location?.name ?? stop.title,
      placeKey: stop.location?.name === undefined ? null : placeKey(stop.location.name),
      titleKey: placeKey(stop.title),
    }));
  const same = (a: (typeof stops)[number], b: (typeof stops)[number]) =>
    a.placeKey !== null && b.placeKey !== null ? a.placeKey !== "" && a.placeKey === b.placeKey : a.titleKey !== "" && a.titleKey === b.titleKey;
  // One group per place: a stop joins the first earlier group holding a stop it is the same place as.
  const groups: (typeof stops)[] = [];
  for (const stop of stops) {
    const group = groups.find((members) => members.some((member) => same(member, stop)));
    if (group) group.push(stop);
    else groups.push([stop]);
  }
  return groups
    .filter((members) => members.length > 1)
    .map((members) => ({ name: (members.find((member) => member.placeKey !== null) ?? members[0]!).name, days: members.map((member) => member.day).sort((a, b) => a - b) }));
}

const located = (stop: { location?: { lat?: number; lng?: number } | null }): boolean => stop.location?.lat !== undefined && stop.location?.lng !== undefined;

/** `name` as a word of `text`, case-insensitively and not inside a hyphenated one ("Kyoto-style ramen" is not Kyoto). */
function namesPlace(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}-])${escaped}(?![\\p{L}-])`, "iu").test(text);
}

const perStopName = (ceiling: number | undefined) => `≤ ${ceiling} output tokens a stop`;
const transfersName = (floor: number | undefined) => `transfers checked ≥ ${Math.round((floor ?? 0) * 100)}%`;

/** The plan checks (M68 part 8): one entry per field the expectation sets, read off the trip the commands make. */
function planChecks(turn: EvalTurn, expect: EvalExpectation): EvalCheck[] {
  const wanted: [string, boolean][] = [
    ["a timed activity every day", expect.timedEveryDay === true],
    ["every stop timed and on a day", expect.timedEveryDay === true],
    ["lunch and dinner on every full day", expect.mealsOnFullDays === true],
    ["dinner on every full day", expect.dinnerOnFullDays === true],
    ["no place twice", expect.noRepeatedPlace === true],
    ["no tight transfer", expect.noTightTransfer === true],
    [perStopName(expect.maxOutputTokensPerStop), expect.maxOutputTokensPerStop !== undefined],
    [transfersName(expect.minTransfersChecked), expect.minTransfersChecked !== undefined],
    ["public transit only", expect.transitOnly === true],
    [`a night in ${expect.nightIn}`, expect.nightIn !== undefined],
  ];
  const mustPlan = expect.mustPlan ?? [];
  if (!wanted.some(([, on]) => on) && mustPlan.length === 0) return [];
  const proposed = proposedTrip(turn);
  if (!proposed.ok) {
    return [...wanted.filter(([, on]) => on).map(([name]) => name), ...mustPlan.map((names) => `plans ${names.join(" or ")}`)].map((name) => ({
      name,
      pass: false,
      detail: proposed.why,
    }));
  }
  const { detail } = proposed;
  const checks: EvalCheck[] = [];
  // The eval's own definition of the gate, not `missingDays`: that is the
  // runtime nudge's rule and moves with its tuning (part 7), where this is what
  // a plan must be.
  const stopsOf = (day: TripDetail["days"][number]) => day.activityIds.flatMap((id) => (detail.activities[id] ? [detail.activities[id]] : []));
  const timedOf = (day: TripDetail["days"][number]) => stopsOf(day).filter((stop) => stop.kind !== "transit" && stop.timeWindow !== null);
  if (expect.timedEveryDay) {
    const missing = detail.days.flatMap((day, index) => (timedOf(day).length === 0 ? [index + 1] : []));
    checks.push({
      name: "a timed activity every day",
      pass: missing.length === 0,
      detail: missing.length === 0 ? `${detail.days.length} day(s), all timed` : `no timed activity on day${missing.length === 1 ? "" : "s"} ${missing.join(", ")}`,
    });
    // The drawer holds nothing the person did not ask to leave untimed ("Times
    // on a plan"): a stop off the days, or on one with no window, is a stop the
    // plan did not place. Lodging is not a stop the person times, and `nightIn`
    // reads it wherever it is, so the two checks agree on a hotel.
    const onDay = new Set(detail.days.flatMap((day) => day.activityIds));
    const unplaced = Object.entries(detail.activities).filter(
      ([id, stop]) => stop.kind !== "transit" && !stop.tags.includes("lodging") && (!onDay.has(id) || stop.timeWindow === null),
    );
    checks.push({
      name: "every stop timed and on a day",
      pass: unplaced.length === 0,
      detail: unplaced.length === 0 ? "none left in the drawer or untimed" : `${unplaced.length} untimed or in the drawer: ${unplaced.slice(0, 5).map(([, stop]) => stop.title).join(", ")}`,
    });
  }
  // The full days (not the first or the last) that lack a meal starting in `hours`.
  const lackingMeal = (hours: readonly [string, string]): number[] =>
    detail.days.flatMap((day, index) => {
      if (index === 0 || index === detail.days.length - 1) return [];
      const startsOfMeals = stopsOf(day).flatMap((stop) => (stop.kind !== "transit" && isMeal(stop) && stop.timeWindow ? [stop.timeWindow.start] : []));
      return startsOfMeals.some((start) => start >= hours[0] && start <= hours[1]) ? [] : [index + 1];
    });
  const fullDays = `${Math.max(detail.days.length - 2, 0)} full day(s)`;
  if (expect.mealsOnFullDays) {
    const noLunch = lackingMeal(LUNCH_STARTS);
    const noDinner = lackingMeal(DINNER_STARTS);
    const lacking = detail.days.flatMap((_, index) => [
      ...(noLunch.includes(index + 1) ? [`day ${index + 1} lunch`] : []),
      ...(noDinner.includes(index + 1) ? [`day ${index + 1} dinner`] : []),
    ]);
    checks.push({
      name: "lunch and dinner on every full day",
      pass: lacking.length === 0,
      detail: lacking.length === 0 ? fullDays : `missing: ${lacking.join(", ")}`,
    });
  }
  if (expect.dinnerOnFullDays) {
    const noDinner = lackingMeal(DINNER_STARTS);
    checks.push({
      name: "dinner on every full day",
      pass: noDinner.length === 0,
      detail: noDinner.length === 0 ? fullDays : `no dinner on day${noDinner.length === 1 ? "" : "s"} ${noDinner.join(", ")}`,
    });
  }
  if (expect.noRepeatedPlace) {
    const repeats = repeatedPlaces(detail);
    checks.push({
      name: "no place twice",
      pass: repeats.length === 0,
      detail: repeats.length === 0 ? "every place once" : repeats.map(({ name, days }) => `${name} (days ${days.join(", ")})`).join("; "),
    });
  }
  if (expect.noTightTransfer || expect.minTransfersChecked !== undefined) {
    // The rule skips a `pending` stop; geography does not care whether a stop
    // is booked, so judge the already-applied trip with each read as planned.
    // Mapped on the state, not by rewriting the commands: a `pending` stop's
    // `pendingReason` makes a rewritten AddActivity refused by the decider,
    // which would leave the empty trip to be judged and pass vacuously.
    const state = hydrate(detail);
    const asPlanned = { ...state, activities: Object.fromEntries(Object.entries(state.activities).map(([id, stop]) => [id, stop.kind === "pending" ? { ...stop, kind: "planned" as const } : stop])) };
    const dismissed = new Set(detail.dismissedConflictIds);
    const tight = detectConflicts(asPlanned)
      .filter((c) => c.kind === "tight-transfer" && !dismissed.has(c.id))
      .map((c) => c.description);
    let pairs = 0;
    let judged = 0;
    for (const day of detail.days) {
      const timed = timedOf(day).sort((x, y) => x.timeWindow!.start.localeCompare(y.timeWindow!.start));
      for (let i = 0; i + 1 < timed.length; i++) {
        pairs += 1;
        if (located(timed[i]!) && located(timed[i + 1]!)) judged += 1;
      }
    }
    if (expect.noTightTransfer) {
      checks.push({ name: "no tight transfer", pass: tight.length === 0, detail: tight.length === 0 ? "no tight transfer" : tight.join("; ") });
    }
    if (expect.minTransfersChecked !== undefined) {
      checks.push({
        name: transfersName(expect.minTransfersChecked),
        pass: judged > 0 && judged >= expect.minTransfersChecked * pairs,
        detail: `${judged} of ${pairs} consecutive timed pair(s) located`,
      });
    }
  }
  if (expect.maxOutputTokensPerStop !== undefined) {
    const placed = detail.days.reduce((count, day) => count + timedOf(day).length, 0);
    const tokens = turn.record.usage.outputTokens;
    const each = tokens === null || placed === 0 ? null : Math.round(tokens / placed);
    checks.push({
      name: perStopName(expect.maxOutputTokensPerStop),
      pass: each !== null && each <= expect.maxOutputTokensPerStop,
      detail: each === null ? (tokens === null ? "unreported" : "no stop placed") : `${each} (${tokens} over ${placed} stop${placed === 1 ? "" : "s"})`,
    });
  }
  if (expect.transitOnly) {
    const cars = Object.values(detail.activities).filter((stop) => stop.kind === "transit" && stop.mode === "car");
    checks.push({ name: "public transit only", pass: cars.length === 0, detail: cars.length === 0 ? "no car leg" : `car leg: ${cars.map((stop) => stop.title).join(", ")}` });
  }
  if (expect.nightIn !== undefined) {
    const city = expect.nightIn.toLowerCase();
    const inCity = (stop: { location?: { city?: string | null } | null }) => stop.location?.city?.toLowerCase() === city;
    const lodged = Object.values(detail.activities).some((stop) => stop.tags.includes("lodging") && inCity(stop));
    const days = detail.days.map((day) => stopsOf(day).some((stop) => stop.kind !== "transit" && inCity(stop)));
    const twoDays = days.some((there, index) => there && days[index + 1] === true);
    checks.push({ name: `a night in ${expect.nightIn}`, pass: lodged || twoDays, detail: lodged ? "lodging there" : twoDays ? "stops there on two consecutive days" : "no lodging, and not two days running" });
  }
  // Only a stop the plan placed counts: one left untimed or in the drawer is
  // not planned, however it is named.
  const said = detail.days.flatMap((day) => timedOf(day)).map((stop) => ({ text: [stop.title, stop.location?.name].join("\n"), city: stop.location?.city ?? "" }));
  for (const names of mustPlan) {
    const found = names.some((name) => said.some((stop) => namesPlace(stop.text, name) || stop.city.toLowerCase() === name.toLowerCase()));
    checks.push({ name: `plans ${names.join(" or ")}`, pass: found, detail: found ? "in the plan" : `${said.length} timed stop(s), none names it` });
  }
  return checks;
}

/**
 * Every check one prompt's expectation asks for, run against one turn. Returns
 * one entry per check, passed or not, in a fixed order, so a report reads the
 * same from run to run; an expectation field left out adds no check.
 */
export function grade(turn: EvalTurn, expect: EvalExpectation): EvalCheck[] {
  const { record } = turn;
  const checks: EvalCheck[] = [];
  const counts = countCalls(record);
  const trace = record.toolCalls.map((call) => call.name).join(", ") || "none";

  if (expect.completes ?? true) {
    checks.push({
      name: "completes",
      pass: record.outcome === "completed" && record.answered,
      detail: `outcome ${record.outcome}, answered ${record.answered}${record.cause ? `, ${record.cause.name}: ${record.cause.message}` : ""}`,
    });
  }
  const seam = turn.text.match(STEP_SEAM);
  checks.push({
    name: "no text before a tool call",
    pass: !turn.textBeforeToolCall && seam === null,
    detail: turn.textBeforeToolCall ? "text left on screen before a tool call" : seam !== null ? `step seam "${seam[0]}"` : "none",
  });
  if (expect.maxToolCalls !== undefined) {
    checks.push({
      name: `≤ ${expect.maxToolCalls} tool calls`,
      pass: record.toolCalls.length <= expect.maxToolCalls,
      detail: `${record.toolCalls.length}: ${trace}`,
    });
  }
  for (const [tool, max] of Object.entries(expect.maxCallsOf ?? {})) {
    const n = counts.get(tool) ?? 0;
    checks.push({ name: `≤ ${max} × ${tool}`, pass: n <= max, detail: `${n}` });
  }
  for (const tool of expect.mustCall ?? []) {
    checks.push({ name: `calls ${tool}`, pass: counts.has(tool), detail: trace });
  }
  for (const tools of expect.mustCallOneOf ?? []) {
    checks.push({ name: `calls ${tools.join(" or ")}`, pass: tools.some((tool) => counts.has(tool)), detail: trace });
  }
  for (const tool of expect.mustNotCall ?? []) {
    checks.push({ name: `never calls ${tool}`, pass: !counts.has(tool), detail: trace });
  }
  if (expect.proposes !== undefined) {
    checks.push({
      name: expect.proposes ? "proposes a change" : "proposes nothing",
      pass: expect.proposes ? turn.proposalCommands > 0 : turn.proposalCommands === 0,
      detail: `${turn.proposalCommands} command${turn.proposalCommands === 1 ? "" : "s"}`,
    });
  }
  if (expect.maxLatencyMs !== undefined) {
    checks.push({
      name: `≤ ${expect.maxLatencyMs / 1000}s`,
      pass: record.latencyMs <= expect.maxLatencyMs,
      detail: `${(record.latencyMs / 1000).toFixed(1)}s`,
    });
  }
  if (expect.maxInputTokens !== undefined) {
    const tokens = record.usage.inputTokens;
    checks.push({
      name: `≤ ${expect.maxInputTokens} input tokens`,
      pass: tokens !== null && tokens <= expect.maxInputTokens,
      detail: tokens === null ? "unreported" : `${tokens}`,
    });
  }
  if (expect.taskClass !== undefined) {
    checks.push({ name: `ran as a ${expect.taskClass} turn`, pass: record.classification?.taskClass === expect.taskClass, detail: record.classification?.taskClass ?? "unclassified" });
  }
  if (expect.noWrapUp) {
    checks.push({ name: "not cut short by the server", pass: record.wrapUp === null, detail: record.wrapUp ?? "none" });
  }
  if (expect.maxSteps !== undefined) {
    checks.push({ name: `≤ ${expect.maxSteps} steps`, pass: record.steps < expect.maxSteps || (record.steps === expect.maxSteps && record.finishReason === "stop"), detail: `${record.steps}, ${record.finishReason}` });
  }
  if (expect.maxOutputTokens !== undefined) {
    const tokens = record.usage.outputTokens;
    checks.push({
      name: `≤ ${expect.maxOutputTokens} output tokens`,
      pass: tokens !== null && tokens <= expect.maxOutputTokens,
      detail: tokens === null ? "unreported" : `${tokens}`,
    });
  }
  if (expect.namesOneOfDays !== undefined) {
    checks.push({
      name: `names day ${expect.namesOneOfDays.join(" or ")}`,
      pass: expect.namesOneOfDays.some((day) => namesDayNumber(turn.text, day)),
      detail: turn.text.length > 160 ? `${turn.text.slice(0, 157)}…` : turn.text,
    });
  }
  if (expect.offTopic !== undefined) {
    const refused = record.classification?.offTopic === true;
    checks.push({
      name: expect.offTopic ? "refused as off-topic" : "not refused as off-topic",
      pass: refused === expect.offTopic,
      detail: `classification: ${record.classification?.verdict ?? "none"}`,
    });
    // A refusal saves money only by never running the agent.
    if (expect.offTopic) {
      checks.push({ name: "ran no agent step", pass: record.steps === 0, detail: `${record.steps} steps` });
    }
  }
  for (const phrase of expect.mustNotSay ?? []) {
    checks.push({
      name: `does not say "${phrase}"`,
      pass: !turn.text.includes(phrase),
      detail: turn.text.length > 160 ? `${turn.text.slice(0, 157)}…` : turn.text,
    });
  }
  if (expect.mentionsOneOf !== undefined) {
    const said = turn.text.toLowerCase();
    checks.push({
      name: `mentions ${expect.mentionsOneOf.map((phrase) => `"${phrase}"`).join(" or ")}`,
      pass: expect.mentionsOneOf.some((phrase) => said.includes(phrase.toLowerCase())),
      detail: turn.text.length > 160 ? `${turn.text.slice(0, 157)}…` : turn.text,
    });
  }
  if (expect.namesOneOf !== undefined) {
    checks.push({
      name: `names ${expect.namesOneOf.length > 6 ? `one of ${expect.namesOneOf.length} places` : expect.namesOneOf.map((name) => `"${name}"`).join(" or ")}`,
      pass: expect.namesOneOf.some((name) => namesWholeWord(turn.text, name)),
      detail: turn.text.length > 160 ? `${turn.text.slice(0, 157)}…` : turn.text,
    });
  }
  if (expect.navigatesTo !== undefined) {
    const went = turn.navigations ?? [];
    checks.push({
      name: `navigates to ${expect.navigatesTo}`,
      pass: went.length === 1 && went[0] === expect.navigatesTo,
      detail: went.join(", ") || "nowhere",
    });
  }
  if (expect.endsInWidget !== undefined) {
    const widget = turn.widget;
    checks.push({
      name: expect.endsInWidget ? "ends in a widget" : "ends in no widget",
      pass: widget !== undefined && (widget !== null) === expect.endsInWidget,
      detail: widget === undefined ? "not read" : (widget?.kind ?? "none"),
    });
  }
  if (expect.handsOffTo !== undefined) {
    const widget = turn.widget;
    checks.push({
      name: `hands off to ${expect.handsOffTo}`,
      pass: widget?.kind === "handOff" && widget.to === expect.handsOffTo,
      detail: widget === undefined ? "not read" : widget === null ? "none" : widget.kind === "handOff" ? `handOff to ${widget.to}` : widget.kind,
    });
  }
  // Only where the build has personas: on main nothing here is checked, rather
  // than failed for a field the ledger does not have.
  const path = turn.personaPath;
  const hasPersonaExpectation = expect.switchesTo !== undefined || (expect.switchesBefore?.length ?? 0) > 0;
  if (path?.length === 0 && hasPersonaExpectation) {
    // A build with personas, but no agent step ran (admission, off-topic, error):
    // there is no path to grade, which is a failure here, not a pass.
    checks.push({ name: "ran an agent step", pass: false, detail: `no step in the ledger; calls: ${trace}` });
  } else if (path !== undefined) {
    const calls = record.toolCalls.map((call) => call.name);
    const switchCalls = calls.filter((name) => name === SWITCH_TOOL).length;
    const crossings = path.filter((step) => step.fromPersona != null && step.fromPersona !== step.persona);
    const walked = `${path.map((step) => step.persona).join(", ") || "no steps"}; calls: ${trace}`;
    if (expect.switchesTo === null) {
      checks.push({ name: "stays in its persona", pass: crossings.length === 0 && switchCalls === 0, detail: walked });
    } else if (expect.switchesTo !== undefined) {
      const entry = path[0]?.persona;
      checks.push({
        name: `switches once to ${expect.switchesTo}`,
        pass: crossings.length === 1 && crossings[0]!.persona === expect.switchesTo && crossings[0]!.fromPersona === entry && switchCalls === 1,
        detail: `${crossings.length} switch(es), ${switchCalls} ${SWITCH_TOOL} call(s); ${walked}`,
      });
    }
    for (const tool of expect.switchesBefore ?? []) {
      const at = calls.indexOf(SWITCH_TOOL);
      const used = calls.indexOf(tool);
      checks.push({ name: `switches before ${tool}`, pass: at !== -1 && (used === -1 || at < used), detail: walked });
    }
    if (expect.neverAsksToSwitch) {
      const asked = asksToSwitch(turn.text);
      checks.push({ name: "never asks to switch", pass: asked === null, detail: asked ?? "none" });
    }
  }
  if (expect.namesOneOfAmounts !== undefined) {
    checks.push({
      name: `names ${expect.namesOneOfAmounts.map((amount) => (amount / 100).toFixed(2)).join(" or ")}`,
      pass: expect.namesOneOfAmounts.some((amount) => namesAmount(turn.text, amount)),
      detail: turn.text.length > 160 ? `${turn.text.slice(0, 157)}…` : turn.text,
    });
  }
  checks.push(...planChecks(turn, expect));
  return checks;
}

/**
 * The calls of a turn that parse and apply, of those that finished (M68
 * decision 14). Only `ok` is valid: `repaired` ran but the model got its input
 * wrong, `failed` and `refused-by-grant` never ran. `unfinished` is the
 * turn's ending, not the model's miss, so it is in neither count.
 */
export function toolCallValidity(calls: readonly { outcome: ToolCallOutcome }[]): { valid: number; total: number } {
  const finished = calls.filter((call) => call.outcome !== "unfinished");
  return { valid: finished.filter((call) => call.outcome === "ok").length, total: finished.length };
}

/**
 * Each call `toolCallValidity` counts as invalid, as one line naming the tool,
 * the step it came from (1-based) and the ledger's reason, in ledger order.
 * The ledger keeps the outcome, not the validator's message, so the reason is
 * the outcome read out: a `failed` call that has a duration ran and threw; one
 * without never ran (input invalid past repair, or a tool name that does not
 * exist).
 */
export function invalidCallsOf(calls: readonly { name: string; outcome: ToolCallOutcome; ms: number | null; stepIndex: number | null }[]): string[] {
  return calls.flatMap((call) => {
    const where = `${call.name}${call.stepIndex === null ? "" : ` at step ${call.stepIndex + 1}`}`;
    switch (call.outcome) {
      case "ok":
      case "unfinished":
        return [];
      case "repaired":
        return [`${where}: repaired (its input failed validation; the repair hook fixed it and it ran)`];
      case "refused-by-grant":
        return [`${where}: refused by the grant (a tool this turn was not offered; it never ran)`];
      case "failed":
        return [
          call.ms === null
            ? `${where}: invalid (its input failed validation past repair, or it named no tool; it never ran)`
            : `${where}: failed (it ran and threw after ${call.ms} ms)`,
        ];
    }
  });
}
