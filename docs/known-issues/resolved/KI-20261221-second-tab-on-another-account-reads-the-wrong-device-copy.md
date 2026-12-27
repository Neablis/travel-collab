### KI-2026-12-21 — a second tab left on one account keeps answering from the device copy after another account signs in
- **Severity:** correctness (one account's trips shown in a page drawn as another's, and only without signal).
- **Area:** `apps/web/src/lib/offline/device.ts`, `apps/web/src/lib/offline/store.ts`, `apps/web/src/lib/queryCache.ts` (the attached store is module state, one per tab).
- **Symptom / What happens:** Tab 1 is signed in as A with A's copy attached. In tab 2, A signs out (which wipes the copy) and B signs in; B's copy is claimed and filled. Tab 1 still holds the store it opened for A: its status-0 reads now answer from B's copy inside a page drawn as A's, and a warm in tab 1 can write A-era in-memory values into B's copy. The wipe and the attach in one tab are invisible to every other tab.
- **Why not fixed here:** it needs a cross-tab signal (a `BroadcastChannel`, or a `storage` event on a marker) that every tab acts on by detaching, and a decision on what a tab left on A should show. M69 part 8 closed only the same-tab and version-upgrade cases (a tab closes its connection on `versionchange`, so a later schema bump is not held up by an idle tab).
- **Suggested fix:** on sign-out or attach, post the account key on a `BroadcastChannel`; a tab holding another account's store detaches and reloads to the sign-in. Prove it with two tabs in one browser context in e2e.
- **Cross-reference:** ADR-098 decision 6; the Opus review of M69 parts 7 and 8 (finding 9).
- **First noted:** 2026-12-21, M69 part 8 review.
