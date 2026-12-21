import { defineConfig } from "vitest/config";
import { existsSync } from "node:fs";
import path from "node:path";

// *.int.test.ts files import the real DB client, which needs DATABASE_URL —
// load .env.local before Vitest collects them, same as pnpm dev / test:e2e /
// the db:* scripts (see docs/guidelines/environments-and-deploys.md). A
// no-op when the file doesn't exist (CI supplies these via workflow env).
const envLocalPath = path.resolve(__dirname, ".env.local");
if (existsSync(envLocalPath)) {
  process.loadEnvFile(envLocalPath);
}

// `src/server/api-tokens` refuses to mint or verify without a pepper, on purpose
// — an empty one would still produce a stable digest, so tokens would keep
// working while the property the key exists for silently did not hold. `||=`,
// not `??=`: `pnpm setup` has shipped `.env.local` with `API_TOKEN_PEPPER=`, and
// an empty string is not nullish, so `??=` kept the blank and 86 tests threw
// (KI-2026-09-19-a). A real value from `.env.local` or CI is still left alone;
// this only has to be present, at least 32 bytes (`keyedDigest` refuses a
// shorter one) and stable within a run, because nothing asserts
// a digest against a fixture.
process.env.API_TOKEN_PEPPER ||= "test-pepper-not-a-real-key-but-32-bytes-long";

// Authenticator-app secrets are sealed under this (`server/secrets/sealed.ts`),
// which throws without it by design. Present and 32 bytes is all a test needs.
process.env.MFA_SECRET_KEY ||= "test-mfa-key-not-a-real-key-32-bytes-long";

// The link-preview cache (ADR-059) is off under test: a process-wide memory
// cache would let one test's lookup answer another's, and hide the database
// behaviour a test is there to see. Tests that exercise a cache inject a port.
// `||=` for the same blank-in-`.env.local` reason as above; set it to
// `memory` for a run that wants the real driver.
process.env.CACHE_DRIVER ||= "off";

export default defineConfig({
  // `server-only` is a Next build marker, not an installed package; see serverOnlyStub.ts.
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
      "server-only": path.resolve(__dirname, "src/test-support/serverOnlyStub.ts"),
    },
  },
  test: {
    include: ["src/**/*.int.test.ts"],
    fileParallelism: false,
    // No test may reach a third party, and this lane is where it would hurt
    // most: it loads `.env.local`, which carries real vendor keys on a
    // developer machine. Postgres is TCP, not `fetch`, so the guard does not
    // see it. See `src/test-support/networkGuard.ts`.
    // And one pinned fast-check seed, as in the unit lane: quota.int.test.ts's
    // floors count branches only some cases reach (KI-2026-10-14-c).
    setupFiles: ["./src/test-support/networkGuard.setup.ts", "./src/test-support/fastCheckSeed.setup.ts"],
    // `github-actions` in CI, as in vitest.unit.config.ts: naming a reporter
    // drops the implicit one, and without it a red integration run left only
    // "exit code 1", which a cloud session cannot read past (KI-2026-10-13-f).
    reporters: process.env.GITHUB_ACTIONS === "true" ? ["dot", "github-actions"] : ["dot"],
  },
});
