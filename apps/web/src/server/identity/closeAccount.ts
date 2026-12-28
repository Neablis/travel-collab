// **Closing an account** (2026-12-12 decision 3): flag only, data retained.
//
// Closing flags the account closed and ends access. It does not delete
// anything: the user row, trips, shared trips, published Playbooks, tokens
// and grants all stay, the last two revoked. Shared content keeps working
// for the other people on it, because nothing here touches it. Erasure,
// where the law requires it, is a support process by email, and restoring a
// closed account is support's act too: sign-in refuses a closed account
// (`recordSignIn`) rather than reactivating it.
//
// The order matters. Renewal cancellation is asked of Stripe FIRST, while
// the account is still open: if Stripe refuses, this throws and nothing has
// changed, so the person can retry. Flagging first and failing second would
// leave a closed account renewing a subscription nobody can sign in to
// cancel. The flag, the session revocation (the security-epoch bump, the
// same mechanism M62 uses) and the credential revocations then land in one
// transaction, so there is no moment when the account is closed but its
// tokens still work.
import { eq, sql } from "drizzle-orm";
import { requestRenewalCancellation } from "../billing/cancelRenewal";
import { db } from "../db/client";
import { users } from "../db/schema";
import { revokeAllCredentials } from "../mfa/changes";
import { lockAccount } from "../mfa/state";

/** What closing did, or that there was nothing left to do. */
export type CloseAccountResult =
  | {
      closed: true;
      alreadyClosed: false;
      closedAt: Date;
      tokensRevoked: number;
      grantsRevoked: number;
      renewalsCancelled: number;
    }
  | { closed: false; alreadyClosed: true; closedAt: Date };

/**
 * Close `userId`'s account at `now`. `null` when no such account exists.
 *
 * Idempotent: an already-closed account answers `alreadyClosed` and calls
 * nothing, so a double-click or a retried request cannot re-ask Stripe or
 * move the original `closed_at`.
 */
export async function closeAccount(userId: string, now: Date): Promise<CloseAccountResult | null> {
  const [before] = await db
    .select({ closedAt: users.closedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (before === undefined) return null;
  if (before.closedAt !== null) return { closed: false, alreadyClosed: true, closedAt: before.closedAt };

  // Stripe first, while a failure still leaves the person able to retry.
  // The webhook reconciles the subscription rows; nothing here writes them.
  const renewalsCancelled = await requestRenewalCancellation(userId, now);

  return db.transaction(async (tx) => {
    // The row lock serialises two closes racing: the second waits, then
    // reads the flag the first set and answers `alreadyClosed` below.
    await lockAccount(tx, userId);
    const [row] = await tx
      .select({ closedAt: users.closedAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (row === undefined) return null;
    if (row.closedAt !== null) {
      return { closed: false as const, alreadyClosed: true as const, closedAt: row.closedAt };
    }
    await tx
      .update(users)
      .set({
        closedAt: now,
        // Every JWT minted before this is refused on its next read
        // (`authConfig`'s epoch check), which is what revoking sessions
        // means under JWT sessions (ADR-025, ADR-092).
        securityEpoch: sql`${users.securityEpoch} + 1`,
        updatedAt: now.toISOString(),
      })
      .where(eq(users.id, userId));
    const { tokens, grants } = await revokeAllCredentials(userId, now, tx);
    return {
      closed: true as const,
      alreadyClosed: false as const,
      closedAt: now,
      tokensRevoked: tokens,
      grantsRevoked: grants,
      renewalsCancelled,
    };
  });
}
