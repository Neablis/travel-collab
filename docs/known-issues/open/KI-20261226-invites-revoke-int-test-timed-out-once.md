### KI-2026-12-26 — the invite revoke integration test timed out at 5000ms once in CI
- **Severity:** reliability (one red integration job; seen once).
- **Area:** `apps/web/src/server/access/invites.int.test.ts`, *revoking an accepted invite removes the membership it created*.
- **Symptom / What happens:** `Test timed out in 5000ms` in the `test/integration` job, once, on PR 920, which changes no server code.
- **Why not fixed here:** cause unknown and not reproduced; found while closing M70, a docs-only change.
- **Suggested fix:** if it recurs, time the test's steps against the CI database before raising any timeout.
- **First noted:** 2026-12-26, PR 920.
