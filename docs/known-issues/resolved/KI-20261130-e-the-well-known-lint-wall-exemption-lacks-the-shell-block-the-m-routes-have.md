### KI-2026-11-30-e — the `.well-known` lint-wall exemption lacks the shell block the `/m/` routes now have — RESOLVED

- **Severity:** cleanup (the lint wall is looser for `.well-known` routes than for the `/m/` proxy routes, though both are exempt for the same reason).
- **Area:** `apps/web/eslint.config.mjs` (the exemption lists at lines 212-234 and 465-487; the `/m/` proxy block at lines 664-672), `scripts/check-lint-wall.mjs`.
- **Symptom / What happens:** `src/app/m/s.js/route.ts` and `src/app/m/e/route.ts` are exempt from the domain-and-server wall and then get their own block that re-applies `exemptWallPatterns` (no domain, no Auth.js), held to exactly those two files by `check-lint-wall.mjs`. `src/app/.well-known/**/route.ts` is exempt from the same wall with no such block, so a `.well-known` route could import the domain package or build Auth.js and the wall would not object.
- **Why not fixed here:** it predates M65 and needs a decision on whether `.well-known` routes should be held to the same patterns (they are protocol endpoints that read `src/server`, so probably yes), plus the `check-lint-wall.mjs` pin and its test.
- **Cross-reference:** M65 part 2 review (the lint-wall hole); ADR-024.
- **First noted:** 2026-11-30, closing M65.
- **Resolved:** 2026-12-27. `.well-known` routes have the block the `/m/` routes have: `src/server` is open, the domain package and `@/lib/authConfig` are refused. `check-lint-wall.mjs` pins all three; both refusals were breached before the block. No existing route broke it.
