### KI-2026-12-22-g — an offline Back rewrites the history entry it lands on with another screen's tree — RESOLVED
- **Resolved (M70 part 5):** The offline router that rewrote history entries is deleted.
- **Severity:** correctness (narrow: the address and the screen can disagree until a link or a reload).
- **Area:** `apps/web/src/components/offline/OfflineRouter.tsx`, the offline branch of `popstate`.
- **Symptom / What happens:** an offline Back or Forward takes Next's tree off the entry it lands on and puts the tree on screen there instead, also on an entry Next pushed with its own correct tree. The entry is marked `tcDrawn` and read again when popped online, but only while the trip layout is mounted. So a multi-step Back from outside the trip (long-press history) straight onto such an entry, not the one the reconnect re-read, can have Next draw the other screen under that address.
- **What is known:** found by reading the code (M69 last review). Reproduced 2026-12-22 on the built app: offline, notebook list; signal back; offline, Back to the board, Back to Home, Forward: the trip's address shows the notebook list.
- **Since M69 part 12:** the router is mounted over every `(app)` screen, not per trip, so it hears a traversal from Home too and draws Home offline. By reading the code the reproduction above no longer happens; it has not been run again.
- **Why not fixed here:** keeping the entry's own tree makes Next render it offline and fetch what it no longer holds.
- **Suggested fix:** answer the `tcDrawn` mark from a listener that outlives the trip layout (beside `popstateFirst.ts`).
- **First noted:** 2026-12-22, M69 last review round (PR 900).
