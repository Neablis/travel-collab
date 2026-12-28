### KI-2026-12-27-c — a retried guest rename or cover move that had landed can go over a co-traveller's newer one — RESOLVED
- **Severity:** correctness, very narrow (the answer is lost, a co-traveller changes the same field, and then the person presses Retry).
- **Area:** `apps/web/src/app/api/v1/trips/[tripId]/guests/[guestId]/route.ts` (`PATCH`), `apps/web/src/app/api/saved-days/[savedDayId]/cover/route.ts` (a Playbook day's cover `PATCH` and `DELETE`).
- **Symptom / What happens:** these routes ignore the `Idempotency-Key` the browser sends, so a write that already landed is applied again when retried. It sets a plain value, so nothing is duplicated, but the older value replaces a newer one. A 60-second limit on such writes makes a Retry a little more likely than before.
- **Why not fixed here:** the public API's routes were being changed on another branch (PR 933).
- **Suggested fix:** put them behind the key, as the trip member and trip cover routes are (`writeOnce`; `route()`'s own `idempotent` takes a `POST` only).
- **First noted:** 2026-12-27, reviewing PR 939.
- **Resolved:** 2026-12-28, both are behind the key now. `route()`'s `idempotent` takes a `PATCH` too, and the guest rename declares it; the day cover's `PATCH` and `DELETE` run in `writeOnce`. Test: `repeatedWrite.int.test.ts` › "a guest rename sent twice" and "a playbook day's cover change sent twice", seen red first.
