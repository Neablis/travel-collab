import { and, count, eq, isNull } from "drizzle-orm";
import { db, type Queryable } from "@/server/db/client";
import { apiTokens, oauthGrants, userFactors, userRecoveryCodes, users } from "@/server/db/schema";
import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { sendEmail } from "@/server/email/send";
import { securityChangeEmail, type SecurityChangeKind } from "@/server/email/templates";
import { bumpSecurityEpoch, lockAccount, mintSecondFactorProof, type SecondFactorProof } from "./state";

// Every change to how an account is entered after it is on (M62 D7): Remove, Turn
// off and Regenerate. Each runs its own write and the epoch bump in ONE
// transaction, so there is no moment when the factor is gone and the other
// sessions are still good, and each then tells the account by email.

/** Thrown inside the change's transaction, so the write it refused is rolled back with it. */
export class ChangeRefused extends Error {
  readonly reason: "not-found" | "last-factor";
  constructor(reason: "not-found" | "last-factor") {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Removes one of the account's own factors. The last one stays: with two-step
 * sign-in on, removing it would leave an account that asks for a second step it
 * cannot take, and *Turn off* is the way to end that. The user row is locked
 * first, so two removals at once cannot each see another factor still standing.
 */
export async function removeFactorIn(tx: Queryable, userId: string, factorId: string): Promise<void> {
  await lockAccount(tx, userId);
  const mine = and(eq(userFactors.id, factorId), eq(userFactors.userId, userId));
  const [target] = await tx.select({ id: userFactors.id }).from(userFactors).where(mine);
  if (target === undefined) throw new ChangeRefused("not-found");
  const [row] = await tx.select({ n: count() }).from(userFactors).where(eq(userFactors.userId, userId));
  if ((row?.n ?? 0) <= 1) throw new ChangeRefused("last-factor");
  await tx.delete(userFactors).where(mine);
}

/**
 * Every factor and every recovery code, and two-step sign-in off. The row is taken
 * before the deletes, so a factor another tab is adding lands before them (and
 * goes) or after them (and turns two-step sign-in on again), never in between.
 */
export async function turnOffIn(tx: Queryable, userId: string): Promise<void> {
  await lockAccount(tx, userId);
  await tx.delete(userFactors).where(eq(userFactors.userId, userId));
  await tx.delete(userRecoveryCodes).where(eq(userRecoveryCodes.userId, userId));
  await tx.update(users).set({ mfaEnabledAt: null }).where(eq(users.id, userId));
}

/**
 * Revokes every API token and every OAuth grant the account holds (the tick on the
 * recovery-codes sheet, D8). Both are the owner's own act, so both carry `owner`.
 * `executor` lets a caller that already holds a transaction (closing the
 * account) revoke inside it, so the flag and the revocations land together.
 */
export async function revokeAllCredentials(
  userId: string,
  now: Date,
  executor?: Queryable,
): Promise<{ tokens: number; grants: number }> {
  const run = async (tx: Queryable) => {
    const tokens = await tx
      .update(apiTokens)
      .set({ revokedAt: now, revokedReason: "owner" })
      .where(and(eq(apiTokens.ownerId, userId), isNull(apiTokens.revokedAt)))
      .returning({ id: apiTokens.id });
    const grants = await tx
      .update(oauthGrants)
      .set({ revokedAt: now, revokedReason: "owner" })
      .where(and(eq(oauthGrants.ownerId, userId), isNull(oauthGrants.revokedAt)))
      .returning({ id: oauthGrants.id });
    return { tokens: tokens.length, grants: grants.length };
  };
  return executor === undefined ? db.transaction(run) : run(executor);
}

/**
 * A browser and a system, from a `User-Agent`, and nothing finer: enough for a
 * person to say "that was not my phone", and no version that would single out a
 * device. Null when it names neither.
 */
export function describeClient(userAgent: string | null): string | null {
  if (userAgent === null) return null;
  const browser = /Edg\//.test(userAgent)
    ? "Edge"
    : /OPR\//.test(userAgent)
      ? "Opera"
      : /Firefox\//.test(userAgent)
        ? "Firefox"
        : /Chrome\/|CriOS\//.test(userAgent)
          ? "Chrome"
          : /Safari\//.test(userAgent)
            ? "Safari"
            : null;
  // iOS names "like Mac OS X" too, so it is asked first.
  const system = /iPhone|iPad|iPod/.test(userAgent)
    ? "iOS"
    : /Android/.test(userAgent)
      ? "Android"
      : /Windows/.test(userAgent)
        ? "Windows"
        : /Mac OS X|Macintosh/.test(userAgent)
          ? "macOS"
          : /Linux|X11/.test(userAgent)
            ? "Linux"
            : null;
  if (browser !== null && system !== null) return `${browser} on ${system}`;
  return browser ?? system;
}

/**
 * The address that connected to the proxy: the LAST `X-Forwarded-For` hop, which
 * the proxy appends itself, then `X-Real-IP`. Not `clientIp`'s first hop: a client
 * can write that one, and this line matters most when someone else made the
 * change. Whole, not a limiter's IPv6 /64, so the email says what the proxy saw.
 */
function connectingAddress(request: Request): string | null {
  const hop = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  return hop || request.headers.get("x-real-ip")?.trim() || null;
}

/**
 * Tells the account what changed, when, and from what kind of device. `request`
 * is that device's; null leaves the device out, for a change made from someone
 * else's (the operator reset, D9). Never fails the change: `sendEmail` does not
 * throw, and an account with no deliverable address simply gets none.
 */
export async function emailSecurityChange(input: {
  userId: string;
  change: SecurityChangeKind;
  request: Request | null;
  now: Date;
}): Promise<void> {
  const [row] = await db.select({ email: users.email }).from(users).where(eq(users.id, input.userId));
  if (!row?.email) return;
  await sendEmail(
    securityChangeEmail({
      to: row.email,
      change: input.change,
      at: input.now,
      client: input.request === null ? null : describeClient(input.request.headers.get("user-agent")),
      ip: input.request === null ? null : connectingAddress(input.request),
      securityUrl: `${deploymentOrigin()}/account?tab=security`,
    }),
  );
}

/**
 * Runs `apply` and the epoch bump as one transaction, then emails the account and
 * returns the proof that keeps THIS session: the bump signs out every other, and
 * this one hands the proof to NextAuth's `update` to be given a current token
 * (`authConfig.ts`; an `epoch` proof vouches for no factor). The email follows
 * the commit.
 */
export async function recordSecurityChange<T>(input: {
  userId: string;
  /** The changing session's own id (`token.sid`), which the proof is bound to. */
  sid: string;
  change: SecurityChangeKind;
  request: Request;
  now: Date;
  apply: (tx: Queryable) => Promise<T>;
}): Promise<{ result: T; proof: SecondFactorProof }> {
  const { result, epoch } = await db.transaction(async (tx) => {
    const result = await input.apply(tx);
    return { result, epoch: await bumpSecurityEpoch(input.userId, tx) };
  });
  await emailSecurityChange(input);
  return { result, proof: mintSecondFactorProof(input.userId, input.sid, "epoch", epoch, input.now) };
}
