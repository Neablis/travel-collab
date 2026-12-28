import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { closeAccount } from "./closeAccount";
import { updateSubscription } from "../billing/stripeApi";
import { db } from "../db/client";
import { apiTokens, oauthGrants, subscriptions, users } from "../db/schema";
import { recordSignIn, upsertUser } from "./users";

// Closing an account (2026-12-12 decision 3): flag only, data retained,
// access ends, restore only through support. Stripe is the one thing here
// that leaves the process, so it is replaced and asserted on; everything
// else runs against the real database.
vi.mock("../billing/stripeApi", () => ({ updateSubscription: vi.fn(async () => ({})) }));
vi.mock("../email/send", () => ({ sendEmail: vi.fn(async () => ({ sent: true, id: null })) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, delete: () => undefined }) }));

const stripeUpdate = vi.mocked(updateSubscription);
const NOW = new Date("2026-12-13T12:00:00.000Z");

async function makeAccount() {
  const id = `dev-${randomUUID()}`;
  await upsertUser({ id, email: "sam@example.com", name: "Sam", image: null });
  return id;
}

async function addTokenAndGrant(userId: string) {
  const tokenId = randomUUID();
  await db.insert(apiTokens).values({
    id: tokenId,
    ownerId: userId,
    name: "script",
    tokenHash: randomUUID(),
    keyVersion: "v1",
    prefix: "tc_12345678",
    scopes: ["trips:read"],
    createdAt: NOW,
    expiresAt: new Date(NOW.getTime() + 86_400_000),
  });
  const grantId = randomUUID();
  await db.insert(oauthGrants).values({
    id: grantId,
    ownerId: userId,
    clientId: randomUUID(),
    clientName: "Claude",
    redirectUri: "https://example.com/callback",
    scopes: ["trips:read"],
    resource: "https://caesura.today/api/mcp",
    createdAt: NOW,
    expiresAt: new Date(NOW.getTime() + 86_400_000),
  });
  return { tokenId, grantId };
}

async function addSubscription(userId: string, over: Partial<typeof subscriptions.$inferInsert> = {}) {
  const stripeSubscriptionId = `sub_${randomUUID().replaceAll("-", "")}`;
  await db.insert(subscriptions).values({
    id: randomUUID(),
    userId,
    stripeCustomerId: `cus_${randomUUID().replaceAll("-", "")}`,
    stripeSubscriptionId,
    livemode: true,
    planId: "premium",
    planVersion: 2,
    status: "active",
    currentPeriodEnd: new Date(NOW.getTime() + 30 * 86_400_000),
    cancelAtPeriodEnd: false,
    lastEventAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  });
  return stripeSubscriptionId;
}

async function readUser(id: string) {
  const [row] = await db.select().from(users).where(eq(users.id, id));
  return row ?? null;
}

beforeEach(() => {
  stripeUpdate.mockReset();
  stripeUpdate.mockResolvedValue({} as never);
});

describe("closeAccount", () => {
  it("flags the account closed, revokes sessions and credentials, cancels renewal, and keeps the data", async () => {
    const userId = await makeAccount();
    const { tokenId, grantId } = await addTokenAndGrant(userId);
    const stripeSubscriptionId = await addSubscription(userId);
    const epochBefore = (await readUser(userId))!.securityEpoch;

    const result = await closeAccount(userId, NOW);

    expect(result).toMatchObject({ closed: true, tokensRevoked: 1, grantsRevoked: 1, renewalsCancelled: 1 });
    const row = await readUser(userId);
    // The flag, and the data retained beside it: closing is not erasing.
    expect(row?.closedAt).toEqual(NOW);
    expect(row?.email).toBe("sam@example.com");
    expect(row?.name).toBe("Sam");
    // Sessions: the epoch moved, so every JWT minted before is refused.
    expect(row?.securityEpoch).toBe(epochBefore + 1);
    // AI-tool access: token and grant rows still exist, revoked by the owner.
    const [token] = await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId));
    expect(token?.revokedAt).toEqual(NOW);
    expect(token?.revokedReason).toBe("owner");
    const [grant] = await db.select().from(oauthGrants).where(eq(oauthGrants.id, grantId));
    expect(grant?.revokedAt).toEqual(NOW);
    expect(grant?.revokedReason).toBe("owner");
    // Renewal: asked of Stripe, at period end. The subscription row itself is
    // untouched here; the webhook is its only writer and reconciles the answer.
    expect(stripeUpdate).toHaveBeenCalledTimes(1);
    expect(stripeUpdate.mock.calls[0]?.[0]).toBe(stripeSubscriptionId);
    expect(stripeUpdate.mock.calls[0]?.[1]).toEqual({ cancel_at_period_end: true });
    const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.userId, userId));
    expect(sub?.cancelAtPeriodEnd).toBe(false);
    expect(sub?.status).toBe("active");
  });

  it("blocks sign-in afterwards without reactivating or refreshing the account", async () => {
    const userId = await makeAccount();
    await closeAccount(userId, NOW);

    const admitted = await recordSignIn(
      { user: { email: "sam@example.com", name: "Sam Renamed" }, account: { providerAccountId: userId, provider: "google" } },
      { read: async () => null, clear: async () => undefined },
      { read: async () => null, clear: async () => undefined },
      { cue: async () => undefined },
    );

    expect(admitted).toBe(false);
    const row = await readUser(userId);
    expect(row?.closedAt).toEqual(NOW);
    expect(row?.name).toBe("Sam");
  });

  it("closes an account with no subscription without calling Stripe", async () => {
    const userId = await makeAccount();
    const result = await closeAccount(userId, NOW);
    expect(result).toMatchObject({ closed: true, renewalsCancelled: 0 });
    expect(stripeUpdate).not.toHaveBeenCalled();
    expect((await readUser(userId))?.closedAt).toEqual(NOW);
  });

  it("does not ask Stripe again for a subscription already cancelling, or one already ended", async () => {
    const userId = await makeAccount();
    await addSubscription(userId, { cancelAtPeriodEnd: true });
    await addSubscription(userId, { status: "canceled" });
    const result = await closeAccount(userId, NOW);
    expect(result).toMatchObject({ closed: true, renewalsCancelled: 0 });
    expect(stripeUpdate).not.toHaveBeenCalled();
  });

  // Not conferring today is not the same as over: an `incomplete`
  // subscription becomes conferring when its first invoice is paid, an
  // `unpaid` one when the outstanding invoice is paid, and a `paused` one
  // when it resumes with a payment method. Each would then renew under a
  // closed account nobody can sign in to cancel, so the sweep asks Stripe
  // to stop every subscription that is not already terminal.
  it("asks Stripe to stop revivable subscriptions, not only conferring ones", async () => {
    const userId = await makeAccount();
    const incomplete = await addSubscription(userId, { status: "incomplete" });
    const unpaid = await addSubscription(userId, { status: "unpaid" });
    const paused = await addSubscription(userId, { status: "paused" });
    await addSubscription(userId, { status: "incomplete_expired" });
    await addSubscription(userId, { status: "unpaid", cancelAtPeriodEnd: true });

    const result = await closeAccount(userId, NOW);

    expect(result).toMatchObject({ closed: true, renewalsCancelled: 3 });
    expect(stripeUpdate.mock.calls.map((call) => call[0]).sort()).toEqual(
      [incomplete, unpaid, paused].sort(),
    );
    for (const call of stripeUpdate.mock.calls) {
      expect(call[1]).toEqual({ cancel_at_period_end: true });
    }
  });

  it("leaves the account open when Stripe refuses, so the person can retry", async () => {
    const userId = await makeAccount();
    const { tokenId } = await addTokenAndGrant(userId);
    await addSubscription(userId);
    stripeUpdate.mockRejectedValue(new Error("stripe down"));

    await expect(closeAccount(userId, NOW)).rejects.toThrow("stripe down");

    expect((await readUser(userId))?.closedAt).toBeNull();
    const [token] = await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId));
    expect(token?.revokedAt).toBeNull();
  });

  it("is idempotent: closing a closed account changes nothing and calls nothing", async () => {
    const userId = await makeAccount();
    await addSubscription(userId);
    await closeAccount(userId, NOW);
    stripeUpdate.mockClear();
    const later = new Date(NOW.getTime() + 86_400_000);

    const result = await closeAccount(userId, later);

    expect(result).toMatchObject({ closed: false, alreadyClosed: true });
    expect(stripeUpdate).not.toHaveBeenCalled();
    expect((await readUser(userId))?.closedAt).toEqual(NOW);
  });

  it("answers null for an account that does not exist", async () => {
    expect(await closeAccount(`dev-${randomUUID()}`, NOW)).toBeNull();
  });
});
