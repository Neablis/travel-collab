// The words of a plan turn's continuation (M68 decision 6): the card sends
// *Continue with days 12–14*, and the server reads those days back off it. One
// module so the sentence the card writes and the sentence the server parses
// cannot drift apart; pure, so both sides may import it.

/** `[3, 5, 6]` as `3, 5–6`: runs of consecutive days joined by an en dash. */
export function formatDays(days: readonly number[]): string {
  const runs: string[] = [];
  for (let i = 0; i < days.length; ) {
    let end = i;
    while (days[end + 1] === days[end]! + 1) end++;
    runs.push(end === i ? `${days[i]}` : `${days[i]}–${days[end]}`);
    i = end + 1;
  }
  return runs.join(", ");
}

/** What the card's *Continue with days…* sends as the next turn. */
export function continueMessage(days: readonly number[]): string {
  return `Continue with days ${formatDays(days)}`;
}

// The highest day number either reader accepts: a trip's length. Anything past
// it is not a request we wrote or a day a trip has.
const MAX_DAY = 366;
const CONTINUE = /^continue with days? (\d+(?:\s*[–-]\s*\d+)?(?:\s*,\s*\d+(?:\s*[–-]\s*\d+)?)*)\.?$/i;
// "day 3", "days 2 and 3", "days 4-6, and day 9", "day 1 to day 3": a day list
// or range, wherever it sits in the request. Any verb may ask for it ("add
// activities to days 4-6", "days 2–3: museums"). A bare comma does not join a
// second "day N": in "plan day 2, day 3 is off" that one has its own subject.
const DAY_LIST =
  /\bdays?\s+(\d+(?:(?:\s*(?:[–-]|&)\s*(?:days?\s+)?|\s*,\s*and\s+(?:days?\s+)?|\s*,\s*|\s+(?:and|to|through)\s+(?:days?\s+)?)\d+)*)/gi;
// Words that make a message about the whole trip: "the trip", "our Kyoto
// trip", "our 14 days", "the rest", "everything". In such a message a day named
// in passing is a fixed point ("on day 3 we have a concert"), not the scope.
const WHOLE_TRIP =
  /\b(?:(?:the|our|my|this|whole|entire)\s+(?:[\w'’]+\s+)?(?:trip|itinerary|holiday|vacation|stay)|\d+\s+days|all\s+(?:the\s+)?days|every\s+day|the\s+rest|everything)\b/i;
// A plan verb within three words before a list, with no punctuation between:
// "plan days 2 to 4 of our trip", "make the itinerary for days 2-3".
const PLAN_VERB_BEFORE =
  /\b(?:plan|add|build|make|suggest|fill|do|schedule|organi[sz]e|continue)\b(?:\s+[\w'’]+){0,3}\s+$/i;
// What makes a list something other than days: a time of day as its last
// number or after it ("day 2 to 3pm", "day 2 to 15:00", "day 2 to noon"), or a
// choice ("day 2 or 3").
const NOT_A_DAY_AFTER = /^\s*(?:[:.]\d|am\b|pm\b|h\b|o'?clock\b|or\b|(?:to|until|till)\s+(?:noon|midnight)\b)/i;
// What makes a list days the person keeps out of the plan: "keep day 3 free",
// "leave days 2 and 3 empty", "day 5 off", "day 4 is free", "keep day 3 open".
// "we'll do day 3 ourselves" keeps it free too.
const KEPT_FREE_AFTER =
  /^\s*(?:(?:(?:is|are|stays?)\s+)?(?:free|empty|off|open|unplanned)\b|(?:by\s+)?ourselves\b|on\s+our\s+own\b)/i;
// What makes a list days left out of the request, whatever its scope: "plan
// everything except day 3", "but don't plan day 3", "all the days but day 3".
const EXCLUDED_BEFORE =
  /\b(?:except|excluding|without|apart\s+from|other\s+than|but|not|skip)\b(?:\s+[\w'’]+){0,3}\s+$|n['’]t(?:\s+[\w'’]+){0,3}\s+$/i;
// A subject right before the verb makes it a clause about the trip, not a
// request: "we do a concert on day 3".
const SUBJECT_BEFORE = /\b(?:we|i|they)(?:['’]\w+)?\s+$/i;

/** A plan verb governs the list that ends `before`, in the same clause and as a request. */
function planVerbGoverns(before: string): boolean {
  const clause = before.slice(Math.max(...[",", ";", ".", ":", "!", "?"].map((p) => before.lastIndexOf(p))) + 1);
  const verb = PLAN_VERB_BEFORE.exec(clause);
  return verb !== null && !SUBJECT_BEFORE.test(clause.slice(0, verb.index));
}

/**
 * The days a list such as `3, 5–6` or `2 and 3` names, ascending, or null when
 * any part is not a day: a reversed range, a day 0, or one past `MAX_DAY`.
 * Null rather than `[]`, so a caller cannot read a malformed list as a request
 * about no days.
 */
function daysOfList(list: string): number[] | null {
  const days = new Set<number>();
  for (const part of list.replace(/\bdays?\b/gi, "").split(/\s*(?:,|&|\band\b)\s*/i)) {
    if (part.trim() === "") continue;
    const [from, to = from] = part.split(/\s*(?:[–-]|\bto\b|\bthrough\b)\s*/i).map((n) => Number(n.trim()));
    if (!Number.isInteger(from) || !Number.isInteger(to) || from! < 1 || to! < from! || to! > MAX_DAY) return null;
    for (let n = from!; n <= to!; n++) days.add(n);
  }
  return days.size === 0 ? null : [...days].sort((a, b) => a - b);
}

/** The days a *Continue with days…* message names, or null for any other sentence. */
export function continueDaysOf(message: string): number[] | null {
  const match = CONTINUE.exec(message.trim());
  return match === null ? null : daysOfList(match[1]!);
}

/**
 * Every day list in a message, split into the days it asks for and the days
 * it keeps free. A list that names a time of day or a choice is neither, and a
 * malformed one (a reversed range, a day 0) makes the whole message doubtful.
 * In a message about the whole trip, a list asks for days only when a plan verb
 * governs it.
 */
function dayMentionsOf(message: string): { named: Set<number>; kept: Set<number>; doubtful: boolean } {
  const named = new Set<number>();
  const kept = new Set<number>();
  const wholeTrip = WHOLE_TRIP.test(message);
  for (const match of message.matchAll(DAY_LIST)) {
    const after = message.slice(match.index + match[0].length);
    if (NOT_A_DAY_AFTER.test(after)) continue;
    const days = daysOfList(match[1]!);
    if (days === null) return { named, kept, doubtful: true };
    const keptFree = KEPT_FREE_AFTER.test(after);
    const before = message.slice(0, match.index);
    // Whatever the message is about: a skipped day is never a requested one.
    const excluded = EXCLUDED_BEFORE.test(before);
    if (!keptFree && !excluded && wholeTrip && !planVerbGoverns(before)) continue;
    for (const day of days) (keptFree || excluded ? kept : named).add(day);
  }
  return { named, kept, doubtful: false };
}

/**
 * The days a plan request names in its own words ("plan days 2 and 3", "days
 * 2–3: museums"), less any it keeps free, or null when it names none, or only
 * in passing in a message about the whole trip; null makes the turn about the
 * whole trip. A malformed mention also gives null: the
 * turn is then checked against every day, which the person sees on the card,
 * rather than against a guess.
 */
export function requestedDaysOf(message: string): number[] | null {
  const { named, kept, doubtful } = dayMentionsOf(message);
  const days = [...named].filter((day) => !kept.has(day));
  return doubtful || days.length === 0 ? null : days.sort((a, b) => a - b);
}

/** The days a request keeps free ("keep day 3 free", "day 5 off"), ascending; empty when none. */
export function keptFreeDaysOf(message: string): number[] {
  const { kept, doubtful } = dayMentionsOf(message);
  return doubtful ? [] : [...kept].sort((a, b) => a - b);
}
