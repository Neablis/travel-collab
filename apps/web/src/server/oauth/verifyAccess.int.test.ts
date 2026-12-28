// **An access token is verified against its own row and its grant, every
// call** (ADR-083 §7), against a real database: each refusal by name, and the
// one this file exists for, an access token revoked by RFC 7009 while its grant
// stays live.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "@/server/db/client";
import { oauthClientBlocks, oauthClients, oauthGrants, oauthTokens, users } from "@/server/db/schema";
import { issueGrant } from "@/server/entitlements/grants";
import { livePlanVersion } from "@/server/entitlements/planVersions";
import { keyedDigest } from "@/server/secrets/keyedDigest";
import { connectForTest as connect } from "@/server/test-support/oauthConnection";
import { upsertUser } from "@/server/identity/users";
import { mcpResource, oauthIssuer } from "./metadata";
import { grantIsLive, grantOf, revokeGrant } from "./grants";
import { revokeSecret } from "./tokens";
import { verifyAccessToken } from "./verifyAccess";

async function person(premium: boolean): Promise<string> {
  const id = `oauth-va-${randomUUID().slice(0, 8)}`;
  await upsertUser({ id, email: `${id}@example.test`, name: null, image: null });
  if (premium) {
    const plan = livePlanVersion("premium");
    await issueGrant({
      userId: id,
      planId: plan.planId,
      planVersion: plan.version,
      source: "admin",
      grantedBy: "dev-operator",
      reason: "M55 OAuth actor fixture.",
      expiresAt: null,
    });
  }
  return id;
}

describe("verifyAccessToken", () => {
  /** Rewrite the resource a token was minted for, as if it came from elsewhere. */
  async function setTokenResource(access: string, resource: string | null): Promise<void> {
    const { digest } = keyedDigest(access);
    await db.update(oauthTokens).set({ resource }).where(eq(oauthTokens.tokenHash, digest));
  }

  it("answers the grant, its owner, its client's name and its scopes for a live token", async () => {
    const owner = await person(true);
    const { grant, access } = await connect(owner, ["trips:read", "account:read"]);
    const verified = await verifyAccessToken(access);
    expect(verified).toEqual({
      ok: true,
      access: { grantId: grant.id, ownerId: owner, clientName: "Test app", scopes: new Set(["trips:read", "account:read"]), audience: "mcp", premium: true },
    });
  });

  it("answers the domain audience for a grant made for the domain, and refuses a third resource", async () => {
    const owner = await person(true);
    const { access } = await connect(owner, ["trips:read"], new Date(), oauthIssuer());
    expect(await verifyAccessToken(access)).toMatchObject({ ok: true, access: { audience: "domain" } });
    // The audience lives on the token, not the grant: a token minted for a
    // resource this server does not serve is refused, whatever its grant says.
    await setTokenResource(access, "https://elsewhere.example");
    expect(await verifyAccessToken(access)).toEqual({ ok: false, refusal: { reason: "resource" } });
  });

  it("answers the token's own audience when it differs from its grant's", async () => {
    const owner = await person(true);
    const { grant, access } = await connect(owner, ["trips:read"], new Date(), oauthIssuer());
    // A sign-in that named no resource mints a domain token by default and an
    // MCP token on request (Poppy 1.0 §4.5): the token's row carries which.
    const [token] = await db
      .select()
      .from(oauthTokens)
      .where(and(eq(oauthTokens.grantId, grant.id), eq(oauthTokens.kind, "access")));
    await db
      .update(oauthTokens)
      .set({ resource: mcpResource() })
      .where(eq(oauthTokens.id, token!.id));
    expect(await verifyAccessToken(access)).toMatchObject({ ok: true, access: { audience: "mcp" } });
    // And a token minted before the column existed reads as its grant's.
    await db.update(oauthTokens).set({ resource: null }).where(eq(oauthTokens.id, token!.id));
    expect(await verifyAccessToken(access)).toMatchObject({ ok: true, access: { audience: "domain" } });
  });

  it("refuses a token whose client the operator blocked, and takes it back once unblocked", async () => {
    const { grant, access } = await connect(await person(true));
    // Blocks name a protocol client_id, which only a CIMD client has.
    const cimdUrl = `https://blocked-${randomUUID()}.example/client.json`;
    await db.update(oauthClients).set({ kind: "cimd", cimdUrl, registeredIpHash: null }).where(eq(oauthClients.id, grant.clientId));
    await db.insert(oauthClientBlocks).values({ clientId: cimdUrl, blockedAt: new Date(), blockedBy: "dev-operator" });
    expect(await verifyAccessToken(access)).toEqual({ ok: false, refusal: { reason: "blocked" } });
    await db.delete(oauthClientBlocks).where(eq(oauthClientBlocks.clientId, cimdUrl));
    expect(await verifyAccessToken(access)).toMatchObject({ ok: true });
  });

  it("refuses as unknown a secret it never issued, a refresh token, and a tc_ token", async () => {
    const { refresh } = await connect(await person(true));
    expect(await verifyAccessToken("tco_neverIssued")).toEqual({ ok: false, refusal: { reason: "unknown" } });
    expect(await verifyAccessToken(refresh)).toEqual({ ok: false, refusal: { reason: "unknown" } });
    expect(await verifyAccessToken("tc_something")).toEqual({ ok: false, refusal: { reason: "unknown" } });
  });

  // A refresh token's `tcr_` prefix refuses it before any read, so this is the
  // case the `kind = 'access'` filter alone answers: a refresh row whose secret
  // is `tco_`-shaped.
  it("refuses as unknown a tco_ secret whose row is a refresh token", async () => {
    const { grant, access } = await connect(await person(true));
    await db
      .update(oauthTokens)
      .set({ kind: "refresh" })
      .where(and(eq(oauthTokens.grantId, grant.id), eq(oauthTokens.kind, "access")));
    expect(await verifyAccessToken(access)).toEqual({ ok: false, refusal: { reason: "unknown" } });
  });

  it("refuses an access token past its hour as expired", async () => {
    const issued = new Date();
    const { access } = await connect(await person(true), ["trips:read"], issued);
    const later = new Date(issued.getTime() + 60 * 60 * 1000 + 1);
    expect(await verifyAccessToken(access, later)).toEqual(
      expect.objectContaining({ ok: false, refusal: expect.objectContaining({ reason: "expired" }) }),
    );
  });

  // `issueTokens` caps a refresh token at its grant's expiry but not an access
  // token, so in a grant's last hour this is the only check that refuses one.
  it("refuses an access token still within its hour once its grant has expired", async () => {
    const { grant, access } = await connect(await person(true));
    const grantExpired = new Date(Date.now() - 1000);
    await db.update(oauthGrants).set({ expiresAt: grantExpired }).where(eq(oauthGrants.id, grant.id));
    expect(await verifyAccessToken(access)).toEqual({ ok: false, refusal: { reason: "expired", expiresAt: grantExpired } });
  });

  it("refuses every token of a grant its owner revoked", async () => {
    const owner = await person(true);
    const { grant, access } = await connect(owner);
    await revokeGrant(owner, grant.id, "owner");
    expect(await verifyAccessToken(access)).toEqual(
      expect.objectContaining({ ok: false, refusal: expect.objectContaining({ reason: "revoked" }) }),
    );
  });

  // RFC 7009 revocation of an access token marks that token alone: the grant
  // stays live, so a check of the grant only would still accept it.
  it("refuses an access token revoked on its own, while its grant stays live", async () => {
    const { grant, access } = await connect(await person(true));
    await revokeSecret(access);
    expect(grantIsLive((await grantOf(grant.id))!, new Date())).toBe(true);
    expect(await verifyAccessToken(access)).toEqual(
      expect.objectContaining({ ok: false, refusal: expect.objectContaining({ reason: "revoked" }) }),
    );
  });

  // Decision 10: a free owner's token verifies, marked not Premium, so its
  // read scopes work and the wrapper refuses Premium scopes per request.
  it("verifies a free owner's token and marks it not Premium", async () => {
    const owner = await person(false);
    const { access } = await connect(owner, ["trips:read", "trips:write"]);
    expect(await verifyAccessToken(access)).toMatchObject({
      ok: true,
      access: { ownerId: owner, premium: false, scopes: new Set(["trips:read", "trips:write"]) },
    });
  });

  // A grant consented in the race with a close leaves a live access token
  // the close sweep never revoked. The owner is resolved on read, so the
  // token is refused anyway; flagging the account after connecting leaves
  // exactly the rows that race leaves.
  it("refuses a token whose owner has closed, though its grant was never revoked", async () => {
    const owner = await person(true);
    const { grant, access } = await connect(owner);
    await db.update(users).set({ closedAt: new Date() }).where(eq(users.id, owner));

    expect(grantIsLive((await grantOf(grant.id))!, new Date())).toBe(true);
    expect(await verifyAccessToken(access)).toEqual({
      ok: false,
      refusal: { reason: "account-closed", ownerId: owner },
    });
  });

  it("refuses a token made for another resource (amendment C)", async () => {
    const { access } = await connect(await person(true));
    await setTokenResource(access, "https://elsewhere.example/api/mcp");
    expect(await verifyAccessToken(access)).toEqual({ ok: false, refusal: { reason: "resource" } });
  });
});
