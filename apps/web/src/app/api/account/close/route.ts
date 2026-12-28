import type { SessionWithMfa } from "@/lib/authConfig";
import { auth } from "@/server/identity/auth";
import { closeAccount } from "@/server/identity/closeAccount";
import { needsFreshSecondFactor } from "@/server/mfa/state";

// **Closing your own account** (2026-12-12 decision 3), session-only like
// every other credential surface: a bearer token that could close its
// owner's account would be a denial-of-service against the person who
// issued it. Its own identity, never a parameter, on the `account/plan`
// rule. The confirm dialog carries the wording; this route carries the act.

/**
 * Close the signed-in account: flag it closed, end its sessions, revoke its
 * API tokens and connected apps, and ask Stripe to stop renewing. Data is
 * retained, not deleted, and restoring is support's act.
 *
 * An account with two-step sign-in on asks for a fresh second factor, as
 * minting a token does (M62 D8): this destroys every credential the account
 * holds, so a stolen session alone should not be enough where a second
 * factor exists to ask for.
 *
 * With two-step sign-in off there is deliberately no fresh-check demand,
 * the same conscious call token minting and OAuth consent make
 * (`needsFreshSecondFactor`): the recovery dialog a 403 opens asks for a
 * second factor such an account does not have, so demanding a fresh
 * Google sign-in here would strand the person mid-close rather than
 * protect them. The bounded harm is that a stolen session can close the
 * account; it cannot read anything the session could not already read,
 * closing deletes nothing, and restoring is support's act.
 */
export async function POST() {
  const session = await auth();
  const userId = session?.user?.id;
  if (userId === undefined || userId === "") {
    return Response.json({ error: "unauthenticated" }, { status: 401 });
  }
  if (await needsFreshSecondFactor(userId, session as SessionWithMfa, new Date())) {
    return Response.json({ error: "fresh-check-required" }, { status: 403 });
  }
  let result;
  try {
    result = await closeAccount(userId, new Date());
  } catch (error) {
    // The one failure that reaches here is Stripe refusing the renewal
    // cancellation, which leaves the account open on purpose
    // (`closeAccount`). Say that, so the screen can ask for a retry
    // rather than implying the account may or may not be closed.
    console.error("account close failed; account left open", { userId, error });
    return Response.json(
      { error: "Your account could not be closed just now. It is still open; try again.", code: "close-failed" },
      { status: 502 },
    );
  }
  if (result === null) {
    return Response.json(
      { error: "Your account could not be found. Sign out and back in.", code: "no-account" },
      { status: 404 },
    );
  }
  return Response.json({
    closed: true,
    alreadyClosed: result.alreadyClosed,
    closedAt: result.closedAt.toISOString(),
  });
}
