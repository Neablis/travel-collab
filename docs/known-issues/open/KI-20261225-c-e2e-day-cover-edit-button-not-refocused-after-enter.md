### KI-2026-12-25-c — The day-cover keyboard move spec sometimes finds *Edit cover* unfocused after Enter
- **Severity:** reliability (passed on retry).
- **Area:** `apps/web/e2e/m69-day-cover-reposition.spec.ts:108`, the focus assertion after Enter.
- **Symptom / What happens:** `toBeFocused` fails on *Edit cover* after the move is saved with Enter. Seen once, on the first attempt of CI run 51728923573 (PR 918). It passed locally ci-like.
- **Why not fixed here:** not reproduced, and PR 918's diff does not touch the cover components.
- **Suggested fix:** read the retry trace for what holds focus when it fails.
- **First noted:** 2026-12-25.
