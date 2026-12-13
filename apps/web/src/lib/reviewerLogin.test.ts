import { afterEach, describe, expect, it } from "vitest";
import {
  isReviewerLoginConfigured,
  parseReviewerPasswordHash,
  reviewerLoginConfig,
} from "./reviewerLogin";

// The configured hash is operator-set, but it is still an input the server
// must bound: a typo must fail closed as "not configured", never make every
// sign-in attempt allocate gigabytes or verify against a weak hash.
const SALT = Buffer.alloc(16, 7).toString("base64");
const KEY = Buffer.alloc(64, 9).toString("base64");
const hash = (N: number, r: number, p: number, salt = SALT, key = KEY) =>
  `scrypt$${N}$${r}$${p}$${salt}$${key}`;

const saved = {
  email: process.env.REVIEWER_LOGIN_EMAIL,
  hash: process.env.REVIEWER_PASSWORD_HASH,
};

afterEach(() => {
  if (saved.email === undefined) delete process.env.REVIEWER_LOGIN_EMAIL;
  else process.env.REVIEWER_LOGIN_EMAIL = saved.email;
  if (saved.hash === undefined) delete process.env.REVIEWER_PASSWORD_HASH;
  else process.env.REVIEWER_PASSWORD_HASH = saved.hash;
});

describe("parseReviewerPasswordHash", () => {
  it("accepts the minted OWASP parameters and a modest raise", () => {
    expect(parseReviewerPasswordHash(hash(131072, 8, 1))?.params).toEqual({
      N: 131072,
      r: 8,
      p: 1,
    });
    // Twice the minted memory or work is the ceiling, in any one dimension.
    expect(parseReviewerPasswordHash(hash(262144, 8, 1))).not.toBeNull();
    expect(parseReviewerPasswordHash(hash(131072, 16, 1))).not.toBeNull();
    expect(parseReviewerPasswordHash(hash(131072, 8, 2))).not.toBeNull();
  });

  it("rejects parameters below the OWASP floor", () => {
    expect(parseReviewerPasswordHash(hash(65536, 8, 1))).toBeNull();
    expect(parseReviewerPasswordHash(hash(1024, 8, 1))).toBeNull();
    expect(parseReviewerPasswordHash(hash(131072, 4, 1))).toBeNull();
    expect(parseReviewerPasswordHash(hash(131072, 8, 0))).toBeNull();
    // A short salt or key is a weak hash however strong the parameters look.
    expect(
      parseReviewerPasswordHash(hash(131072, 8, 1, Buffer.alloc(8).toString("base64"))),
    ).toBeNull();
    expect(
      parseReviewerPasswordHash(
        hash(131072, 8, 1, SALT, Buffer.alloc(16).toString("base64")),
      ),
    ).toBeNull();
  });

  it("rejects parameter products past twice the minted memory or work", () => {
    // Each parameter alone was inside the old per-field bounds; the products
    // are what allocate memory (128*r*N) and burn CPU (N*r*p).
    expect(parseReviewerPasswordHash(hash(262144, 32, 16))).toBeNull();
    expect(parseReviewerPasswordHash(hash(262144, 16, 1))).toBeNull();
    expect(parseReviewerPasswordHash(hash(131072, 8, 16))).toBeNull();
    expect(parseReviewerPasswordHash(hash(131072, 32, 1))).toBeNull();
    expect(parseReviewerPasswordHash(hash(2 ** 30, 8, 1))).toBeNull();
  });

  it("rejects malformed encodings instead of guessing", () => {
    for (const bad of [
      "",
      "not-a-hash",
      hash(131071, 8, 1), // N not a power of two
      `scrypt$131072$8$1$${SALT}`, // missing key
      `scrypt$131072$8$1$${SALT}$${KEY}$extra`,
      `bcrypt$131072$8$1$${SALT}$${KEY}`,
      `scrypt$131072.5$8$1$${SALT}$${KEY}`,
      `scrypt$-131072$8$1$${SALT}$${KEY}`,
      hash(131072, 8, 1, "not!base64!", KEY),
      hash(131072, 8, 1, SALT, "not!base64!"),
    ]) {
      expect(parseReviewerPasswordHash(bad), bad).toBeNull();
    }
  });
});

describe("reviewerLoginConfig", () => {
  it("is the one configured check: valid address and valid hash, or nothing", () => {
    process.env.REVIEWER_LOGIN_EMAIL = "  Reviewer@Example.com ";
    process.env.REVIEWER_PASSWORD_HASH = hash(131072, 8, 1);
    expect(isReviewerLoginConfigured()).toBe(true);
    expect(reviewerLoginConfig()?.email).toBe("reviewer@example.com");
  });

  it("treats a malformed address or hash as not configured at all", () => {
    process.env.REVIEWER_PASSWORD_HASH = hash(131072, 8, 1);
    for (const email of ["", "no-at-sign", "two words@example.com", "a@b", "@example.com"]) {
      process.env.REVIEWER_LOGIN_EMAIL = email;
      expect(isReviewerLoginConfigured(), email).toBe(false);
      expect(reviewerLoginConfig()).toBeNull();
    }

    process.env.REVIEWER_LOGIN_EMAIL = "reviewer@example.com";
    for (const badHash of ["", "garbage", hash(1024, 8, 1), hash(262144, 32, 16)]) {
      process.env.REVIEWER_PASSWORD_HASH = badHash;
      expect(isReviewerLoginConfigured(), badHash).toBe(false);
      expect(reviewerLoginConfig()).toBeNull();
    }
  });
});
