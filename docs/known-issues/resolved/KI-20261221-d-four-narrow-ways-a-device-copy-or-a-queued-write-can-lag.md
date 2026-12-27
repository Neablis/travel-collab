### KI-2026-12-21-d — Four narrow ways the device copy or a queued write can lag or be lost — RESOLVED
- **Severity:** reliability (each needs a stalled network or a tight race)
- **Area:** `apps/web/src/lib/net.ts`, `apps/web/src/lib/queryCache.ts`,
  `apps/web/src/lib/offline/warm.ts`
- **Symptom / What happens:**
  1. A retried write whose `fetch` hangs (there is no timeout) holds every later write on that key
     unsent. Closing the page then loses them (`net.ts`, `send()` and `retryFailedSends`).
  2. `refillFromWrite` awaits the response body inside the single device queue, so one stalled
     body delays every later device write and drop (`queryCache.ts`).
  3. The warm step writes outside that queue, so a lagging queued write can land over a newer warm
     value (`offline/warm.ts`).
  4. A device write already in flight at sign-out can call `noteSaved` after
     `offlineStatus.reset()` (`queryCache.ts`, `write`).
- **Why not fixed here:** found by the last review of M69 parts 6 to 9 (PR 900), which approved
  them with these as minors. Found by reading the code, not reproduced. Likely fixes: a timeout on
  a queued send; read the body before joining the device queue; put warm writes through the queue;
  re-check the attached store before `noteSaved`.
- **Cross-reference:** ADR-098, ADR-099, M69.
- **First noted:** 2026-12-21, M69 parts 6 to 9, at head `46c78b0`.
- **Resolved:** 2026-12-27, 1: a queued or retried write gives up after 60 seconds (KI-2026-12-22-a). 2: the device copy waits at most 5 seconds for a write's answer, then keeps what it had until the answer does come, unless something newer was asked for; the test for it left every later change in its file waiting before the fix. 3: warm writes take their turn in the same queue (`inDeviceOrder`), and check for a sign-out once it comes; `warm.test.ts`, "takes its turn behind the changes already asked of the copy", kept the older title before. 4: `noteSaved` no longer exists.
