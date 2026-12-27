### KI-2026-12-27 — a rename that landed unseen and was joined to newer words can go over a teammate's title
- **Severity:** correctness, very narrow (the rename's answer is lost, a teammate renames the page, and the person types on it, all before the queue is next sent).
- **Area:** `apps/web/src/lib/net.ts` (`mergeBodies`, `ownDoing`).
- **Symptom / What happens:** the queued rename and the newer words become one write under a new key, so the server does not know the title has landed. The write is refused as `page-changed`; `ownDoing` finds the words are this device's own and sends the whole body again, the older title with it, over the teammate's.
- **Why not fixed here:** the two would have to be kept and sent apart, each under its own key, which the outbox does not do for one page.
- **Suggested fix:** keep the title and the words as separate entries, or have the server compare the title the rename replaced.
- **First noted:** 2026-12-27, reviewing PR 926.
