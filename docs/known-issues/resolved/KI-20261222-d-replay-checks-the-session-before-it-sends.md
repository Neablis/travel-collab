### KI-2026-12-22-d — a sign-in changing between the outbox's account check and its write sends one account's words under another — RESOLVED
- **Severity:** security, very narrow (another tab has to sign in as someone else between two requests made back to back).
- **Area:** `apps/web/src/lib/net.ts` (`deliver`).
- **Symptom / What happens:** `deliver` reads the session, then sends. The request is authorised by whatever cookie it carries, so a swap in that window writes the queued words as the other account, if they may write that page.
- **Why not fixed here:** closing it needs the server to take the expected account with the write and refuse a mismatch, on every queueable route.
- **Suggested fix:** an expected-account header checked where the session is resolved.
- **First noted:** 2026-12-22, reviewing M69 part 10 (PR 902).
- **Resolved:** 2026-12-27. The replay names its account in `X-Expected-Account`, and the three routes a queued write goes to (page edit, commands, batch) answer 401 when it is not the one signed in, before anything else, so the words stay queued for their own account (`wrongAccount` in `apps/web/src/server/repeatedWrite.ts`). `repeatedWrite.int.test.ts` and `net.test.ts`, red first.
