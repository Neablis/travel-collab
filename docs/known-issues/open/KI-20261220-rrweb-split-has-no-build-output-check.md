### KI-2026-12-20 — nothing stops a static Sentry Replay reference from pulling rrweb back into every page
- **Severity:** reliability (a page-weight regression that every test passes over).
- **Area:** `apps/web/src/lib/lazySentryReplay.ts`, `check:build-sentry` (the build-output check to extend).
- **Symptom / What happens:** PR 485 moved Sentry Replay into a chunk loaded at idle. Any static client reference to `Sentry.replayIntegration` pulls rrweb back into the root main files of every page, and no test or check goes red.
- **Why not fixed here:** found while pruning the candidates backlog, which is prose only.
- **Suggested fix:** a build-output check beside `check:build-sentry` that fails when `rrweb` appears in `rootMainFiles`; prove it by adding a static `Sentry.replayIntegration` reference and watching it go red.
- **Cross-reference:** PR 485 (Lighthouse pass, 2026-10-18); the other facts from that pass were dropped as measured and left alone.
- **First noted:** 2026-12-20, backlog prune.
