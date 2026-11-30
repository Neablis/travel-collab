// What a Stripe delivery tells Umami (M65 decisions 5 and 6, ADR-094 §5). Pure:
// the webhook decides *whether* to send (live, newly claimed, applied); this
// decides *what*, so the amounts and names are testable without a database.

import type { ServerEvent } from "@/lib/analyticsEvents";

/**
 * The slice of a verified Stripe event this module reads. Declared here, not
 * imported from billing: billing's webhook imports this file, so importing
 * `VerifiedStripeEvent` back closed a `server/analytics` <-> `server/billing`
 * folder cycle (`pnpm arch`). A `VerifiedStripeEvent` is assignable to it.
 */
export interface StripeEventForAnalytics {
  type: string;
  data: { object: Record<string, unknown>; previous_attributes?: { amount_refunded?: unknown } };
}

/** What the webhook knows about the account an event resolved to. */
export interface StripeAccountContext {
  /** The plan the subscription pins after this event. */
  plan: string;
  /** The plan the account's subscription row held before it, or null if it had none. */
  previousPlan: string | null;
}

// Stripe amounts are in the currency's smallest unit. These carry no minor
// unit, and the next set has three decimals; every other currency has two.
const ZERO_DECIMAL = new Set(["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf"]);
const THREE_DECIMAL = new Set(["bhd", "jod", "kwd", "omr", "tnd"]);

/** An amount Stripe sent in minor units, as major units. */
export function majorUnits(minor: number, currency: string): number {
  const code = currency.toLowerCase();
  if (ZERO_DECIMAL.has(code)) return minor;
  return THREE_DECIMAL.has(code) ? minor / 1000 : minor / 100;
}

function money(minor: unknown, currency: unknown): { revenue: number; currency: string } | null {
  if (typeof minor !== "number" || !Number.isFinite(minor) || typeof currency !== "string" || currency === "") {
    return null;
  }
  return { revenue: majorUnits(minor, currency), currency: currency.toUpperCase() };
}

/**
 * The amount a `charge.refunded` newly refunded. `amount_refunded` is the
 * charge's running total, so when Stripe says what it was before
 * (`previous_attributes`) only the difference is this refund.
 */
function refundedNow(event: StripeEventForAnalytics): number | null {
  const object = event.data.object;
  const total = object.amount_refunded;
  if (typeof total !== "number") return null;
  const previous = event.data.previous_attributes?.amount_refunded;
  return typeof previous === "number" ? total - previous : total;
}

/**
 * `plan-changed`, when the write behind this event replaced one plan with
 * another. Separate from `analyticsForStripeEvent` because it is not a property
 * of the event type: a plan change's `.updated` and its invoice arrive in either
 * order, and the invoice may be the one that moves the plan, alongside its
 * `payment`. A purchase and a cancellation are their own events, and a renewal
 * (same plan) is no news.
 */
export function planChangedEvent(event: StripeEventForAnalytics, account: StripeAccountContext | null): ServerEvent | null {
  if (event.type === "checkout.session.completed" || event.type === "customer.subscription.deleted") return null;
  if (account === null || account.previousPlan === null || account.previousPlan === account.plan) return null;
  return { name: "plan-changed", data: { plan: account.plan } };
}

/**
 * The analytics event for a Stripe event, or null when it earns none (a $0
 * invoice, an event type Umami has no name for). `account` is absent for
 * `charge.refunded`, which names no plan.
 */
export function analyticsForStripeEvent(
  event: StripeEventForAnalytics,
  account: StripeAccountContext | null,
): ServerEvent | null {
  const object = event.data.object;
  switch (event.type) {
    case "invoice.payment_succeeded": {
      const paid = money(object.amount_paid, object.currency);
      // A trial or a fully credited invoice moves no money.
      if (paid === null || paid.revenue <= 0 || account === null) return null;
      return { name: "payment", data: { ...paid, plan: account.plan } };
    }
    case "checkout.session.completed":
      return account === null ? null : { name: "subscription-started", data: { plan: account.plan } };
    case "customer.subscription.deleted":
      return account === null ? null : { name: "subscription-canceled", data: { plan: account.plan } };
    case "charge.refunded": {
      const minor = refundedNow(event);
      const refunded = minor === null ? null : money(minor, object.currency);
      if (refunded === null || refunded.revenue <= 0) return null;
      return { name: "refund", data: { revenue: -refunded.revenue, currency: refunded.currency } };
    }
    default:
      return null;
  }
}
