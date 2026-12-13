// **The Billing module's store** (M21 link 1).
//
// Reads are open to anything that needs to know what an account pays for.
// **Writes are the webhook's alone** (M21 link 4) — every write function here
// is called from exactly one place, and `billing.soleWriter.test.ts` is what
// keeps that true as the tree grows.
//
// **This module imports no plan file and no resolver**, and that is structural
// rather than tidy: the Entitlements resolver reads a subscription's standing
// to decide whether a lapse has happened (M21 link 5's *lapses through M20's
// existing resolver*), so Billing depending on Entitlements would close a
// cycle. What crosses that seam is a `planId` + `planVersion` pin and a status
// — references, never resolved terms, which is ADR-045 rule 1 pointed the
// other way.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { CONFERRING_STATUSES, type PlanId, type SubscriptionStatus } from "@tc/contracts";
import { db, type Queryable } from "@/server/db/client";
import { subscriptions } from "@/server/db/schema";

/** One row, as read back. */
export type SubscriptionRow = typeof subscriptions.$inferSelect;

/**
 * The statuses a subscription can still leave without ending: every status
 * except the terminal `canceled` and `incomplete_expired`.
 *
 * Wider than `CONFERRING_STATUSES` on purpose. `incomplete` confers nothing
 * today and becomes `active` when its first invoice is paid; `unpaid`
 * revives when the outstanding invoice is paid; `paused` resumes once a
 * payment method arrives. Anything that must stop a subscription renewing
 * (closing an account, and the webhook guard behind it) has to name these
 * too, or the revival renews under an account nobody can sign in to cancel.
 */
export const NON_TERMINAL_STATUSES: readonly SubscriptionStatus[] = [
  "incomplete",
  "trialing",
  "active",
  "past_due",
  "unpaid",
  "paused",
];

/**
 * The subscription an account is on, or `null`.
 *
 * **Newest first, and one answer.** An account can accumulate rows — cancel in
 * March, resubscribe in June — and the question every caller is asking is
 * "what is this account on now", not "what has it ever been on". A conferring
 * row wins over a dead one regardless of age, because a resubscription can be
 * created before the cancelled one's period has finished and the newer row is
 * not always the live one.
 */
export async function subscriptionFor(userId: string): Promise<SubscriptionRow | null> {
  const rows = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.userId, userId))
    .orderBy(desc(subscriptions.createdAt));
  return rows.find((row) => CONFERRING_STATUSES.includes(row.status)) ?? rows[0] ?? null;
}

/**
 * `subscriptionFor` for many accounts in one read — the accounts table resolved
 * each row's entitlements with a read per account (Sentry's N+1). Each account
 * gets the row `subscriptionFor` would pick, by the same rule: a conferring
 * row first, else the newest. An account with none is absent.
 */
export async function subscriptionsFor(userIds: readonly string[]): Promise<Map<string, SubscriptionRow>> {
  if (userIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(subscriptions)
    .where(inArray(subscriptions.userId, [...userIds]))
    .orderBy(desc(subscriptions.createdAt));
  const byUser = new Map<string, SubscriptionRow[]>();
  for (const row of rows) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row]);
  return new Map(
    [...byUser].map(([userId, held]) => [
      userId,
      held.find((row) => CONFERRING_STATUSES.includes(row.status)) ?? held[0]!,
    ]),
  );
}

/**
 * Every subscription this account has ever had, newest first — the operator
 * account page's plan history (M36 link 3). The "what has it ever been on"
 * question `subscriptionFor` declines to answer.
 */
export async function subscriptionsOf(userId: string): Promise<SubscriptionRow[]> {
  return db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.userId, userId))
    .orderBy(desc(subscriptions.createdAt));
}

/**
 * Every **live-mode** subscription in a set of statuses — link 7's revenue
 * reads.
 *
 * Live only in every environment (ADR-076 §4): a test-mode subscription is
 * money nobody sent, so MRR, the underwater report and revenue by plan must
 * not see it. What an account may do is not a money read, and `subscriptionFor`
 * keeps reading both modes.
 */
export async function subscriptionsWithStatus(
  statuses: readonly SubscriptionStatus[],
): Promise<SubscriptionRow[]> {
  if (statuses.length === 0) return [];
  return db
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.livemode, true), inArray(subscriptions.status, [...statuses])));
}

/** The row a Stripe subscription id names, if this deployment has seen it. */
export async function subscriptionByStripeId(
  stripeSubscriptionId: string,
  tx: Queryable = db,
): Promise<SubscriptionRow | null> {
  const rows = await tx
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.stripeSubscriptionId, stripeSubscriptionId))
    .limit(1);
  return rows[0] ?? null;
}

/** What the webhook has reconciled out of one Stripe event. */
export interface SubscriptionFacts {
  userId: string;
  stripeCustomerId: string;
  stripeSubscriptionId: string;
  /** The Stripe mode the event came from (ADR-076 §1). */
  livemode: boolean;
  planId: PlanId;
  planVersion: number;
  status: SubscriptionStatus;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  pastDueSince: Date | null;
  /** Stripe's `created` on the event these facts came from. */
  eventAt: Date;
}

/**
 * **Write what one event says, if it is not older than what we already
 * applied** (M21 link 4's ordering tolerance).
 *
 * Events arrive out of order. The defence is a comparison against
 * `last_event_at` in the UPDATE's own WHERE clause rather than a read followed
 * by a write, so two deliveries landing on two serverless instances at the same
 * moment cannot both pass a check and then both write.
 *
 * Returns whether anything was written, which is what the webhook reports, and
 * the plan the row held when it was (null for a new row or a stale event).
 */
export async function applySubscriptionFacts(
  facts: SubscriptionFacts,
  now: Date = new Date(),
  tx: Queryable = db,
): Promise<{ applied: boolean; reason: "written" | "stale"; previousPlanId: PlanId | null }> {
  const existing = await subscriptionByStripeId(facts.stripeSubscriptionId, tx);
  if (existing === null) {
    await tx.insert(subscriptions).values({
      id: crypto.randomUUID(),
      userId: facts.userId,
      stripeCustomerId: facts.stripeCustomerId,
      stripeSubscriptionId: facts.stripeSubscriptionId,
      livemode: facts.livemode,
      planId: facts.planId,
      planVersion: facts.planVersion,
      status: facts.status,
      currentPeriodEnd: facts.currentPeriodEnd,
      cancelAtPeriodEnd: facts.cancelAtPeriodEnd,
      pastDueSince: facts.pastDueSince,
      lastEventAt: facts.eventAt,
      createdAt: now,
      updatedAt: now,
    });
    return { applied: true, reason: "written", previousPlanId: null };
  }

  // **The comparison is in the UPDATE and nowhere else**, which is not merely
  // tidier — it is the only version that is correct. There used to be a read
  // of `existing.lastEventAt` here as well, returning early on a stale event,
  // and it was redundant in the ordinary case and wrong in the interesting one:
  // between that read and this statement another instance can apply a newer
  // event, and only the database can settle that. Red-first found it as a
  // SURVIVED mutation — defeating the in-memory check changed no test outcome,
  // because the WHERE clause below was doing the work either way. Two guards
  // where one is load-bearing is one guard plus a thing that can drift.
  //
  // **Raw SQL because it must also say what the plan WAS**, which `RETURNING`
  // cannot (it returns the new row). The CTE locks the row (`FOR UPDATE`) and
  // reads `plan_id` under that lock, so of two concurrent writes exactly one
  // sees the old plan and the other sees the plan the first wrote. A plan
  // change's two events (`.updated` and the always_invoice invoice) can land in
  // either order, and whichever really moves the plan is the one that must
  // report it (M65 decision 5).
  //
  // **`<=` and not `<`.** Two Stripe events can share a second, and dropping
  // the second would lose a real transition — a payment that failed and was
  // retried inside the same second is exactly the sequence this milestone
  // cares about. The cost is that two same-second events apply in arrival
  // order; the cost of the tighter comparison is losing one of them.
  const result = await tx.execute<{ previous_plan_id: PlanId }>(sql`
    WITH prior AS (
      SELECT id, plan_id FROM subscriptions
      WHERE stripe_subscription_id = ${facts.stripeSubscriptionId}
      FOR UPDATE
    )
    UPDATE subscriptions s SET
      status = ${facts.status},
      plan_id = ${facts.planId},
      plan_version = ${facts.planVersion},
      current_period_end = ${facts.currentPeriodEnd?.toISOString() ?? null}::timestamptz,
      cancel_at_period_end = ${facts.cancelAtPeriodEnd},
      past_due_since = ${facts.pastDueSince?.toISOString() ?? null}::timestamptz,
      stripe_customer_id = ${facts.stripeCustomerId},
      last_event_at = ${facts.eventAt.toISOString()}::timestamptz,
      updated_at = ${now.toISOString()}::timestamptz
    FROM prior
    WHERE s.id = prior.id AND s.last_event_at <= ${facts.eventAt.toISOString()}::timestamptz
    RETURNING prior.plan_id AS previous_plan_id
  `);

  const row = result.rows[0];
  return row !== undefined
    ? { applied: true, reason: "written", previousPlanId: row.previous_plan_id }
    : { applied: false, reason: "stale", previousPlanId: null };
}
