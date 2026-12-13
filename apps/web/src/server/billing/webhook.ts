// **The webhook, and it is the only thing that writes subscription state**
// (M21 link 4).
//
// Three properties are mandatory and each is a gate box:
//
//   * **Signature verification** — an unsigned request is rejected before it is
//     parsed. That lives in `signature.ts` and is enforced by there being no
//     other path from a body to an event.
//   * **Idempotency** — Stripe retries, and a redelivered event must not
//     double-apply. The claim is an `INSERT ... ON CONFLICT DO NOTHING` on
//     `billing_events`, which is atomic across concurrent invocations in a way
//     a read-then-write is not.
//   * **Ordering tolerance** — events arrive out of order, and state is
//     reconciled from the event's own period data, never from arrival
//     sequence. `applySubscriptionFacts` compares `created` against the newest
//     event already applied, inside the UPDATE's own WHERE clause.
//
// **And one thing it writes that the milestone's own prose only implies**:
// `users.plan_id`. An account's held plan is what M20's resolver reads, so
// "what you bought" has to land there or a subscription would grant nothing.
// Nothing else in the product writes it except account creation, and
// `billing.soleWriter.test.ts` sweeps for a third writer.
import * as Sentry from "@sentry/nextjs";
import { and, eq, isNull, lt } from "drizzle-orm";
import { PlanId, SubscriptionStatus } from "@tc/contracts";
import { db } from "@/server/db/client";
import { billingEvents, stripeCustomers, subscriptions, users } from "@/server/db/schema";
import { isPublishedRef, livePlanVersion } from "@/server/entitlements/planVersions";
import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { analyticsForStripeEvent, planChangedEvent, type StripeAccountContext } from "@/server/analytics/stripe";
import { sendEventForAccount } from "@/server/analytics/sendForAccount";
import { ORIGIN_METADATA_KEY, parseCheckoutReference } from "./config";
import type { VerifiedStripeEvent } from "./signature";
import {
  cancelSubscription,
  invoiceIdForPaymentIntent,
  retrieveInvoice,
  retrieveSubscription,
  updateSubscription,
  type StripeSubscription,
} from "./stripeApi";
import {
  applySubscriptionFacts,
  NON_TERMINAL_STATUSES,
  subscriptionByStripeId,
  subscriptionFor,
  type SubscriptionFacts,
} from "./subscriptions";

/** What one delivery did, in the words the endpoint answers with. */
export type WebhookOutcome =
  | { applied: true; note: "written" }
  // `recorded`: claimed and stamped with no state change (a partial
  // `charge.refunded`, or a full one whose subscription was already over).
  | { applied: false; note: "replay" | "stale" | "ignored" | "unattributable" | "recorded" };

/**
 * A subscription write's outcome, with the account it resolved to when it got
 * that far: what the analytics send needs, and `WebhookOutcome` (the endpoint's
 * answer) does not carry.
 */
interface Written {
  outcome: WebhookOutcome;
  userId: string | null;
  context: StripeAccountContext | null;
}

/**
 * The event types this endpoint acts on.
 *
 * **A short list on purpose.** Stripe sends dozens of types and an endpoint
 * subscribed to all of them is an endpoint whose behaviour nobody can state.
 * These five are the ones that change what an account holds (a sixth,
 * `charge.refunded`, changes none on a partial refund and ends the
 * subscription on a full one):
 *
 *   * `checkout.session.completed` — the purchase. The only event carrying the
 *     `client_reference_id` that names the account, which is why it is handled
 *     separately below.
 *   * `customer.subscription.created|updated|deleted` — every later transition:
 *     renewal, cancellation scheduled, cancellation arrived, plan changed in
 *     the portal, and the move into and out of `past_due`.
 *   * `invoice.payment_failed` — the DECLINE, which is the grace window's
 *     anchor (M21 link 6). The subscription event that accompanies it says
 *     `past_due` but not *when*, and the window is measured from the decline.
 *   * `invoice.payment_succeeded` — a card fixed inside the window, which must
 *     clear the anchor so the account costs nothing (link 6 again).
 *
 * Anything else is `ignored` with a 200: Stripe retries a non-2xx, so
 * answering an error to an event we simply do not handle would make it retry
 * forever.
 */
const HANDLED = new Set([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.payment_failed",
  "invoice.payment_succeeded",
  // For the analytics send (M65 decision 6), and since 2026-12-12 for the
  // cancellation a full refund carries. A partial one changes no state.
  "charge.refunded",
]);

/**
 * How long one delivery may hold its claim before another may take it.
 *
 * **Longer than the slowest possible `applyStripeEvent`, and shorter than
 * anything a person waits for.** The slowest path is a full refund: up to
 * four sequential Stripe calls (invoice-payment lookup, invoice retrieve,
 * subscription retrieve, cancel), each bounded at `STRIPE_TIMEOUT_MS`, 15s,
 * is a 60s ceiling before the local writes, so two minutes is twice that.
 * Erring long is the safe direction: a lease that expires under live work
 * reintroduces the double-apply it exists to prevent — for a refund, both
 * deliveries finishing would also send the Umami refund event twice — while
 * a lease that outlives a crashed delivery only delays the retry, and
 * Stripe's own retry schedule is minutes apart regardless.
 */
const CLAIM_LEASE_MS = 120_000;

/**
 * **Claim this event, or report that somebody already applied it.**
 *
 * The insert IS the lock. Two concurrent deliveries of the same event — which
 * Stripe does produce — race here and exactly one wins.
 *
 * **A claim is provisional until `completeEvent` stamps it.** The first version
 * had no such stamp and it lost events: a throw anywhere after the claim
 * answered 500, Stripe retried, this said "already have it", and the effect was
 * never applied. So a conflicting row whose `applied_at` is still null is
 * RE-CLAIMABLE — the previous attempt died — while a stamped row is a genuine
 * replay and is refused.
 *
 * **And re-claimable only once the LEASE has expired.** "Unstamped" means "not
 * finished", which is not the same as "abandoned": a delivery still running is
 * unstamped too, so the bare predicate let a Stripe retry take an event out
 * from under a live first delivery. `received_at` dates the current attempt, so
 * comparing it against `CLAIM_LEASE_MS` is what tells the two apart.
 *
 * The re-claim is itself a conditional UPDATE rather than a read-then-write, so
 * two retries racing after a failure still produce exactly one winner: the
 * `where` matches only while the row is unstamped AND its lease has run out,
 * and only one statement can move `received_at` under it.
 */

async function claimEvent(event: VerifiedStripeEvent, now: Date): Promise<boolean> {
  const inserted = await db
    .insert(billingEvents)
    .values({
      id: event.id,
      type: event.type,
      eventAt: new Date(event.created * 1000),
      receivedAt: now,
      // The verifying secret's mode, never the body's (ADR-076 §5).
      livemode: event.mode === "live",
      appliedAt: null,
    })
    .onConflictDoNothing()
    .returning({ id: billingEvents.id });
  if (inserted.length > 0) return true;

  // **`applied_at IS NULL` alone means "not finished", which is not the same as
  // "abandoned"** (CodeRabbit, PR #177). A delivery still RUNNING has a null
  // `applied_at` too, so the bare predicate let a Stripe retry re-claim an
  // event whose first delivery was mid-flight — and Stripe sends exactly that
  // retry when a synchronous handler outruns its acknowledgement window. Both
  // deliveries then ran `writeFrom`: an existing subscription took the same
  // update twice, and a first-time one raced inside `applySubscriptionFacts`
  // where both reads find no row and the loser's insert hits the unique
  // `stripe_subscription_id` constraint — a 500, and another retry.
  //
  // The lease is what separates the two cases. `received_at` is stamped at
  // claim and re-stamped on every reclaim, so it is the start of the current
  // attempt: a row still inside the window is someone's live work and a row
  // outside it is abandoned. No migration — the column was already there.
  const leaseExpiredBefore = new Date(now.getTime() - CLAIM_LEASE_MS);
  const reclaimed = await db
    .update(billingEvents)
    .set({ receivedAt: now })
    .where(
      and(
        eq(billingEvents.id, event.id),
        isNull(billingEvents.appliedAt),
        lt(billingEvents.receivedAt, leaseExpiredBefore),
      ),
    )
    .returning({ id: billingEvents.id });
  return reclaimed.length > 0;
}

/**
 * Stamp a claim as finished, which is what makes the NEXT delivery a replay.
 *
 * Called only after the work returned. Everything between the claim and here is
 * retryable by construction.
 */
async function completeEvent(eventId: string, now: Date): Promise<void> {
  await db.update(billingEvents).set({ appliedAt: now }).where(eq(billingEvents.id, eventId));
}

/**
 * The period end, from wherever this API version put it.
 *
 * Stripe moved the period bounds off the subscription and onto its items. A
 * reader that knows only one location silently records `null` against the other
 * — and `null` here is what the account sheet renders as a missing renewal
 * date, so the symptom is a blank on a screen rather than an error.
 */
function periodEndOf(subscription: StripeSubscription): Date | null {
  const seconds =
    subscription.current_period_end ?? subscription.items?.data[0]?.current_period_end ?? null;
  return typeof seconds === "number" ? new Date(seconds * 1000) : null;
}

/**
 * Which account and which version a Stripe subscription belongs to.
 *
 * Three sources, tried in the order of how much they are trusted:
 *
 *   1. **The subscription's own metadata**, written by `startCheckout` at the
 *      moment of purchase. Authoritative and present on every later event.
 *   2. **The row we already have**, if this deployment has seen this
 *      subscription before. Covers a subscription created before metadata
 *      existed, or edited by hand in the dashboard.
 *   3. **Nothing** — and then the event is `unattributable` and is answered
 *      200 without a write. There is deliberately no fallback to "look up the
 *      customer and guess": a guess here grants a plan to the wrong account.
 *
 * **The version is checked against the committed plan file** (ADR-045 rule 3).
 * A pinned version this deploy does not publish must not silently become the
 * newest one — that would hand an account terms it never bought.
 */
function attribute(
  subscription: StripeSubscription,
  known: Awaited<ReturnType<typeof subscriptionByStripeId>>,
): { userId: string; planId: PlanId; planVersion: number } | null {
  const metadata = subscription.metadata ?? {};
  const userId = metadata.userId;
  const ref = metadata.planVersionRef;
  if (typeof userId === "string" && userId !== "" && typeof ref === "string" && isPublishedRef(ref)) {
    const parsed = parseCheckoutReference(`${userId}|${ref}`);
    if (parsed !== null) {
      return { userId: parsed.userId, planId: parsed.planId, planVersion: parsed.version };
    }
  }

  if (known !== null) {
    return { userId: known.userId, planId: known.planId, planVersion: known.planVersion };
  }
  return null;
}

/**
 * A status Stripe sent, or a refusal to guess.
 *
 * A status outside the contract's enum is a Stripe change we have not read
 * about, and the honest answer is to leave the row alone rather than to map it
 * onto the nearest word we have — see `SubscriptionStatus` in contracts.
 */
function statusOf(subscription: StripeSubscription): SubscriptionStatus | null {
  const parsed = SubscriptionStatus.safeParse(subscription.status);
  return parsed.success ? parsed.data : null;
}

/**
 * **The one write path**, given a Stripe subscription and the event it came on.
 *
 * **A test-mode event applies only to a subscription this deployment owns.**
 * Stripe delivers every event in a test account to every test endpoint
 * registered in it, so a deployment sharing that account hears every local and
 * preview checkout too, naming accounts it does not have or, by coincidence of
 * id, does (PR 476 review, finding 2). Owned means either of two things:
 *
 *   * **Its checkout began here**: the `ORIGIN_METADATA_KEY` that
 *     `startCheckout` stamps equals this `deploymentOrigin()`. That is a host,
 *     not an identity: production's is its production domain, a preview's its
 *     branch alias, and every laptop's `http://localhost:3001`, so two laptops
 *     on one test account do pass each other's checkouts, and only the
 *     account-exists check below stands between them.
 *   * **This database already holds it** in test mode. A Stripe subscription
 *     id is unique, so a row is proof it was bought here: one from before
 *     production's domain changed keeps updating (PR 476 review round 2,
 *     findings 1 and 2). Rows from before origins were stamped do not, because
 *     migration 0055 marked every older row live: a test event on one of those
 *     is refused by the mode check below and alerts. Only previews and laptops
 *     have such rows, and their databases are disposable (PR 476 review
 *     round 4, finding 3).
 *
 * Anything else is `unattributable`, claimed and stamped, and answered 200 so
 * Stripe stops. Live events are not checked: one live account is one
 * production.
 *
 * **Neither mode writes to a row held in the other.** The held-here bypass
 * would otherwise let a test-signed body move a live row's status and plan
 * while the row still said live, and the live-only money reads would count it
 * (PR 476 review round 3, finding 1). One side of that is always live, so it
 * alerts in both modes.
 *
 * `pastDueSince` is carried forward rather than recomputed: the decline is an
 * `invoice.payment_failed` and the subscription events around it do not say
 * when it happened. A subscription that is `past_due` and has no anchor yet
 * gets this event's time, which is the closest honest answer and is only ever
 * reached when the invoice event has not arrived (they can arrive in either
 * order — this is the ordering tolerance doing its job rather than an edge
 * case).
 */
async function writeFrom(
  subscription: StripeSubscription,
  event: VerifiedStripeEvent,
  now: Date,
): Promise<Written> {
  const existing = await subscriptionByStripeId(subscription.id);
  if (existing !== null && existing.livemode !== (event.mode === "live")) {
    alertDropped(event, subscription, "is held in the other mode");
    return { outcome: { applied: false, note: "unattributable" }, userId: null, context: null };
  }
  if (
    event.mode === "test" &&
    existing === null &&
    subscription.metadata?.[ORIGIN_METADATA_KEY] !== deploymentOrigin()
  ) {
    return { outcome: { applied: false, note: "unattributable" }, userId: null, context: null };
  }
  const who = attribute(subscription, existing);
  if (who === null) return { outcome: unattributable(event, subscription, "names no account"), userId: null, context: null };
  // `subscriptions.user_id` has no foreign key, so an id from another
  // database would otherwise land as an orphan row.
  const [account] = await db
    .select({ id: users.id, closedAt: users.closedAt })
    .from(users)
    .where(eq(users.id, who.userId))
    .limit(1);
  if (account === undefined) {
    return {
      outcome: unattributable(event, subscription, `names account ${who.userId}, which does not exist`),
      userId: null, context: null,
    };
  }
  const status = statusOf(subscription);
  if (status === null) {
    // Unlike the other `ignored` exits this one loses state: the row keeps
    // conferring on its old status, and the 200 means no redelivery.
    if (event.mode === "live") {
      alertDropped(event, subscription, `has status ${subscription.status}, which this build does not know`);
    }
    return { outcome: { applied: false, note: "ignored" }, userId: who.userId, context: { plan: who.planId, previousPlan: null } };
  }

  const eventAt = new Date(event.created * 1000);
  const pastDueSince =
    status === "past_due" ? (existing?.pastDueSince ?? eventAt) : null;

  const facts: SubscriptionFacts = {
    userId: who.userId,
    stripeCustomerId: subscription.customer,
    stripeSubscriptionId: subscription.id,
    // The mode for the reason `claimEvent` gives.
    livemode: event.mode === "live",
    planId: who.planId,
    planVersion: who.planVersion,
    status,
    currentPeriodEnd: periodEndOf(subscription),
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    pastDueSince,
    eventAt,
  };

  const written = await applySubscriptionFacts(facts, now);
  // What the analytics send reports: the plan this subscription pins, and the
  // plan the row held at the moment this write replaced it (not the one read
  // earlier, which a concurrent or reordered delivery may already have moved).
  const held = { plan: who.planId, previousPlan: written.previousPlanId };
  if (!written.applied) return { outcome: { applied: false, note: "stale" }, userId: who.userId, context: held };

  await syncHeldPlan(who.userId);

  // **A closed account's subscription stops renewing, even one the close
  // sweep never saw.** A checkout can complete after the sweep read the
  // account's subscriptions, and a revivable subscription can come back to
  // life after it; either way this event is where the subscription becomes
  // visible here, so this is where Stripe is asked. The ask is a Stripe
  // request, never a row write: the row above records what this event said,
  // and the `customer.subscription.updated` answering the ask reconciles
  // it, so the webhook stays the sole writer of subscription state. A
  // stale event does not ask (the newer state already decided), an
  // already-cancelling or terminal one needs no ask, and a failed ask
  // throws before the claim is stamped, so Stripe's redelivery re-applies
  // this event and asks again rather than the renewal surviving one
  // failed call. The idempotency key names the event, so that redelivery
  // replays an ask that landed but whose answer was lost, while a later
  // event still showing the subscription renewing asks afresh.
  if (
    account.closedAt !== null &&
    NON_TERMINAL_STATUSES.includes(status) &&
    !subscription.cancel_at_period_end
  ) {
    await updateSubscription(
      subscription.id,
      { cancel_at_period_end: true },
      event.mode,
      `close-account-webhook:${subscription.id}:${event.id}`,
    );
  }
  return { outcome: { applied: true, note: "written" }, userId: who.userId, context: held };
}

/**
 * An event that names no account here, answered 200 so Stripe stops.
 *
 * **A live one is an alert.** Live mode has one endpoint and one database, so a
 * live subscription this cannot place is money taken that grants nothing, and
 * the 200 means Stripe will never ask again. A test one is the shared test
 * account's ordinary traffic, and stays quiet.
 */
function unattributable(
  event: VerifiedStripeEvent,
  subscription: StripeSubscription,
  why: string,
): WebhookOutcome {
  if (event.mode === "live") alertDropped(event, subscription, why);
  return { applied: false, note: "unattributable" };
}

/**
 * Sentry groups by message, so the message stays fixed and the event goes in
 * tags: every event of one stuck subscription is then one issue that
 * frequency alerting can count (PR 476 review round 3, finding 3).
 */
function alertDropped(event: VerifiedStripeEvent, subscription: StripeSubscription, why: string): void {
  console.error(
    `Stripe ${event.mode} event ${event.id} (${event.type}) dropped: subscription ${subscription.id} ${why}`,
  );
  Sentry.captureMessage("Stripe event dropped", {
    level: "error",
    tags: {
      stripe_mode: event.mode,
      stripe_event_id: event.id,
      stripe_event_type: event.type,
      stripe_subscription_id: subscription.id,
    },
    extra: { why },
    fingerprint: ["stripe-event-dropped", subscription.id],
  });
}

/**
 * **What the account holds, after a subscription changed** — the second half of
 * the sole write.
 *
 * `users.plan_id` is what M20's resolver reads, so it is where a purchase has
 * to land. The rule it follows is the plain one: an account holds the plan its
 * subscription pins while that subscription is **not definitively over**, and
 * `free` otherwise.
 *
 * **Not "while it is conferring"**, which is the subtly wrong version and the
 * one worth naming. A `past_due` subscription inside its grace window is
 * conferring; a `past_due` subscription past the window is not, and the
 * difference is a clock rather than an event. If this wrote `free` at the
 * moment the window closed, something would have to run at that moment — and
 * link 4 says nothing but the webhook writes. So the column keeps saying what
 * was bought, and `standing.ts` decides at READ time whether it still counts.
 * A lapse is a derivation; only a definitive end is a write.
 */
async function syncHeldPlan(userId: string): Promise<void> {
  const current = await subscriptionFor(userId);
  const over =
    current === null ||
    current.status === "canceled" ||
    current.status === "unpaid" ||
    current.status === "incomplete_expired";
  // `planLivemode` is the conferring subscription's mode, and live on a fall to
  // `free` (ADR-076 §3), so the tier panel can leave a test-mode holding out.
  const held = over
    ? { planId: livePlanVersion("free").planId, planVersion: livePlanVersion("free").version, planLivemode: true }
    : { planId: current.planId, planVersion: current.planVersion, planLivemode: current.livemode };
  await db
    .update(users)
    .set({ planId: held.planId, planVersion: held.planVersion, planLivemode: held.planLivemode })
    .where(eq(users.id, userId));
}

/** The subscription id an invoice event points at, if it points at one. */
function subscriptionIdOnInvoice(object: Record<string, unknown>): string | null {
  const direct = object.subscription;
  if (typeof direct === "string" && direct !== "") return direct;
  // Newer API versions nest it on the invoice's parent record.
  const parent = object.parent as { subscription_details?: { subscription?: unknown } } | undefined;
  const nested = parent?.subscription_details?.subscription;
  return typeof nested === "string" && nested !== "" ? nested : null;
}

/**
 * **Apply one verified Stripe event.**
 *
 * The caller has already verified the signature, and `event.mode` is the
 * mode of the secret that did. This is everything after that, and it is
 * written so that "what happens on a redelivery" is one branch at the top
 * rather than a property each handler has to preserve.
 */
export async function applyStripeEvent(
  event: VerifiedStripeEvent,
  now: Date = new Date(),
): Promise<WebhookOutcome> {
  if (!HANDLED.has(event.type)) return { applied: false, note: "ignored" };

  // **The claim comes before the work.** A redelivery stops here having done
  // nothing, which is what makes idempotency a property of the endpoint rather
  // than of each handler.
  if (!(await claimEvent(event, now))) return { applied: false, note: "replay" };

  // **Every path below that RETURNS must stamp the claim**, or the next
  // delivery of this event is re-claimed and redone. `finish` is the one exit,
  // so that is a property of the function rather than of each branch.
  //
  // **The analytics send rides on it, after the stamp**: only an event that is
  // claimed, applied and finished tells Umami anything, so a replay (refused
  // above) and a throw (which never reaches here) send nothing.
  const finish = async (outcome: WebhookOutcome, written?: Written): Promise<WebhookOutcome> => {
    await completeEvent(event.id, now);
    if (written !== undefined) notifyAnalytics(event, written);
    return outcome;
  };

  const object = event.data.object;

  if (event.type === "checkout.session.completed") {
    const subscriptionId = object.subscription;
    if (typeof subscriptionId !== "string" || subscriptionId === "") {
      // A completed session in a mode that creates no subscription. Nothing
      // this product sells is such a thing today, and answering `ignored`
      // rather than throwing keeps a future one-off purchase from making this
      // endpoint retry forever. Stamped: there is nothing to retry.
      return finish({ applied: false, note: "ignored" });
    }
    // **Fetched from Stripe rather than read off the session.** The session
    // carries a subscription ID and none of its state, and reading state from
    // the object the browser's return was about is how a redirect becomes a
    // grant. This asks Stripe — in the event's own mode, since the other
    // mode's key has never heard of this subscription.
    const subscription = await retrieveSubscription(subscriptionId, event.mode);
    // The session is the one place the account id is stated outright, so an
    // attribution that would otherwise fail is rescued here — a subscription
    // created before `subscription_data.metadata` existed, for instance.
    const reference = parseCheckoutReference(
      typeof object.client_reference_id === "string" ? object.client_reference_id : null,
    );
    if (reference !== null) {
      subscription.metadata = {
        ...subscription.metadata,
        userId: reference.userId,
        planVersionRef: `${reference.planId}@v${reference.version}`,
      };
    }
    const written = await writeFrom(subscription, event, now);
    return finish(written.outcome, written);
  }

  if (event.type.startsWith("customer.subscription.")) {
    const written = await writeFrom(object as unknown as StripeSubscription, event, now);
    return finish(written.outcome, written);
  }

  // **A partial refund changes no state; a full one ends the subscription**
  // (M65 decision 6 for the analytics send, Mitchell 2026-12-12 for the
  // cancellation). Either way it is claimed and stamped, so a redelivery is
  // a replay.
  if (event.type === "charge.refunded") {
    const written = await handleRefund(event, object, now);
    return finish(written.outcome, written);
  }

  // Both invoice events: find the subscription they are about and reconcile it.
  const subscriptionId = subscriptionIdOnInvoice(object);
  if (subscriptionId === null) return finish({ applied: false, note: "ignored" });
  const subscription = await retrieveSubscription(subscriptionId, event.mode);
  const written = await writeFrom(subscription, event, now);
  const outcome = written.outcome;

  // **The decline's date, which only this event knows** (M21 link 6). The
  // subscription says `past_due`; it does not say when, and the window is
  // measured from the decline rather than from the period end. Written after
  // `writeFrom` so that the row exists to write it on.
  if (event.type === "invoice.payment_failed" && outcome.applied) {
    await anchorDecline(subscription.id, new Date(event.created * 1000));
  }
  return finish(outcome, written);
}

/**
 * **What a refund does** (Mitchell, 2026-12-12): a full refund ends Premium
 * access when it is issued and cancels renewal automatically; the account
 * and its data remain, and free access still works. That is the terms'
 * promise, and this is where it is kept.
 *
 * **Full means the charge's whole amount came back** (`amount_refunded`
 * reaches `amount`, including in steps: the delivery that completes it is
 * the one that cancels). A partial refund is recorded and sent to analytics
 * and changes nothing, which is what makes a goodwill part-refund, or a
 * duplicate charge corrected by refunding part of it, safe to issue without
 * ending the subscription it belongs to. The other side of that line is
 * worth stating plainly: fully refunding any one charge of a subscription,
 * a plan-change proration included, cancels that subscription. Keeping a
 * subscription while returning all of one charge is not a thing this
 * handler can tell apart from the refund the terms describe.
 *
 * **Which subscription is the invoice chain's answer, never the customer's.**
 * On the pinned API version a charge names no invoice, so the chain is
 * charge -> payment intent -> invoice payment -> invoice -> subscription.
 * Resolving by customer would be shorter and wrong: the customer id is
 * reused across a resubscription, so refunding the old subscription's last
 * charge would cancel the new one.
 *
 * **Stripe is cancelled first and the row is written from Stripe's answer**,
 * through the same `writeFrom` every other event uses, so entitlement ends
 * in this delivery rather than whenever `customer.subscription.deleted`
 * arrives. That event still comes and reconciles to the same state. A throw
 * anywhere in the chain leaves the claim unstamped, so Stripe's retry
 * redoes it; the cancel's idempotency key names the charge, so the retry is
 * the same cancellation. And a subscription Stripe already shows canceled
 * is written, not cancelled again, which covers the cancel that succeeded
 * while its response was lost.
 *
 * **A full refund this cannot place cancels nothing and, live, alerts.**
 * The money is back and Premium is still on, which only a person cancelling
 * by hand in Stripe can close, and the 200 means Stripe will not ask again.
 * Test mode stays quiet: the shared test account's refunds are other
 * deployments' traffic, as with every other unattributable test event. A
 * subscription already definitively over is neither: the refund of its last
 * charge is the ordinary end of a cancellation, recorded without an alert.
 */
async function handleRefund(
  event: VerifiedStripeEvent,
  charge: Record<string, unknown>,
  now: Date,
): Promise<Written> {
  const recorded = async (): Promise<Written> => {
    const outcome: WebhookOutcome = { applied: false, note: "recorded" };
    const userId = event.mode === "live" ? await accountOfCustomer(charge.customer) : null;
    return { outcome, userId, context: null };
  };

  const amount = charge.amount;
  const refunded = charge.amount_refunded;
  const full =
    typeof amount === "number" &&
    typeof refunded === "number" &&
    amount > 0 &&
    refunded >= amount;
  if (!full) return recorded();

  const chargeId = typeof charge.id === "string" && charge.id !== "" ? charge.id : null;
  const paymentIntent =
    typeof charge.payment_intent === "string" && charge.payment_intent !== ""
      ? charge.payment_intent
      : null;
  if (chargeId === null || paymentIntent === null) {
    alertRefundNotCancelled(event, chargeId, "names no payment intent to trace to an invoice");
    return recorded();
  }

  const invoiceId = await invoiceIdForPaymentIntent(paymentIntent, event.mode);
  if (invoiceId === null) {
    alertRefundNotCancelled(event, chargeId, "was paid against no invoice this can find");
    return recorded();
  }
  const subscriptionId = subscriptionIdOnInvoice(await retrieveInvoice(invoiceId, event.mode));
  if (subscriptionId === null) {
    alertRefundNotCancelled(event, chargeId, `paid invoice ${invoiceId}, which names no subscription`);
    return recorded();
  }

  const row = await subscriptionByStripeId(subscriptionId);
  if (row === null) {
    alertRefundNotCancelled(event, chargeId, `belongs to subscription ${subscriptionId}, which this database does not hold`);
    return recorded();
  }
  if (row.livemode !== (event.mode === "live")) {
    alertRefundNotCancelled(event, chargeId, `belongs to subscription ${subscriptionId}, which is held in the other mode`);
    return recorded();
  }
  if (typeof charge.customer === "string" && charge.customer !== row.stripeCustomerId) {
    alertRefundNotCancelled(event, chargeId, `names a different customer than subscription ${subscriptionId} holds`);
    return recorded();
  }
  // Already over: nothing renews and nothing confers, so there is nothing
  // for this refund to end. The resubscription beside it is a different
  // subscription and is not this refund's to cancel.
  if (row.status === "canceled" || row.status === "unpaid" || row.status === "incomplete_expired") {
    return recorded();
  }

  const current = await retrieveSubscription(subscriptionId, event.mode);
  if (current.status === "canceled") return writeFrom(current, event, now);
  const canceled = await cancelSubscription(
    subscriptionId,
    event.mode,
    `refund-cancel:${chargeId}`,
  );
  return writeFrom(canceled, event, now);
}

/**
 * A live full refund that cancelled nothing is money back with Premium still
 * on, and only a hand cancellation in Stripe closes it. Fixed message, ids
 * in tags, for the grouping reason `alertDropped` gives.
 */
function alertRefundNotCancelled(
  event: VerifiedStripeEvent,
  chargeId: string | null,
  why: string,
): void {
  if (event.mode !== "live") return;
  console.error(
    `Stripe live event ${event.id} (${event.type}) full refund of charge ${chargeId ?? "unknown"} cancelled nothing: it ${why}`,
  );
  Sentry.captureMessage("Stripe full refund did not cancel a subscription", {
    level: "error",
    tags: {
      stripe_mode: event.mode,
      stripe_event_id: event.id,
      stripe_event_type: event.type,
      stripe_charge_id: chargeId ?? "unknown",
    },
    extra: { why },
    fingerprint: ["stripe-refund-not-cancelled", chargeId ?? event.id],
  });
}

/** The account a Stripe customer id belongs to in live mode, if this database has it. */
async function accountOfCustomer(customer: unknown): Promise<string | null> {
  if (typeof customer !== "string" || customer === "") return null;
  const [row] = await db
    .select({ userId: stripeCustomers.userId })
    .from(stripeCustomers)
    .where(and(eq(stripeCustomers.customerId, customer), eq(stripeCustomers.livemode, true)))
    .limit(1);
  return row?.userId ?? null;
}

/**
 * Tell Umami what a finished delivery did (M65 decisions 5 and 6, ADR-094 §5).
 *
 * **Live only**: the verifying secret decides, and the business sees nothing
 * of test mode (ADR-076). **A state change must have applied**: a `stale`
 * subscription event moved nothing, so it is no plan change. A payment is the
 * exception, since an invoice that lost the ordering race was still paid, so
 * it needs only an account. Never throws: the row is stamped, and a throw here
 * would answer 500 for a delivery whose retry is now a replay, losing nothing
 * but turning a delivered event into an alert.
 */
function notifyAnalytics(event: VerifiedStripeEvent, written: Written): void {
  if (event.mode !== "live" || written.userId === null) return;
  if (event.type !== "invoice.payment_succeeded" && event.type !== "charge.refunded" && !written.outcome.applied) {
    return;
  }
  try {
    const analytics = analyticsForStripeEvent(event, written.context);
    if (analytics !== null) sendEventForAccount(analytics, written.userId);
    // **From whichever write moved `plan_id`, not from the event type**: a plan
    // change's `.updated` and its invoice arrive in either order, and the
    // context's `previousPlan` is the plan the write itself replaced.
    const changed = planChangedEvent(event, written.context);
    if (changed !== null) sendEventForAccount(changed, written.userId);
  } catch (error) {
    // A constant prefix, and the message as its own argument with line breaks
    // removed (CodeQL only counts removal, not a space, as a barrier). The event
    // type is left out: the send's own error already names what it was sending.
    console.warn(
      "[analytics] Stripe event not sent:",
      (error instanceof Error ? error.message : String(error)).replace(/[\r\n]/g, ""),
    );
  }
}

/**
 * Stamp the decline this grace window is measured from, without moving one that
 * is already set.
 *
 * Stripe retries a failed invoice several times over about two weeks, and every
 * retry that fails is another `invoice.payment_failed`. Letting the second one
 * move the anchor would restart the three days on each retry, which is a
 * subscription that never lapses — the defect is invisible because everything
 * looks like it is working.
 */
async function anchorDecline(stripeSubscriptionId: string, declinedAt: Date): Promise<void> {
  await db
    .update(subscriptions)
    .set({ pastDueSince: declinedAt })
    .where(
      and(
        eq(subscriptions.stripeSubscriptionId, stripeSubscriptionId),
        eq(subscriptions.status, "past_due"),
        isNull(subscriptions.pastDueSince),
      ),
    );
}
