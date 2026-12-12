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
// activities to days 4-6", "days 2–3: museums"), so the list alone is the scope.
const DAY_LIST =
  /\bdays?\s+(\d+(?:(?:\s*(?:[–-]|&)\s*|\s*,\s*(?:and\s+)?|\s+(?:and|to|through)\s+)(?:days?\s+)?\d+)*)/gi;
// What makes a list something other than days: a time of day as its last
// number or after it ("day 2 to 3pm", "day 2 to 15:00", "day 2 to noon"), or a
// choice ("day 2 or 3").
const NOT_A_DAY_AFTER = /^\s*(?:[:.]\d|am\b|pm\b|h\b|o'?clock\b|or\b|(?:to|until|till)\s+(?:noon|midnight)\b)/i;
// What makes a list days the person keeps out of the plan: "keep day 3 free",
// "leave days 2 and 3 empty", "day 5 off", "day 4 is free".
const KEPT_FREE_AFTER = /^\s*(?:(?:is|are|stays?)\s+)?(?:free|empty|off|unplanned)\b/i;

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
 */
function dayMentionsOf(message: string): { named: Set<number>; kept: Set<number>; doubtful: boolean } {
  const named = new Set<number>();
  const kept = new Set<number>();
  for (const match of message.matchAll(DAY_LIST)) {
    const after = message.slice(match.index + match[0].length);
    if (NOT_A_DAY_AFTER.test(after)) continue;
    const days = daysOfList(match[1]!);
    if (days === null) return { named, kept, doubtful: true };
    for (const day of days) (KEPT_FREE_AFTER.test(after) ? kept : named).add(day);
  }
  return { named, kept, doubtful: false };
}

/**
 * The days a plan request names in its own words ("plan days 2 and 3", "days
 * 2–3: museums"), less any it keeps free, or null when it names none, which
 * makes the turn about the whole trip. A malformed mention also gives null: the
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
