import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { calculateJwkThumbprint, compactVerify, createLocalJWKSet, decodeJwt, decodeProtectedHeader, importJWK, type JWK } from "jose";
import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { poppyDelegationKey } from "@/server/cache/keys";
import { getCache, type CachePort } from "@/server/cache/redis";
import { db } from "@/server/db/client";
import { oauthClients, oauthGrants, oauthTokens } from "@/server/db/schema";
import { clientIsBlocked, fetchClientKeys, resolveClient, storedClientRowId, type ClientDeps, type FetchLimited } from "@/server/oauth/clients";
import { oauthIssuer } from "@/server/oauth/metadata";
import { signedOutFetchQuota, unknownAgentFetchQuota } from "@/server/entitlements/quota";
import { verifyToken } from "@/server/api-tokens";
import { keyedDigestCandidates } from "@/server/secrets/keyedDigest";

// **The `Poppy-Session` header, verified** (Poppy 5.2 and 5.3, ADR-089 decision
// 8). A Session JWT is signed by a delegated key that a key in the agent's
// `jwks_uri` vouches for; this checks the chain in the spec's order, then the
// claims, then that the token it rides with was issued to the same client.
//
// Every refusal is one `invalid_session`, and the reason is for the log and the
// developer: it names the check, never a key. **A JWT never grants account
// access** (5.3): this answers who the agent and Session are, and the access
// token is still the actor's to verify. The one refusal that is not about the
// Session is `unknownToken`: a token this deployment never issued, which the
// caller answers as `401 invalid_token` so the agent refreshes (Poppy 1.0 §7,
// RFC 6750 §3.1), where `invalid_session` would tell it to stop.

export interface SessionClaims {
  clientId: string;
  sid: string;
  userId: string;
  agentId: string | null;
}

/**
 * `limited` marks a refusal that is capacity, not a fault in the Session: the caller answers it as 429 with Retry-After.
 * `unknownToken` marks a Session that verified beside an access token issued nowhere here: the caller answers 401 invalid_token.
 */
export type SessionOutcome =
  | { ok: true; claims: SessionClaims }
  | { ok: false; reason: string; limited?: FetchLimited; unknownToken?: true };

/**
 * Whom an access token was issued to: an OAuth client, by its protocol `client_id`;
 * `"no-client"` for a `tc_` API token, which is issued to an account and no client;
 * `"never-issued"` for a token in neither table.
 */
export type TokenIssue = { clientId: string } | "no-client" | "never-issued";

type KeysOutcome = { ok: true; keys: JWK[] } | { ok: false; reason: string; limited?: FetchLimited };

export interface SessionDeps {
  now?: Date;
  /** The Company's identifier, which `aud` must equal; `oauthIssuer()` by default. */
  issuer?: string;
  /** What `htu` is compared against, with the request's path; `deploymentOrigin()` by default, never the request's Host. */
  origin?: string;
  cache?: CachePort;
  /** The public keys of the agent `clientId` names; its CIMD document and `jwks_uri`, guarded and cached, by default. */
  loadKeys?: (clientId: string) => Promise<KeysOutcome>;
  /** Who the fetches for `loadKeys` are charged to when they are not cached. */
  chargeTo?: string;
  clientDeps?: ClientDeps;
  /**
   * Resolve an `iss` that has no stored client row, by a bounded fetch of its document and keys.
   * Only for a signed-out read (ADR-089 decision 5): nothing is stored, and the Session grants
   * nothing a signed-out caller does not have. Off by default, so every other route refuses it.
   */
  unknownClientOk?: boolean;
  /** Whom an access token was issued to; `tokenIssue` by default. */
  tokenIssue?: (token: string) => Promise<TokenIssue>;
}

const ACCEPTANCE_WINDOW_SECONDS = 60;
const MAX_DELEGATION_SECONDS = 24 * 60 * 60;
/**
 * How long a verified delegation is trusted from the cache, whatever its `exp`:
 * a minute, then it is checked against the agent's keys again. That is cheap (the
 * key set is itself cached for five minutes) and it bounds how long a key the
 * agent has removed, because it was stolen, keeps working here to those five
 * minutes and this one, instead of to the delegation's own 24 hours.
 */
const DELEGATION_TRUST_SECONDS = 60;
const DELEGATION_ALGORITHMS = ["ES256", "PS384"];
/** Conversation IDs' alphabet and length (Poppy 8.2), which `sid` shares. */
const SID = /^[A-Za-z0-9_-]{1,256}$/;
const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "k"];

const no = (reason: string): SessionOutcome => ({ ok: false, reason });

/** `ath` as RFC 9449 section 4.2 computes it. */
export function accessTokenHash(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

interface VerifiedDelegation {
  /** The compact form, so a cached entry is only taken for the very JWT it was verified from. */
  jwt: string;
  jwk: JWK;
  exp: number;
  /** When it was checked against the keys (epoch seconds), for `DELEGATION_TRUST_SECONDS`. */
  verifiedAt: number;
}

const isString = (value: unknown): value is string => typeof value === "string" && value !== "";

/** Verify the delegation (5.2 steps 1 and 2); the cache is consulted first and written once it passes. */
async function verifyDelegation(
  dlg: string,
  clientId: string,
  deps: Required<Pick<SessionDeps, "cache" | "loadKeys">> & { now: Date },
): Promise<{ ok: true; delegation: VerifiedDelegation } | { ok: false; reason: string; limited?: FetchLimited }> {
  const nowSeconds = Math.floor(deps.now.getTime() / 1000);
  let claims;
  let header;
  try {
    claims = decodeJwt(dlg);
    header = decodeProtectedHeader(dlg);
  } catch {
    return { ok: false, reason: "delegation is not a JWT" };
  }
  const key = isString(claims.jti) ? poppyDelegationKey(clientId, claims.jti) : null;
  if (key !== null) {
    const cached = await deps.cache.get<VerifiedDelegation>(key);
    if (cached !== null && cached.jwt === dlg && cached.exp > nowSeconds && nowSeconds - cached.verifiedAt < DELEGATION_TRUST_SECONDS) return { ok: true, delegation: cached };
  }

  // 1. The key in `jwks_uri` named by `kid` signed it.
  const keys = await deps.loadKeys(clientId);
  if (!keys.ok) return keys;
  try {
    await compactVerify(dlg, createLocalJWKSet({ keys: keys.keys }), { algorithms: DELEGATION_ALGORITHMS });
  } catch {
    return { ok: false, reason: "delegation signature is not from a key in jwks_uri" };
  }
  // 2. Its typ and iss, that it has not expired, and that it lives at most 24 hours.
  if (header.typ !== "poppy-delegation+jwt") return { ok: false, reason: "delegation typ must be poppy-delegation+jwt" };
  if (claims.iss !== clientId) return { ok: false, reason: "delegation iss is not the Session JWT's iss" };
  const { iat, exp } = claims;
  if (typeof iat !== "number" || typeof exp !== "number") return { ok: false, reason: "delegation needs iat and exp" };
  if (exp <= nowSeconds) return { ok: false, reason: "delegation expired" };
  if (exp - iat > MAX_DELEGATION_SECONDS) return { ok: false, reason: "delegation lifetime is over 24 hours" };
  const jwk = (claims.cnf as { jwk?: JWK } | undefined)?.jwk;
  if (jwk === undefined || typeof jwk !== "object" || PRIVATE_MEMBERS.some((member) => member in jwk)) {
    return { ok: false, reason: "delegation cnf.jwk must be a public key" };
  }
  const delegation = { jwt: dlg, jwk, exp, verifiedAt: nowSeconds };
  if (key !== null) await deps.cache.set(key, delegation, Math.min(exp - nowSeconds, DELEGATION_TRUST_SECONDS));
  return { ok: true, delegation };
}

/**
 * Check the request's `Poppy-Session` header (5.3). `accessToken` is the
 * bearer it carries, if any: `ath` must match it, and it must have been issued
 * to the client the header names. Nothing here is the actor's job: whether the
 * token is live, and what it may do, is still decided where it was.
 */
export async function verifySessionHeader(
  request: Request,
  accessToken?: string,
  deps: SessionDeps = {},
): Promise<SessionOutcome> {
  const jwt = request.headers.get("poppy-session");
  if (jwt === null) return no("no Poppy-Session header");
  const now = deps.now ?? new Date();
  const nowSeconds = Math.floor(now.getTime() / 1000);

  let header;
  let unverified;
  try {
    header = decodeProtectedHeader(jwt);
    unverified = decodeJwt(jwt);
  } catch {
    return no("the Session JWT is not a JWT");
  }
  const clientId = unverified.iss;
  if (!isString(clientId)) return no("iss is missing");
  if (!isString(header.poppy_dlg)) return no("the Session JWT carries no delegation (poppy_dlg)");

  const loadKeys = deps.loadKeys ?? ((id: string) => keysOf(id, deps));
  const verified = await verifyDelegation(header.poppy_dlg, clientId, { now, cache: deps.cache ?? getCache(), loadKeys });
  if (!verified.ok) return verified;

  // 3. The delegated key signed the Session JWT, and its `kid` is that key's thumbprint.
  if (header.typ !== "poppy-session+jwt") return no("typ must be poppy-session+jwt");
  if (header.alg !== "ES256") return no("alg must be ES256");
  let payload;
  try {
    const key = await importJWK(verified.delegation.jwk, "ES256");
    const result = await compactVerify(jwt, key, { algorithms: ["ES256"] });
    payload = JSON.parse(new TextDecoder().decode(result.payload)) as Record<string, unknown>;
  } catch {
    return no("the Session JWT is not signed by its delegated key");
  }
  if (header.kid !== (await calculateJwkThumbprint(verified.delegation.jwk))) {
    return no("kid is not the delegated key's thumbprint");
  }

  // The claims (5.2, 5.3 step 2).
  if (payload.aud !== (deps.issuer ?? oauthIssuer())) return no("aud must be the issuer, as a single string");
  if (!isString(payload.sid) || !SID.test(payload.sid)) return no("sid is missing or not URL-safe");
  if (!isString(payload.sub) || payload.sub.length > 256) return no("sub is missing");
  if (payload.agent_id !== undefined && (!isString(payload.agent_id) || payload.agent_id.length > 256)) return no("agent_id is not usable");
  if (!isString(payload.jti)) return no("jti is missing");
  if (request.method !== payload.htm) return no("htm is not this request's method");
  // Compared as URLs (RFC 9449 4.3 names RFC 3986 normalisation: host case, a default port),
  // without the query or fragment, against the deployment's origin: the Host a proxy forwarded is not ours to trust.
  if (!isString(payload.htu) || !sameEndpoint(payload.htu, deps.origin ?? deploymentOrigin(), new URL(request.url).pathname)) {
    return no("htu is not this request's URL");
  }
  const iat = payload.iat;
  if (typeof iat !== "number" || Math.abs(nowSeconds - iat) > ACCEPTANCE_WINDOW_SECONDS) return no("iat is outside the one minute window");

  // 5.3 step 3: `ath` binds the JWT to the token, and without a token it is absent.
  if (accessToken === undefined) {
    if (payload.ath !== undefined) return no("ath is set but the request carries no access token");
  } else {
    if (payload.ath !== accessTokenHash(accessToken)) return no("ath is not the access token's hash");
    const issue = await (deps.tokenIssue ?? ((token: string) => tokenIssue(token, now)))(accessToken);
    // Last, so only a Session that verified in every other way gets the 401 that sends its agent to refresh.
    if (issue === "never-issued") return { ok: false, reason: "the access token was never issued here", unknownToken: true };
    if (issue === "no-client" || issue.clientId !== clientId) return no("the access token was issued to another client than iss");
  }
  return { ok: true, claims: { clientId, sid: payload.sid, userId: payload.sub, agentId: payload.agent_id ?? null } };
}

/** Whether `htu` names `pathname` on `origin`; a value that does not parse names nothing. */
function sameEndpoint(htu: string, origin: string, pathname: string): boolean {
  try {
    const named = new URL(htu);
    return named.origin === new URL(origin).origin && named.pathname === pathname;
  } catch {
    return false;
  }
}

/**
 * Whom `token` was issued to (`TokenIssue`), whatever its state: an expired or
 * revoked token was still issued, and keeps the refusal it had. A `tc_` token
 * is looked up as `verifyToken` looks it up, its legacy rows included, and is
 * known unless that answers `unknown`.
 */
export async function tokenIssue(token: string, now: Date = new Date()): Promise<TokenIssue> {
  const holder = await tokenHolder(token);
  if (holder !== null) return { clientId: holder.clientId };
  const apiToken = await verifyToken(token, now);
  return apiToken.ok || apiToken.refusal.reason !== "unknown" ? "no-client" : "never-issued";
}

/** A Personal Agent's keys, by its document and `jwks_uri`; a client that is not one has none. */
async function keysOf(clientId: string, deps: SessionDeps): Promise<KeysOutcome> {
  // Before any fetch, so a blocked agent costs the quota nothing: the gate checks it again after verification.
  if (await clientIsBlocked(clientId)) return { ok: false, reason: "this client_id is refused" };
  // Only a client someone has allowed has a row, and authorize alone makes one: an `iss` that
  // names none is refused without a fetch, so a header naming made-up URLs costs nothing,
  // unless the route is a signed-out read (`unknownClientOk`), where it is fetched under its own quota.
  const unknown = (await storedClientRowId(clientId)) === null;
  if (unknown && deps.unknownClientOk !== true) return { ok: false, reason: "iss is not a usable client: unknown-client" };
  // Charged to the caller's IP on the signed-out quota, never `oauthCimdQuota`: that is the share
  // `/oauth/authorize` draws on for real clients. `staleOk` is the token endpoint's own fallback:
  // a host that is down does not stop an agent whose delegations are not yet cached, and it is
  // also what keeps a failed fetch's one-minute marker, for a stranger's bad domain.
  const clientDeps = {
    userId: deps.chargeTo ?? "poppy-session",
    now: deps.now,
    quota: unknown ? unknownAgentFetchQuota() : signedOutFetchQuota(),
    staleOk: true,
    ...deps.clientDeps,
  };
  const resolved = await resolveClient(clientId, clientDeps);
  if (!resolved.ok) return { ok: false, reason: `iss is not a usable client: ${resolved.reason}`, ...(resolved.limited && { limited: resolved.limited }) };
  if (resolved.client.authMethod !== "private_key_jwt") return { ok: false, reason: "iss is not a Personal Agent" };
  const keys = await fetchClientKeys(resolved.client, clientDeps);
  return keys.ok ? keys : { ok: false, reason: `its keys could not be had: ${keys.detail}`, ...(keys.limited && { limited: keys.limited }) };
}

/**
 * Who an OAuth access token was issued to: the `client_id` its grant was made
 * to (the document's URL for CIMD, the row's id for DCR) and the account that
 * consented. Read as the token is, by digest, and without judging whether it
 * is still live: that is `verifyAccessToken`'s, so nothing is recorded from it
 * before the actor has accepted the token.
 */
export async function tokenHolder(token: string): Promise<{ clientId: string; accountId: string } | null> {
  const digests = keyedDigestCandidates(token).map((candidate) => candidate.digest);
  const [row] = await db
    .select({ id: oauthClients.id, cimdUrl: oauthClients.cimdUrl, ownerId: oauthGrants.ownerId })
    .from(oauthTokens)
    .innerJoin(oauthGrants, eq(oauthGrants.id, oauthTokens.grantId))
    .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientId))
    .where(and(inArray(oauthTokens.tokenHash, digests), eq(oauthTokens.kind, "access")));
  return row === undefined ? null : { clientId: row.cimdUrl ?? row.id, accountId: row.ownerId };
}
