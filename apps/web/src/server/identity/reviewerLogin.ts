import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import {
  REVIEWER_SCRYPT_PARAMS,
  reviewerLoginConfig,
  type ParsedReviewerPasswordHash,
  type ReviewerScryptParams,
} from "@/lib/reviewerLogin";
import { db } from "@/server/db/client";
import { reviewerLoginAttempts, users } from "@/server/db/schema";
import { sanitizeReviewerIp } from "./reviewerClientIp";

// The reviewer password login (2026-12-12 decision 11): one allowlisted
// account, provisioned by the operator for connector review, because the
// reviewer cannot sign in with Google. This is the ONLY password path in the
// product and it is deliberately narrow:
//
// - The allowlist is configuration, not code. `REVIEWER_LOGIN_EMAIL` names
//   the one address that may use the path and `REVIEWER_PASSWORD_HASH` holds
//   its scrypt hash; both live in the deployment environment (the same shape
//   as `ADMIN_USER_IDS`, `lib/adminBootstrap.ts`). No address is hardcoded,
//   no password column exists on `users` that could ever be set for another
//   account, and unsetting either variable removes the provider entirely.
// - Every refusal is the same `null`, which Auth.js turns into its generic
//   credentials error. Wrong password, wrong address, unconfigured, locked
//   and second-factor-enabled are indistinguishable in the response; the
//   reason exists only in the audit row.
// - Timing is narrowed, not eliminated. Every attempt that reaches
//   verification pays one scrypt at the configured parameters, against the
//   real hash for the allowlisted address and against a dummy derived at
//   the same parameters otherwise, so the dominant cost does not say which
//   address is allowlisted. A locked attempt pays no scrypt and answers
//   faster: that reveals only that the path is locked, a state anyone can
//   probe by failing five times, and paying scrypt while locked would hand
//   an attacker the CPU-amplification the lockout exists to deny. Smaller
//   differences (audit writes, the account read) are not claimed away.
// - Five failures inside fifteen minutes lock the path for fifteen minutes,
//   the MFA limiter's numbers and shape (`server/mfa/attempts.ts`), derived
//   from the audit rows so the lock lifts by itself.
// - A second factor on the account refuses the password path outright: the
//   reviewer account runs with MFA off by decision, and this path must never
//   become a way around somebody else's. The session it mints is the same
//   JWT Google sign-in mints, epoch and `mfaRequired` included
//   (`lib/authConfig.ts`), so nothing downstream can tell the paths apart.
//
// Runbook, including provisioning, Premium grant, rotation and disabling:
// `docs/ops/reviewer-login.md`.

/**
 * The reviewer account's durable id, fixed rather than derived from the
 * allowlisted address: rotating the address to a different reviewer keeps
 * the seeded trips, playbooks and Premium grant, which is what a handover
 * wants. Namespaced like `dev-<username>` and `google-<sub>` so it can
 * never collide with a Google subject.
 */
export const REVIEWER_USER_ID = "reviewer-account";

/** scrypt parameters for a newly minted hash, defined with the config gate. */
export { REVIEWER_SCRYPT_PARAMS };

const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
// A presented password longer than this is refused before hashing, so the
// endpoint cannot be made to chew on megabyte inputs. The provisioning
// script enforces the floor (a long generated password); this is the ceiling.
const MAX_PASSWORD_LENGTH = 1024;

// Five failures inside fifteen minutes lock for fifteen minutes (MFA D13).
const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60 * 1000;

// Dummy salt and key for the verification that must not use the real hash:
// a non-allowlisted address, an unusable input. The comparison result is
// always thrown away on those paths; the point is only that they pay the
// same scrypt, so the dummy is derived at the CONFIGURED parameters and key
// length, not at whatever the minted defaults happen to be. When nothing is
// configured there is no allowlisted address to protect and the minted
// parameters are the honest cost. The bytes are fixed and public: they
// protect nothing, and a random dummy would only add a failure mode.
const DUMMY_SALT = Buffer.alloc(16, 0x5a);
const DUMMY_KEY = Buffer.alloc(128, 0xa5);

function derive(
  password: string,
  salt: Buffer,
  keyLength: number,
  params: ReviewerScryptParams,
): Promise<Buffer> {
  // Node's default maxmem (32 MB) rejects OWASP parameters outright, so the
  // ceiling is derived from the parameters: scrypt needs roughly
  // 128 * r * (N + p) bytes, and twice that leaves room for its overhead.
  const maxmem = 256 * params.r * (params.N + params.p) + 32 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, { ...params, maxmem }, (error, key) =>
      error === null ? resolve(key) : reject(error),
    );
  });
}

/**
 * Mint the encoded hash the operator puts in `REVIEWER_PASSWORD_HASH`:
 * `scrypt$N$r$p$salt$key`, base64, parameters carried in the string so they
 * can be raised later without a format change. The operator-facing minter is
 * `scripts/hash-reviewer-password.mjs`; this is the same encoding, exported
 * for the tests. scrypt because it is the memory-hard KDF already in the
 * tree (Node's `node:crypto`, the legacy token verify) and needs no new
 * dependency; a fast hash would make a leaked hash cheap to brute-force.
 */
export async function hashReviewerPassword(
  password: string,
  params: ReviewerScryptParams = REVIEWER_SCRYPT_PARAMS,
): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const key = await derive(password, salt, KEY_LENGTH, params);
  return ["scrypt", params.N, params.r, params.p, salt.toString("base64"), key.toString("base64")].join("$");
}

type VerifyTarget = { params: ReviewerScryptParams; salt: Buffer; key: Buffer };

function targetOf(parsed: ParsedReviewerPasswordHash): VerifyTarget {
  return {
    params: parsed.params,
    salt: Buffer.from(parsed.salt, "base64"),
    key: Buffer.from(parsed.key, "base64"),
  };
}

function dummyTarget(parsed: ParsedReviewerPasswordHash | null): VerifyTarget {
  return {
    params: parsed?.params ?? REVIEWER_SCRYPT_PARAMS,
    salt: DUMMY_SALT,
    key: DUMMY_KEY.subarray(0, parsed?.keyLength ?? 64),
  };
}

async function verifyPassword(password: string, target: VerifyTarget): Promise<boolean> {
  let derived: Buffer;
  try {
    derived = await derive(password, target.salt, target.key.length, target.params);
  } catch {
    // A derive failure (memory pressure, a parameter Node refuses) is a
    // refusal like any other, never a 500 that tells the caller this attempt
    // reached further than the last one.
    return false;
  }
  // Same length by construction, which is what `timingSafeEqual` requires;
  // the comparison itself is constant-time.
  return timingSafeEqual(derived, target.key);
}

type Outcome = "success" | "failure" | "locked";

function audit(outcome: Outcome, reason: string, ip: string | null): void {
  // The password and the submitted address are never logged. The address is
  // attacker-supplied on the refusal paths and the account is one configured
  // address, so outcome, reason and source are the whole useful record.
  const line = { event: "reviewer-login", outcome, reason, ip };
  if (outcome === "success") console.info(line);
  else console.warn(line);
}

// Locked attempts are audited, but capped per lock episode: an attacker who
// keeps hammering a locked path must not turn the audit table into the
// denial of service. The first few locked rows of an episode are the useful
// record (when, from where); the rest still emit the log line. Failure rows
// need no cap of their own: the lockout bounds them to five per fifteen
// minutes, and a new episode can only start after the previous lock lifts,
// so total audit growth stays bounded by the limiter itself. Locked rows
// never count toward the lock, capped or not, so the cap cannot change
// lockout behaviour.
const MAX_LOCKED_AUDIT_ROWS = 5;

type LockState = { locked: boolean; newestFailureAt: Date | null };

async function lockState(executor: Pick<typeof db, "select">, now: Date): Promise<LockState> {
  const latest = await executor
    .select({ at: reviewerLoginAttempts.at })
    .from(reviewerLoginAttempts)
    .where(eq(reviewerLoginAttempts.outcome, "failure"))
    .orderBy(desc(reviewerLoginAttempts.at))
    .limit(MAX_FAILURES);
  if (latest.length < MAX_FAILURES) return { locked: false, newestFailureAt: null };
  const newest = latest[0]!.at;
  const oldest = latest[MAX_FAILURES - 1]!.at.getTime();
  const locked =
    newest.getTime() - oldest <= WINDOW_MS && now.getTime() - newest.getTime() < WINDOW_MS;
  return { locked, newestFailureAt: locked ? newest : null };
}

/** What the reviewer form presents. Both fields arrive untrusted. */
export type ReviewerCredentials = {
  email?: unknown;
  password?: unknown;
};

/**
 * The reviewer provider's `authorize`: the identity Auth.js should mint a
 * session for, or `null` for every refusal alike.
 *
 * The attempt row is written before verification, under an advisory lock, so
 * a burst of parallel guesses queues and the sixth finds five failures
 * instead of all ten reading "not locked" first (the `attemptCode` shape).
 * The row starts as a failure and is promoted on success, so a crash
 * mid-verify fails closed and still counts. Locked attempts do not extend
 * the lock, and their audit rows are capped per lock episode
 * (`MAX_LOCKED_AUDIT_ROWS`) so hammering a locked path cannot flood the
 * table; the log line still fires for every one.
 *
 * Configuration is read per call, so rotating the hash or the allowlisted
 * address is an environment change; registering or removing the provider
 * itself happens at process start (`server/identity/auth.ts`).
 */
export async function authorizeReviewerLogin(
  credentials: ReviewerCredentials,
  options: { now?: Date; ip?: string | null } = {},
): Promise<{ id: string; name: string; email: string } | null> {
  const now = options.now ?? new Date();
  const ip = sanitizeReviewerIp(options.ip);

  // The one configured check (`lib/reviewerLogin.ts`), shared with provider
  // registration, the page and `recordSignIn`: a malformed address or an
  // out-of-bounds hash is unconfigured here exactly as it is there.
  const config = reviewerLoginConfig();

  const email = typeof credentials.email === "string" ? credentials.email.trim().toLowerCase() : "";
  const password = typeof credentials.password === "string" ? credentials.password : "";
  const usablePassword = password.length > 0 && password.length <= MAX_PASSWORD_LENGTH;

  const attemptId = randomUUID();
  const admitted = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('reviewer-login'))`);
    const lock = await lockState(tx, now);
    if (lock.locked) {
      const [counted] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(reviewerLoginAttempts)
        .where(
          and(
            eq(reviewerLoginAttempts.outcome, "locked"),
            gt(reviewerLoginAttempts.at, lock.newestFailureAt!),
          ),
        );
      if ((counted?.n ?? 0) < MAX_LOCKED_AUDIT_ROWS) {
        await tx
          .insert(reviewerLoginAttempts)
          .values({ id: attemptId, at: now, outcome: "locked", reason: "locked", ip });
      }
      return false;
    }
    await tx
      .insert(reviewerLoginAttempts)
      .values({ id: attemptId, at: now, outcome: "failure", reason: "pending", ip });
    return true;
  });
  if (!admitted) {
    audit("locked", "locked", ip);
    return null;
  }

  const refuse = async (reason: string): Promise<null> => {
    await db
      .update(reviewerLoginAttempts)
      .set({ reason })
      .where(eq(reviewerLoginAttempts.id, attemptId));
    audit("failure", reason, ip);
    return null;
  };

  // One scrypt at the configured parameters on every path past the lock.
  // Only the allowlisted address with a usable password is checked against
  // the real hash; everything else pays the same cost against the dummy
  // (derived at those same parameters) and has the answer discarded.
  const isAllowlisted = config !== null && email === config.email;
  const verified = await verifyPassword(
    usablePassword ? password : "unusable-input",
    isAllowlisted && usablePassword ? targetOf(config.parsed) : dummyTarget(config?.parsed ?? null),
  );

  if (config === null) return refuse("not-configured");
  if (!usablePassword) return refuse("invalid-input");
  if (!isAllowlisted) return refuse("not-allowlisted");
  if (!verified) return refuse("bad-password");

  // The password is right. Before a session exists, the account's own state
  // still gets a say: a second factor refuses this path outright, so the
  // password can never bypass MFA, and a closed account stays closed
  // (decision 3; `recordSignIn` refuses it again, this is the same answer
  // at the credential seam, audited like every other refusal).
  const [account] = await db
    .select({ mfaEnabledAt: users.mfaEnabledAt, closedAt: users.closedAt })
    .from(users)
    .where(eq(users.id, REVIEWER_USER_ID))
    .limit(1);
  if (account?.closedAt != null) return refuse("account-closed");
  if (account?.mfaEnabledAt != null) return refuse("mfa-enabled");

  await db
    .update(reviewerLoginAttempts)
    .set({ outcome: "success", reason: "ok" })
    .where(eq(reviewerLoginAttempts.id, attemptId));
  audit("success", "ok", ip);
  return { id: REVIEWER_USER_ID, name: "Reviewer", email: config.email };
}
