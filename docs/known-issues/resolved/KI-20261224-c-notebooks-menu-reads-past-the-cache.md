### KI-2026-12-24-c — the board's Notebooks menu reads past the cache, so it has nothing with no signal — RESOLVED
- **Severity:** minor (the menu's *Browse all notebooks* link reaches the list, which is kept).
- **Area:** `apps/web/src/components/trip/NotebooksMenu.tsx`.
- **Symptom / What happens:** the menu calls `fetchPages` directly, not through `cachedRead`, so the device copy never answers it. Offline it shows its error; on a signal that neither answers nor fails it shows skeletons.
- **Why not fixed here:** older than the offline shell and outside PR 912's findings.
- **Suggested fix:** `cachedRead` under the notebook list's key with `dedupeMs: 0`, which keeps its fetch on every open.
- **Cross-reference:** ADR-098; M70 part 2.
- **First noted:** 2026-12-24, PR 912.
- **Resolved:** 2026-12-24, PR 912: the menu reads through `cachedRead` (test in `NotebooksMenu.test.tsx`).
