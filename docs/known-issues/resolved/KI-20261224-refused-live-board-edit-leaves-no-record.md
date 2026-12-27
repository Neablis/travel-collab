### KI-2026-12-24 — a refusal heard by a mounted board is gone after a reload — RESOLVED
- **Severity:** reliability (a lost edit is said once, on screen, and nowhere after).
- **Area:** `apps/web/src/components/trip/context/TripProvider.tsx` (the sender), `apps/web/src/lib/offline/outbox.ts`.
- **Symptom / What happens:** the server refuses the unit on the wire for good. The save light goes red, the refused unit and the ones queued behind it are taken off the device, and they are held in memory only. A reload, or a discarded tab, loses all of them with nothing said. A refusal met by the replay does keep a lost record.
- **Why not fixed here:** the refused head staying in memory for Retry is KI-36 behaviour; a lost record beside it would list the same change twice on the light.
- **Suggested fix:** write the lost record at the refusal, and forget it when Retry lands the head.
- **First noted:** 2026-12-24, review of PR 911.
- **Resolved:** 2026-12-27, the board writes a lost record when it is refused, saying how many edits wait behind, and rewrites it as more are made. The record goes when a Retry lands or the edit is thrown away; leaving the board, or a reload, has the save light say it. A refusal heard after the board has gone is recorded and said the same way. While the board shows the refusal the light does not list it a second time. A second tab opened meanwhile lists it until dismissed there. `TripProvider.durable.test.tsx`, "refused while the board is up", failed before with no record on the device.
