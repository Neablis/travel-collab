### KI-2026-12-22-h — offline, Back to an earlier document still loads the browser's offline page
- **Severity:** reliability (offline read, M69 D2).
- **Area:** the installed app's history; `apps/web/public/sw.js` answers no fetch.
- **Symptom / What happens:** reproduced on the built app with the browser offline (2026-12-22). Back onto a history entry made by another document (a sign-in, a return from checkout, any full load Next fell back to) ends on the offline page.
- **Why not fixed here:** the page cannot stop it: the Navigation API reports a cross-document traversal with `cancelable: false`. Only a service worker `fetch` listener could answer it, which is Mitchell's decision (KI-2026-10-09-e).
- **Fixed since:** the taps on Home from a trip and on a trip from Home: one router now sits over every `(app)` screen and draws Home too (M69 part 12).
- **What Home offline does not cover:** its list is kept as last read, so a trip made, renamed or restored since shows as it was until the next read with a signal; a trip outside the device's window is listed but has no copy to open, and opening only such a trip keeps no list.
- **Also seen or read, not fixed:** signing out, the lock's sign-out and Stripe links use `window.location` and need a connection anyway; `/admin` is a plain `<a>` (desktop only); a screen whose code never loaded is KI-2026-12-22-e; a `router.push` is KI-2026-12-21-b.
- **Suggested fix:** only a fetch listener for navigations.
- **First noted:** 2026-12-22, fixing Mitchell's phone walk of M69.
