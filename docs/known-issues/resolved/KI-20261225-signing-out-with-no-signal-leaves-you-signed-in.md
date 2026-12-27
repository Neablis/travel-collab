### KI-2026-12-25 — Signing out with no signal leaves you signed in once signal returns — RESOLVED
- **Severity:** correctness (security: a sign-out that did not happen).
- **Area:** `apps/web/src/lib/signOutHere.ts:31`.
- **Symptom / What happens:** with no signal, Sign out wipes the saved copy and any unsent edits, but the server call never lands, so the session cookie stays valid and the browser is signed in again once signal returns. From the installed app's lock screen it also skips the passkey lock. M70 part 5's confirm box implies the sign-out worked.
- **Why not fixed here:** predates M70 (same on `main`). Mitchell chose to file it, not fix it.
- **Suggested fix:** refuse, or queue, the sign-out with no signal and say so before anything is wiped.
- **First noted:** 2026-12-25.
- **Resolved:** 2026-12-27. Sign-out asks the server first and touches nothing on the device until it says the session is over (a refusal or a fault is not that, and a late answer still finishes the job); with no signal, or a network that leads nowhere, it says "You need a connection to sign out" and offers *Try again*. An account the server has already closed is still wiped. `signOutHere.test.ts` and `useSignOut.test.tsx`, red first, and `e2e/sign-out-tabs.spec.ts`.
