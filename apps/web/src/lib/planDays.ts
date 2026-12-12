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

const MAX_CONTINUE_DAYS = 366;
const CONTINUE = /^continue with days? (\d+(?:\s*[–-]\s*\d+)?(?:\s*,\s*\d+(?:\s*[–-]\s*\d+)?)*)\.?$/i;

/** The days a *Continue with days…* message names, or null for any other sentence. */
export function continueDaysOf(message: string): number[] | null {
  const match = CONTINUE.exec(message.trim());
  if (match === null) return null;
  const days = new Set<number>();
  for (const part of match[1]!.split(",")) {
    const [from, to] = part.split(/[–-]/).map((n) => Number(n.trim()));
    // A day range is a trip's length; a longer one is not a request we wrote.
    if ((to ?? from!) - from! > MAX_CONTINUE_DAYS) return null;
    for (let n = from!; n <= (to ?? from!); n++) days.add(n);
  }
  return [...days].sort((a, b) => a - b);
}
