### KI-2026-12-22-f — online Back and Forward after an offline visit can show the screen of another address — RESOLVED
- **Severity:** correctness (the address and the screen disagreed until a link or a reload).
- **Area:** `apps/web/src/components/offline/OfflineTripRouter.tsx`, Next 16.5.1's refresh and history restore.
- **Symptom / What happened:** enter a trip from the trip list, open the notebook list, lose the signal, open a page, get the signal back, press Back: the address was the list's, the screen still the page, with no request made.
- **Cause:** a screen drawn offline is pushed with `history.pushState`, so Next's URL moves and its tree stays that of the screen left. On reconnect the router called `router.refresh()`, which refetches the URL into the tree Next holds (`refresh-reducer.js`); its history cache is keyed by that tree, not the URL (`bfcache.js`), so Back to the left screen restored the other address's data.
- **Evidence:** a temporary probe in the ci-like build, online throughout and with none of this router's code involved: from the list, `history.pushState` to a page's address, then `window.next.router.refresh()`, then Back showed the page under the list's address. The same steps with `router.replace(address)` showed the list.
- **Fix:** the reconnect `router.replace()`s the address, so Next reads that address's own tree. Also (same review round): offline Back to an entry drawn here is drawn even when its path is that of the screen Next shows.
- **Held by:** `apps/web/e2e/m69-offline-read.spec.ts` ("online Back and Forward after an offline visit…", "back to another view of a screen first drawn offline…").
- **What is left:** KI-2026-12-22-g.
- **First noted:** 2026-12-22, M69 last review round (PR 900).
