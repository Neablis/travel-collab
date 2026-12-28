// **The three mandatory properties, against a real database** (M21 link 4).
//
// Each of them is a gate box, and each is worded so that inspection does not
// satisfy it: *"the same event delivered twice applies once — proven by
// replaying a real captured event, not by inspection"*, and *"events applied
// out of order converge to the correct state"*. Both are claims about what two
// writes do to one row, so both need rows.
//
// Stripe itself is mocked here and only at its edge: `retrieveSubscription` is
// the one call these paths make, and what is being tested is everything after
// it. The signature is unit-tested next door; interop with the real Stripe is
// the gate walk's, and nothing here pretends otherwise.
//
// No `beforeEach` truncation: every test mints its own ids, the same isolation
// strategy as the sibling suites.
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/server/db/client";
import { billingEvents, stripeCustomers, subscriptions, users } from "@/server/db/schema";
import { upsertUser } from "@/server/identity/users";
import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { captureAnalytics } from "@/test-support/analytics";
import { fakeStripeKey, otherFakeStripeKey, signStripePayload } from "@/test-support/stripeSignature";
import type { StripeMode } from "./config";
import type { StripeSubscription } from "./stripeApi";

const retrieveSubscription = vi.fn<(id: string, mode: StripeMode) => Promise<StripeSubscription>>();
const updateSubscription = vi.fn(async (..._args: unknown[]) => ({}));
const cancelSubscription =
  vi.fn<(id: string, mode: StripeMode, idempotencyKey: string) => Promise<StripeSubscription>>();
const invoiceIdForPaymentIntent =
  vi.fn<(paymentIntentId: string, mode: StripeMode) => Promise<string | null>>();
const retrieveInvoice = vi.fn<(id: string, mode: StripeMode) => Promise<Record<string, unknown>>>();
vi.mock("./stripeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./stripeApi")>()),
  retrieveSubscription: (id: string, mode: StripeMode) => retrieveSubscription(id, mode),
  cancelSubscription: (id: string, mode: StripeMode, idempotencyKey: string) =>
    cancelSubscription(id, mode, idempotencyKey),
  invoiceIdForPaymentIntent: (paymentIntentId: string, mode: StripeMode) =>
    invoiceIdForPaymentIntent(paymentIntentId, mode),
  retrieveInvoice: (id: string, mode: StripeMode) => retrieveInvoice(id, mode),
  updateSubscription: (...args: unknown[]) => updateSubscription(...args),
}));
const captureMessage = vi.fn();
vi.mock("@sentry/nextjs", () => ({
  captureMessage: (...args: unknown[]) => captureMessage(...args),
  captureException: () => undefined,
}));

const { applyStripeEvent } = await import("./webhook");
const { standingOf } = await import("./standing");
const { applySubscriptionFacts, subscriptionFor } = await import("./subscriptions");
const { entitlementsFor } = await import("@/server/entitlements/resolver");
const { POST } = await import("@/app/api/stripe/webhook/route");

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date("2026-10-01T12:00:00.000Z");

async function makeAccount(): Promise<string> {
  const id = `dev-${randomUUID()}`;
  await upsertUser({ id, email: null, name: null, image: null });
  return id;
}

function subscription(over: Partial<StripeSubscription> & { id: string; userId: string }): StripeSubscription {
  const { userId, ...rest } = over;
  return {
    customer: `cus_${userId}`,
    status: "active",
    cancel_at_period_end: false,
    current_period_end: Math.floor((T0.getTime() + 30 * DAY) / 1000),
    metadata: { userId, planVersionRef: "plus@v1" },
    ...rest,
  };
}

// A subscription this deployment's own checkout created, which is the only
// kind a test-mode delivery beside a live pair may apply.
function fromHere(over: Partial<StripeSubscription> & { id: string; userId: string }): StripeSubscription {
  const sub = subscription(over);
  return { ...sub, metadata: { ...sub.metadata, deploymentOrigin: deploymentOrigin() } };
}

// Live, as verified by the live secret: what `constructStripeEvent` hands on
// for a live delivery. The route cases below go through the signature instead.
function event(type: string, object: unknown, at: Date, id = `evt_${randomUUID()}`) {
  return {
    id,
    type,
    created: Math.floor(at.getTime() / 1000),
    livemode: true,
    data: { object: object as Record<string, unknown> },
    mode: "live" as const,
  };
}

beforeEach(() => {
  retrieveSubscription.mockReset();
  cancelSubscription.mockReset();
  invoiceIdForPaymentIntent.mockReset();
  retrieveInvoice.mockReset();
  updateSubscription.mockReset();
  updateSubscription.mockResolvedValue({});
  captureMessage.mockReset();
});

describe("a purchase", () => {
  it("grants the plan the session names, and only when the webhook says so", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    retrieveSubscription.mockResolvedValue(subscription({ id: subId, userId }));

    // **The state before.** A completed checkout and a returned browser have
    // already happened at this point in a real flow, and neither of them
    // touched this: a redirect is a hint, never a grant.
    const [before] = await db.select().from(users).where(eq(users.id, userId));
    expect(before!.planId).toBe("free");

    const outcome = await applyStripeEvent(
      event("checkout.session.completed", {
        id: "cs_1",
        subscription: subId,
        client_reference_id: `${userId}|plus@v1`,
      }, T0),
      T0,
    );

    expect(outcome).toEqual({ applied: true, note: "written" });
    const [after] = await db.select().from(users).where(eq(users.id, userId));
    expect(after!.planId).toBe("plus");
    expect(after!.planVersion).toBe(1);
    const row = await subscriptionFor(userId);
    expect(row).toMatchObject({ status: "active", planId: "plus", stripeSubscriptionId: subId });
  });

  // **The session carries a subscription ID and none of its state.** Reading
  // state off the object the browser's return was about is precisely how a
  // redirect becomes a grant; this asks Stripe instead.
  it("asks Stripe what the subscription is rather than believing the session", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    retrieveSubscription.mockResolvedValue(subscription({ id: subId, userId, status: "incomplete" }));

    await applyStripeEvent(
      event("checkout.session.completed", {
        id: "cs_2",
        subscription: subId,
        client_reference_id: `${userId}|plus@v1`,
        // A forged claim on the session object. Nothing reads it.
        status: "complete",
        plan: "premium",
      }, T0),
      T0,
    );

    expect(retrieveSubscription).toHaveBeenCalledWith(subId, "live");
    const row = await subscriptionFor(userId);
    expect(row!.status).toBe("incomplete");
    // `incomplete` is not a conferring status, so nothing was granted.
    expect(standingOf(row!, T0).conferring).toBe(false);
  });

  it("writes nothing for a subscription it cannot attribute to an account", async () => {
    const subId = `sub_${randomUUID()}`;
    retrieveSubscription.mockResolvedValue({
      ...subscription({ id: subId, userId: "nobody" }),
      metadata: {},
    });
    const outcome = await applyStripeEvent(
      event("checkout.session.completed", { id: "cs_3", subscription: subId, client_reference_id: null }, T0),
      T0,
    );
    expect(outcome).toEqual({ applied: false, note: "unattributable" });
    expect(await db.select().from(subscriptions).where(eq(subscriptions.stripeSubscriptionId, subId))).toEqual([]);
    // A live event is money, so dropping one is never quiet.
    expect(captureMessage).toHaveBeenCalledWith(
      "Stripe event dropped",
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ stripe_subscription_id: subId }) }),
    );
  });

  // `subscriptions.user_id` has no foreign key, so this is the only thing
  // between a stray event and an orphan row.
  it("writes nothing for a subscription naming an account that does not exist", async () => {
    const subId = `sub_${randomUUID()}`;
    const evt = event("customer.subscription.created", subscription({ id: subId, userId: `dev-${randomUUID()}` }), T0);
    expect(await applyStripeEvent(evt, T0)).toEqual({ applied: false, note: "unattributable" });
    expect(await db.select().from(subscriptions).where(eq(subscriptions.stripeSubscriptionId, subId))).toEqual([]);
    expect(captureMessage).toHaveBeenCalledWith(
      "Stripe event dropped",
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ stripe_subscription_id: subId }) }),
    );
  });
});

// **A live event that places nothing is an alert** (PR 476 review round 3,
// findings 2 and 3): the 200 means Stripe never redelivers it.
describe("a live event dropped", () => {
  it("alerts when its subscription has a status this build does not know", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    const evt = event("customer.subscription.created", subscription({ id: subId, userId, status: "suspended" }), T0);

    expect(await applyStripeEvent(evt, T0)).toEqual({ applied: false, note: "ignored" });
    expect(captureMessage).toHaveBeenCalledWith(
      "Stripe event dropped",
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ stripe_subscription_id: subId }) }),
    );
  });

  // Sentry groups by message, so an event id in it would open one issue per
  // event for what is one subscription's problem.
  it("raises one message for every event of the same subscription, the event ids beside it", async () => {
    const subId = `sub_${randomUUID()}`;
    const sub = subscription({ id: subId, userId: `dev-${randomUUID()}` });
    const first = event("customer.subscription.created", sub, T0);
    const second = event("customer.subscription.updated", sub, new Date(T0.getTime() + DAY));

    await applyStripeEvent(first, T0);
    await applyStripeEvent(second, T0);

    expect(captureMessage).toHaveBeenCalledTimes(2);
    const [firstCall, secondCall] = captureMessage.mock.calls;
    expect(secondCall![0]).toBe(firstCall![0]);
    expect(firstCall![1]).toMatchObject({
      tags: { stripe_event_id: first.id },
      fingerprint: ["stripe-event-dropped", subId],
    });
    expect(secondCall![1]).toMatchObject({
      tags: { stripe_event_id: second.id },
      fingerprint: ["stripe-event-dropped", subId],
    });
  });

  // The other direction of the cross-mode guard (PR 476 review round 4,
  // finding 2): a live event must not take over a row a test checkout made.
  it("writes nothing to a test subscription this database holds, and alerts", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    await applySubscriptionFacts(
      {
        userId,
        stripeCustomerId: `cus_${userId}`,
        stripeSubscriptionId: subId,
        livemode: false,
        planId: "plus",
        planVersion: 1,
        status: "active",
        currentPeriodEnd: new Date(T0.getTime() + 30 * DAY),
        cancelAtPeriodEnd: false,
        pastDueSince: null,
        eventAt: T0,
      },
      T0,
    );
    const evt = event(
      "customer.subscription.updated",
      { ...subscription({ id: subId, userId }), cancel_at_period_end: true },
      new Date(T0.getTime() + DAY),
    );

    expect(await applyStripeEvent(evt, T0)).toEqual({ applied: false, note: "unattributable" });
    expect(await subscriptionFor(userId)).toMatchObject({ livemode: false, cancelAtPeriodEnd: false });
    expect(captureMessage).toHaveBeenCalledWith(
      "Stripe event dropped",
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ stripe_event_id: evt.id }) }),
    );
  });
});

// **Every row says its Stripe mode** (ADR-076 §1, §3): the mode of the secret
// that verified the delivery. The held plan's mode is the mode of the
// subscription that confers it.
describe("the Stripe mode", () => {
  it("records the event, the subscription and the held plan as live", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    const evt = event("customer.subscription.created", subscription({ id: subId, userId }), T0);
    expect(await applyStripeEvent(evt, T0)).toEqual({ applied: true, note: "written" });

    const [claim] = await db.select().from(billingEvents).where(eq(billingEvents.id, evt.id));
    expect(claim!.livemode).toBe(true);
    expect((await subscriptionFor(userId))!.livemode).toBe(true);
    const [account] = await db.select().from(users).where(eq(users.id, userId));
    expect(account!.planLivemode).toBe(true);
  });

  it("takes the held plan's mode from the subscription that confers it", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    await applySubscriptionFacts(
      {
        userId,
        stripeCustomerId: `cus_${userId}`,
        stripeSubscriptionId: subId,
        livemode: false,
        planId: "plus",
        planVersion: 1,
        status: "active",
        currentPeriodEnd: new Date(T0.getTime() + 30 * DAY),
        cancelAtPeriodEnd: false,
        pastDueSince: null,
        eventAt: T0,
      },
      T0,
    );

    // A live event on another, ended subscription moves the held plan without
    // conferring it, so its own mode cannot be what the held plan says.
    const later = new Date(T0.getTime() + 60_000);
    const ended = subscription({ id: `sub_${randomUUID()}`, userId, status: "canceled" });
    await applyStripeEvent(event("customer.subscription.deleted", ended, later), later);
    const [held] = await db.select().from(users).where(eq(users.id, userId));
    expect(held).toMatchObject({ planId: "plus", planLivemode: false });

    // A fall to `free` is live, whatever the subscription that ended was.
    const end = new Date(T0.getTime() + 120_000);
    await applyStripeEvent(
      {
        ...event("customer.subscription.deleted", subscription({ id: subId, userId, status: "canceled" }), end),
        livemode: false,
        mode: "test",
      },
      end,
    );
    const [fell] = await db.select().from(users).where(eq(users.id, userId));
    expect(fell).toMatchObject({ planId: "free", planLivemode: true });
  });
});

// A broken optional test pair must not cost a single live delivery (PR 476
// review, finding 1).
describe("a live delivery while the test pair is half set", () => {
  beforeEach(() => {
    vi.stubEnv("STRIPE_SECRET_KEY", fakeStripeKey("sk_live"));
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", fakeStripeKey("whsec"));
    vi.stubEnv("STRIPE_TEST_SECRET_KEY", fakeStripeKey("sk_test"));
    vi.stubEnv("STRIPE_TEST_WEBHOOK_SECRET", "");
    return () => vi.unstubAllEnvs();
  });

  it("is applied", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    const rawBody = JSON.stringify({
      id: `evt_${randomUUID()}`,
      type: "customer.subscription.created",
      created: Math.floor(Date.now() / 1000),
      livemode: true,
      data: { object: subscription({ id: subId, userId }) },
    });
    const response = await POST(
      new Request("http://localhost/api/stripe/webhook", {
        method: "POST",
        headers: { "stripe-signature": signStripePayload(rawBody, fakeStripeKey("whsec"), new Date()) },
        body: rawBody,
      }),
    );
    expect(response.status).toBe(200);
    const [account] = await db.select().from(users).where(eq(users.id, userId));
    expect(account!.planId).toBe("plus");
  });
});

// **Through the route, signed** (ADR-076 §5): a deployment with both pairs,
// and deliveries signed the way Stripe signs them.
describe("a delivery signed with the test secret", () => {
  const TEST_SECRET = otherFakeStripeKey("whsec");

  beforeEach(() => {
    vi.stubEnv("STRIPE_SECRET_KEY", fakeStripeKey("sk_live"));
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", fakeStripeKey("whsec"));
    vi.stubEnv("STRIPE_TEST_SECRET_KEY", fakeStripeKey("sk_test"));
    vi.stubEnv("STRIPE_TEST_WEBHOOK_SECRET", TEST_SECRET);
    return () => vi.unstubAllEnvs();
  });

  function deliver(body: unknown, secret: string): Promise<Response> {
    const rawBody = JSON.stringify(body);
    return POST(
      new Request("http://localhost/api/stripe/webhook", {
        method: "POST",
        headers: { "stripe-signature": signStripePayload(rawBody, secret, new Date()) },
        body: rawBody,
      }),
    );
  }

  function signedEvent(type: string, object: unknown, livemode: boolean) {
    return {
      id: `evt_${randomUUID()}`,
      type,
      created: Math.floor(Date.now() / 1000),
      livemode,
      data: { object },
    };
  }

  // The gate box: *an event signed with the test secret but claiming
  // `livemode: true` is refused*, and refused before the claim, so not even
  // `billing_events` knows it arrived.
  it("is refused 400 mode-mismatch, writing nothing, when it says livemode: true", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    const evt = signedEvent("customer.subscription.created", subscription({ id: subId, userId }), true);

    const response = await deliver(evt, TEST_SECRET);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "mode-mismatch" });
    expect(await db.select().from(billingEvents).where(eq(billingEvents.id, evt.id))).toEqual([]);
    expect(
      await db.select().from(subscriptions).where(eq(subscriptions.stripeSubscriptionId, subId)),
    ).toEqual([]);
    const [account] = await db.select().from(users).where(eq(users.id, userId));
    expect(account!.planId).toBe("free");
  });

  it("buys a test-mode plan that confers, recorded as test throughout", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    retrieveSubscription.mockResolvedValue(fromHere({ id: subId, userId }));
    const evt = signedEvent(
      "checkout.session.completed",
      { id: "cs_test", subscription: subId, client_reference_id: `${userId}|plus@v1` },
      false,
    );

    const response = await deliver(evt, TEST_SECRET);

    expect(response.status).toBe(200);
    // Re-fetched with the test key: the live one has never heard of it.
    expect(retrieveSubscription).toHaveBeenCalledWith(subId, "test");
    const [claim] = await db.select().from(billingEvents).where(eq(billingEvents.id, evt.id));
    expect(claim!.livemode).toBe(false);
    expect((await subscriptionFor(userId))!.livemode).toBe(false);
    const [account] = await db.select().from(users).where(eq(users.id, userId));
    expect(account).toMatchObject({ planId: "plus", planLivemode: false });
    expect((await entitlementsFor(userId)).conferred.planId).toBe("plus");
  });

  // **Production's test endpoint hears the whole test account** (PR 476
  // review, finding 2): every local and preview checkout in it is delivered
  // here too, naming accounts this database does not have, or worse, does.
  it.each([
    ["no origin", {}],
    ["another deployment's origin", { deploymentOrigin: "https://some-preview.vercel.app" }],
  ])("records but applies nothing for a test checkout with %s", async (_what, origin) => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    const sub = subscription({ id: subId, userId });
    retrieveSubscription.mockResolvedValue({ ...sub, metadata: { ...sub.metadata, ...origin } });
    const evt = signedEvent(
      "checkout.session.completed",
      { id: "cs_test", subscription: subId, client_reference_id: `${userId}|plus@v1` },
      false,
    );

    const response = await deliver(evt, TEST_SECRET);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, applied: false, note: "unattributable" });
    const [claim] = await db.select().from(billingEvents).where(eq(billingEvents.id, evt.id));
    expect(claim!.appliedAt).not.toBeNull();
    expect(
      await db.select().from(subscriptions).where(eq(subscriptions.stripeSubscriptionId, subId)),
    ).toEqual([]);
    const [account] = await db.select().from(users).where(eq(users.id, userId));
    expect(account!.planId).toBe("free");
    // The whole test account's traffic arrives here, so these are not alerts.
    expect(captureMessage).not.toHaveBeenCalled();
  });

  // **A test subscription this database already holds is this deployment's**,
  // whatever its origin says: one bought on a production domain since renamed
  // (PR 476 review round 2, findings 1 and 2).
  it("keeps updating a test subscription this database already holds, origin or none", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    await applySubscriptionFacts(
      {
        userId,
        stripeCustomerId: `cus_${userId}`,
        stripeSubscriptionId: subId,
        livemode: false,
        planId: "plus",
        planVersion: 1,
        status: "active",
        currentPeriodEnd: new Date(T0.getTime() + 30 * DAY),
        cancelAtPeriodEnd: false,
        pastDueSince: null,
        eventAt: T0,
      },
      T0,
    );
    const evt = signedEvent(
      "customer.subscription.updated",
      { ...subscription({ id: subId, userId }), cancel_at_period_end: true },
      false,
    );

    const response = await deliver(evt, TEST_SECRET);

    expect(await response.json()).toEqual({ ok: true, applied: true, note: "written" });
    expect((await subscriptionFor(userId))!.cancelAtPeriodEnd).toBe(true);
  });

  // **A test secret never moves a live row** (PR 476 review round 3, finding
  // 1): the held-here bypass above would otherwise let a forged test body
  // cancel what a paying account holds, under a row that still says live.
  it("writes nothing to a live subscription this database holds, and alerts", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    await applySubscriptionFacts(
      {
        userId,
        stripeCustomerId: `cus_${userId}`,
        stripeSubscriptionId: subId,
        livemode: true,
        planId: "plus",
        planVersion: 1,
        status: "active",
        currentPeriodEnd: new Date(T0.getTime() + 30 * DAY),
        cancelAtPeriodEnd: false,
        pastDueSince: null,
        eventAt: T0,
      },
      T0,
    );
    const evt = signedEvent(
      "customer.subscription.updated",
      { ...subscription({ id: subId, userId }), status: "canceled", cancel_at_period_end: true },
      false,
    );

    const response = await deliver(evt, TEST_SECRET);

    expect(await response.json()).toEqual({ ok: true, applied: false, note: "unattributable" });
    expect(await subscriptionFor(userId)).toMatchObject({
      livemode: true,
      status: "active",
      cancelAtPeriodEnd: false,
    });
    expect(captureMessage).toHaveBeenCalledWith(
      "Stripe event dropped",
      expect.objectContaining({ level: "error", tags: expect.objectContaining({ stripe_event_id: evt.id }) }),
    );
  });

  it("writes nothing for a test checkout naming an account this database does not have", async () => {
    const userId = `dev-${randomUUID()}`;
    const subId = `sub_${randomUUID()}`;
    retrieveSubscription.mockResolvedValue(fromHere({ id: subId, userId }));
    const evt = signedEvent(
      "checkout.session.completed",
      { id: "cs_test", subscription: subId, client_reference_id: `${userId}|plus@v1` },
      false,
    );

    const response = await deliver(evt, TEST_SECRET);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, applied: false, note: "unattributable" });
    expect(
      await db.select().from(subscriptions).where(eq(subscriptions.stripeSubscriptionId, subId)),
    ).toEqual([]);
    expect(captureMessage).not.toHaveBeenCalled();
  });

  it("is a bad signature when neither secret signed it", async () => {
    const evt = signedEvent("customer.subscription.created", {}, false);
    const response = await deliver(evt, fakeStripeKey("sk_test"));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "bad-signature" });
  });
});

describe("the same event delivered twice", () => {
  it("applies once", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    const evt = event("customer.subscription.created", subscription({ id: subId, userId }), T0);

    const first = await applyStripeEvent(evt, T0);
    // **The real captured event, replayed byte for byte** — which is what
    // Stripe's own retry is. Not a second event that happens to look similar.
    const second = await applyStripeEvent(evt, new Date(T0.getTime() + 60_000));

    expect(first).toEqual({ applied: true, note: "written" });
    expect(second).toEqual({ applied: false, note: "replay" });

    const rows = await db.select().from(subscriptions).where(eq(subscriptions.userId, userId));
    expect(rows).toHaveLength(1);
    const claims = await db.select().from(billingEvents).where(eq(billingEvents.id, evt.id));
    expect(claims).toHaveLength(1);
  });

  // **The retry Stripe sends after a 500 must be able to do the work.**
  //
  // This test used to assert the opposite — that such a retry was swallowed as
  // a replay — and it pinned that as an accepted trade-off. It was not one:
  // a throw anywhere after the claim meant the event's effect was never applied
  // and no later delivery could apply it. For `checkout.session.completed`
  // that is terminal, because the `client_reference_id` naming the account
  // rides on that event alone. CodeRabbit, PR #177; the fix is `applied_at`.
  //
  // A claim is now provisional: unstamped means the previous attempt died, so
  // the retry re-claims it and finishes the job.
  //
  // **Once the LEASE has expired** — the second half, added after CodeRabbit
  // found that "unstamped" alone also describes a delivery that is still
  // running. The retry below is dated past `CLAIM_LEASE_MS` for that reason;
  // the test under it pins the other side, that a retry arriving DURING the
  // first delivery is refused. Stripe's own retry schedule is minutes apart,
  // so waiting out the lease costs a real deployment nothing.
  it("lets Stripe's retry finish a delivery that died after claiming it", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    const sub = subscription({ id: subId, userId });
    const evt = event("checkout.session.completed", {
      id: "cs_died",
      subscription: subId,
      client_reference_id: `${userId}|plus@v1`,
    }, T0);

    // The first delivery claims the event and then throws — Stripe answers 500
    // and retries. `retrieveSubscription` is the first thing that can fail.
    retrieveSubscription.mockRejectedValueOnce(new Error("Stripe timed out"));
    await expect(applyStripeEvent(evt, T0)).rejects.toThrow();
    const claimed = await db.select().from(billingEvents).where(eq(billingEvents.id, evt.id));
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.appliedAt).toBeNull();

    // The retry: same event id, past the lease, and this time it works.
    retrieveSubscription.mockResolvedValue(sub);
    expect(await applyStripeEvent(evt, new Date(T0.getTime() + 180_000))).toEqual({
      applied: true,
      note: "written",
    });
    const [account] = await db.select().from(users).where(eq(users.id, userId));
    expect(account!.planId).toBe("plus");

    // And once it HAS completed, a third delivery is an ordinary replay.
    expect(await applyStripeEvent(evt, new Date(T0.getTime() + 240_000))).toEqual({
      applied: false,
      note: "replay",
    });
  });

  // **A retry that arrives while the first delivery is still working must NOT
  // take the event from under it** (CodeRabbit, PR #177).
  //
  // Stripe sends exactly this retry when a synchronous handler outruns its
  // acknowledgement window — the handler has not failed, it is simply slow.
  // Without a lease both deliveries ran `writeFrom`: an existing subscription
  // took the same update twice, and a first purchase raced inside
  // `applySubscriptionFacts`, where both reads find no row and the loser's
  // insert hits the unique `stripe_subscription_id` constraint. That is a 500,
  // which produces another retry.
  //
  // The first delivery here is left deliberately unfinished — claimed, never
  // stamped — which is exactly what an in-flight one looks like in the table.
  it("refuses a retry that arrives while the first delivery is still running", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    const evt = event("checkout.session.completed", {
      id: "cs_inflight",
      subscription: subId,
      client_reference_id: `${userId}|plus@v1`,
    }, T0);

    retrieveSubscription.mockRejectedValueOnce(new Error("still working"));
    await expect(applyStripeEvent(evt, T0)).rejects.toThrow();
    const [claimed] = await db.select().from(billingEvents).where(eq(billingEvents.id, evt.id));
    expect(claimed!.appliedAt, "the claim is unstamped, as an in-flight one is").toBeNull();

    // Ninety seconds later: unstamped, but still inside the lease. That is
    // past the old one-minute lease on purpose — a full refund makes up to
    // four sequential Stripe calls, each bounded at 15s, so a delivery can
    // still be live work at ninety seconds, and re-claiming it there would
    // run the refund (and its analytics send) twice.
    retrieveSubscription.mockResolvedValue(subscription({ id: subId, userId }));
    expect(await applyStripeEvent(evt, new Date(T0.getTime() + 90_000))).toEqual({
      applied: false,
      note: "replay",
    });
    // And it wrote nothing: the account is still on whatever it held.
    const [account] = await db.select().from(users).where(eq(users.id, userId));
    expect(account!.planId).not.toBe("plus");
  });
});

describe("events applied out of order", () => {
  // **State is reconciled from the event's own data, never from arrival
  // sequence.** The newer event is applied and the older one is dropped, so the
  // row converges on the truth regardless of the order the two arrive in.
  it("converge to the newer state when the stale one arrives last", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    const sub = subscription({ id: subId, userId });

    const older = event("customer.subscription.updated", { ...sub, status: "active" }, T0);
    const newer = event(
      "customer.subscription.updated",
      { ...sub, status: "canceled" },
      new Date(T0.getTime() + 60_000),
    );

    await applyStripeEvent(newer, T0);
    const late = await applyStripeEvent(older, T0);

    expect(late).toEqual({ applied: false, note: "stale" });
    expect((await subscriptionFor(userId))!.status).toBe("canceled");
    // And the held plan followed the cancellation rather than the last arrival.
    const [row] = await db.select().from(users).where(eq(users.id, userId));
    expect(row!.planId).toBe("free");
  });

  it("converge to the same state when they arrive in order", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    const sub = subscription({ id: subId, userId });
    await applyStripeEvent(event("customer.subscription.updated", { ...sub, status: "active" }, T0), T0);
    await applyStripeEvent(
      event("customer.subscription.updated", { ...sub, status: "canceled" }, new Date(T0.getTime() + 60_000)),
      T0,
    );
    expect((await subscriptionFor(userId))!.status).toBe("canceled");
  });
});

describe("a declined card", () => {
  async function decline(userId: string, subId: string, at: Date) {
    const sub = subscription({ id: subId, userId, status: "past_due" });
    retrieveSubscription.mockResolvedValue(sub);
    return applyStripeEvent(
      event("invoice.payment_failed", { id: `in_${randomUUID()}`, subscription: subId }, at),
      at,
    );
  }

  it("anchors the grace window at the decline, not at the period end", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    await decline(userId, subId, T0);

    const row = await subscriptionFor(userId);
    expect(row!.status).toBe("past_due");
    expect(row!.pastDueSince).toEqual(T0);
    // Day 2: still conferring, and the account has lost nothing.
    expect(standingOf(row!, new Date(T0.getTime() + 2 * DAY)).conferring).toBe(true);
    // Day 4: lapsed, with nothing having run in between.
    expect(standingOf(row!, new Date(T0.getTime() + 4 * DAY)).conferring).toBe(false);
  });

  // **Stripe retries a failed invoice for about two weeks**, and every failed
  // retry is another `invoice.payment_failed`. Letting the second one move the
  // anchor restarts the three days on each retry — a subscription that never
  // lapses, and the defect is invisible because everything looks like it is
  // working.
  it("does not restart the window on Stripe's own retries", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    await decline(userId, subId, T0);
    await decline(userId, subId, new Date(T0.getTime() + 2 * DAY));

    const row = await subscriptionFor(userId);
    expect(row!.pastDueSince).toEqual(T0);
    expect(standingOf(row!, new Date(T0.getTime() + 4 * DAY)).lapsed).toBe(true);
  });

  // **A card fixed inside the window costs the account nothing** (M21 link 6).
  it("costs the account nothing when the card is fixed on day 2", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    await decline(userId, subId, T0);

    const fixedAt = new Date(T0.getTime() + 2 * DAY);
    retrieveSubscription.mockResolvedValue(subscription({ id: subId, userId, status: "active" }));
    await applyStripeEvent(
      event("invoice.payment_succeeded", { id: `in_${randomUUID()}`, subscription: subId }, fixedAt),
      fixedAt,
    );

    const row = await subscriptionFor(userId);
    expect(row!.status).toBe("active");
    expect(row!.pastDueSince).toBeNull();
    expect(standingOf(row!, new Date(T0.getTime() + 10 * DAY)).conferring).toBe(true);
    const [account] = await db.select().from(users).where(eq(users.id, userId));
    expect(account!.planId).toBe("plus");
  });

  // The window closing is a DERIVATION, so a later successful retry restores
  // the account through the ordinary webhook path — nothing special-cases it.
  it("is restored by a retry that succeeds after the window closed", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    await decline(userId, subId, T0);
    expect(standingOf((await subscriptionFor(userId))!, new Date(T0.getTime() + 5 * DAY)).lapsed).toBe(true);

    const paidAt = new Date(T0.getTime() + 6 * DAY);
    retrieveSubscription.mockResolvedValue(subscription({ id: subId, userId, status: "active" }));
    await applyStripeEvent(
      event("invoice.payment_succeeded", { id: `in_${randomUUID()}`, subscription: subId }, paidAt),
      paidAt,
    );
    expect(standingOf((await subscriptionFor(userId))!, paidAt).conferring).toBe(true);
  });
});

describe("an event this endpoint does not handle", () => {
  // Stripe retries a non-2xx, so answering an error to an event we simply do
  // not handle would make it retry for three days.
  it("is ignored without a claim, so it never becomes a retry loop", async () => {
    const evt = event("customer.created", { id: "cus_x" }, T0);
    expect(await applyStripeEvent(evt, T0)).toEqual({ applied: false, note: "ignored" });
    expect(await db.select().from(billingEvents).where(eq(billingEvents.id, evt.id))).toEqual([]);
  });
});

// **What Umami hears of a delivery** (M65 decisions 5 and 6, ADR-094 §5). A send
// follows an applied, newly claimed, live event and nothing else: a replay
// would double revenue, and test mode is never the business's to see (ADR-076).
describe("the analytics a delivery sends", () => {
  // `invoice.payment_succeeded` with $9.00 paid.
  function paidInvoice(subId: string) {
    return { id: `in_${randomUUID()}`, subscription: subId, amount_paid: 900, currency: "usd" };
  }

  function subscribed(userId: string): string {
    const subId = `sub_${randomUUID()}`;
    retrieveSubscription.mockResolvedValue(subscription({ id: subId, userId }));
    return subId;
  }

  it("sends exactly one payment, in major units with the currency, for a live payment", async () => {
    const userId = await makeAccount();
    const subId = subscribed(userId);
    vi.stubEnv("UMAMI_ID_SECRET", "stripe-secret");
    const capture = captureAnalytics();

    const outcome = await applyStripeEvent(event("invoice.payment_succeeded", paidInvoice(subId), T0), T0);
    await capture.flush();
    capture.restore();

    expect(outcome).toEqual({ applied: true, note: "written" });
    expect(capture.events).toEqual([
      {
        name: "payment",
        data: { revenue: 9, currency: "USD", plan: "plus" },
        distinctId: expect.stringMatching(/^[0-9a-f]{32}$/),
      },
    ]);
    expect(JSON.stringify(capture.events)).not.toContain(userId);
  });

  it("sends nothing for a replay", async () => {
    const userId = await makeAccount();
    const subId = subscribed(userId);
    const capture = captureAnalytics();
    const evt = event("invoice.payment_succeeded", paidInvoice(subId), T0);

    await applyStripeEvent(evt, T0);
    const replay = await applyStripeEvent(evt, new Date(T0.getTime() + 60_000));
    await capture.flush();
    capture.restore();

    expect(replay).toEqual({ applied: false, note: "replay" });
    // The first delivery's one send, and none from the replay.
    expect(capture.events.map((sent) => sent.name)).toEqual(["payment"]);
  });

  it("sends nothing for a test-mode event, though it is applied", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    retrieveSubscription.mockResolvedValue(fromHere({ id: subId, userId }));
    const capture = captureAnalytics();

    const outcome = await applyStripeEvent(
      { ...event("invoice.payment_succeeded", paidInvoice(subId), T0), livemode: false, mode: "test" },
      T0,
    );
    await capture.flush();
    capture.restore();

    expect(outcome).toEqual({ applied: true, note: "written" });
    expect(capture.events).toEqual([]);
  });

  describe("a refund", () => {
    async function withCustomer(): Promise<{ userId: string; customer: string }> {
      const userId = await makeAccount();
      const customer = `cus_${randomUUID()}`;
      await db.insert(stripeCustomers).values({ userId, livemode: true, customerId: customer });
      return { userId, customer };
    }

    // A partial refund by default: 900 of a 1900 charge. A full refund is the
    // one that ends the subscription (the tests below), so the fixture says
    // which it is rather than leaving `amount` off.
    const charge = (customer: string, refunded = 900, amount = 1900) => ({
      id: `ch_${randomUUID()}`,
      customer,
      currency: "usd",
      amount,
      amount_refunded: refunded,
      refunded: refunded >= amount,
      payment_intent: `pi_${randomUUID()}`,
    });

    it("a partial refund sends a negative refund and changes no subscription state, but is recorded", async () => {
      const { userId, customer } = await withCustomer();
      await applySubscriptionFacts(
        {
          userId,
          stripeCustomerId: customer,
          stripeSubscriptionId: `sub_${randomUUID()}`,
          livemode: true,
          planId: "plus",
          planVersion: 1,
          status: "active",
          currentPeriodEnd: new Date(T0.getTime() + 30 * DAY),
          cancelAtPeriodEnd: false,
          pastDueSince: null,
          eventAt: T0,
        },
        T0,
      );
      const before = await db.select().from(subscriptions).where(eq(subscriptions.userId, userId));
      const capture = captureAnalytics();
      const evt = event("charge.refunded", charge(customer), T0);

      const outcome = await applyStripeEvent(evt, T0);
      await capture.flush();
      capture.restore();

      expect(outcome).toEqual({ applied: false, note: "recorded" });
      expect(capture.events.map((sent) => [sent.name, sent.data])).toEqual([
        ["refund", { revenue: -9, currency: "USD" }],
      ]);
      expect(await db.select().from(subscriptions).where(eq(subscriptions.userId, userId))).toEqual(before);
      expect(cancelSubscription).not.toHaveBeenCalled();
      const [claim] = await db.select().from(billingEvents).where(eq(billingEvents.id, evt.id));
      expect(claim).toMatchObject({ type: "charge.refunded", livemode: true });
      expect(claim!.appliedAt).not.toBeNull();
    });

    // `amount_refunded` is the charge's running total, so a second partial
    // refund would otherwise report the first one again.
    it("sends only the new part of a charge refunded in two steps", async () => {
      const { customer } = await withCustomer();
      const capture = captureAnalytics();
      const evt = event("charge.refunded", charge(customer, 900), T0);
      const withPrevious = { ...evt, data: { ...evt.data, previous_attributes: { amount_refunded: 400 } } };

      await applyStripeEvent(withPrevious, T0);
      await capture.flush();
      capture.restore();

      expect(capture.events.map((sent) => sent.data)).toEqual([{ revenue: -5, currency: "USD" }]);
    });

    it("is recorded, with nothing sent, for a customer this database does not hold", async () => {
      const capture = captureAnalytics();
      const evt = event("charge.refunded", charge(`cus_${randomUUID()}`), T0);

      const outcome = await applyStripeEvent(evt, T0);
      await capture.flush();
      capture.restore();

      expect(outcome).toEqual({ applied: false, note: "recorded" });
      expect(capture.events).toEqual([]);
      const [claim] = await db.select().from(billingEvents).where(eq(billingEvents.id, evt.id));
      expect(claim!.appliedAt).not.toBeNull();
    });

    it("sends nothing for a replay, and nothing in test mode", async () => {
      const { customer } = await withCustomer();
      const capture = captureAnalytics();
      const evt = event("charge.refunded", charge(customer), T0);
      await applyStripeEvent(evt, T0);
      await applyStripeEvent(evt, new Date(T0.getTime() + 60_000));
      await applyStripeEvent(
        { ...event("charge.refunded", charge(customer), T0), livemode: false, mode: "test" },
        T0,
      );
      await capture.flush();
      capture.restore();
      expect(capture.events).toHaveLength(1);
    });

    // **A full refund ends Premium when it is issued and cancels renewal**
    // (Mitchell, 2026-12-12). The charge names no subscription on the pinned
    // API version, so the chain is charge -> invoice payment -> invoice ->
    // subscription, and the cancellation goes to Stripe first: the local row
    // is written from Stripe's answer, never from the refund alone.
    async function onPremium(): Promise<{ userId: string; customer: string; subId: string }> {
      const { userId, customer } = await withCustomer();
      const subId = `sub_${randomUUID()}`;
      retrieveSubscription.mockResolvedValue(
        subscription({
          id: subId,
          userId,
          customer,
          metadata: { userId, planVersionRef: "premium@v1" },
        }),
      );
      await applyStripeEvent(
        event(
          "checkout.session.completed",
          { id: "cs_refund", subscription: subId, client_reference_id: `${userId}|premium@v1` },
          T0,
        ),
        T0,
      );
      const [account] = await db.select().from(users).where(eq(users.id, userId));
      expect(account!.planId).toBe("premium");
      return { userId, customer, subId };
    }

    /** Point the charge -> invoice -> subscription chain at `subId`. */
    function refundOf(subId: string): void {
      const invoiceId = `in_${randomUUID()}`;
      invoiceIdForPaymentIntent.mockResolvedValue(invoiceId);
      retrieveInvoice.mockResolvedValue({
        id: invoiceId,
        parent: { subscription_details: { subscription: subId } },
      });
    }

    it("a full refund cancels the subscription in Stripe and drops the account to free", async () => {
      const { userId, customer, subId } = await onPremium();
      refundOf(subId);
      cancelSubscription.mockResolvedValue(
        subscription({
          id: subId,
          userId,
          customer,
          status: "canceled",
          metadata: { userId, planVersionRef: "premium@v1" },
        }),
      );
      const capture = captureAnalytics();
      const full = charge(customer, 1900, 1900);
      const evt = event("charge.refunded", full, new Date(T0.getTime() + DAY));

      const outcome = await applyStripeEvent(evt, new Date(T0.getTime() + DAY));
      await capture.flush();
      capture.restore();

      expect(outcome).toEqual({ applied: true, note: "written" });
      expect(invoiceIdForPaymentIntent).toHaveBeenCalledWith(full.payment_intent, "live");
      // The idempotency key names the charge, so a retry of this delivery is
      // the same cancellation and a later refund is a different one.
      expect(cancelSubscription).toHaveBeenCalledWith(
        subId,
        "live",
        expect.stringContaining(full.id),
      );
      const row = await subscriptionFor(userId);
      expect(row).toMatchObject({ status: "canceled", stripeSubscriptionId: subId });
      const [account] = await db.select().from(users).where(eq(users.id, userId));
      expect(account!.planId).toBe("free");
      // The refund still reaches Umami; the cancellation reaches it on the
      // `customer.subscription.deleted` Stripe sends for the cancel.
      expect(capture.events.map((sent) => sent.name)).toEqual(["refund"]);

      // A redelivery is a replay and cancels nothing twice.
      const replay = await applyStripeEvent(evt, new Date(T0.getTime() + DAY + 60_000));
      expect(replay).toEqual({ applied: false, note: "replay" });
      expect(cancelSubscription).toHaveBeenCalledTimes(1);
    });

    it("a full refund that names no subscription here is recorded and alerts, and cancels nothing", async () => {
      const { userId, customer } = await onPremium();
      invoiceIdForPaymentIntent.mockResolvedValue(null);

      const outcome = await applyStripeEvent(
        event("charge.refunded", charge(customer, 1900, 1900), new Date(T0.getTime() + DAY)),
        new Date(T0.getTime() + DAY),
      );

      expect(outcome).toEqual({ applied: false, note: "recorded" });
      expect(cancelSubscription).not.toHaveBeenCalled();
      const [account] = await db.select().from(users).where(eq(users.id, userId));
      expect(account!.planId).toBe("premium");
      // Live money was given back and Premium is still on: that is a person
      // cancelling by hand, so it is never quiet.
      expect(captureMessage).toHaveBeenCalledWith(
        "Stripe full refund did not cancel a subscription",
        expect.objectContaining({ level: "error" }),
      );
    });

    // The customer id is reused across a resubscription, so resolving by
    // customer alone would cancel the new subscription for the old one's
    // refund. The invoice chain is what tells them apart.
    it("a full refund of an old subscription leaves a resubscription alone", async () => {
      const { userId, customer, subId: oldSubId } = await onPremium();
      await applyStripeEvent(
        event(
          "customer.subscription.deleted",
          subscription({
            id: oldSubId,
            userId,
            customer,
            status: "canceled",
            metadata: { userId, planVersionRef: "premium@v1" },
          }),
          new Date(T0.getTime() + DAY),
        ),
        new Date(T0.getTime() + DAY),
      );
      const newSubId = `sub_${randomUUID()}`;
      retrieveSubscription.mockResolvedValue(
        subscription({
          id: newSubId,
          userId,
          customer,
          metadata: { userId, planVersionRef: "premium@v1" },
        }),
      );
      await applyStripeEvent(
        event(
          "checkout.session.completed",
          { id: "cs_refund_2", subscription: newSubId, client_reference_id: `${userId}|premium@v1` },
          new Date(T0.getTime() + 2 * DAY),
        ),
        new Date(T0.getTime() + 2 * DAY),
      );
      refundOf(oldSubId);

      const outcome = await applyStripeEvent(
        event("charge.refunded", charge(customer, 1900, 1900), new Date(T0.getTime() + 3 * DAY)),
        new Date(T0.getTime() + 3 * DAY),
      );

      expect(outcome).toEqual({ applied: false, note: "recorded" });
      expect(cancelSubscription).not.toHaveBeenCalled();
      const [account] = await db.select().from(users).where(eq(users.id, userId));
      expect(account!.planId).toBe("premium");
      expect((await subscriptionFor(userId))!.stripeSubscriptionId).toBe(newSubId);
    });

    // A Stripe failure mid-cancel must not stamp the claim: the 500 makes
    // Stripe retry, and the retry is the same cancellation, key and all.
    it("a failed cancellation leaves the event retryable and the retry cancels once", async () => {
      const { userId, customer, subId } = await onPremium();
      refundOf(subId);
      cancelSubscription.mockRejectedValueOnce(new Error("Stripe is down"));
      const full = charge(customer, 1900, 1900);
      const evt = event("charge.refunded", full, new Date(T0.getTime() + DAY));
      const at = new Date(T0.getTime() + DAY);

      await expect(applyStripeEvent(evt, at)).rejects.toThrow("Stripe is down");
      const [claim] = await db.select().from(billingEvents).where(eq(billingEvents.id, evt.id));
      expect(claim!.appliedAt).toBeNull();
      const [before] = await db.select().from(users).where(eq(users.id, userId));
      expect(before!.planId).toBe("premium");

      cancelSubscription.mockResolvedValue(
        subscription({
          id: subId,
          userId,
          customer,
          status: "canceled",
          metadata: { userId, planVersionRef: "premium@v1" },
        }),
      );
      // Past the claim lease, as Stripe's retry schedule is.
      const outcome = await applyStripeEvent(evt, new Date(at.getTime() + 121_000));

      expect(outcome).toEqual({ applied: true, note: "written" });
      expect(cancelSubscription).toHaveBeenCalledTimes(2);
      expect(cancelSubscription.mock.calls[1]).toEqual(cancelSubscription.mock.calls[0]);
      const [after] = await db.select().from(users).where(eq(users.id, userId));
      expect(after!.planId).toBe("free");
    });
  });

  it("sends subscription-started, plan-changed (only for a new plan) and subscription-canceled", async () => {
    const userId = await makeAccount();
    const subId = subscribed(userId);
    const capture = captureAnalytics();
    const at = (days: number) => new Date(T0.getTime() + days * DAY);

    await applyStripeEvent(
      event(
        "checkout.session.completed",
        { id: "cs_a", subscription: subId, client_reference_id: `${userId}|plus@v1` },
        T0,
      ),
      T0,
    );
    // A renewal changes no plan.
    await applyStripeEvent(event("customer.subscription.updated", subscription({ id: subId, userId }), at(1)), at(1));
    const upgraded = subscription({ id: subId, userId, metadata: { userId, planVersionRef: "premium@v1" } });
    await applyStripeEvent(event("customer.subscription.updated", upgraded, at(2)), at(2));
    await applyStripeEvent(
      event("customer.subscription.deleted", { ...upgraded, status: "canceled" }, at(3)),
      at(3),
    );
    await capture.flush();
    capture.restore();

    expect(capture.events.map((sent) => [sent.name, sent.data])).toEqual([
      ["subscription-started", { plan: "plus" }],
      ["plan-changed", { plan: "premium" }],
      ["subscription-canceled", { plan: "premium" }],
    ]);
  });

  // A plan change bills with `always_invoice`, so Stripe sends the `.updated` and
  // the invoice together with no order promised. Whichever write moves
  // `plan_id` is the one that tells Umami, and only that one.
  describe("a plan change whose two events arrive in either order", () => {
    async function onPlus(userId: string, subId: string) {
      retrieveSubscription.mockResolvedValue(subscription({ id: subId, userId }));
      await applyStripeEvent(
        event("checkout.session.completed", { id: "cs_a", subscription: subId, client_reference_id: `${userId}|plus@v1` }, T0),
        T0,
      );
    }
    const premium = (userId: string, subId: string) =>
      subscription({ id: subId, userId, metadata: { userId, planVersionRef: "premium@v1" } });
    const day = (n: number) => new Date(T0.getTime() + n * DAY);
    const sentNames = (capture: ReturnType<typeof captureAnalytics>) => capture.events.map((sent) => sent.name).sort();

    it("sends plan-changed from the invoice when it lands first, and nothing from the stale update", async () => {
      const userId = await makeAccount();
      const subId = `sub_${randomUUID()}`;
      await onPlus(userId, subId);
      const capture = captureAnalytics();

      retrieveSubscription.mockResolvedValue(premium(userId, subId));
      await applyStripeEvent(event("invoice.payment_succeeded", paidInvoice(subId), day(2)), day(2));
      // Older than the invoice's event, so it is `stale` and moves nothing.
      await applyStripeEvent(event("customer.subscription.updated", premium(userId, subId), day(1)), day(2));
      await capture.flush();
      capture.restore();

      expect(sentNames(capture)).toEqual(["payment", "plan-changed"]);
      expect(capture.events.find((sent) => sent.name === "plan-changed")!.data).toEqual({ plan: "premium" });
    });

    it("sends plan-changed once from the update when it lands first, and not again from the invoice", async () => {
      const userId = await makeAccount();
      const subId = `sub_${randomUUID()}`;
      await onPlus(userId, subId);
      const capture = captureAnalytics();

      await applyStripeEvent(event("customer.subscription.updated", premium(userId, subId), day(1)), day(1));
      retrieveSubscription.mockResolvedValue(premium(userId, subId));
      await applyStripeEvent(event("invoice.payment_succeeded", paidInvoice(subId), day(2)), day(2));
      await capture.flush();
      capture.restore();

      expect(sentNames(capture)).toEqual(["payment", "plan-changed"]);
    });

    // `FOR UPDATE` in `applySubscriptionFacts` is what makes the previous plan
    // exact. Every other test applies events one after another, where a plain
    // read would do; only two connections writing at once tell them apart.
    it("reports the replaced plan to exactly one of two concurrent writers", async () => {
      const userId = await makeAccount();
      const subId = `sub_${randomUUID()}`;
      await onPlus(userId, subId);
      const facts = (at: Date) => ({
        userId,
        stripeCustomerId: `cus_${userId}`,
        stripeSubscriptionId: subId,
        livemode: true,
        planId: "premium" as const,
        planVersion: 1,
        status: "active" as const,
        currentPeriodEnd: day(30),
        cancelAtPeriodEnd: false,
        pastDueSince: null,
        eventAt: at,
      });

      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let firstWritten!: () => void;
      const firstDone = new Promise<void>((resolve) => (firstWritten = resolve));
      const first = db.transaction(async (tx) => {
        const result = await applySubscriptionFacts(facts(day(1)), day(1), tx);
        firstWritten();
        await held;
        return result;
      });
      await firstDone;
      const second = applySubscriptionFacts(facts(day(2)), day(2));
      // Commit only once the second statement is queued behind the first's row
      // lock; committing earlier would make them sequential and prove nothing.
      for (let i = 0; i < 100; i++) {
        const waiting = await db.execute(sql`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`);
        if (waiting.rows.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      release();
      const results = await Promise.all([first, second]);

      expect(results.map((result) => result.previousPlanId).sort()).toEqual(["plus", "premium"]);
    });

    it("sends no plan-changed for a renewal invoice on the same plan", async () => {
      const userId = await makeAccount();
      const subId = `sub_${randomUUID()}`;
      await onPlus(userId, subId);
      const capture = captureAnalytics();

      await applyStripeEvent(event("invoice.payment_succeeded", paidInvoice(subId), day(30)), day(30));
      await capture.flush();
      capture.restore();

      expect(sentNames(capture)).toEqual(["payment"]);
    });
  });

  it("sends a payment for an invoice that lost the ordering race, though it was not applied", async () => {
    const userId = await makeAccount();
    const subId = subscribed(userId);
    await applyStripeEvent(
      event("customer.subscription.updated", subscription({ id: subId, userId }), new Date(T0.getTime() + DAY)),
      T0,
    );
    const capture = captureAnalytics();

    const outcome = await applyStripeEvent(event("invoice.payment_succeeded", paidInvoice(subId), T0), T0);
    await capture.flush();
    capture.restore();

    expect(outcome).toEqual({ applied: false, note: "stale" });
    expect(capture.events.map((sent) => sent.name)).toEqual(["payment"]);
  });

  // ADR-094 §4: Umami being down loses events, never a delivery. Through the
  // route, because the status Stripe sees is the claim.
  describe("with Umami unreachable", () => {
    beforeEach(() => {
      vi.stubEnv("STRIPE_SECRET_KEY", fakeStripeKey("sk_live"));
      vi.stubEnv("STRIPE_WEBHOOK_SECRET", fakeStripeKey("whsec"));
      return () => vi.unstubAllEnvs();
    });

    it("still answers 200 and applies the event", async () => {
      const userId = await makeAccount();
      const subId = subscribed(userId);
      const capture = captureAnalytics();
      const attempts: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          attempts.push(String(url));
          throw new TypeError("fetch failed: ECONNREFUSED");
        }),
      );
      const rawBody = JSON.stringify({
        id: `evt_${randomUUID()}`,
        type: "invoice.payment_succeeded",
        created: Math.floor(Date.now() / 1000),
        livemode: true,
        data: { object: paidInvoice(subId) },
      });

      const response = await POST(
        new Request("http://localhost/api/stripe/webhook", {
          method: "POST",
          headers: { "stripe-signature": signStripePayload(rawBody, fakeStripeKey("whsec"), new Date()) },
          body: rawBody,
        }),
      );
      await capture.flush();
      capture.restore();

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, applied: true });
      // The send was tried, which is what makes the 200 mean something.
      expect(attempts).toEqual(["http://umami.test/api/send"]);
      expect((await subscriptionFor(userId))!.stripeSubscriptionId).toBe(subId);
    });
  });
});

// A checkout that completed after the close sweep read the account's
// subscriptions leaves a renewing subscription under a closed account. The
// webhook is where that subscription first becomes visible here, so it is
// where Stripe is asked to stop it renewing. The ask is a Stripe request,
// never a row write: the row records what the event said, and the
// `customer.subscription.updated` answering the ask reconciles it, which
// keeps the webhook the sole writer of subscription state.
describe("a subscription arriving for a closed account", () => {
  async function closedAccount(): Promise<string> {
    const userId = await makeAccount();
    await db.update(users).set({ closedAt: T0 }).where(eq(users.id, userId));
    return userId;
  }

  it("asks Stripe to stop it renewing, and writes only what the event said", async () => {
    const userId = await closedAccount();
    const subId = `sub_${randomUUID()}`;
    retrieveSubscription.mockResolvedValue(subscription({ id: subId, userId }));

    const outcome = await applyStripeEvent(
      event("checkout.session.completed", {
        id: "cs_closed",
        subscription: subId,
        client_reference_id: `${userId}|plus@v1`,
      }, T0),
      T0,
    );

    expect(outcome).toEqual({ applied: true, note: "written" });
    expect(updateSubscription).toHaveBeenCalledTimes(1);
    expect(updateSubscription.mock.calls[0]?.[0]).toBe(subId);
    expect(updateSubscription.mock.calls[0]?.[1]).toEqual({ cancel_at_period_end: true });
    expect(updateSubscription.mock.calls[0]?.[2]).toBe("live");
    // Sole writer: the row still says what this event said. The answer to
    // the ask arrives as its own event and is written then.
    const row = await subscriptionFor(userId);
    expect(row).toMatchObject({ status: "active", cancelAtPeriodEnd: false });
  });

  it("asks for a revivable subscription too, and not for a terminal or already-cancelling one", async () => {
    const userId = await closedAccount();
    for (const status of ["incomplete", "unpaid", "paused"] as const) {
      const subId = `sub_${randomUUID()}`;
      await applyStripeEvent(
        event("customer.subscription.created", subscription({ id: subId, userId, status }), T0),
        T0,
      );
    }
    expect(updateSubscription).toHaveBeenCalledTimes(3);

    updateSubscription.mockClear();
    for (const over of [
      { status: "canceled" as const },
      { status: "incomplete_expired" as const },
      { status: "active" as const, cancel_at_period_end: true },
    ]) {
      const subId = `sub_${randomUUID()}`;
      await applyStripeEvent(
        event("customer.subscription.created", subscription({ id: subId, userId, ...over }), T0),
        T0,
      );
    }
    expect(updateSubscription).not.toHaveBeenCalled();
  });

  it("does not ask for an open account's subscription", async () => {
    const userId = await makeAccount();
    const subId = `sub_${randomUUID()}`;
    await applyStripeEvent(
      event("customer.subscription.created", subscription({ id: subId, userId }), T0),
      T0,
    );
    expect(updateSubscription).not.toHaveBeenCalled();
  });

  // A failed ask must not be stamped as applied: throwing leaves the claim
  // unstamped, so Stripe's redelivery re-applies the event and asks again
  // instead of the renewal surviving because one call failed.
  it("throws when Stripe refuses the ask, so the delivery is retried", async () => {
    const userId = await closedAccount();
    const subId = `sub_${randomUUID()}`;
    updateSubscription.mockRejectedValue(new Error("stripe down"));
    const evt = event("customer.subscription.created", subscription({ id: subId, userId }), T0);

    await expect(applyStripeEvent(evt, T0)).rejects.toThrow("stripe down");

    const [claim] = await db.select().from(billingEvents).where(eq(billingEvents.id, evt.id));
    expect(claim?.appliedAt).toBeNull();
  });
});
