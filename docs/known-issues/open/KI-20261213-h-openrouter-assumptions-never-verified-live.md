### KI-2026-12-13-h — the OpenRouter integration rests on assumptions no live call has checked
- **Severity:** correctness (a wrong assumption fails the bake-off or the first production turn), unverified rather than known broken.
- **Area:** the OpenRouter provider setup from M68 part 12; `apps/web/src/server/entitlements/modelRates.ts` (candidate ids and rates); `apps/web/src/server/ai/eval/live.eval.ts` (the bake-off harness).
- **Symptom / What happens:** nothing fails today. Five things were written from recall or by reading code, and none has been seen against OpenRouter:
  1. `cache_control` together with `require_parameters` could leave a non-Anthropic candidate with no eligible endpoint, so that candidate errors instead of running uncached.
  2. The served-model slug must equal the candidate id, because the bake-off compares by strict equality; a host that reports a dated or aliased slug scores as a mismatch.
  3. Cached tokens: whether OpenRouter reports them for these models is unknown. ai-usage ledger query 4 is owed after the deploy (M45 saw 0 cached tokens on ask steps).
  4. Candidate ids and prices were typed from recall; openrouter.ai was unreachable from the container.
  5. The live bake-off harness has never been run.
- **Why not fixed here:** each check needs a live OpenRouter call, and every paid eval run is asked of Mitchell first (decision 18).
- **Suggested fix:** when Mitchell approves the bake-off, start with one cheap call per candidate and compare the served slug, the price and the cached-token fields against the table, correcting `modelRates.ts` before the full run. Run query 4 after the deploy.
- **Cross-reference:** M68 part 12 (PR 860); ADR-096; `KI-20261213-i-openrouter-host-not-pinned-price-from-served-host.md`.
- **First noted:** 2026-12-13, M68 part 0 close-prep.
