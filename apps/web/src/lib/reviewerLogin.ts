// The gate on the reviewer password login (2026-12-12 decision 11): ONE
// allowlisted account, provisioned by the operator for connector review,
// signing in with a password because the reviewer has no Google account to
// use. Everyone else signs in with Google, exactly as before.
//
// The allowlist and the password hash are deployment configuration, never
// code: `REVIEWER_LOGIN_EMAIL` names the one address that may use the path and
// `REVIEWER_PASSWORD_HASH` holds its scrypt hash (minted by
// `scripts/hash-reviewer-password.mjs`, verified in
// `server/identity/reviewerLogin.ts`). Neither value is in the repo, and unsetting
// either one removes the provider and 404s the page, which is how the login
// is disabled after a review. Runbook: `docs/ops/reviewer-login.md`.
//
// This module is the ONE definition of "configured": a well-formed address
// AND a hash that parses inside the accepted parameter bounds. The provider
// registration (`server/identity/auth.ts`), the page 404, `recordSignIn`'s admission
// and the verifier itself all ask here, so a malformed value cannot leave a
// live provider or a live page that refuses everyone (or, worse, a page that
// exists while the verifier disagrees about why).
//
// Server-only by placement: read it in a server component or server module
// and pass booleans down as props. Never import it from a `"use client"`
// module, where `process.env` is not populated and the hash must never
// travel; client code that needs the provider id imports the constant-only
// `lib/reviewerProvider.ts` instead.

/** scrypt parameters for a newly minted hash: the OWASP cheat sheet's floor. */
export const REVIEWER_SCRYPT_PARAMS = { N: 131072, r: 8, p: 1 } as const;

/** The scrypt cost parameters carried in an encoded reviewer password hash. */
export type ReviewerScryptParams = { N: number; r: number; p: number };

/** A parsed, bounds-checked reviewer password hash, ready to verify against. */
export type ParsedReviewerPasswordHash = {
  params: ReviewerScryptParams;
  /** Base64 salt, as encoded. */
  salt: string;
  /** Base64 derived key, as encoded. */
  key: string;
  /** Decoded salt length in bytes. */
  saltLength: number;
  /** Decoded key length in bytes. */
  keyLength: number;
};

// Bounds on what a configured hash may ask the server to compute. The value
// is operator-set, but a typo must fail closed as "not configured", not
// allocate gigabytes per sign-in attempt or quietly verify against a weak
// hash. The floor is the minted OWASP parameters themselves, per parameter;
// the ceiling is twice the minted cost in each product that actually costs:
// memory (128 * r * N bytes) and work (N * r * p). Per-parameter caps alone
// do not bound either product, which is how N=262144, r=32, p=16 once
// passed every field check while asking for 1 GiB and 128x the work.
const MAX_MEMORY_PRODUCT = 2 * REVIEWER_SCRYPT_PARAMS.N * REVIEWER_SCRYPT_PARAMS.r;
const MAX_WORK_PRODUCT = 2 * REVIEWER_SCRYPT_PARAMS.N * REVIEWER_SCRYPT_PARAMS.r;
const MIN_SALT_LENGTH = 16;
const MAX_SALT_LENGTH = 64;
const MIN_KEY_LENGTH = 32;
const MAX_KEY_LENGTH = 128;

/** Decoded byte length of a strict base64 string, or null when it is not one. */
function base64Length(encoded: string): number | null {
  if (encoded.length === 0 || encoded.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  // Padding only where the final group needs it: a lone `=` after a full
  // group, or `==` claiming two missing bytes from three present, is not
  // canonical base64 and a lenient decoder would silently reinterpret it.
  if (padding === 1 && encoded.length % 4 !== 0) return null;
  return (encoded.length / 4) * 3 - padding;
}

/**
 * Parse and bounds-check an encoded reviewer password hash
 * (`scrypt$N$r$p$salt$key`, base64 salt and key). Null for anything
 * malformed, below the OWASP floor, or past twice the minted memory/work
 * products: such a value is not a configuration, it is a typo, and every
 * caller treats it as unconfigured.
 */
export function parseReviewerPasswordHash(
  encoded: string,
): ParsedReviewerPasswordHash | null {
  const parts = encoded.trim().split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const numbers = parts.slice(1, 4).map((part) =>
    /^(0|[1-9]\d*)$/.test(part) ? Number(part) : Number.NaN,
  );
  const [N, r, p] = numbers as [number, number, number];
  if (!numbers.every((n) => Number.isSafeInteger(n))) return null;
  if (N < REVIEWER_SCRYPT_PARAMS.N || (N & (N - 1)) !== 0) return null;
  if (r < REVIEWER_SCRYPT_PARAMS.r || p < REVIEWER_SCRYPT_PARAMS.p) return null;
  if (N * r > MAX_MEMORY_PRODUCT || N * r * p > MAX_WORK_PRODUCT) return null;
  const saltLength = base64Length(parts[4]!);
  const keyLength = base64Length(parts[5]!);
  if (saltLength === null || saltLength < MIN_SALT_LENGTH || saltLength > MAX_SALT_LENGTH) {
    return null;
  }
  if (keyLength === null || keyLength < MIN_KEY_LENGTH || keyLength > MAX_KEY_LENGTH) {
    return null;
  }
  return {
    params: { N, r, p },
    salt: parts[4]!,
    key: parts[5]!,
    saltLength,
    keyLength,
  };
}

/** The reviewer login's validated configuration, or null when unconfigured. */
export type ReviewerLoginConfig = {
  /** The one allowlisted address, trimmed and lowercased. */
  email: string;
  /** The encoded hash exactly as configured (trimmed). */
  hash: string;
  /** The same hash, parsed and bounds-checked. */
  parsed: ParsedReviewerPasswordHash;
};

/**
 * The reviewer login configuration from the environment, validated as one
 * unit: a well-formed allowlisted address and a hash inside the accepted
 * bounds. Either missing or malformed is null, which every caller reads as
 * "the path does not exist": no provider, the page 404s, no admission.
 */
export function reviewerLoginConfig(): ReviewerLoginConfig | null {
  const email = (process.env.REVIEWER_LOGIN_EMAIL ?? "").trim().toLowerCase();
  const hash = (process.env.REVIEWER_PASSWORD_HASH ?? "").trim();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  const parsed = parseReviewerPasswordHash(hash);
  if (parsed === null) return null;
  return { email, hash, parsed };
}

/**
 * Whether the reviewer login is configured on this deployment, by the same
 * validation the verifier uses (`reviewerLoginConfig`): presence is not
 * enough, a malformed address or hash is not configured.
 */
export function isReviewerLoginConfigured(): boolean {
  return reviewerLoginConfig() !== null;
}
