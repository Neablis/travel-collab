### KI-2026-12-21 — signing out discards notebook writes still waiting to be sent, without saying so
- **Severity:** data loss (only for words typed with no signal and not yet sent).
- **Area:** `apps/web/src/lib/signOutHere.ts`, `apps/web/src/lib/offline/outbox.ts`, `apps/web/src/components/pages/pageDraft.ts`.
- **Symptom / What happens:** the outbox lives in the device copy, and ADR-098 decision 6 wipes that on sign-out and when another account opens it. A write still queued goes with it, with no warning. The `localStorage` page draft is not wiped: it survives, and whoever next signs in on this browser and opens that page (if they may edit it) has it restored and saved under their own session. The drafts predate M69; offline writing makes one likelier.
- **Why not fixed here:** warning before sign-out is a screen and a decision the plan does not have, and keying drafts by account changes what an expired session finds.
- **Suggested fix:** ask before signing out while `outbox` has entries, and put the account in the page draft's key.
- **Cross-reference:** ADR-098 decisions 6 and 7; M69 part 10.
- **First noted:** 2026-12-21, M69 part 10.
