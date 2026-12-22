### KI-2026-12-22-h — The m42 story-cell e2e test timed out once at 1440 and passed on retry
- **Severity:** cleanup (CI passed on the retry)
- **Area:** `apps/web/e2e/m42-demo-trips.spec.ts:248` ("every story cell holds what it shows at 1440")
- **Symptom / What happens:** the test hit its 30s timeout inside `page.evaluate` and passed on
  retry, in CI run 50990596605 (PR 902, head f074b6c34).
- **Why not fixed here:** cause unknown. Seen once. The spec covers demo trips, not M69's flows.
- **First noted:** 2026-12-22, reading CI for M69.
