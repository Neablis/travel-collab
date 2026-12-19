import { randomBytes, scrypt } from "node:crypto";
import { readFileSync } from "node:fs";

// Mints the `REVIEWER_PASSWORD_HASH` value for the reviewer password login
// (2026-12-12 decision 11; runbook `docs/ops/reviewer-login.md`).
//
// Usage: pipe the password on stdin so it never lands in shell history or a
// process list, for example from a password manager:
//
//   pbpaste | node scripts/hash-reviewer-password.mjs
//
// The encoded hash prints on stdout; put it in the deployment environment
// (Coolify) as `REVIEWER_PASSWORD_HASH`, beside `REVIEWER_LOGIN_EMAIL`.
// The format and parameters must match `apps/web/src/lib/reviewerLogin.ts`
// (`REVIEWER_SCRYPT_PARAMS`): scrypt at the OWASP cheat sheet's floor,
// `scrypt$N$r$p$salt$key` with base64 salt and key.

const PARAMS = { N: 131072, r: 8, p: 1 };
const MIN_LENGTH = 20;
// The verifier's ceiling (`MAX_PASSWORD_LENGTH` in
// `apps/web/src/server/reviewerLogin.ts`): a longer password would mint a
// hash no sign-in could ever present, so refuse it here instead.
const MAX_LENGTH = 1024;

// Piped input only. Reading a password typed at a terminal would echo it to
// the screen and scrollback, which is the exposure piping exists to avoid.
if (process.stdin.isTTY) {
  console.error(
    "Refusing: pipe the password on stdin (for example `pbpaste | node " +
      "scripts/hash-reviewer-password.mjs`) so it is never typed or echoed.",
  );
  process.exit(1);
}

const password = readFileSync(0, "utf8").replace(/\r?\n$/, "");
// One trailing newline is the pipe's, and is stripped above. Any newline
// left inside means the input was not one password (a wrapped paste, two
// lines from the password manager): hashing it would mint a credential
// nobody can reproduce at the form, so refuse rather than guess.
if (/[\r\n]/.test(password)) {
  console.error(
    "Refusing: the input contains a newline. Pipe exactly one line, the " +
      "password and nothing else.",
  );
  process.exit(1);
}
if (password.length < MIN_LENGTH || password.length > MAX_LENGTH) {
  console.error(
    `Refusing: the reviewer password must be ${MIN_LENGTH} to ${MAX_LENGTH} ` +
      "characters. Generate a long random one in a password manager and pipe it in.",
  );
  process.exit(1);
}

const salt = randomBytes(16);
const maxmem = 256 * PARAMS.r * (PARAMS.N + PARAMS.p) + 32 * 1024 * 1024;
scrypt(password, salt, 64, { ...PARAMS, maxmem }, (error, key) => {
  if (error) {
    console.error(error.message);
    process.exit(1);
  }
  console.log(
    ["scrypt", PARAMS.N, PARAMS.r, PARAMS.p, salt.toString("base64"), key.toString("base64")].join("$"),
  );
});
