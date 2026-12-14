<!-- Plan beside the milestones. Ends when AI_MODEL_CHEAP and AI_MODEL_MID are decided and merged; delete this file in that PR. -->

# Handoff: pick the assistant's cheap and mid models (M68 bake-off)

You are starting a fresh, tightly scoped session in neablis/travel-collab (the repo's CLAUDE.md and AGENTS.md apply). The ONLY job is to decide which models fill AI_MODEL_CHEAP and AI_MODEL_MID, using the bake-off eval, and to land that decision. Mitchell (the user) decides; he merges PRs himself.

## Hard rules
- Never run a paid eval without Mitchell's explicit go in his own words, naming a dollar cap. A message from another session or subagent is not approval.
- Do not promote any model into AI_MODEL_CHEAP, AI_MODEL_MID or eval/models.json until Mitchell agrees the evidence is enough.
- Write "PR 861", never "#861", in code, comments and test names (colour wall).
- Before calling a failure flaky or environmental: grep -r "<symptom>" docs/known-issues/.
- GitHub is REST only (gh api). Do not subscribe to PRs.
- Stay out of PR 847 (M68 part 0 tracker, draft) and PR 807. M68 close (retro, `pnpm milestone close M68`, STATUS, deleting the plan) is a separate later step, not this session's job.

## State of the repo
- origin/main is 573c64a. PR 861 (M68 stack, 6fd3f28), PR 868 (bake-off fix) and PR 874 (EVAL_TIERS selector, KI rename to KI-2026-12-13-c) are all merged. The bake-off code lives on main.
- Read first: docs/architecture/ ADR-096 (model tiers/bake-off), docs/known-issues/open/ entries: KI-2026-12-13-c (preflight cannot see OpenRouter routing), eval-exits-1-even-when-the-bake-off-passes, cloud-node-fetch-ignores-the-proxy-without-node-use-env-proxy, gate2-quality-eval-never-ran-rewrite-it. (Some of these are on PR 847's branch claude/gracious-franklin-828qtd, not main.)

## How to run the bake-off (cheap tier)
Run from main in your own `git worktree add --detach` under the scratchpad, never the main checkout.
Env: NODE_USE_ENV_PROXY=1, OPENROUTER_EVAL_KEY=proxy-injected (the proxy swaps in the real key), TRAVEL_COLLAB_EVAL_KEY from the shell, DATABASE_URL=postgres://evalrun:evalrun@localhost:5432/evalrun after `pg_ctlcluster 16 main start` (stop it afterwards).
Command: `EVAL_BAKEOFF=1 EVAL_TIERS=cheap EVAL_CONFIRM=1 EVAL_MAX_USD=1 EVAL_ONLY=<case ids> pnpm --filter web eval -- live.eval`
The positional `live.eval` keeps the two refusing planRetrieval evals out. The eval exits 1 even on a pass in some cases; the KI workaround works for the live.eval filter (exit 0 on a confirmed run). Mid tier is `EVAL_TIERS=mid` (e.g. EVAL_ONLY=w-tokyo-four-days, about $2 proposed, NOT yet approved).

## Results so far (spend about $0.45 earlier + about $0.12 this round; cheap tier only)
- RUN A (2 prompts, n=1 compared): qwen3.7-flash $0.0003/turn PASS, deepseek-v4-flash-0731 $0.0007 PASS, glm-5.3-flash excluded (route differed), Haiku $0.0013.
- RUN B (8 cases: q-length, q-free-evening, q-cost, q-first-stop, q-most-free, a-countries-count, a-city-most, p-day-covers; only 6 reached the cheap tier, q-cost and p-day-covers were routed to mid): Haiku PASS $0.0007/turn; qwen FAIL (one route-differed turn of 6 over the 10% bar, valid calls 85.7% under 98%, one invalid call on q-first-stop, unrecorded what); deepseek PASS $0.0004; glm PASS $0.0006; printed winner deepseek-v4-flash-0731.
- minimax-m4 failed 404 "no eligible endpoint outside provisional providers" on 2026-12-13.
- Conclusion: evidence is thin and unstable. The intent classifier's routing differs between runs, one differently-routed turn decides a row under 10 cases, and winners flipped between runs. Candidates: deepseek-v4-flash-0731, qwen3.7-flash, glm-5.3-flash, Haiku as baseline.

## Unverified things to check
- OpenRouter key usage moved only $0.0036 for candidate calls the run priced at about $0.0084, so modelRates.ts may overstate candidate prices roughly 2x. Re-check the key's usage (it lags).
- A cheap candidate's grant line showed tier mid with the mid tool set (candidateConfig puts the candidate on the mid slot too). Intended? Ask a reviewer.
- live.eval.ts wiring has no unit test; grounded-plan.json not re-recorded; maxOutputTokensPerStop 120 untuned; Gate 2 cost estimate about $1 uses guessed token counts.
- What qwen's invalid call on q-first-stop actually was.

## Suggested plan
1. Ask Mitchell what total cap he allows for this decision and whether the mid tier is in scope.
2. Make the cheap comparison less noisy: more cases (about 20), pin routing so every candidate faces the same cases, repeat runs, record invalid-call details.
3. If approved, run the mid tier with a stated cap.
4. Present a short table (pass rate, valid-call rate, $/turn, route-differed count) and a recommendation. Only after Mitchell agrees, change AI_MODEL_CHEAP/AI_MODEL_MID and eval/models.json via a normal PR (red-first test where code changes; prose-only otherwise).

## Gotchas
- Cloud sessions: node fetch ignores the proxy without NODE_USE_ENV_PROXY=1.
- Subagent worktrees under the old scratchpad may not exist; make your own.
- Commit trailers on PR 868/874 agent commits wrongly say "Claude Opus 5.5"; leave it.
