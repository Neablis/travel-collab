import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeStripeKey, otherFakeStripeKey } from "@/test-support/stripeSignature";
import {
  cancelSubscription,
  createCustomer,
  findPriceByLookupKey,
  invoiceIdForPaymentIntent,
  retrieveInvoice,
  retrieveSubscription,
  retrieveSubscriptionWithItems,
} from "./stripeApi";

// **The wire, which every other billing test mocks away.**
//
// `prices.test.ts` replaces `findPriceByLookupKey` with a `vi.fn`, which is the
// right call for testing resolution logic and is exactly why a defect *inside*
// that function reached production: on 2026-09-16 every paid path — first
// checkout and plan change alike — answered 500, because
// `Stripe GET /prices failed with 400: Invalid array`. `lookup_keys` is an
// ARRAY parameter in Stripe's API, and it was being sent as a scalar.
//
// So these assert the thing no mock can: the URL that actually leaves the
// process. The layer below the mock line had no test file at all.
//
// Nothing here talks to Stripe. `fetch` is stubbed, and the assertions are on
// the request that was built, not on any response.

const fetchMock = vi.fn();

// A FRESH `Response` per call. `findPriceByLookupKey` makes two requests, and a
// single Response instance handed to both throws "Body has already been read" —
// which looks like a source defect and is not one.
function okJson(body: unknown): () => Response {
  return () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
}

/** The URL of the Nth `fetch` call, parsed. */
function requestedUrl(call: number): URL {
  const [input] = fetchMock.mock.calls[call] as [string];
  return new URL(input);
}

const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of [
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
    "STRIPE_TEST_SECRET_KEY",
    "STRIPE_TEST_WEBHOOK_SECRET",
  ]) {
    saved.set(key, process.env[key]);
  }
  process.env.STRIPE_SECRET_KEY = fakeStripeKey("sk_test");
  process.env.STRIPE_WEBHOOK_SECRET = fakeStripeKey("whsec");
  delete process.env.STRIPE_TEST_SECRET_KEY;
  delete process.env.STRIPE_TEST_WEBHOOK_SECRET;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () =>
    okJson({ object: "list", data: [] })(),
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

describe("findPriceByLookupKey", () => {
  // The regression. Stripe documents `lookup_keys` as an array, and rejects a
  // scalar with `400: Invalid array` rather than treating it as a one-element
  // list — so this is not a style preference, it is the difference between a
  // working checkout and a 500.
  it("sends lookup_keys as an array parameter, not a scalar", async () => {
    await findPriceByLookupKey("plus_v1_usd_900", "test");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of [0, 1]) {
      const url = requestedUrl(call);
      expect(url.searchParams.getAll("lookup_keys[]")).toEqual([
        "plus_v1_usd_900",
      ]);
      // The scalar spelling is what Stripe refuses. Asserting its ABSENCE is
      // what keeps a "fix" that sends both from passing this file.
      expect(url.searchParams.has("lookup_keys")).toBe(false);
    }
  });

  it("asks for the active and the archived listing of the same key", async () => {
    await findPriceByLookupKey("premium_v1_usd_1900", "test");

    const actives = [requestedUrl(0), requestedUrl(1)]
      .map((url) => url.searchParams.get("active"))
      .sort();
    expect(actives).toEqual(["false", "true"]);
    for (const call of [0, 1]) {
      expect(requestedUrl(call).pathname).toBe("/v1/prices");
    }
  });

  it("prefers the active price when both listings answer", async () => {
    fetchMock
      .mockImplementationOnce(async () =>
        okJson({ object: "list", data: [{ id: "price_active" }] })(),
      )
      .mockImplementationOnce(async () =>
        okJson({ object: "list", data: [{ id: "price_archived" }] })(),
      );

    const found = await findPriceByLookupKey("plus_v1_usd_900", "test");

    expect(found?.id).toBe("price_active");
  });
});

describe("retrieveSubscriptionWithItems", () => {
  // `expand[]` was already spelled correctly in the source; this pins it so the
  // two array parameters in this module cannot drift apart again.
  it("expands the price with an array parameter", async () => {
    fetchMock.mockImplementation(async () => okJson({ id: "sub_123" })());

    await retrieveSubscriptionWithItems("sub_123", "test");

    const url = requestedUrl(0);
    expect(url.pathname).toBe("/v1/subscriptions/sub_123");
    expect(url.searchParams.getAll("expand[]")).toEqual(["items.data.price"]);
  });
});

/** The headers of the Nth `fetch` call. */
function requestedHeaders(call: number): Record<string, string> {
  const [, init] = fetchMock.mock.calls[call] as [string, { headers: Record<string, string> }];
  return init.headers;
}

// **Every call names its mode, and the mode picks the key** (ADR-076 §5, §7).
// A test-mode subscription id asked of the live key is a 404 at Stripe, which on
// the webhook is a 500 and three days of retries for an event that was fine.
describe("the key a request is made with", () => {
  beforeEach(() => {
    process.env.STRIPE_SECRET_KEY = fakeStripeKey("sk_live");
    process.env.STRIPE_TEST_SECRET_KEY = fakeStripeKey("sk_test");
    process.env.STRIPE_TEST_WEBHOOK_SECRET = otherFakeStripeKey("whsec");
    fetchMock.mockImplementation(async () => okJson({ id: "sub_1" })());
  });

  it("is the mode's own", async () => {
    await retrieveSubscription("sub_1", "test");
    await retrieveSubscription("sub_1", "live");
    expect(requestedHeaders(0).Authorization).toBe(`Bearer ${fakeStripeKey("sk_test")}`);
    expect(requestedHeaders(1).Authorization).toBe(`Bearer ${fakeStripeKey("sk_live")}`);
  });

  // ADR-076 §2: an account's test and live customers are two different
  // customers, and one idempotency key for two different requests is the misuse
  // the key exists to rule out.
  it("creates a customer under an idempotency key that names the mode", async () => {
    fetchMock.mockImplementation(async () => okJson({ id: "cus_1" })());
    await createCustomer({ userId: "u1", email: null, mode: "test" });
    await createCustomer({ userId: "u1", email: null, mode: "live" });
    expect(requestedHeaders(0)["Idempotency-Key"]).toBe("customer:test:u1");
    expect(requestedHeaders(1)["Idempotency-Key"]).toBe("customer:live:u1");
  });
});

// **The refund chain's wire** (2026-12-12). On the pinned basil version a
// charge names no invoice and an invoice names no charge: the link is the
// invoice payment, looked up by payment intent. These pin the spellings a
// mock cannot, the same reason `lookup_keys[]` is pinned above.
describe("the calls a full refund makes", () => {
  it("finds the invoice a payment intent paid, by the nested payment filter", async () => {
    fetchMock.mockImplementation(async () =>
      okJson({ object: "list", data: [{ id: "inpay_1", invoice: "in_123" }] })(),
    );

    await expect(invoiceIdForPaymentIntent("pi_123", "test")).resolves.toBe("in_123");

    const url = requestedUrl(0);
    expect(url.pathname).toBe("/v1/invoice_payments");
    expect(url.searchParams.get("payment[type]")).toBe("payment_intent");
    expect(url.searchParams.get("payment[payment_intent]")).toBe("pi_123");
    // Only the payment that was credited to the invoice: an open or canceled
    // invoice payment naming the same intent paid nothing, and with `limit: 1`
    // it could otherwise be the one row returned.
    expect(url.searchParams.get("status")).toBe("paid");
  });

  it("answers null when no invoice payment names the payment intent", async () => {
    await expect(invoiceIdForPaymentIntent("pi_123", "test")).resolves.toBeNull();
  });

  it("retrieves the invoice by id", async () => {
    fetchMock.mockImplementation(async () => okJson({ id: "in_123" })());

    await retrieveInvoice("in_123", "test");

    expect(requestedUrl(0).pathname).toBe("/v1/invoices/in_123");
  });

  // Immediate, with no final invoice and no proration credit: the refund
  // already gave the money back, so a prorated credit on top would pay the
  // account twice for the same period.
  it("cancels immediately, without prorating, under the caller's idempotency key", async () => {
    fetchMock.mockImplementation(async () => okJson({ id: "sub_123", status: "canceled" })());

    await cancelSubscription("sub_123", "test", "refund-cancel:ch_123");

    const url = requestedUrl(0);
    expect(url.pathname).toBe("/v1/subscriptions/sub_123");
    const [, init] = fetchMock.mock.calls[0] as [
      string,
      { method: string; body: string; headers: Record<string, string> },
    ];
    expect(init.method).toBe("DELETE");
    expect(new URLSearchParams(init.body).get("prorate")).toBe("false");
    expect(new URLSearchParams(init.body).get("invoice_now")).toBe("false");
    expect(init.headers["Idempotency-Key"]).toBe("refund-cancel:ch_123");
  });
});
