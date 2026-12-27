### KI-2026-12-13-d — the live eval prints its plan only when `EVAL_CONFIRM` is set, so a dry run shows nothing — RESOLVED
- **Severity:** cleanup (a missing preview of a paid run; nothing is spent).
- **Area:** `apps/web/src/server/ai/eval/live.eval.ts` (`confirmed` at about line 126; the plan and the "Nothing was sent" throw at about line 403).
- **Symptom / What happens:** as relayed by Mitchell, a bake-off dry run (no `EVAL_CONFIRM`) shows nothing, so he cannot read what he is approving. Reading the code, the plan text exists but reaches the reader only as the message of a thrown error at about line 403, after the guards at lines 396-401 (a bake-off with no `EVAL_ONLY`, or no OpenRouter key, throws first and carries no plan). The relayed symptom was not reproduced here.
- **Why not fixed here:** found while preparing the bake-off for Mitchell's approval; changing the harness is out of part 0's prose-only scope.
- **Suggested fix:** print the plan (candidates, cases, repeats, estimated dollars against `EVAL_MAX_USD`) on every run and gate only the sending on `EVAL_CONFIRM`, so the approval Mitchell gives names what will run.
- **Cross-reference:** M68 part 8 (PR 855), part 12 (PR 860); decision 18 (every paid eval run is asked of Mitchell first).
- **First noted:** 2026-12-13, M68 part 0 close-prep.
- **Resolved:** 2026-12-27, found already fixed in PR 868: `live.eval.ts` prints the plan before any of its own guards (a missing key still stops the run in `vitest.eval.config.ts`, with no plan), and an unconfirmed run always collects one free test, without which vitest skipped the file and printed nothing. Checked by reading; the eval was not run.
