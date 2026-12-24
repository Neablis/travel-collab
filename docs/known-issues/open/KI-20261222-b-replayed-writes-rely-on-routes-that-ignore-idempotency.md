### KI-2026-12-22-b — a write whose answer was lost can be made again on a route that ignores the idempotency key
- **Severity:** correctness, narrow (the first answer has to be lost after the server committed).
- **Area:** `apps/web/src/lib/net.ts` (outbox replay and the save light's Retry); the pages PATCH, cover and member routes.
- **Symptom / What happens:** a queued notebook rename names no revision, so replaying one that had landed puts the older title back over a title somebody else set since. The routes do not read `Idempotency-Key`, which `send()` sends again. A retried DELETE answered 404 is already treated as landed.
- **Why not fixed here:** the fix is server-side idempotency on those routes. Naming a revision on a rename would turn every rename beside another edit into a choice to make.
- **Suggested fix:** honour `Idempotency-Key` on those routes, or compare the title the rename replaced.
- **First noted:** 2026-12-22, reviewing M69 parts 6 and 10 (PR 897, PR 902).
