### KI-2026-12-24-d — A page whose body or later chunk stalls is not answered with the saved trip
- **Severity:** reliability (a blank or dead screen on a weak signal; `main` with no worker does the same).
- **Area:** `apps/web/public/sw.js` (`networkFirst`, `NETWORK_WAIT_MS`).
- **Symptom / What happens:** the worker's 5-second limit covers the response headers only. Headers that arrive and a body that then stalls, or a chunk outside the saved set that never answers, are waited for with no fallback. The way out is opening `/offline-trip`. Found by PR 914's review, probed with stand-ins, not on a phone.
- **Why not fixed here:** a time limit on a body means reading it in the worker, and giving up half way through a streamed page.
- **Suggested fix:** offer the saved trip from a page that has not become usable, or pass the body through a stream with a deadline for its first chunk.
- **First noted:** 2026-12-24.
