### KI-2026-12-22-f — online Back and Forward after an offline visit can show the screen of another address
- **Severity:** correctness (the address and the screen disagree until a link or a reload).
- **Area:** `apps/web/src/components/offline/OfflineTripRouter.tsx`, Next's history restore.
- **Symptom / What happens:** enter a trip from the trip list, open the notebook list, lose the signal, open a page, get the signal back, then press Back: the address is the list's, the screen still the page. Two more presses in, `/pages` can show the board.
- **What is known:** measured in the ci-like build (Next 16.5.1) with a temporary Playwright probe, the same with the router before and after the M69 last review round. No request is made on the presses that show the wrong screen. The cause is not established: the entries' trees looked right for the list, so it may be Next's own reuse after `router.refresh()`.
- **Why not fixed here:** found while checking a review finding about offline Back; it needs its own diagnosis.
- **Suggested fix:** reproduce with an online-only `router.refresh()` control first. If the offline visit is what does it, have the router answer the first traversals after a reconnect with `router.replace`, as it does for entries it marked `tcDrawn`.
- **First noted:** 2026-12-22, M69 last review round (PR 900).
