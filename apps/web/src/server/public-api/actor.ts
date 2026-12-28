import { OAUTH_ACCESS_PREFIX, scopeRequiresPremium, type ApiScope } from "@tc/contracts";
import { auth } from "@/server/identity/auth";
import { verifyToken, type TokenRefusal } from "@/server/api-tokens";
import { inMcpDispatch } from "@/server/oauth/dispatchContext";
import { bearerToken } from "@/server/platform/bearerToken";
import { verifyAccessToken, type AccessRefusal } from "@/server/oauth/verifyAccess";

// **Who is asking, and by what authority** (M22 Phase 2, Decision 3).
//
// Three credentials, one principal. Everything downstream of this file asks
// "which user" and "what were they granted"; nothing downstream asks "was this
// a cookie or a bearer token" except the rate limiter and `last_used_at`, which
// key on a credential (`credentialKey`) that a session simply does not have.

/**
 * A resolved caller.
 *
 * **A session actor satisfies every scope check.** The frontend acts as the
 * user with the user's full authority, which is exactly what it does today — a
 * cookie is not a narrowed credential and pretending otherwise would mean
 * inventing a scope set for the browser that nothing grants and nothing revokes.
 *
 * **A token actor satisfies only its granted scopes**, and so does an OAuth
 * actor (ADR-083 §7): a `tco_` access token, whose scopes are its grant's and
 * which is always account-wide. All of them then flow into the *existing*
 * authorization seam unchanged, which is gate two.
 */
export type Actor =
  | { userId: string; via: "session" }
  | {
      userId: string;
      via: "token";
      tokenId: string;
      scopes: ReadonlySet<ApiScope>;
      /** The owner's Premium standing at verification. False keeps the free reads. */
      premium: boolean;
      /** `null` is account-wide — every trip the owner can reach, now and later. */
      tripIds: ReadonlySet<string> | null;
    }
  | {
      userId: string;
      via: "oauth";
      grantId: string;
      clientName: string;
      scopes: ReadonlySet<ApiScope>;
      /** The owner's Premium standing at verification. False keeps the free reads. */
      premium: boolean;
      /** A grant is never confined to trips; the field is here so code over the union reads one shape. */
      tripIds: null;
    }
  /**
   * A Personal Agent's Session with no access token (Poppy 5.4). **It holds no
   * scope and reaches no trip**, so only a route that declares `signedOut`
   * runs for it, and `route()` is the one place that makes one.
   */
  | { userId: ""; via: "signed-out"; scopes: ReadonlySet<ApiScope>; tripIds: null };

export const SIGNED_OUT_ACTOR: Actor = { userId: "", via: "signed-out", scopes: new Set(), tripIds: null };

/** Why nobody could be resolved. Mapped to a status and a wire code by `route()`. */
export type ActorRefusal =
  | { reason: "anonymous" }
  | { reason: "token"; refusal: TokenRefusal }
  /** An OAuth access token refused, or presented outside an MCP dispatch (`audience`). */
  | { reason: "oauth"; refusal: AccessRefusal };

export type ActorResolution = { ok: true; actor: Actor } | { ok: false; refusal: ActorRefusal };

/**
 * Resolve a request to an actor.
 *
 * **A presented bearer token is answered as a bearer token, never silently
 * downgraded to the session.** If a caller sends `Authorization: Bearer` and the
 * token is expired, the answer is "expired" — not "here is your cookie's
 * authority instead". A browser that happens to hold a cookie while calling with
 * a dead token must not appear to succeed, because that is how a broken
 * integration looks healthy in exactly one environment: the developer's own.
 *
 * **There is no proxy check and there should not be.** JWT sessions have no
 * adapter and the proxy reads no database (ADR-024; `proxy.ts`, above
 * `guarded`), so a token must be verified against Postgres — which means it is
 * verified in the route, where every other check in this app already happens.
 */
export async function resolveActor(request: Request, now: Date = new Date()): Promise<ActorResolution> {
  const header = request.headers.get("authorization");
  const bearer = bearerToken(request);
  if (bearer !== null && bearer.startsWith(OAUTH_ACCESS_PREFIX)) return resolveOAuth(bearer, now);
  if (bearer !== null) {
    const verified = await verifyToken(bearer, now);
    if (!verified.ok) return { ok: false, refusal: { reason: "token", refusal: verified.refusal } };
    return {
      ok: true,
      actor: {
        userId: verified.token.ownerId,
        via: "token",
        tokenId: verified.token.tokenId,
        scopes: verified.token.scopes,
        premium: verified.token.premium,
        tripIds: verified.token.tripIds,
      },
    };
  }

  // An `Authorization` header we cannot parse is not a session — it is a
  // malformed credential, and answering it with the cookie's authority would be
  // the same silent downgrade as above.
  if (header !== null) return { ok: false, refusal: { reason: "anonymous" } };

  const session = await auth();
  if (!session?.user?.id) return { ok: false, refusal: { reason: "anonymous" } };
  return { ok: true, actor: { userId: session.user.id, via: "session" } };
}

/**
 * A `tco_` access token, by its grant's audience (RFC 8707, Poppy 7): `/api/mcp`
 * resolves only inside an MCP tool dispatch, a domain one only outside it, and
 * each is refused at the other. Without the first, an MCP token would work on a
 * direct `/api/v1` call, since the tools dispatch through those very handlers;
 * without the second, a Personal Agent's token would reach the connector.
 */
async function resolveOAuth(secret: string, now: Date): Promise<ActorResolution> {
  const verified = await verifyAccessToken(secret, now);
  if (!verified.ok) return { ok: false, refusal: { reason: "oauth", refusal: verified.refusal } };
  if ((verified.access.audience === "mcp") !== inMcpDispatch()) {
    return { ok: false, refusal: { reason: "oauth", refusal: { reason: "audience" } } };
  }
  return {
    ok: true,
    actor: {
      userId: verified.access.ownerId,
      via: "oauth",
      grantId: verified.access.grantId,
      clientName: verified.access.clientName,
      scopes: verified.access.scopes,
      premium: verified.access.premium,
      tripIds: null,
    },
  };
}

/**
 * The credential a request spent, for what is counted or touched per
 * credential: the token's id, the grant's id, or `null` for a session. Both
 * ids are uuids, so a token and a grant never share a bucket.
 */
export function credentialKey(actor: Actor): string | null {
  switch (actor.via) {
    case "session":
    case "signed-out":
      return null;
    case "token":
      return actor.tokenId;
    case "oauth":
      return actor.grantId;
  }
}

/**
 * Does this actor hold this scope, on this plan?
 *
 * A session holds every scope; a token or a grant holds what it was granted,
 * and a Premium scope only while the owner holds Premium (decision 10:
 * reading is free, writing and `places:read` are Premium). There is no
 * implication anywhere: `trips:write` does not satisfy `trips:read`, because
 * a scope is a set and not a rank (ADR-045 rule 4's reasoning, applied here).
 */
export function actorHasScope(actor: Actor, scope: ApiScope): boolean {
  if (actor.via === "session") return true;
  if (!actor.scopes.has(scope)) return false;
  return actor.via === "signed-out" || actor.premium || !scopeRequiresPremium(scope);
}

/**
 * The granted Premium scope blocking this actor, or null.
 *
 * This is what tells a 402 from a 403 in `route()`: the credential was granted
 * one of these scopes, so reconnecting or re-minting changes nothing; the
 * plan is the missing half, and the error can say so. A scope never granted
 * stays `insufficient-scope`, free or Premium alike.
 */
export function actorPremiumScopeBlocked(
  actor: Actor,
  scopes: readonly (ApiScope | undefined)[],
): ApiScope | null {
  if (actor.via !== "token" && actor.via !== "oauth") return null;
  if (actor.premium) return null;
  return scopes.find((scope) => scope !== undefined && actor.scopes.has(scope) && scopeRequiresPremium(scope)) ?? null;
}

/**
 * May this actor's credential reach this trip at all?
 *
 * **Not an authorization answer** — it is the token's own confinement, checked
 * before the membership question that decides the actual outcome. A session is
 * unconfined; an account-wide token, and every OAuth grant, is unconfined; a
 * trip-scoped token reaches exactly the ids it names.
 */
export function actorMayReachTrip(actor: Actor, tripId: string): boolean {
  if (actor.via === "session") return true;
  if (actor.via === "signed-out") return false;
  return actor.tripIds === null || actor.tripIds.has(tripId);
}
