// The turns a person can Stop (M68 decision 2, ADR-095 decision 2).
//
// **Why this exists: a client that hangs up cannot be sent anything.** Stop used
// to abort the browser's fetch, and the server then had no connection to put the
// partial proposal on. So Stop is a second, small request naming the turn; the
// turn's own response stays open, ends on its `abort` part, and carries the
// proposal on it.
//
// In-memory and per instance on purpose: the turn's loop lives in one process,
// and only that process can abort it. A Stop that lands on another instance finds
// nothing, says so, and the client falls back to hanging up (no proposal, which
// is what Stop did before). That also depends on there being ONE web container
// per environment (docs/ops/coolify-vps.md).
//
// An entry stays until the turn's response ends (`endStoppableTurn`), so a
// second Stop on a turn already stopping still answers 200 rather than 404, which
// the client would read as "cannot stop" and hang up on, losing the card. The
// expiry at the hard deadline is the backstop for an end path that forgets.

interface StoppableTurn {
  tripId: string;
  userId: string;
  stop: () => void;
  expiresAt: number;
}

const live = new Map<string, StoppableTurn>();

/** Makes `turnId` stoppable by the person who asked, until `ttlMs` from now. */
export function registerStoppableTurn(turnId: string, turn: Omit<StoppableTurn, "expiresAt">, ttlMs: number, now = Date.now()): void {
  for (const [id, entry] of live) if (entry.expiresAt <= now) live.delete(id);
  live.set(turnId, { ...turn, expiresAt: now + ttlMs });
}

/** Stops the turn if it is live here and was asked by `userId` on `tripId`; whether it was found. */
export function stopTurn(turnId: string, tripId: string, userId: string, now = Date.now()): boolean {
  const turn = live.get(turnId);
  if (turn === undefined || turn.expiresAt <= now || turn.tripId !== tripId || turn.userId !== userId) return false;
  // Repeatable: aborting twice is a no-op, and removal is the turn's end.
  turn.stop();
  return true;
}

/** The turn's response ended, however it ended: nothing is left to stop. */
export function endStoppableTurn(turnId: string): void {
  live.delete(turnId);
}

/**
 * Ends the turn's entry when the stream through it ends: finished (`flush`), or
 * errored or cancelled upstream or down (`cancel`), neither of which flushes.
 * Place it LAST in the pipe, after the stage that writes the final proposal
 * chunk, so a Stop before that chunk is still answered 200 and still gets it.
 */
export function endsStoppableTurn(turnId: string): TransformStream {
  // `cancel` is in Node's streams but not yet in the DOM lib's `Transformer` type.
  const ends = () => endStoppableTurn(turnId);
  return new TransformStream({ flush: ends, cancel: ends } as Transformer);
}
