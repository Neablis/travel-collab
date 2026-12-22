### KI-2026-12-22-h — offline, Back to an earlier document and links out of the trip still load the browser's offline page
- **Severity:** reliability (offline read, M69 D2).
- **Area:** the installed app's history and every link that leaves or enters a trip; `apps/web/public/sw.js` answers no fetch.
- **Symptom / What happens:** reproduced on the built app with the browser offline (2026-12-22). (1) Back onto a history entry made by another document (a sign-in, a return from checkout, any full load Next fell back to) ends on the offline page. (2) A tap on *Your trips* / Home from a trip ends there too, though Back to Home does not. (3) On Home, reached by Back, a tap on a trip does the same. Back and Forward inside one document are drawn and load nothing.
- **Why not fixed here:** (1) the page cannot stop it: the Navigation API reports a cross-document traversal with `cancelable: false`. Only a service worker `fetch` listener could answer it, which is Mitchell's decision (KI-2026-10-09-e). (2) and (3) are outside `OfflineTripRouter`, which is mounted per trip and draws only that trip's screens.
- **Also seen or read, not fixed:** signing out, the lock's sign-out and Stripe links use `window.location` and need a connection anyway; `/admin` is a plain `<a>` (desktop only); a screen whose code never loaded is KI-2026-12-22-e; a `router.push` is KI-2026-12-21-b.
- **Suggested fix:** for (2) and (3), mount one router above the trips that also draws Home offline. For (1), only a fetch listener for navigations.
- **First noted:** 2026-12-22, fixing Mitchell's phone walk of M69.
