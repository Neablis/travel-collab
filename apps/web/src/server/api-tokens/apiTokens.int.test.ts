// **Scoped account API tokens** (M22 Phase 1), against a real database.
//
// Four things this file exists to prove, in the order they would hurt:
// hashing (a stolen table is not a stolen credential), the revocation race,
// resolve-on-read (no job, no sweep), and that a LAPSE DISABLES WITHOUT
// REVOKING — so re-entitling restores every integration with zero writes.
//
// **None of it needs Stripe or a deploy.** An entitlement here comes from an
// admin grant, which is account state; that is what M20 built the grant path
// for, and it is why a tier gate in this repo is provable in CI rather than by
// watching production once.
import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/server/db/client";
import { apiTokens, users } from "@/server/db/schema";
import { upsertUser } from "@/server/identity/users";
import { allGrantsFor, issueGrant } from "@/server/entitlements/grants";
import { livePlanVersion } from "@/server/entitlements/planVersions";
import { accountCan } from "@/server/entitlements/resolver";
import { ApiTokenPepperMissingError, keyedDigest } from "@/server/secrets/keyedDigest";
import { legacyScryptDigest, matchesLegacyToken } from "./legacyScrypt";
import {
  API_TOKEN_MAX_LIFETIME_DAYS,
  expiredTokensFor,
  listTokens,
  mintToken,
  revokeToken,
  touchLastUsed,
  verifyToken,
} from "./index";

// Counted, never replaced: every call still runs the real scrypt verify, so the
// legacy tests below prove the real thing and one of them counts how often.
vi.mock("./legacyScrypt", async (importOriginal) => {
  const real = await importOriginal<typeof import("./legacyScrypt")>();
  return { ...real, matchesLegacyToken: vi.fn(real.matchesLegacyToken) };
});

const newUser = () => `dev-${randomUUID()}`;

/** An account holding nothing. `free` grants no `api.tokens`. */
async function freeAccount(): Promise<string> {
  const id = newUser();
  await upsertUser({ id, email: `${id}@example.test`, name: null, image: null });
  return id;
}

/**
 * An account that may mint tokens — **by grant, not by purchase.**
 *
 * `issueGrant` pins `livePlanVersion("premium")`, which is `premium@v2`, the
 * version M22 published to carry `api.tokens`. No Stripe, no checkout, no
 * subscription row: an operator action against a UI M20 already shipped.
 */
async function entitledAccount(): Promise<string> {
  const id = await freeAccount();
  const premium = livePlanVersion("premium");
  await issueGrant({
    userId: id,
    planId: premium.planId,
    planVersion: premium.version,
    source: "admin",
    grantedBy: "dev-operator",
    reason: "M22 test fixture.",
    expiresAt: null,
  });
  return id;
}

const input = (over: Partial<Parameters<typeof mintToken>[1]> = {}) => ({
  name: "Calendar sync",
  scopes: ["trips:read" as const],
  tripIds: null,
  expiresInDays: 90,
  ...over,
});

describe("the entitlement gates Premium scopes, not reading", () => {
  // Decision 10 (2026-12-12): a free account mints a read token; a token
  // carrying a write scope, or places:read, needs Premium at mint time.
  it("lets a free account mint a read token, and refuses it a Premium scope", async () => {
    const free = await freeAccount();
    expect(await accountCan(free, "api.tokens")).toBe(false);
    expect((await mintToken(free, input())).ok).toBe(true);
    expect(await mintToken(free, input({ scopes: ["trips:read", "trips:write"] }))).toEqual({
      ok: false,
      reason: "not-entitled",
      scopes: ["trips:write"],
    });
    expect(await mintToken(free, input({ scopes: ["places:read"] }))).toEqual({
      ok: false,
      reason: "not-entitled",
      scopes: ["places:read"],
    });

    const entitled = await entitledAccount();
    expect(await accountCan(entitled, "api.tokens")).toBe(true);
    const minted = await mintToken(entitled, input({ scopes: ["trips:write", "places:read"] }));
    expect(minted.ok).toBe(true);
  });

  // **A LAPSE DISABLES; IT DOES NOT REVOKE.** The single most important
  // property in this file: a billing lapse must never destroy a customer's
  // integration.
  it("keeps a lapsed token reading, marks it not Premium, and restores Premium when the grant returns", async () => {
    // A grant with a week on it — a lapse modelled the way one actually
    // happens, by time passing rather than by anyone revoking anything. No job
    // runs; `accountCan` simply answers differently at a later `now`.
    const owner = await freeAccount();
    const premium = livePlanVersion("premium");
    const week = { planId: premium.planId, planVersion: premium.version, source: "admin" as const };
    await issueGrant({
      ...week,
      userId: owner,
      grantedBy: "dev-operator",
      reason: "One week.",
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });

    const minted = await mintToken(owner, input({ scopes: ["trips:read", "trips:write"] }));
    expect(minted.ok).toBe(true);
    const secret = minted.ok ? minted.created.secret : "";
    const tokenId = minted.ok ? minted.created.token.tokenId : "";
    expect(await verifyToken(secret)).toMatchObject({ ok: true, token: { premium: true } });

    const before = (await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId)))[0]!;

    // Eight days later the grant no longer confers. The token still verifies
    // for its read scopes (free read-only), carrying premium: false so the
    // wrapper can refuse its write scope with a 402 naming the upgrade.
    const lapsed = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
    expect(await verifyToken(secret, lapsed)).toMatchObject({ ok: true, token: { premium: false } });

    // **`revoked_at` stayed null and the row is byte-identical.** This is the
    // assertion that makes "disables, not revokes" a fact rather than a
    // description — and it is what makes the restore below cost nothing.
    const after = (await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId)))[0]!;
    expect(after.revokedAt).toBeNull();
    expect(after).toEqual(before);

    // Re-entitle — a resubscribe, or an operator re-granting — and every token
    // this account holds works again. **Zero writes to any token row.**
    await issueGrant({
      ...week,
      userId: owner,
      grantedBy: "dev-operator",
      reason: "Resubscribed.",
      expiresAt: null,
    });
    expect(await verifyToken(secret, lapsed)).toMatchObject({ ok: true, token: { premium: true } });
    const restored = (await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId)))[0]!;
    expect(restored).toEqual(before);
  });

  // The entitlement is read per request from the database — never cached on
  // the row, never from a JWT. There is no column to go stale.
  it("keeps no plan or entitlement on the token row", async () => {
    const owner = await entitledAccount();
    const minted = await mintToken(owner, input());
    const tokenId = minted.ok ? minted.created.token.tokenId : "";
    const row = (await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId)))[0]!;
    expect(Object.keys(row)).not.toContain("planId");
    expect(Object.keys(row)).not.toContain("planVersion");
    expect(Object.keys(row)).not.toContain("entitlements");
  });
});

describe("a closed account's tokens", () => {
  // The close sweep revokes every token it can see, but a mint that raced it
  // (checked entitlement while the account was open, inserted after the
  // sweep) leaves a live row the sweep never saw. Resolving the owner on
  // read is what refuses it anyway.
  it("refuses a token minted after its owner closed, without revoking the row", async () => {
    const owner = await entitledAccount();
    await db.update(users).set({ closedAt: new Date() }).where(eq(users.id, owner));

    const minted = await mintToken(owner, input());
    expect(minted.ok).toBe(true);
    const secret = minted.ok ? minted.created.secret : "";
    const tokenId = minted.ok ? minted.created.token.tokenId : "";

    expect(await verifyToken(secret)).toEqual({
      ok: false,
      refusal: { reason: "account-closed", ownerId: owner },
    });
    // Refused on read, not swept: the row is untouched, so a support restore
    // (clearing `closed_at`) is the only thing that could revive it.
    const [row] = await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId));
    expect(row?.revokedAt).toBeNull();
  });
});

describe("who does NOT get api.tokens, and why that is a decision not a bug", () => {
  // **A founder grant pins `premium@v1`, and `premium@v1` never learned the
  // word.** Migration 0019 backfilled every account that existed before M20
  // with a permanent `premium` grant hardcoded at version 1, so that nobody
  // *"loses a capability they had the day before"*. M22 publishes `premium@v2`
  // and puts `api.tokens` on it — and a grant confers the version it was pinned
  // at, forever, which is M20 rule 4 working exactly as designed.
  //
  // So every founder keeps permanent premium-equivalent access and **does not
  // get API tokens**. This test states that rather than discovering it in
  // production, and it is deliberately written as the CURRENT behaviour, not as
  // a wish: if Mitchell decides founders should have tokens, the fix is an
  // additive `premium@v2` grant and this test changes in the same diff that
  // makes it true.
  it("refuses a founder pinned to premium@v1, whose grant predates the entitlement", async () => {
    const founder = await freeAccount();
    await issueGrant({
      userId: founder,
      planId: "premium",
      // The literal 1 is migration 0019's, not a convenience: `'premium', 1` is
      // written into the backfill's INSERT.
      planVersion: 1,
      source: "founder",
      grantedBy: null,
      reason: "Account existed before entitlements were introduced (M20 migration 0019).",
      expiresAt: null,
    });

    // Everything premium@v1 ever granted, still granted, permanently.
    expect(await accountCan(founder, "ai.ask")).toBe(true);
    expect(await accountCan(founder, "ai.command")).toBe(true);
    expect(await accountCan(founder, "trip.collaborators")).toBe(true);

    // And not the one M22 added.
    expect(await accountCan(founder, "api.tokens")).toBe(false);
    // Reading is free, so a founder mints a read token; a write still needs
    // the entitlement premium@v1 never carried.
    expect((await mintToken(founder, input())).ok).toBe(true);
    expect(await mintToken(founder, input({ scopes: ["trips:write"] }))).toEqual({
      ok: false,
      reason: "not-entitled",
      scopes: ["trips:write"],
    });
  });

  // The remedy, if one is wanted, needs no new machinery — which is the reason
  // this gap is cheap to close whenever it is decided. A second grant is
  // additive: the v1 grant is untouched and still pinned, and the resolver
  // unions them.
  it("is fixed by an additive v2 grant, leaving the pinned v1 grant alone", async () => {
    const founder = await freeAccount();
    await issueGrant({
      userId: founder,
      planId: "premium",
      planVersion: 1,
      source: "founder",
      grantedBy: null,
      reason: "Founder.",
      expiresAt: null,
    });
    expect(await accountCan(founder, "api.tokens")).toBe(false);

    const premium = livePlanVersion("premium");
    await issueGrant({
      userId: founder,
      planId: premium.planId,
      planVersion: premium.version,
      source: "admin",
      grantedBy: "dev-operator",
      reason: "Founders get API tokens.",
      expiresAt: null,
    });
    expect(await accountCan(founder, "api.tokens")).toBe(true);
    expect((await mintToken(founder, input())).ok).toBe(true);

    // **The founder grant is untouched and still pinned to v1.** Nothing
    // rewrote history to achieve this — which is what keeps *"what did this
    // account hold on 2026-09-14"* answerable.
    const all = await allGrantsFor(founder);
    const original = all.find((g) => g.source === "founder")!;
    expect(original.planVersion).toBe(1);
  });
});

describe("the mint boundary parses its whole input", () => {
  // **Not just the lifetime.** Writing `name`, `scopes` and `tripIds` through
  // unparsed meant an internal caller could store a scope the enum does not
  // know — which `toDto` then silently filters out, so the token comes back with
  // fewer powers than it was asked for and nothing says so (CodeRabbit on pull request 185).
  it("refuses a scope the enum does not know rather than storing it", async () => {
    const owner = await entitledAccount();
    const refused = await mintToken(owner, {
      ...input(),
      scopes: ["trips:read", "trips:obliterate"] as never,
    });
    expect(refused.ok).toBe(false);
    expect(refused.ok === false && refused.reason).toBe("invalid-input");
    expect(await listTokens(owner)).toHaveLength(0);
  });

  it("still answers invalid-lifetime for a lifetime, so a caller can act on it", async () => {
    const owner = await entitledAccount();
    const over = await mintToken(owner, input({ expiresInDays: API_TOKEN_MAX_LIFETIME_DAYS + 1 }));
    expect(over).toEqual({
      ok: false,
      reason: "invalid-lifetime",
      maxDays: API_TOKEN_MAX_LIFETIME_DAYS,
    });
  });

  it("refuses a blank name and an empty trip list", async () => {
    const owner = await entitledAccount();
    expect((await mintToken(owner, input({ name: "   " }))).ok).toBe(false);
    expect((await mintToken(owner, input({ tripIds: [] }))).ok).toBe(false);
    expect(await listTokens(owner)).toHaveLength(0);
  });
});

describe("the pepper", () => {
  // **A keyed digest, not a bare hash.** The point is that the database alone
  // cannot verify a token: recomputing the digest needs a key that does not live
  // in Postgres. CodeQL's `js/insufficient-password-hash` flagged the bare
  // `sha256` this replaced; the reasoning for HMAC over a slow KDF — 32 bytes of
  // CSPRNG has no space to guess through, and a KDF would charge ~37ms on every
  // API request to defend nothing — is in `keyedDigest` (ADR-083 §2).
  it("keys the stored digest, so the same secret hashes differently under a different pepper", async () => {
    const owner = await entitledAccount();
    const minted = await mintToken(owner, input());
    expect(minted.ok).toBe(true);
    const secret = minted.ok ? minted.created.secret : "";
    const tokenId = minted.ok ? minted.created.token.tokenId : "";
    const stored = (await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId)))[0]!;
    expect(stored.tokenHash).toMatch(/^[0-9a-f]{64}$/);

    // **The rotation IS the proof that the digest is keyed**, and it is the whole
    // proof. An earlier version of this test also computed
    // `createHash("sha256").update(secret)` and asserted the stored digest
    // differed from it — which is redundant: if the digest were unkeyed, changing
    // the pepper could not change whether this secret resolves, and the
    // assertion below would not hold. (It also put a textbook
    // "credential hashed with a fast hash" into the tree for a static analyser
    // to find, in a file whose point is that we do not do that.)
    //
    // Under a replaced pepper with no previous key set, the same secret no
    // longer resolves — every token dies, which is the right blast radius for a
    // key compromise. A planned rotation keeps the old key as the previous one
    // (the next test).
    const original = process.env.API_TOKEN_PEPPER;
    process.env.API_TOKEN_PEPPER = "a-different-key-entirely-of-32-bytes";
    try {
      const refused = await verifyToken(secret);
      expect(refused.ok).toBe(false);
      expect(refused.ok === false && refused.refusal.reason).toBe("unknown");
    } finally {
      process.env.API_TOKEN_PEPPER = original;
    }
    // Restored, it works again — nothing about the row changed.
    expect((await verifyToken(secret)).ok).toBe(true);
  });

  // **The one shared helper, not a second hashing rule** (ADR-083 §2). OAuth's
  // secrets are looked up by `keyedDigest` too, so an API token stored any other
  // way would be the second rule that ADR refused.
  it("stores a new token under the shared keyed digest", async () => {
    const owner = await entitledAccount();
    const minted = await mintToken(owner, input());
    const secret = minted.ok ? minted.created.secret : "";
    const tokenId = minted.ok ? minted.created.token.tokenId : "";
    const stored = (await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId)))[0]!;
    expect({ digest: stored.tokenHash, keyVersion: stored.keyVersion }).toEqual(keyedDigest(secret));
    expect((await verifyToken(secret)).ok).toBe(true);
  });

  // **Rotation is not a mass logout** (GitLab's `sha256_candidates`). The old
  // pepper moves to `API_TOKEN_PEPPER_PREVIOUS`, and a token minted under it
  // keeps verifying until that variable is dropped.
  it("still verifies a token minted under the previous pepper after a rotation", async () => {
    const owner = await entitledAccount();
    const minted = await mintToken(owner, input());
    const secret = minted.ok ? minted.created.secret : "";

    const original = process.env.API_TOKEN_PEPPER!;
    process.env.API_TOKEN_PEPPER = "the-rotated-in-key-of-at-least-32-bytes";
    process.env.API_TOKEN_PEPPER_PREVIOUS = original;
    try {
      const verified = await verifyToken(secret);
      expect(verified.ok).toBe(true);
      // And once the previous key is dropped, it is gone, as the rotation runbook says.
      delete process.env.API_TOKEN_PEPPER_PREVIOUS;
      const refused = await verifyToken(secret);
      expect(refused.ok === false && refused.refusal.reason).toBe("unknown");
    } finally {
      process.env.API_TOKEN_PEPPER = original;
      delete process.env.API_TOKEN_PEPPER_PREVIOUS;
    }
  });

  // **Fails closed and loudly.** An empty pepper still produces a stable digest,
  // so a silent fallback would leave tokens working while the property the key
  // exists for did not hold — nothing would error, which is the worst way for a
  // credential store to be wrong.
  it("refuses to mint or verify at all when it is unset", async () => {
    const owner = await entitledAccount();
    const minted = await mintToken(owner, input());
    const secret = minted.ok ? minted.created.secret : "";

    const original = process.env.API_TOKEN_PEPPER;
    delete process.env.API_TOKEN_PEPPER;
    try {
      await expect(mintToken(owner, input())).rejects.toThrow(ApiTokenPepperMissingError);
      await expect(verifyToken(secret)).rejects.toThrow(/API_TOKEN_PEPPER is not set/);
    } finally {
      process.env.API_TOKEN_PEPPER = original;
    }
  });
});

describe("the secret", () => {
  // **A stolen table is not a stolen credential.**
  it("is returned exactly once and never stored", async () => {
    const owner = await entitledAccount();
    const minted = await mintToken(owner, input());
    expect(minted.ok).toBe(true);
    const secret = minted.ok ? minted.created.secret : "";
    const tokenId = minted.ok ? minted.created.token.tokenId : "";

    expect(secret.startsWith("tc_")).toBe(true);

    const row = (await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId)))[0]!;
    // Not in any column, in any encoding anyone would reach for.
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(row.tokenHash).not.toBe(secret);
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    // The prefix is a display handle, not a shard of the secret worth having.
    expect(secret.startsWith(row.prefix)).toBe(true);
    expect(row.prefix.length).toBeLessThan(secret.length / 2);

    // And the read path can never hand it back.
    const [listed] = await listTokens(owner);
    expect(JSON.stringify(listed)).not.toContain(secret);
  });

  it("is different every time, and only its own token verifies", async () => {
    const owner = await entitledAccount();
    const a = await mintToken(owner, input({ name: "A" }));
    const b = await mintToken(owner, input({ name: "B" }));
    const secretA = a.ok ? a.created.secret : "";
    const secretB = b.ok ? b.created.secret : "";
    expect(secretA).not.toBe(secretB);

    // **Both directions, because one direction proves less than it looks.**
    // Verifying only A cannot detect a B-resolves-to-A mapping, which is the
    // failure that matters — one token answering as another (CodeRabbit on pull request 185).
    const verifiedA = await verifyToken(secretA);
    expect(verifiedA.ok && verifiedA.token.tokenId).toBe(a.ok ? a.created.token.tokenId : "");
    const verifiedB = await verifyToken(secretB);
    expect(verifiedB.ok && verifiedB.token.tokenId).toBe(b.ok ? b.created.token.tokenId : "");
    expect(verifiedA.ok && verifiedA.token.tokenId).not.toBe(
      verifiedB.ok ? verifiedB.token.tokenId : "",
    );
  });

  it("refuses a secret that was never minted, without touching the prefix check", async () => {
    for (const nonsense of ["", "bearer", "tc_", "tc_notarealsecret", "sk_live_something"]) {
      const result = await verifyToken(nonsense);
      expect(result.ok, nonsense).toBe(false);
      expect(result.ok === false && result.refusal.reason, nonsense).toBe("unknown");
    }
  });
});

describe("expiry is resolved on read and never swept", () => {
  it("refuses an expired token, keeps the row, and says expired rather than revoked", async () => {
    const owner = await entitledAccount();
    const minted = await mintToken(owner, input({ expiresInDays: 1 }));
    const secret = minted.ok ? minted.created.secret : "";
    const tokenId = minted.ok ? minted.created.token.tokenId : "";

    const later = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
    const refused = await verifyToken(secret, later);
    expect(refused.ok).toBe(false);
    expect(refused.ok === false && refused.refusal.reason).toBe("expired");

    // **Refused, not deleted.** The row is how its owner learns what lapsed.
    const rows = await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.revokedAt).toBeNull();
    // And it is still listable, which is what makes that legible.
    expect((await listTokens(owner)).map((t) => t.tokenId)).toContain(tokenId);
    expect((await expiredTokensFor(owner, later)).map((t) => t.tokenId)).toContain(tokenId);
  });

  // An expired token answers differently from a revoked one, so an integrator
  // learns "mint a new one" rather than "you were cut off".
  it("reports a revoked token as revoked even after it also expires", async () => {
    const owner = await entitledAccount();
    const minted = await mintToken(owner, input({ expiresInDays: 1 }));
    const secret = minted.ok ? minted.created.secret : "";
    const tokenId = minted.ok ? minted.created.token.tokenId : "";
    await revokeToken(owner, tokenId);

    const later = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
    const refused = await verifyToken(secret, later);
    expect(refused.ok === false && refused.refusal.reason).toBe("revoked");
  });

  it("refuses a lifetime past the ceiling rather than clamping it", async () => {
    const owner = await entitledAccount();
    const over = await mintToken(owner, input({ expiresInDays: API_TOKEN_MAX_LIFETIME_DAYS + 1 }));
    expect(over).toEqual({
      ok: false,
      reason: "invalid-lifetime",
      maxDays: API_TOKEN_MAX_LIFETIME_DAYS,
    });
    // Nothing was written — a refusal is not a silently shortened token.
    expect(await listTokens(owner)).toHaveLength(0);
  });
});

describe("revocation", () => {
  // The hard-won shape from `revokeInvite` (PR #71 §1): a guarded UPDATE,
  // never a read followed by a write.
  it("is idempotent, and a second revoke does not move the timestamp", async () => {
    const owner = await entitledAccount();
    const minted = await mintToken(owner, input());
    const tokenId = minted.ok ? minted.created.token.tokenId : "";

    const first = await revokeToken(owner, tokenId);
    expect(first.ok).toBe(true);
    const revokedAt = first.ok ? first.token.revokedAt : null;
    expect(revokedAt).not.toBeNull();

    // Already-revoked is `ok`, not 404 — matching `revokeShare`, so a
    // double-click cannot produce a scary error.
    // The owner did it, and the list says so.
    expect(first.ok && first.token.revokedReason).toBe("owner");

    const second = await revokeToken(owner, tokenId, new Date(Date.now() + 60_000));
    expect(second.ok).toBe(true);
    // **The guard did its job**: the second call matched nothing and fell
    // through to a read, so the original timestamp stands. An unguarded UPDATE
    // would have overwritten it and lost when the cut-off actually happened.
    expect(second.ok && second.token.revokedAt).toBe(revokedAt);
  });

  it("only lets the owner revoke, and answers 404 rather than 500 for a non-uuid", async () => {
    const owner = await entitledAccount();
    const stranger = await entitledAccount();
    const minted = await mintToken(owner, input());
    const tokenId = minted.ok ? minted.created.token.tokenId : "";

    // A stranger who somehow knows the id gets "no such token", and the token
    // keeps working.
    expect(await revokeToken(stranger, tokenId)).toEqual({ ok: false, reason: "not-found" });
    const secret = minted.ok ? minted.created.secret : "";
    expect((await verifyToken(secret)).ok).toBe(true);

    // `id` is a uuid column, so a non-uuid would make the UPDATE fail with
    // Postgres `22P02` and the route 500 (KI-2026-09-05-x).
    expect(await revokeToken(owner, "not-a-uuid")).toEqual({ ok: false, reason: "not-found" });
    expect(await revokeToken(owner, randomUUID())).toEqual({ ok: false, reason: "not-found" });
  });

  it("stops the token working immediately", async () => {
    const owner = await entitledAccount();
    const minted = await mintToken(owner, input());
    const secret = minted.ok ? minted.created.secret : "";
    const tokenId = minted.ok ? minted.created.token.tokenId : "";
    expect((await verifyToken(secret)).ok).toBe(true);
    await revokeToken(owner, tokenId);
    const refused = await verifyToken(secret);
    expect(refused.ok === false && refused.refusal.reason).toBe("revoked");
  });
});

describe("a token minted before storage changed (migration 0069)", () => {
  // A row as 0069 left it: a scrypt digest the keyed lookup can never find,
  // revoked with `storage-changed`.
  async function legacyRow(over: Partial<typeof apiTokens.$inferInsert> = {}) {
    const owner = await entitledAccount();
    const secret = `tc_${randomBytes(32).toString("base64url")}`;
    const revokedAt = new Date("2026-10-28T09:00:00.000Z");
    const id = randomUUID();
    await db.insert(apiTokens).values({
      id,
      ownerId: owner,
      name: "Before 0069",
      tokenHash: await legacyScryptDigest(secret, process.env.API_TOKEN_PEPPER!),
      keyVersion: "scrypt",
      prefix: secret.slice(0, 8),
      scopes: ["trips:read"],
      tripIds: null,
      createdAt: new Date("2026-09-01T00:00:00.000Z"),
      lastUsedAt: null,
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      revokedAt,
      revokedReason: "storage-changed",
      ...over,
    });
    return { owner, secret, revokedAt, id };
  }

  // **Revoked, and saying why**, rather than "not valid", which reads as a typo
  // to someone whose token worked yesterday.
  it("is refused as revoked with storage-changed, not as unknown", async () => {
    const { secret, revokedAt } = await legacyRow();
    expect(await verifyToken(secret)).toEqual({
      ok: false,
      refusal: { reason: "revoked", revokedAt, revokedReason: "storage-changed" },
    });
  });

  // **A rotation before 2027-10-27 keeps the reason.** 0069's rows were salted
  // with the pepper of the day; once that moves to `API_TOKEN_PEPPER_PREVIOUS`,
  // salting with the current one alone would answer "not valid" for every one.
  it("is still refused as storage-changed after a pepper rotation", async () => {
    const { secret, revokedAt } = await legacyRow();
    const original = process.env.API_TOKEN_PEPPER!;
    process.env.API_TOKEN_PEPPER = "the-rotated-in-key-of-at-least-32-bytes";
    process.env.API_TOKEN_PEPPER_PREVIOUS = original;
    try {
      expect(await verifyToken(secret)).toEqual({
        ok: false,
        refusal: { reason: "revoked", revokedAt, revokedReason: "storage-changed" },
      });
    } finally {
      process.env.API_TOKEN_PEPPER = original;
      delete process.env.API_TOKEN_PEPPER_PREVIOUS;
    }
  });

  // The legacy branch confirms the secret, not just its 8-character prefix.
  it("does not answer for a different secret that shares the prefix", async () => {
    const { secret } = await legacyRow();
    const impostor = `${secret.slice(0, 8)}${randomBytes(32).toString("base64url")}`;
    const refused = await verifyToken(impostor);
    expect(refused.ok === false && refused.refusal.reason).toBe("unknown");
  });

  // **One scrypt per request, however many rows share the prefix.** The prefix
  // is shown in the UI, so each extra row would be ~37ms anyone could buy.
  it("pays for one scrypt verify when two of 0069's rows share the prefix", async () => {
    const { secret } = await legacyRow();
    const prefix = secret.slice(0, 8);
    const twin = `${prefix}${randomBytes(32).toString("base64url")}`;
    await legacyRow({ prefix, tokenHash: await legacyScryptDigest(twin, process.env.API_TOKEN_PEPPER!) });
    const impostor = `${prefix}${randomBytes(32).toString("base64url")}`;

    vi.mocked(matchesLegacyToken).mockClear();
    const refused = await verifyToken(impostor);
    expect(refused.ok === false && refused.refusal.reason).toBe("unknown");
    expect(matchesLegacyToken).toHaveBeenCalledTimes(1);
  });

  // Only 0069's rows reach the scrypt verify (ADR-083 §3: anything else is
  // unknown), so nobody else's miss pays ~37ms for it.
  it("answers unknown for a pre-0069 row that 0069 did not revoke", async () => {
    const { secret } = await legacyRow({ revokedReason: null });
    const refused = await verifyToken(secret);
    expect(refused.ok === false && refused.refusal.reason).toBe("unknown");
  });

  it("lists with its reason, so the token list can say what happened", async () => {
    const { owner, id } = await legacyRow();
    const [listed] = await listTokens(owner);
    expect(listed!.tokenId).toBe(id);
    expect(listed!.revokedReason).toBe("storage-changed");
  });
});

describe("what a verified token carries", () => {
  it("hands the wrapper the scopes and trip confinement, parsed", async () => {
    const owner = await entitledAccount();
    const tripId = randomUUID();
    const minted = await mintToken(
      owner,
      input({ scopes: ["trips:read", "notebook:write"], tripIds: [tripId] }),
    );
    const verified = await verifyToken(minted.ok ? minted.created.secret : "");
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.token.ownerId).toBe(owner);
    expect([...verified.token.scopes].sort()).toEqual(["notebook:write", "trips:read"]);
    expect(verified.token.tripIds).not.toBeNull();
    expect([...verified.token.tripIds!]).toEqual([tripId]);
  });

  // `null` is account-wide and follows membership live — every trip the owner
  // can reach, including ones created after the token was minted.
  it("distinguishes account-wide from confined", async () => {
    const owner = await entitledAccount();
    const minted = await mintToken(owner, input({ tripIds: null }));
    const verified = await verifyToken(minted.ok ? minted.created.secret : "");
    expect(verified.ok && verified.token.tripIds).toBeNull();
  });

  // **A `text[]` column is not a guarantee.** A scope retired from the enum
  // must not flow into an authorisation decision as a string nothing
  // recognises — and one bad entry must not make a token unlistable, because
  // an unlistable token is an unrevokable one.
  it("drops a scope the enum no longer knows, rather than trusting or throwing", async () => {
    const owner = await entitledAccount();
    const minted = await mintToken(owner, input({ scopes: ["trips:read"] }));
    const tokenId = minted.ok ? minted.created.token.tokenId : "";
    await db
      .update(apiTokens)
      .set({ scopes: ["trips:read", "trips:obliterate"] as never })
      .where(eq(apiTokens.id, tokenId));

    const verified = await verifyToken(minted.ok ? minted.created.secret : "");
    expect(verified.ok && [...verified.token.scopes]).toEqual(["trips:read"]);
    const [listed] = await listTokens(owner);
    expect(listed!.scopes).toEqual(["trips:read"]);
  });
});

describe("last_used_at", () => {
  // A write on a read path, bounded to once per five minutes (Decision 7).
  it("records a first use, then coarsens", async () => {
    const owner = await entitledAccount();
    const minted = await mintToken(owner, input());
    const tokenId = minted.ok ? minted.created.token.tokenId : "";
    expect(minted.ok && minted.created.token.lastUsedAt).toBeNull();

    const first = new Date();
    await touchLastUsed(tokenId, first);
    const afterFirst = (await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId)))[0]!;
    expect(afterFirst.lastUsedAt).not.toBeNull();

    // A second use a minute later is not worth a write.
    await touchLastUsed(tokenId, new Date(first.getTime() + 60_000));
    const afterSecond = (await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId)))[0]!;
    expect(afterSecond.lastUsedAt).toEqual(afterFirst.lastUsedAt);

    // Six minutes later, it is.
    await touchLastUsed(tokenId, new Date(first.getTime() + 6 * 60_000));
    const afterThird = (await db.select().from(apiTokens).where(eq(apiTokens.id, tokenId)))[0]!;
    expect(afterThird.lastUsedAt).not.toEqual(afterFirst.lastUsedAt);
  });
});

describe("bookkeeping never fails a request", () => {
  // **The contract is the function's own, not every caller's.** `touchLastUsed`
  // promises it never fails a request; before this it simply rejected, and the
  // promise held only because the one caller happened to write `.catch`
  // (CodeRabbit on pull request 185).
  //
  // A non-uuid id makes Postgres raise `22P02` inside the UPDATE — a real
  // rejection from the real database, so this needs no mock to produce the
  // failure the catch exists for.
  it("resolves rather than rejecting when the update itself fails", async () => {
    await expect(touchLastUsed("not-a-uuid")).resolves.toBeUndefined();
  });
});

describe("listing", () => {
  it("shows this account's tokens newest first, and nobody else's", async () => {
    const owner = await entitledAccount();
    const stranger = await entitledAccount();
    // **Explicit, distinct timestamps.** `mintToken` defaults `now` to
    // `new Date()`, so two mints can land in the same millisecond — and the
    // assertion below would then be testing whatever order Postgres returned
    // (CodeRabbit on pull request 185). The ordering is the implementation's job to guarantee;
    // pinning these is what makes this test about the guarantee rather than
    // about luck.
    const firstAt = new Date(Date.now() - 60_000);
    await mintToken(owner, input({ name: "First" }), firstAt);
    await mintToken(owner, input({ name: "Second" }), new Date(firstAt.getTime() + 1_000));
    await mintToken(stranger, input({ name: "Theirs" }), firstAt);

    const mine = await listTokens(owner);
    expect(mine.map((t) => t.name)).toEqual(["Second", "First"]);
    expect(mine.every((t) => !t.name.includes("Theirs"))).toBe(true);
  });

  // **The tie-break, which is what the flaky-test finding was really about.**
  // Two tokens minted in the same millisecond must still come back in a stable
  // order, or the list reshuffles under someone deciding which one to revoke.
  it("orders tokens minted in the same millisecond stably", async () => {
    const owner = await entitledAccount();
    const sameInstant = new Date();
    for (const name of ["A", "B", "C"]) {
      await mintToken(owner, input({ name }), sameInstant);
    }
    const once = (await listTokens(owner)).map((t) => t.tokenId);
    const twice = (await listTokens(owner)).map((t) => t.tokenId);
    expect(once).toHaveLength(3);
    expect(twice).toEqual(once);
    // Descending by id is the declared tie-break, so the order is a fact about
    // the rows rather than about the query plan.
    expect(once).toEqual([...once].sort().reverse());
  });
});
