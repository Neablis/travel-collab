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
// is what Stop did before). Entries expire at the turn's hard deadline instead of
// being removed on every end path, so a path that forgets cannot leak one.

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
  live.delete(turnId);
  turn.stop();
  return true;
}
