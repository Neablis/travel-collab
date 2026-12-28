import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { users } from "../db/schema";

// **Whether an account is closed, resolved on read** (2026-12-12 decision 3).
//
// Closing revokes the sessions, tokens and grants it can see, but every one
// of those sweeps races the act it is sweeping up after: a sign-in, a token
// mint or an OAuth consent that checked the account while it was open can
// land after the sweep and leave a live credential behind. The seams that
// honour a credential therefore ask this question again at use time, the
// same resolve-on-read shape expiry and entitlement already have, so a
// credential the sweep missed is refused anyway. Nothing here writes: a
// support restore clears `closed_at`, and only credentials the sweep never
// revoked could revive with it.

/**
 * When `userId`'s account was closed, or `null` while it is open or does
 * not exist. A missing account is not this read's to refuse: the seam that
 * asked already has its own answer for an owner it cannot place.
 */
export async function closedAtOf(userId: string): Promise<Date | null> {
  const [row] = await db
    .select({ closedAt: users.closedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.closedAt ?? null;
}
