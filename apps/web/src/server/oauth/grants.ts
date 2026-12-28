import { randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { ApiScope, OAUTH_CODE_PREFIX } from "@tc/contracts";
import { db } from "@/server/db/client";
import { oauthClients, oauthCodes, oauthGrants } from "@/server/db/schema";
import { keyedDigest } from "@/server/secrets/keyedDigest";
import { markClientUsed, storeClient, type OAuthClient } from "./clients";

// **A grant is one person's consent to one client** (ADR-083 §1): the scopes,
// the redirect and the resource they agreed to, for at most a year — or, for a
// Personal Agent that named no resource, every resource (Poppy 1.0 §4.5).
// Codes and tokens hang off it, and every one of them is only as alive as its
// grant, read on use. Revoking the grant is therefore the one write that cuts
// off its codes, refresh tokens and access tokens together.

export type GrantRow = typeof oauthGrants.$inferSelect;
export type GrantRevokedReason = NonNullable<GrantRow["revokedReason"]>;

const DAY_MS = 24 * 60 * 60 * 1000;
/** ADR-083 §4: no refresh outlives the grant, and the grant lives a year. */
export const GRANT_LIFETIME_MS = 365 * DAY_MS;
/** ADR-083 §4: a code lives one minute. */
export const CODE_LIFETIME_MS = 60 * 1000;
/** Amendment N: a code the person carries to another device by hand lives five. */
export const CARRIED_CODE_LIFETIME_MS = 5 * 60 * 1000;

/** A fresh secret: the prefix, then 32 random bytes. */
export function mintSecret(prefix: string): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

/**
 * Record consent, writing a CIMD client's row now that someone allowed it. The
 * client's first grant also stops it expiring unused.
 *
 * `coversAllResources` is only for a Personal Agent that named no resource at
 * sign-in (Poppy 1.0 §4.5): its grant covers every resource, and each later
 * token request names one. Every other grant is single-resource, as before.
 */
export async function createGrant(input: {
  ownerId: string;
  client: OAuthClient;
  redirectUri: string;
  scopes: readonly ApiScope[];
  resource: string;
  coversAllResources?: boolean;
  now: Date;
}): Promise<GrantRow> {
  const clientRowId = await storeClient(input.client, input.now);
  const [row] = await db
    .insert(oauthGrants)
    .values({
      id: randomUUID(),
      ownerId: input.ownerId,
      clientId: clientRowId,
      clientName: input.client.clientName,
      redirectUri: input.redirectUri,
      scopes: [...input.scopes],
      resource: input.resource,
      coversAllResources: input.coversAllResources ?? false,
      createdAt: input.now,
      lastUsedAt: null,
      expiresAt: new Date(input.now.getTime() + GRANT_LIFETIME_MS),
      revokedAt: null,
      revokedReason: null,
      tokenEndpointAuthMethod: input.client.authMethod,
    })
    .returning();
  await markClientUsed(clientRowId, input.now);
  return row!;
}

/**
 * Issue the one-minute code the client exchanges, bound to the challenge,
 * redirect and resource it asked with — or to no resource, when the authorize
 * request named none (`resource: null`): the exchange then names the audience
 * it wants, or none for the grant's default.
 */
export async function issueCode(input: {
  grantId: string;
  codeChallenge: string;
  redirectUri: string;
  resource: string | null;
  /** The person will copy the code to the app themselves (amendment N). */
  carried?: boolean;
  now: Date;
}): Promise<string> {
  const secret = mintSecret(OAUTH_CODE_PREFIX);
  const { digest, keyVersion } = keyedDigest(secret);
  await db.insert(oauthCodes).values({
    id: randomUUID(),
    codeHash: digest,
    keyVersion,
    grantId: input.grantId,
    codeChallenge: input.codeChallenge,
    redirectUri: input.redirectUri,
    resource: input.resource,
    createdAt: input.now,
    expiresAt: new Date(input.now.getTime() + (input.carried ? CARRIED_CODE_LIFETIME_MS : CODE_LIFETIME_MS)),
    usedAt: null,
  });
  return secret;
}

/** The grant `grantId` names, live or not, or `null` when there is none. */
export async function grantOf(grantId: string): Promise<GrantRow | null> {
  const [row] = await db.select().from(oauthGrants).where(eq(oauthGrants.id, grantId));
  return row ?? null;
}

/** Live: not revoked, and inside its year. */
export function grantIsLive(grant: GrantRow, now: Date): boolean {
  return grant.revokedAt === null && grant.expiresAt.getTime() > now.getTime();
}

/** The scopes a grant holds, parsed: a `text[]` is not a guarantee. */
export function grantScopes(grant: GrantRow): ApiScope[] {
  return grant.scopes.filter((scope): scope is ApiScope => ApiScope.safeParse(scope).success);
}

/**
 * Cut a grant off: its codes, refresh tokens and access tokens all stop on
 * their next read. Idempotent; the first reason stands.
 */
export async function cutOffGrant(grantId: string, reason: GrantRevokedReason, now: Date): Promise<void> {
  await db
    .update(oauthGrants)
    .set({ revokedAt: now, revokedReason: reason })
    .where(and(eq(oauthGrants.id, grantId), isNull(oauthGrants.revokedAt)));
}

/**
 * The owner disconnects an app. Only their own grant: `false` when this owner
 * has no such grant, whatever someone else's might be. Idempotent.
 */
export async function revokeGrant(
  ownerId: string,
  grantId: string,
  reason: GrantRevokedReason,
  now: Date = new Date(),
): Promise<boolean> {
  // A path parameter that is not a uuid names no grant, and Postgres would throw on it.
  if (!z.uuid().safeParse(grantId).success) return false;
  const [row] = await db
    .select({ id: oauthGrants.id })
    .from(oauthGrants)
    .where(and(eq(oauthGrants.id, grantId), eq(oauthGrants.ownerId, ownerId)));
  if (row === undefined) return false;
  await cutOffGrant(grantId, reason, now);
  return true;
}

/** How stale `last_used_at` may get before a use is worth a write, as `api_tokens`'. */
const LAST_USED_COARSENING_MS = 5 * 60 * 1000;

/**
 * Record that a grant's access token was used, at most once every five
 * minutes; the guard is in the `WHERE` so concurrent calls cannot each write.
 * Never throws: a call that worked must not fail over bookkeeping.
 */
export async function touchGrantLastUsed(grantId: string, now: Date = new Date()): Promise<void> {
  const staleBefore = new Date(now.getTime() - LAST_USED_COARSENING_MS);
  try {
    await db
      .update(oauthGrants)
      .set({ lastUsedAt: now })
      .where(
        and(
          eq(oauthGrants.id, grantId),
          sql`(${oauthGrants.lastUsedAt} IS NULL OR ${oauthGrants.lastUsedAt} < ${staleBefore})`,
        ),
      );
  } catch (error) {
    console.error("oauth grant last_used_at touch failed", { grantId, error });
  }
}

/** A listed grant: a Personal Agent as its own method says, with the logo its client's row holds. */
export type ListedGrant = GrantRow & { personalAgent: { logoUri: string | null } | null };

/** Every grant this person has made, newest first, dead ones included so a list can say why. */
export async function listGrants(ownerId: string): Promise<ListedGrant[]> {
  const rows = await db
    .select({ grant: oauthGrants, logoUri: oauthClients.logoUri })
    .from(oauthGrants)
    .leftJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientId))
    .where(eq(oauthGrants.ownerId, ownerId))
    .orderBy(desc(oauthGrants.createdAt), desc(oauthGrants.id));
  return rows.map((row) => ({
    ...row.grant,
    personalAgent: row.grant.tokenEndpointAuthMethod === "private_key_jwt" ? { logoUri: row.logoUri } : null,
  }));
}
