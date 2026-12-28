import { and, eq, inArray } from "drizzle-orm";
import { OAUTH_ACCESS_PREFIX, type ApiScope } from "@tc/contracts";
import { closedAtOf } from "@/server/identity/accountClosed";
import { db } from "@/server/db/client";
import { oauthClients, oauthTokens } from "@/server/db/schema";
import { accountCan } from "@/server/entitlements/resolver";
import { keyedDigestCandidates } from "@/server/secrets/keyedDigest";
import { clientIsBlocked } from "./clients";
import { grantOf, grantScopes } from "./grants";
import { mcpResource, oauthIssuer } from "./metadata";

// **An OAuth access token, verified on every call** (ADR-083 §7), the way
// `verifyToken` verifies a `tc_` token: everything resolved on read, nothing
// cached, nothing swept. A token is only as alive as its grant, so the grant is
// read here too, and the owner's plan with it.

/** Why an access token was refused. `route()` maps each to a status and a wire code. */
export type AccessRefusal =
  /** No access token carries this digest. Also the answer for a malformed secret. */
  | { reason: "unknown" }
  /** The token itself (RFC 7009), or its grant, was revoked. */
  | { reason: "revoked"; revokedAt: Date }
  /** The token's hour, or its grant's year, ran out. */
  | { reason: "expired"; expiresAt: Date }
  /** Presented where its audience is not: an `/api/mcp` token on v1, or a domain one in MCP (`resolveActor`). */
  | { reason: "audience" }
  /** The grant was made for neither this server's domain nor its `/api/mcp` (amendment C). */
  | { reason: "resource" }
  /** The operator blocked the grant's client (ADR-089 decision 3). The grant is untouched, so unblocking restores it. */
  | { reason: "blocked" }
  // No not-entitled refusal: since decision 10 a grant verifies on any plan,
  // and Premium is a per-scope question the wrapper answers.
  /** Real and live, but its owner closed the account (a consent that raced the close sweep). */
  | { reason: "account-closed"; ownerId: string };

export interface VerifiedAccess {
  grantId: string;
  ownerId: string;
  clientName: string;
  scopes: ReadonlySet<ApiScope>;
  /**
   * Whether the owner's plan grants `api.tokens` right now. False still
   * verifies: free read scopes work, Premium scopes answer 402 in `route()`.
   */
  premium: boolean;
  /** `mcp` is the connector's token, `domain` a Personal Agent's: each works at its own endpoint only (Poppy 7). */
  audience: "mcp" | "domain";
}

export type AccessResult = { ok: true; access: VerifiedAccess } | { ok: false; refusal: AccessRefusal };

const refuse = (refusal: AccessRefusal): AccessResult => ({ ok: false, refusal });

/**
 * Verifies an OAuth access token presented as a bearer, reading the token, its
 * grant and the owner's plan afresh. Returns the grant's owner, client name,
 * scopes and Premium standing, or the first refusal in order: unknown, revoked,
 * expired, account-closed, resource, blocked. Never refuses for `audience`: it
 * names it, and the caller decides. Never refuses for plan either (decision 10).
 */
export async function verifyAccessToken(secret: string, now: Date = new Date()): Promise<AccessResult> {
  if (!secret.startsWith(OAUTH_ACCESS_PREFIX)) return refuse({ reason: "unknown" });
  const digests = keyedDigestCandidates(secret).map((candidate) => candidate.digest);
  // `kind = 'access'`: a refresh token presented as a bearer is not one.
  const [token] = await db
    .select()
    .from(oauthTokens)
    .where(and(inArray(oauthTokens.tokenHash, digests), eq(oauthTokens.kind, "access")));
  if (token === undefined) return refuse({ reason: "unknown" });
  const grant = await grantOf(token.grantId);
  if (grant === null) return refuse({ reason: "unknown" });

  // **Revoked before expired**, as `verifyToken` orders them. The token's own
  // `revoked_at` is checked as well as the grant's: RFC 7009 revocation of an
  // access token marks the token alone and leaves its grant live.
  const revokedAt = token.revokedAt ?? grant.revokedAt;
  if (revokedAt !== null) return refuse({ reason: "revoked", revokedAt });
  if (token.expiresAt <= now) return refuse({ reason: "expired", expiresAt: token.expiresAt });
  if (grant.expiresAt <= now) return refuse({ reason: "expired", expiresAt: grant.expiresAt });

  // **The owner, resolved now**, as `verifyToken` resolves it: consent that
  // raced a close leaves a grant the sweep never revoked, and its access
  // tokens must stop anyway. Nothing is written; only a support restore
  // could revive a grant the sweep missed.
  if ((await closedAtOf(grant.ownerId)) !== null) {
    return refuse({ reason: "account-closed", ownerId: grant.ownerId });
  }

  // Checked against the token's own record, not inferred from where the call
  // arrived: a grant made for another deployment's resource is not ours to
  // honour. The audience is the token's, falling back to its grant's for a
  // token minted before the column existed — a grant that covers every
  // resource (Poppy 1.0 §4.5) mints a domain token and an MCP token from one
  // sign-in, and each works at its own endpoint only.
  const resource = token.resource ?? grant.resource;
  const audience = resource === mcpResource() ? "mcp" : resource === oauthIssuer() ? "domain" : null;
  if (audience === null) return refuse({ reason: "resource" });

  // The kill switch, here because every surface that takes an access token passes through
  // this function: a token the client already holds must not outlive the block, whether or
  // not it sends a Session header. Blocks name a protocol `client_id`, which only a CIMD client has.
  const [client] = await db.select({ cimdUrl: oauthClients.cimdUrl }).from(oauthClients).where(eq(oauthClients.id, grant.clientId));
  if (client?.cimdUrl != null && (await clientIsBlocked(client.cimdUrl))) return refuse({ reason: "blocked" });

  // A lapse disables Premium scopes, as it does a `tc_` token's: reading
  // carries on free, and re-subscribing restores writing with no writes and
  // no new consent.
  const premium = await accountCan(grant.ownerId, "api.tokens", now);
  return {
    ok: true,
    access: {
      grantId: grant.id,
      ownerId: grant.ownerId,
      clientName: grant.clientName,
      scopes: new Set(grantScopes(grant)),
      premium,
      audience,
    },
  };
}
