### KI-2026-12-22-e — an offline screen whose code was never loaded ends in "Application error" — RESOLVED
- **Resolved (M70 part 5):** The error page says *This needs a connection* with no signal and offers the saved trip (`app/global-error.tsx`).
- **Severity:** reliability (offline read, M69 D2).
- **Area:** `apps/web/src/components/offline/OfflineRouter.tsx`, `offlineScreens.tsx`; `apps/web/public/sw.js` keeps no code.
- **Symptom / What happens:** with no signal, a screen or view whose JavaScript chunk this page has not loaded and Next did not prefetch throws `ChunkLoadError: Failed to load chunk /_next/static/chunks/…`, and the page shows "Application error: a client-side exception has occurred". Seen on the ci-like build while probing `m69-offline-read` with extra moves offline (board, notebook list, back, view tabs, notebook list again): it happened in some runs and not others.
- **Why not fixed here:** there is no code cache: the service worker has no fetch listener (KI-2026-10-09-e), so which chunks are on the page is chance.
- **Suggested fix:** import every offline route's and view's chunk when a trip is warmed (`warm.ts`), or an error boundary in the router that says the screen needs a connection.
- **First noted:** 2026-12-22, fixing the review of M69 part 9 (PR 900).
