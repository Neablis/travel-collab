### KI-2026-12-21-c — signing out discards notebook writes still waiting to be sent, without saying so
- **Severity:** data loss (only for words typed with no signal and not yet sent).
- **Area:** `apps/web/src/lib/signOutHere.ts`, `apps/web/src/lib/offline/outbox.ts`.
- **Symptom / What happens:** the outbox lives in the device copy, and ADR-098 decision 6 wipes that on sign-out and when another account opens it. A write still queued goes with it, with no warning. The `localStorage` page draft is not wiped, but it is stored under the account that typed it, so only that account reads it back (M69 part 10 review): for a queued document it is a second copy that returns when its author opens the page again, and a queued rename has none.
- **Not the same as an ended session:** a session that expired, or was ended elsewhere, keeps the unsent writes and conflict records on the disk under their account (`shedDeviceCopy`), readable there until that account signs back in and out, or another account signs in. A closed account never does the first.
- **Why not fixed here:** warning before sign-out is a screen and a decision the plan does not have.
- **Also:** a draft written with no account known, including every one written before drafts carried an account, is under the old key and is restored for whoever next opens the page in this browser.
- **Suggested fix:** ask before signing out while `outbox` has entries.
- **Cross-reference:** ADR-098 decisions 6 and 7; M69 part 10.
- **First noted:** 2026-12-21, M69 part 10.
