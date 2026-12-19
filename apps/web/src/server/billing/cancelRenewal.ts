// **Asking Stripe to stop renewing**: the billing half of closing an
// account (2026-12-12 decision 3).
//
// Nothing here writes a row. The request goes to Stripe and the answer comes
// back through the webhook, which stays the only writer of `subscriptions`
// and `users.plan` (M21 link 4, `soleWriter.test.ts`). What this returns is
// how many renewals were asked to stop, never what an account now holds.
import { modeOfLivemode } from "./config";
import { updateSubscription } from "./stripeApi";
import { NON_TERMINAL_STATUSES, subscriptionsOf } from "./subscriptions";

/**
 * Set `cancel_at_period_end` on every subscription of this account that is
 * not already terminal or cancelling, and answer how many were asked.
 *
 * **Every non-terminal row, not just the newest, and not only the
 * conferring ones.** `subscriptionFor` picks the one row a screen should
 * show, but an account can hold a second live row (a resubscription created
 * before the first one's period ended), and closing the account must stop
 * both renewals, not the displayed one. And a row that confers nothing
 * today can still become conferring and then renew: `incomplete` when its
 * first invoice is paid, `unpaid` when the outstanding one is, `paused`
 * when it resumes with a payment method (`NON_TERMINAL_STATUSES`). Each is
 * asked now, while the person closing can still retry a refusal; the
 * webhook guard in `webhook.ts` covers a subscription that only becomes
 * visible after this sweep has read.
 *
 * Already-cancelling and terminal rows are left alone: asking again
 * would be a Stripe call that changes nothing, and for an ended row one
 * that errors.
 *
 * The idempotency key names this minute, on `planChange.ts`'s
 * `operationKey` reasoning: a retry of the same close within the minute
 * replays rather than double-applies, while a genuinely later close (after
 * a support restore and a resubscribe) is a new key and really applies.
 * A failure throws, and the caller leaves the account open so the person
 * can retry: a closed account that keeps renewing is the one outcome
 * nobody can fix from inside the product.
 */
export async function requestRenewalCancellation(userId: string, now: Date): Promise<number> {
  const rows = await subscriptionsOf(userId);
  const live = rows.filter(
    (row) => NON_TERMINAL_STATUSES.includes(row.status) && !row.cancelAtPeriodEnd,
  );
  for (const row of live) {
    await updateSubscription(
      row.stripeSubscriptionId,
      { cancel_at_period_end: true },
      modeOfLivemode(row.livemode),
      `close-account:${row.stripeSubscriptionId}:${Math.floor(now.getTime() / 60_000)}`,
    );
  }
  return live.length;
}
