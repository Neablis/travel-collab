### KI-2026-12-22-a — a write that never answers holds the later writes queued on the same cached read
- **Severity:** reliability (rare: it takes a request that neither answers nor errors).
- **Area:** `apps/web/src/lib/net.ts` (`send`, `enqueue`).
- **Symptom / What happens:** optimistic writes to one cached read go on the wire one at a time, so they land in the order made. `send()` sets no timeout, so while one hangs, every later write to that read (a day's or trip's cover, a pasted cover link included) stays "Saving…", and is lost if the tab closes, as the hung one is.
- **Why not fixed here:** aborting on a client timer would report as unsaved a write the server may have committed, and releasing the queue without aborting would let an older value land over a newer one. The server's own fetches are bounded (`server/external/remoteImage/fetchImage.ts`), and the browser and the platform end a dead request in minutes, which releases the queue.
- **Suggested fix:** if seen in the field, a long per-write timeout that aborts and offers Retry with the same `Idempotency-Key`, after checking that each queued route honours the key.
- **First noted:** 2026-12-22, M69 last review round (PR 897).
