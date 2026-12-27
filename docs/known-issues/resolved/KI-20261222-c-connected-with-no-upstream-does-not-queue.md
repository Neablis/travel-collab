### KI-2026-12-22-c — with a network but no way to the server, a write is not queued on the device — RESOLVED
- **Severity:** reliability (M69 D4).
- **Area:** `apps/web/src/lib/net.ts` (`heldBy`).
- **Symptom / What happens:** `navigator.onLine` is true on a captive or dead Wi-Fi, so the fetch rejects and the write never reaches the outbox. A notebook rename is put back with a banner; document text is kept as a draft and retried.
- **Why not fixed here:** a rejected fetch does not say whether the server committed, so queueing it replays a write that may have landed (KI-2026-12-22-b).
- **Suggested fix:** queue on rejection for the writes that are safe to make twice, once the routes honour `Idempotency-Key`.
- **First noted:** 2026-12-22, reviewing M69 part 10 (PR 902).
- **Resolved:** 2026-12-27. A queueable write whose request is rejected goes to the outbox as if the browser had said it was offline (`send()` in `net.ts`), unless a newer one has changed the same field since. Sending it again is safe since KI-2026-12-22-b. `net.test.ts`, red first ("expected undefined to be 'queued-offline'"), and `e2e/m69-offline-notebook.spec.ts` with every request aborted while `navigator.onLine` is true.
