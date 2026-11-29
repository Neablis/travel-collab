import { describe, expect, it } from "vitest";
import { EVENT_PAYLOAD_KEYS } from "@/lib/analyticsEvents";
import type { VerifiedStripeEvent } from "@/server/billing/signature";
import { analyticsForStripeEvent, majorUnits, planChangedEvent } from "./stripe";

function stripeEvent(type: string, object: Record<string, unknown>): VerifiedStripeEvent {
  return { id: "evt_1", type, created: 1, livemode: true, data: { object }, mode: "live" };
}

const account = { plan: "plus", previousPlan: "plus" };

describe("majorUnits", () => {
  it("divides by 100, except for a currency with no minor unit", () => {
    expect(majorUnits(900, "usd")).toBe(9);
    expect(majorUnits(1999, "EUR")).toBe(19.99);
    expect(majorUnits(900, "jpy")).toBe(900);
    expect(majorUnits(1500, "KWD")).toBe(1.5);
  });
});

describe("analyticsForStripeEvent", () => {
  it("maps a paid invoice to a payment in major units, currency upper-cased", () => {
    expect(analyticsForStripeEvent(stripeEvent("invoice.payment_succeeded", { amount_paid: 900, currency: "usd" }), account)).toEqual({
      name: "payment",
      data: { revenue: 9, currency: "USD", plan: "plus" },
    });
  });

  it("sends no payment for a $0 invoice or one with no amount", () => {
    expect(analyticsForStripeEvent(stripeEvent("invoice.payment_succeeded", { amount_paid: 0, currency: "usd" }), account)).toBeNull();
    expect(analyticsForStripeEvent(stripeEvent("invoice.payment_succeeded", { currency: "usd" }), account)).toBeNull();
  });

  it("maps a refund to a negative revenue, and only the newly refunded part", () => {
    const refund = stripeEvent("charge.refunded", { amount_refunded: 900, currency: "usd" });
    expect(analyticsForStripeEvent(refund, null)).toEqual({ name: "refund", data: { revenue: -9, currency: "USD" } });
    const second = { ...refund, data: { ...refund.data, previous_attributes: { amount_refunded: 400 } } };
    expect(analyticsForStripeEvent(second, null)).toEqual({ name: "refund", data: { revenue: -5, currency: "USD" } });
  });

  it("reports a plan change only when the plan differs, from an update or an invoice, never a purchase", () => {
    const upgraded = { plan: "premium", previousPlan: "plus" };
    for (const type of ["customer.subscription.updated", "invoice.payment_succeeded"]) {
      expect(planChangedEvent(stripeEvent(type, {}), account)).toBeNull();
      expect(planChangedEvent(stripeEvent(type, {}), upgraded)).toEqual({ name: "plan-changed", data: { plan: "premium" } });
    }
    expect(planChangedEvent(stripeEvent("customer.subscription.updated", {}), { plan: "plus", previousPlan: null })).toBeNull();
    expect(planChangedEvent(stripeEvent("checkout.session.completed", {}), upgraded)).toBeNull();
  });

  it("reports a cancellation always", () => {
    expect(analyticsForStripeEvent(stripeEvent("customer.subscription.deleted", {}), account)).toEqual({
      name: "subscription-canceled",
      data: { plan: "plus" },
    });
  });

  it("names only events the closed list carries", () => {
    const types = ["invoice.payment_succeeded", "checkout.session.completed", "customer.subscription.deleted"];
    for (const type of types) {
      const sent = analyticsForStripeEvent(stripeEvent(type, { amount_paid: 100, currency: "usd" }), account);
      expect(Object.keys(EVENT_PAYLOAD_KEYS)).toContain(sent!.name);
    }
    expect(analyticsForStripeEvent(stripeEvent("invoice.payment_failed", {}), account)).toBeNull();
  });
});
