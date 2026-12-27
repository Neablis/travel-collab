### KI-2026-12-24-e — undo, redo and a trip's delete and restore send no Idempotency-Key — RESOLVED
- **Severity:** cleanup (the routes that would honour it are not asked to replay these).
- **Area:** `apps/web/src/components/trip/context/TripProvider.tsx` (`sendTripCommand(command)` for history commands), `apps/web/src/components/home/HomeScreen.tsx` (`DeleteTrip`, `RestoreTrip`), `apps/web/src/lib/net.ts` (no key is minted for the `units` family).
- **Symptom / What happens:** ADR-099 decision 5 says every write carries a key. A `units` write carries only the queue's own unit id, and these four are sent outside the queue, so they carry none.
- **Why not fixed here:** found at M69's gate close, which is prose only.
- **Suggested fix:** pass a minted `idempotencyKey` at those call sites, or have `send()` mint one for a `units` write that brings none.
- **First noted:** 2026-12-24, closing M69. Numbered `-d` until M70's close, which found the letter taken.
- **Resolved:** 2026-12-27. `sendTripCommand` mints a key for a command whose caller brings none, so undo, redo, delete and restore carry one. `apiClient.test.ts`, red first ("expected [ 'unit-1', null ]" was the old expectation).
