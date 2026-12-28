import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import { REVIEWER_PROVIDER_ID } from "@/lib/reviewerProvider";
import { db } from "../db/client";
import { entitlementGrants, reviewerLoginAttempts, users } from "../db/schema";
import { sendEmail } from "../email/send";
import {
  authorizeReviewerLogin,
  hashReviewerPassword,
  REVIEWER_USER_ID,
} from "./reviewerLogin";
import { recordSignIn } from "./users";

// Mail is the one thing here that leaves the process, and the reviewer path
// must never send the welcome: replaced so the suppression is assertable.
vi.mock("../email/send", () => ({ sendEmail: vi.fn(async () => ({ sent: true, id: null })) }));
// `recordSignIn` reads cookies through `next/headers` when no jar is passed;
// there is no request here, and the reviewer path reads none of them anyway.
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, delete: () => undefined }) }));

// The one allowlisted reviewer account (decision 11, 2026-12-12). The address
// and password here are test fixtures only: production values live in the
// deployment environment and never in the repo.
const REVIEWER_EMAIL = "reviewer@example.com";
const REVIEWER_PASSWORD = "test-only-reviewer-password-0123456789";

// The fixture hash is minted at production parameters, because the verifier
// now refuses anything below the OWASP floor as not configured: a fast
// fixture would test a configuration production cannot have. Minted once
// for the file; each verification pays the real ~1s scrypt, which is why
// the multi-attempt tests carry explicit timeouts.
let fixtureHash: string | null = null;
async function mintedHash(): Promise<string> {
  fixtureHash ??= await hashReviewerPassword(REVIEWER_PASSWORD);
  return fixtureHash;
}

const T0 = new Date("2026-12-13T12:00:00Z");
const minutes = (n: number) => new Date(T0.getTime() + n * 60_000);

let envBefore: Record<string, string | undefined>;

async function configure(): Promise<void> {
  process.env.REVIEWER_LOGIN_EMAIL = REVIEWER_EMAIL;
  process.env.REVIEWER_PASSWORD_HASH = await mintedHash();
}

async function auditRows() {
  return db.select().from(reviewerLoginAttempts).orderBy(asc(reviewerLoginAttempts.at));
}

beforeEach(async () => {
  envBefore = {
    REVIEWER_LOGIN_EMAIL: process.env.REVIEWER_LOGIN_EMAIL,
    REVIEWER_PASSWORD_HASH: process.env.REVIEWER_PASSWORD_HASH,
  };
  // The limiter is global to the one account, so this suite owns the table.
  await db.delete(reviewerLoginAttempts);
  await db.delete(users).where(eq(users.id, REVIEWER_USER_ID));
  await configure();
});

afterEach(() => {
  for (const [key, value] of Object.entries(envBefore)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.restoreAllMocks();
});

describe("reviewer password login", () => {
  it("admits the allowlisted account with the correct password", async () => {
    const identity = await authorizeReviewerLogin(
      { email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD },
      { now: T0, ip: "203.0.113.7" },
    );
    expect(identity).toEqual({
      id: REVIEWER_USER_ID,
      name: "Reviewer",
      email: REVIEWER_EMAIL,
    });
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: "success", reason: "ok", ip: "203.0.113.7" });
  });

  it("normalises the submitted address the way identity storage does", async () => {
    const identity = await authorizeReviewerLogin(
      { email: "  Reviewer@Example.COM ", password: REVIEWER_PASSWORD },
      { now: T0 },
    );
    expect(identity?.email).toBe(REVIEWER_EMAIL);
  });

  it("refuses a wrong password with the same null as every other refusal", async () => {
    const identity = await authorizeReviewerLogin(
      { email: REVIEWER_EMAIL, password: "wrong-password" },
      { now: T0 },
    );
    expect(identity).toBeNull();
    const rows = await auditRows();
    expect(rows[0]).toMatchObject({ outcome: "failure", reason: "bad-password" });
  });

  it("refuses a non-allowlisted address even with the correct password and a hash configured", async () => {
    const identity = await authorizeReviewerLogin(
      { email: "someone-else@example.com", password: REVIEWER_PASSWORD },
      { now: T0 },
    );
    expect(identity).toBeNull();
    const rows = await auditRows();
    expect(rows[0]).toMatchObject({ outcome: "failure", reason: "not-allowlisted" });
  });

  it("refuses everyone when the allowlist or hash is not configured", { timeout: 30_000 }, async () => {
    delete process.env.REVIEWER_LOGIN_EMAIL;
    expect(
      await authorizeReviewerLogin({ email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD }, { now: T0 }),
    ).toBeNull();

    await configure();
    delete process.env.REVIEWER_PASSWORD_HASH;
    expect(
      await authorizeReviewerLogin({ email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD }, { now: T0 }),
    ).toBeNull();

    process.env.REVIEWER_PASSWORD_HASH = "not-a-scrypt-hash";
    expect(
      await authorizeReviewerLogin({ email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD }, { now: T0 }),
    ).toBeNull();
    const rows = await auditRows();
    expect(rows.at(-1)).toMatchObject({ outcome: "failure", reason: "not-configured" });
  });

  it("treats a weak or extreme configured hash as not configured, never verifying against it", { timeout: 30_000 }, async () => {
    const salt = Buffer.alloc(16, 7).toString("base64");
    const key = Buffer.alloc(64, 9).toString("base64");
    for (const encoded of [
      `scrypt$1024$8$1$${salt}$${key}`, // below the OWASP floor
      `scrypt$262144$32$16$${salt}$${key}`, // past twice the minted memory and work
    ]) {
      process.env.REVIEWER_PASSWORD_HASH = encoded;
      expect(
        await authorizeReviewerLogin(
          { email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD },
          { now: T0 },
        ),
      ).toBeNull();
      const rows = await auditRows();
      expect(rows.at(-1)).toMatchObject({ outcome: "failure", reason: "not-configured" });
      await db.delete(reviewerLoginAttempts);
    }
  });

  it("refuses an oversize password before hashing, with the generic null", { timeout: 30_000 }, async () => {
    const identity = await authorizeReviewerLogin(
      { email: REVIEWER_EMAIL, password: "x".repeat(1025) },
      { now: T0 },
    );
    expect(identity).toBeNull();
    const rows = await auditRows();
    expect(rows[0]).toMatchObject({ outcome: "failure", reason: "invalid-input" });
  });

  it("stores no audit address that is not a real IP", { timeout: 30_000 }, async () => {
    await authorizeReviewerLogin(
      { email: REVIEWER_EMAIL, password: "wrong" },
      { now: T0, ip: "x".repeat(10_000) },
    );
    const rows = await auditRows();
    expect(rows[0]?.ip).toBeNull();
  });

  it("locks after five failures in fifteen minutes, correct password included, then lifts", { timeout: 30_000 }, async () => {
    for (let i = 0; i < 5; i++) {
      expect(
        await authorizeReviewerLogin({ email: REVIEWER_EMAIL, password: "wrong" }, { now: minutes(i) }),
      ).toBeNull();
    }
    // Locked: even the correct password is refused, and the refusal is audited
    // as a lockout rather than counted as another failure.
    expect(
      await authorizeReviewerLogin(
        { email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD },
        { now: minutes(5) },
      ),
    ).toBeNull();
    const rows = await auditRows();
    expect(rows.at(-1)).toMatchObject({ outcome: "locked", reason: "locked" });

    // Fifteen minutes after the fifth failure the lock has lifted by itself.
    const identity = await authorizeReviewerLogin(
      { email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD },
      { now: minutes(4 + 15) },
    );
    expect(identity?.id).toBe(REVIEWER_USER_ID);
  });

  it("evaluates at most five of ten simultaneous wrong guesses", { timeout: 30_000 }, async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        authorizeReviewerLogin({ email: REVIEWER_EMAIL, password: "wrong" }, { now: T0 }),
      ),
    );
    expect(results.every((r) => r === null)).toBe(true);
    const rows = await auditRows();
    expect(rows.filter((r) => r.outcome === "failure")).toHaveLength(5);
    expect(rows.filter((r) => r.outcome === "locked")).toHaveLength(5);
  });

  it("caps locked audit rows per lock episode, so hammering cannot flood the table", { timeout: 30_000 }, async () => {
    for (let i = 0; i < 5; i++) {
      await authorizeReviewerLogin({ email: REVIEWER_EMAIL, password: "wrong" }, { now: minutes(i) });
    }
    // Thirty more attempts while locked: every one refused, but only the
    // first few of the episode are stored. The lock itself is unchanged:
    // locked rows never count toward it, capped or not.
    for (let i = 0; i < 30; i++) {
      expect(
        await authorizeReviewerLogin(
          { email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD },
          { now: minutes(5) },
        ),
      ).toBeNull();
    }
    const rows = await auditRows();
    expect(rows.filter((r) => r.outcome === "failure")).toHaveLength(5);
    expect(rows.filter((r) => r.outcome === "locked")).toHaveLength(5);
    // And the lock still lifts on schedule afterwards.
    const identity = await authorizeReviewerLogin(
      { email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD },
      { now: minutes(4 + 15) },
    );
    expect(identity?.id).toBe(REVIEWER_USER_ID);
  });

  it("never lets the password path bypass an enabled second factor", { timeout: 30_000 }, async () => {
    await db.insert(users).values({
      id: REVIEWER_USER_ID,
      email: REVIEWER_EMAIL,
      name: "Reviewer",
      mfaEnabledAt: T0,
      createdAt: T0.toISOString(),
      updatedAt: T0.toISOString(),
    });
    const identity = await authorizeReviewerLogin(
      { email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD },
      { now: T0 },
    );
    expect(identity).toBeNull();
    const rows = await auditRows();
    expect(rows[0]).toMatchObject({ outcome: "failure", reason: "mfa-enabled" });
  });

  it("never lets the password path sign in to a closed account", { timeout: 30_000 }, async () => {
    await db.insert(users).values({
      id: REVIEWER_USER_ID,
      email: REVIEWER_EMAIL,
      name: "Reviewer",
      closedAt: T0,
      createdAt: T0.toISOString(),
      updatedAt: T0.toISOString(),
    });
    const identity = await authorizeReviewerLogin(
      { email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD },
      { now: T0 },
    );
    expect(identity).toBeNull();
    const rows = await auditRows();
    expect(rows[0]).toMatchObject({ outcome: "failure", reason: "account-closed" });
  });

  it("audits success and failure without ever logging the password", { timeout: 30_000 }, async () => {
    const logged: string[] = [];
    for (const level of ["info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((a) => JSON.stringify(a) ?? String(a)).join(" "));
      });
    }
    await authorizeReviewerLogin({ email: REVIEWER_EMAIL, password: "wrong" }, { now: T0 });
    await authorizeReviewerLogin(
      { email: REVIEWER_EMAIL, password: REVIEWER_PASSWORD },
      { now: minutes(1) },
    );
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join("\n")).not.toContain(REVIEWER_PASSWORD);
    expect(logged.join("\n")).not.toContain("wrong");
    const rows = await auditRows();
    expect(JSON.stringify(rows)).not.toContain(REVIEWER_PASSWORD);
  });

  it("mints an encoded scrypt hash at OWASP parameters with a random salt", { timeout: 30_000 }, async () => {
    const a = await hashReviewerPassword(REVIEWER_PASSWORD);
    const b = await hashReviewerPassword(REVIEWER_PASSWORD);
    expect(a).toMatch(/^scrypt\$131072\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(a).not.toBe(b);
    expect(a).not.toContain(REVIEWER_PASSWORD);
  });

  it("recordSignIn admits the reviewer provider with no trial and no welcome email", { timeout: 30_000 }, async () => {
    vi.mocked(sendEmail).mockClear();
    const admitted = await recordSignIn({
      user: { name: "Reviewer", email: REVIEWER_EMAIL },
      account: { provider: REVIEWER_PROVIDER_ID, providerAccountId: REVIEWER_USER_ID },
    });
    expect(admitted).toBe(true);
    const [row] = await db.select().from(users).where(eq(users.id, REVIEWER_USER_ID));
    expect(row?.email).toBe(REVIEWER_EMAIL);
    // Premium is the operator's deliberate grant, never the signup trial,
    // and the first sign-in is provisioning, not an arrival to welcome.
    const grants = await db
      .select()
      .from(entitlementGrants)
      .where(eq(entitlementGrants.userId, REVIEWER_USER_ID));
    expect(grants).toHaveLength(0);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
