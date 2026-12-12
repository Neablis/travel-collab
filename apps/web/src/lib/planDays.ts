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
// "day 3", "days 2 and 3", "days 4-6, and day 9", "day 1 to day 3".
const NAMED = /\bdays?\s+(\d+(?:(?:\s*(?:[–-]|,|&)\s*|\s+(?:and|to|through)\s+)(?:days?\s+)?\d+)*)/gi;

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
 * The days a plan request names in its own words ("plan days 2 and 3"), or
 * null when it names none, which makes the turn about the whole trip. Any
 * malformed mention also gives null: the turn is then checked against every
 * day, which the person sees on the card, rather than against a guess.
 */
export function requestedDaysOf(message: string): number[] | null {
  const days = new Set<number>();
  for (const match of message.matchAll(NAMED)) {
    const named = daysOfList(match[1]!);
    if (named === null) return null;
    for (const day of named) days.add(day);
  }
  return days.size === 0 ? null : [...days].sort((a, b) => a - b);
}
