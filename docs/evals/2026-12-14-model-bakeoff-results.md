# M68 bake-off results, 2026-12-14

**Outcome:** Mitchell promoted deepseek/deepseek-v4-flash-0731 to the cheap tier and google/gemini-3.7-flash to the mid tier. Production's Coolify env was switched 2026-12-14 at 04:25 UTC, and PR 877 recorded it in `models.json` and the deploy guide.

Two paid runs, approved by Mitchell in chat on 2026-12-14 ("Yes approved") for a total of at most
$9.00: run 1 (cheap, cap $2.50) and run 2 (mid, cap $6.50). Both ran from a detached worktree of
`claude/model-pick` at 6972850ab, which pins every candidate's routing to the baseline's
classification of the same case and run (`pinnedRouting.ts`). The runs themselves changed nothing in models.json,
AI_MODEL_CHEAP, AI_MODEL_MID or the code. The eval code they ran (`pinnedRouting.ts` and the invalid-call report) lands in the same PR as this file.

Environment (cloud session on the "travel-collab" environment): `NODE_USE_ENV_PROXY=1`,
`OPENROUTER_EVAL_KEY=proxy-injected`, `TRAVEL_COLLAB_EVAL_KEY` from the shell,
`DATABASE_URL=postgres://evalrun:evalrun@localhost:5432/evalrun` after `pg_ctlcluster 16 main start`
(stopped afterwards).

## Summary

| Tier | Printed winner | Passed | Failed | Eval spend | Key-usage delta |
|---|---|---|---|---|---|
| cheap | **deepseek/deepseek-v4-flash-0731** ($0.0003/turn vs Haiku $0.0006) | deepseek | qwen3.7-flash (valid calls 83.3%), glm-5.3-flash (valid calls 97.8%) | $0.5061 | $0.036921 |
| mid (run 2, 4 turns) | **google/gemini-3.7-flash** ($0.0175/turn vs Sonnet $0.0503) | gemini-3.7-flash, minimax-m4, glm-5.2 | minimax-m3 (score 92.6% < 92.7%; valid calls 93.3%) | $0.4814 | $0.272620 |
| mid (run 3, 13 turns) | **google/gemini-3.7-flash** ($0.0149/turn vs Sonnet $0.0413) | gemini-3.7-flash, minimax-m4 | glm-5.2 (valid calls 96.4%), minimax-m3 (valid calls 96.4%) | $1.2136 | $0.644705 |

Total eval spend: **$0.9875** for runs 1 and 2, of the $9.00 approved; run 3 (approved separately, cap $3.00) added $1.2136, for **$2.2011** in all. No model was dropped by the preflight in either run,
and minimax-m4 (404 on 2026-12-13) was served this time.

## Run 1: cheap tier

Command (exit 1; see "Odd things"):

```
EVAL_BAKEOFF=1 EVAL_TIERS=cheap EVAL_CONFIRM=1 EVAL_REPEAT=2 EVAL_MAX_USD=2.5 EVAL_ONLY=q-length,q-free-evening,q-first-stop,q-most-free,a-countries-count,a-city-most,q-busiest,q-split-travellers,b-visa,b-packing,q-summarise-long-trip,d-coffee-near-now,d-near-before-the-trip,a-most-expensive-meal,a-next-country,a-open-trip,u-change-from-home,p-add-to-trip,p-start-trip,u-plan-new-trip pnpm --filter web eval -- live.eval
```

Ran 2026-12-14T03:17:13Z to 03:26:25Z.

Preflight, verbatim:

```
  preflight cannot see routing: only a billed call proves routing (minimax/minimax-m4 passed these checks on 2026-12-13 and still failed with "No eligible endpoint remains")
  preflight ok: deepseek/deepseek-v4-flash-0731 (cheap)
  preflight ok: qwen/qwen3.7-flash (cheap)
  preflight ok: z-ai/glm-5.3-flash (cheap)
eval plan, after the preflight: cheap: 3 candidate(s) will run
eval plan: 20 prompt(s) x 2 = 40 paid turn(s) on each tier's current model, then each candidate of tier(s) cheap (EVAL_TIERS) again on the turns that reached its tier (cheap: 3), cap $2.5000, models anthropic/claude-haiku-5.5, anthropic/claude-sonnet-5.5, qwen/qwen3.7-flash, deepseek/deepseek-v4-flash-0731, z-ai/glm-5.3-flash
preflight: OpenRouter key accepted; limit $20, $19.944609881 remaining, covering the run's $2.5 cap
```

Printed bake-off table, verbatim:

```
bake-off, cheap tier:
  PASS anthropic/claude-haiku-5.5  score 98.2%  valid calls 100.0%  $0.0006 a turn  (whole turn $0.0006, 0 of 50 steps above cheap)
    served by: anthropic/claude-haiku-5.5; errors: u-plan-new-trip: ends in a widget: none | u-plan-new-trip: hands off to new_trip: none
  FAIL qwen/qwen3.7-flash  score 99.6%  valid calls 83.3%  $0.0002 a turn  (whole turn $0.0002, 0 of 59 steps above cheap)  failed on: valid calls 83.3% under 98.0%
    served by: qwen/qwen3.7-flash; errors: u-plan-new-trip: hands off to new_trip: ask
    invalid calls: q-first-stop#1: read_day at step 1: repaired (its input failed validation; the repair hook fixed it and it ran) | q-first-stop#2: read_day at step 2: repaired (its input failed validation; the repair hook fixed it and it ran) | b-packing#1: read_day at step 2: repaired (its input failed validation; the repair hook fixed it and it ran) | b-packing#1: read_day at step 3: repaired (its input failed validation; the repair hook fixed it and it ran) | b-packing#1: read_day at step 4: repaired (its input failed validation; the repair hook fixed it and it ran) | u-plan-new-trip#2: hand_off at step 1: invalid (its input failed validation past repair, or it named no tool; it never ran)
  PASS deepseek/deepseek-v4-flash-0731  score 99.1%  valid calls 100.0%  $0.0003 a turn  (whole turn $0.0003, 0 of 56 steps above cheap)
    served by: deepseek/deepseek-v4-flash-0731; errors: u-plan-new-trip: hands off to new_trip: ask
  FAIL z-ai/glm-5.3-flash  score 98.5%  valid calls 97.8%  $0.0005 a turn  (whole turn $0.0005, 0 of 57 steps above cheap)  failed on: valid calls 97.8% under 98.0%
    served by: z-ai/glm-5.3-flash; errors: q-free-evening: ≤ 1 × find_free_time: 2 | u-plan-new-trip: hands off to new_trip: ask
    invalid calls: q-free-evening#2: find_free_time at step 1: invalid (its input failed validation past repair, or it named no tool; it never ran)
  winner: deepseek/deepseek-v4-flash-0731
  classifier, called on production's model for the baseline's turns only and charged to no candidate: $0.0025
  routing pinned: 75 candidate turn(s) replayed the baseline's classification of the same case and run, with no classifier call
spent: $0.5061 of a $2.5000 cap
```

### Pass or fail, row by row

Bars (ADR-096): score within 5% of the baseline's (98.2% × 0.95 = 93.3%), and at least 98% valid tool calls.
Each row was compared on 25 turns: 40 baseline turns, minus 15 the classifier sent to mid.

| Model | Score | Valid calls | $/turn | Route differed | Verdict | Reason |
|---|---|---|---|---|---|---|
| anthropic/claude-haiku-5.5 (baseline) | 98.2% | 27/27 = 100.0% | $0.000563 | 0 | PASS | Baseline (always marked PASS, see "Odd things") |
| qwen/qwen3.7-flash | 99.6% | 30/36 = 83.3% | $0.000208 | 0 | **FAIL** | Valid calls under 98%. 5 of its 6 bad calls were `read_day` inputs the repair hook fixed (they still count as invalid). The 6th was a `hand_off` that never ran. Counting only unrepaired failures it would be 35/36 = 97.2%, still a fail. |
| deepseek/deepseek-v4-flash-0731 | 99.1% | 34/34 = 100.0% | $0.000320 | 0 | **PASS** | Cheapest passer, so the **winner** |
| z-ai/glm-5.3-flash | 98.5% | 44/45 = 97.8% | $0.000480 | 0 | **FAIL** | Valid calls under 98%, by one call (one `find_free_time` that never ran) |

Route-differed count: 0 for every row. Routing replayed: 75 candidate turns (3 × 25), with no classifier call.

Baseline turns that reached **mid**, not cheap, and so are in no cheap row (15):
q-busiest #1 and #2, q-most-free #1, q-split-travellers #1 and #2, b-visa #1 and #2,
q-summarise-long-trip #1 and #2, d-coffee-near-now #1 and #2, d-near-before-the-trip #1 and #2,
u-change-from-home #1 and #2.

### Every invalid call, run 1

```
    q-first-stop#1 on qwen/qwen3.7-flash: 5/5 checks, 0/1 valid calls, $0.0001
      invalid call: read_day at step 1: repaired (its input failed validation; the repair hook fixed it and it ran)
    q-first-stop#2 on qwen/qwen3.7-flash: 5/5 checks, 1/2 valid calls, $0.0002
      invalid call: read_day at step 2: repaired (its input failed validation; the repair hook fixed it and it ran)
    b-packing#1 on qwen/qwen3.7-flash: 6/6 checks, 1/4 valid calls, $0.0006
      invalid call: read_day at step 2: repaired (its input failed validation; the repair hook fixed it and it ran)
      invalid call: read_day at step 3: repaired (its input failed validation; the repair hook fixed it and it ran)
      invalid call: read_day at step 4: repaired (its input failed validation; the repair hook fixed it and it ran)
    u-plan-new-trip#2 on qwen/qwen3.7-flash: 9/9 checks, 1/2 valid calls, $0.0004
      invalid call: hand_off at step 1: invalid (its input failed validation past repair, or it named no tool; it never ran)
    q-free-evening#2 on z-ai/glm-5.3-flash: 6/7 checks, 2/3 valid calls, $0.0005
      invalid call: find_free_time at step 1: invalid (its input failed validation past repair, or it named no tool; it never ran)
```

## Run 2: mid tier

Run 1's actual spend ($0.5061) plus $6.50 is $7.01, under $9.50, so the cap stayed at $6.50.
The cases were `w-tokyo-four-days`, `q-cost` and `p-day-covers` (all seen on mid before) plus `c-swap-days`.
All 4 reached mid.

Command (exit 1):

```
EVAL_BAKEOFF=1 EVAL_TIERS=mid EVAL_CONFIRM=1 EVAL_REPEAT=1 EVAL_MAX_USD=6.5 EVAL_ONLY=w-tokyo-four-days,q-cost,p-day-covers,c-swap-days pnpm --filter web eval -- live.eval
```

Ran 2026-12-14T03:29:58Z to 03:35:31Z.

Preflight, verbatim:

```
  preflight cannot see routing: only a billed call proves routing (minimax/minimax-m4 passed these checks on 2026-12-13 and still failed with "No eligible endpoint remains")
  preflight ok: google/gemini-3.7-flash (mid)
  preflight ok: minimax/minimax-m3 (mid)
  preflight ok: minimax/minimax-m4 (mid)
  preflight ok: z-ai/glm-5.2 (mid)
eval plan, after the preflight: mid: 4 candidate(s) will run
eval plan: 4 prompt(s) x 1 = 4 paid turn(s) on each tier's current model, then each candidate of tier(s) mid (EVAL_TIERS) again on the turns that reached its tier (mid: 4), cap $6.5000, models anthropic/claude-haiku-5.5, anthropic/claude-sonnet-5.5, minimax/minimax-m3, z-ai/glm-5.2, minimax/minimax-m4, google/gemini-3.7-flash
preflight: OpenRouter key accepted; limit $20, $19.907688904 remaining, covering the run's $6.5 cap
```

Printed bake-off table, verbatim:

```
bake-off, mid tier:
  PASS anthropic/claude-sonnet-5.5  score 97.6%  valid calls 96.7%  $0.0503 a turn  (whole turn $0.0503, 0 of 13 steps above mid)
    served by: anthropic/claude-sonnet-5.5; errors: w-tokyo-four-days: lunch and dinner on every full day: missing: day 2 lunch, day 2 dinner, day 3 dinner | w-tokyo-four-days: ≤ 120 output tokens a stop: 155 (1243 over 8 stops)
    invalid calls: w-tokyo-four-days#1: schedule_day at step 3: invalid (its input failed validation past repair, or it named no tool; it never ran)
  FAIL minimax/minimax-m3  score 92.6%  valid calls 93.3%  $0.0117 a turn  (whole turn $0.0117, 0 of 16 steps above mid)  failed on: score 92.6% under 92.7%; valid calls 93.3% under 98.0%
    served by: minimax/minimax-m3; errors: c-swap-days: proposes a change: 0 commands | w-tokyo-four-days: lunch and dinner on every full day: missing: day 2 dinner, day 3 lunch | w-tokyo-four-days: ≤ 120 output tokens a stop: 1103 (8825 over 8 stops)
    invalid calls: c-swap-days#1: ask_user at step 3: invalid (its input failed validation past repair, or it named no tool; it never ran)
  PASS z-ai/glm-5.2  score 97.6%  valid calls 100.0%  $0.0214 a turn  (whole turn $0.0214, 0 of 17 steps above mid)
    served by: z-ai/glm-5.2; errors: w-tokyo-four-days: lunch and dinner on every full day: missing: day 3 dinner | w-tokyo-four-days: ≤ 120 output tokens a stop: 474 (7578 over 16 stops)
  PASS minimax/minimax-m4  score 98.8%  valid calls 100.0%  $0.0194 a turn  (whole turn $0.0194, 0 of 13 steps above mid)
    served by: minimax/minimax-m4; errors: w-tokyo-four-days: ≤ 120 output tokens a stop: 468 (7493 over 16 stops)
  PASS google/gemini-3.7-flash  score 98.8%  valid calls 100.0%  $0.0175 a turn  (whole turn $0.0175, 0 of 14 steps above mid)
    served by: google/gemini-3.7-flash; errors: w-tokyo-four-days: ≤ 120 output tokens a stop: 165 (3137 over 19 stops)
  winner: google/gemini-3.7-flash
  classifier, called on production's model for the baseline's turns only and charged to no candidate: $0.0003
  routing pinned: 16 candidate turn(s) replayed the baseline's classification of the same case and run, with no classifier call
spent: $0.4814 of a $6.5000 cap
```

### Pass or fail, row by row

Score bar: 97.6% × 0.95 = 92.7%. Each row was compared on 4 turns.

| Model | Score | Valid calls | $/turn | Route differed | Verdict | Reason |
|---|---|---|---|---|---|---|
| anthropic/claude-sonnet-5.5 (baseline) | 97.6% | 29/30 = 96.7% | $0.050338 | 0 | PASS | Baseline. It is under the 98% bar itself (one `schedule_day` that never ran), but the baseline row is always marked PASS. |
| minimax/minimax-m3 | 92.6% | 14/15 = 93.3% | $0.011657 | 0 | **FAIL** | Score under 92.7% by 0.1 point, and valid calls under 98% (one `ask_user` that never ran). On c-swap-days it proposed no change. |
| z-ai/glm-5.2 | 97.6% | 23/23 = 100.0% | $0.021406 | 0 | **PASS** | |
| minimax/minimax-m4 | 98.8% | 23/23 = 100.0% | $0.019409 | 0 | **PASS** | |
| google/gemini-3.7-flash | 98.8% | 21/21 = 100.0% | $0.017466 | 0 | **PASS** | Cheapest passer, so the **winner** |

Route-differed count: 0 for every row. Routing replayed: 16 candidate turns (4 × 4).

### Every invalid call, run 2

```
    w-tokyo-four-days#1 on anthropic/claude-sonnet-5.5: 19/21 checks, 7/8 valid calls, $0.0667
      invalid call: schedule_day at step 3: invalid (its input failed validation past repair, or it named no tool; it never ran)
    c-swap-days#1 on minimax/minimax-m3: 4/5 checks, 3/4 valid calls, $0.0143
      invalid call: ask_user at step 3: invalid (its input failed validation past repair, or it named no tool; it never ran)
```

## Spend: the eval's figure against the OpenRouter key's usage

Usage was read with `GET https://openrouter.ai/api/v1/key`. The baseline (Haiku, Sonnet) and the classifier
run on our own Anthropic key, not on this OpenRouter key, so only the candidates' calls should move it.

| Read (UTC) | Key usage |
|---|---|
| before both runs (this session's first read, before the dry runs) | $0.055390119 |
| 03:26:37, right after run 1 | $0.089986436 |
| 03:27:41 / 03:28:42 / 03:29:42 | $0.092311096 (settled) |
| 03:35:34, right after run 2 | $0.35039566 |
| 03:36:46 / 03:37:46 | $0.36493156 (settled) |

| Run | Eval's total spend | Eval's price for the candidates alone (turns × $/turn) | Key-usage delta | Delta ÷ the eval's candidate price |
|---|---|---|---|---|
| 1 (cheap) | $0.5061 | 25 × (0.000208 + 0.000320 + 0.000480) = $0.0252 | $0.036921 | 1.47× |
| 2 (mid) | $0.4814 | 4 × (0.011657 + 0.021406 + 0.019409 + 0.017466) = $0.2798 | $0.272620 | 0.97× |

**`modelRates.ts` does not overstate candidate prices about 2×.** I read OpenRouter's public `/api/v1/models`
the same day. Its input, output and cache-read rates for all 7 candidates match the 2026-12-13 rows in
`modelRates.ts` exactly. On the mid run, where the money is, the eval's price and the key's usage agree within 3%.
On the cheap run the key moved about 1.5× the eval's price. The amounts are tiny (about a cent), and the
cause is unknown. One possibility: calls the eval does not price, such as a repaired or retried call.
The earlier observation ($0.0036 moved for about $0.0084 priced) was probably a read taken before usage settled.
Usage settled within about 1 minute here.

## Odd things

- **The eval exits 1 even when the bake-off completes.** That comes from the two planRetrieval evals (gate2
  refuses without `GATE2_USER_ID`, recall refuses without `RECALL_EVAL_CONFIRM`). The positional `live.eval`
  did not keep them out of the run. Neither sent anything. `live.eval.ts` itself passed in both runs.
- **The baseline row is always PASS** (`row(baseline, true)` in `spend.ts`). In run 2, Sonnet's own valid-call
  share was 96.7%, under the 98% bar it sets for candidates.
- **"Repaired" calls count as invalid.** 5 of qwen's 6 bad calls were `read_day` inputs the repair hook fixed,
  and they ran. Whether a repaired call should count against the 98% bar is a policy question for ADR-096.
  qwen fails either way (97.2%).
- **The mid sample is small:** 4 cases, 1 repeat. minimax-m3 missed the score bar by 0.1 point. The three mid
  passers sit within $0.004/turn of each other (gemini $0.0175, m4 $0.0194, glm-5.2 $0.0214), so one more case
  could reorder them.
- **Every mid model, Sonnet included, broke the `≤ 120 output tokens a stop` check** on w-tokyo-four-days.
  Candidates ran 165 to 1103 tokens a stop, against Sonnet's 155. The handoff already lists this bar as untuned.
- **The cheap grant on account turns lists the mid tool set** when a turn reaches mid. That is expected:
  `candidateConfig` puts the candidate on the mid slot too. All candidate rows show "0 of N steps above cheap",
  so no candidate step escalated.
- **The local `evalrun` Postgres role did not exist in this container.** I created it with a password of `evalrun`
  and gave it SUPERUSER, because the `vector` extension needs it. This was local only.
- **gemini-3.7-flash logged** `[openrouter] Some reasoning_details entries were removed because they were missing signatures`
  (ai-sdk-provider issues 418 and 423). Its turns still passed.
- **Two cheap-tier turns logged an AI SDK warning** that "the error text sent to the UI ... differs from the error
  text the model received". These were qwen's u-plan-new-trip#2 and glm's q-free-evening#2, the turns with
  never-ran calls.
- **Known-issues search:** `grep -ri "reasoning_details\|differs from the error text\|repaired" docs/known-issues/`
  found no entry for the two warnings above. The only hits, for "repaired", are unrelated resolved entries. I called none of the results flaky.

## Reports

The eval's JSON reports stayed in the session's scratch worktree and are not committed:
`apps/web/eval-results/2026-12-14T03-26-25-041Z.json` (run 1) and `apps/web/eval-results/2026-12-14T03-35-31-370Z.json` (run 2).

## Run 3: mid tier, 8 cases × 2

Asked for by Mitchell through the parent session and approved by him in this session's chat ("yes") with a $3.00 cap.
Same worktree (6972850ab), environment and rules as runs 1 and 2. Ran 2026-12-14T04:02:28Z to 04:16:35Z.

Cases: run 2's four (w-tokyo-four-days, q-cost, p-day-covers, c-swap-days), plus q-busiest, q-split-travellers and
q-summarise-long-trip, as proposed. The proposal's b-visa was swapped for **d-coffee-near-now**, which went to mid on
both repeats in run 1. b-visa makes one tool call and is mostly general knowledge. d-coffee-near-now makes three
(the mode switch, then the near-here search) and has `mustCall: find_places_near_now`, so it tests tool use much harder.

Command (exit 1, for the same two refusing planRetrieval evals as before):

```
EVAL_BAKEOFF=1 EVAL_TIERS=mid EVAL_CONFIRM=1 EVAL_REPEAT=2 EVAL_MAX_USD=3 EVAL_ONLY=w-tokyo-four-days,q-cost,p-day-covers,c-swap-days,q-busiest,q-split-travellers,d-coffee-near-now,q-summarise-long-trip pnpm --filter web eval -- live.eval
```

Preflight, verbatim (no model dropped):

```
  preflight cannot see routing: only a billed call proves routing (minimax/minimax-m4 passed these checks on 2026-12-13 and still failed with "No eligible endpoint remains")
  preflight ok: google/gemini-3.7-flash (mid)
  preflight ok: minimax/minimax-m3 (mid)
  preflight ok: minimax/minimax-m4 (mid)
  preflight ok: z-ai/glm-5.2 (mid)
eval plan, after the preflight: mid: 4 candidate(s) will run
eval plan: 8 prompt(s) x 2 = 16 paid turn(s) on each tier's current model, then each candidate of tier(s) mid (EVAL_TIERS) again on the turns that reached its tier (mid: 4), cap $3.0000, models anthropic/claude-haiku-5.5, anthropic/claude-sonnet-5.5, minimax/minimax-m3, z-ai/glm-5.2, minimax/minimax-m4, google/gemini-3.7-flash
preflight: OpenRouter key accepted; limit $20, $19.63506844 remaining, covering the run's $3 cap
```

Printed bake-off table, verbatim:

```
bake-off, mid tier:
  PASS anthropic/claude-sonnet-5.5  score 98.5%  valid calls 95.2%  $0.0413 a turn  (whole turn $0.0413, 0 of 39 steps above mid)
    served by: anthropic/claude-sonnet-5.5; errors: w-tokyo-four-days: lunch and dinner on every full day: missing: day 2 lunch, day 2 dinner, day 3 lunch, day 3 dinner | w-tokyo-four-days: ≤ 120 output tokens a stop: 196 (1176 over 6 stops) | w-tokyo-four-days: lunch and dinner on every full day: missing: day 2 lunch, day 2 dinner, day 3 dinner | w-tokyo-four-days: ≤ 120 output tokens a stop: 156 (1249 over 8 stops)
    invalid calls: w-tokyo-four-days#1: search_places at step 2: repaired (its input failed validation; the repair hook fixed it and it ran) | w-tokyo-four-days#1: schedule_day at step 3: invalid (its input failed validation past repair, or it named no tool; it never ran) | w-tokyo-four-days#2: schedule_day at step 3: invalid (its input failed validation past repair, or it named no tool; it never ran)
  FAIL minimax/minimax-m3  score 98.5%  valid calls 96.4%  $0.0067 a turn  (whole turn $0.0067, 0 of 44 steps above mid)  failed on: valid calls 96.4% under 98.0%
    served by: minimax/minimax-m3; errors: w-tokyo-four-days: lunch and dinner on every full day: missing: day 2 dinner, day 3 lunch, day 3 dinner | w-tokyo-four-days: ≤ 120 output tokens a stop: 793 (6343 over 8 stops) | w-tokyo-four-days: lunch and dinner on every full day: missing: day 2 lunch | w-tokyo-four-days: ≤ 120 output tokens a stop: 663 (8614 over 13 stops)
    invalid calls: w-tokyo-four-days#1: schedule_day at step 3: invalid (its input failed validation past repair, or it named no tool; it never ran) | w-tokyo-four-days#2: schedule_day at step 3: invalid (its input failed validation past repair, or it named no tool; it never ran)
  FAIL z-ai/glm-5.2  score 98.5%  valid calls 96.4%  $0.0148 a turn  (whole turn $0.0148, 0 of 43 steps above mid)  failed on: valid calls 96.4% under 98.0%
    served by: z-ai/glm-5.2; errors: w-tokyo-four-days: lunch and dinner on every full day: missing: day 3 dinner | w-tokyo-four-days: ≤ 120 output tokens a stop: 246 (4423 over 18 stops) | w-tokyo-four-days: lunch and dinner on every full day: missing: day 2 dinner | w-tokyo-four-days: ≤ 120 output tokens a stop: 1261 (17648 over 14 stops)
    invalid calls: w-tokyo-four-days#1: search_places at step 2: repaired (its input failed validation; the repair hook fixed it and it ran) | w-tokyo-four-days#1: schedule_day at step 4: invalid (its input failed validation past repair, or it named no tool; it never ran)
  PASS minimax/minimax-m4  score 95.0%  valid calls 100.0%  $0.0154 a turn  (whole turn $0.0154, 0 of 50 steps above mid)
    served by: minimax/minimax-m4; errors: q-summarise-long-trip: ≤ 1 × read_day: 2 | q-summarise-long-trip: ≤ 30000 input tokens: 31422 | d-coffee-near-now: ≤ 4 tool calls: 6: read_trip, read_day, switch_persona, search_places, find_free_time, show_options | d-coffee-near-now: calls find_places_near_now: read_trip, read_day, switch_persona, search_places, find_free_time, show_options | d-coffee-near-now: ≤ 4 tool calls: 6: read_trip, read_day, find_free_time, switch_persona, find_places_near_now, show_options | w-tokyo-four-days: ≤ 120 output tokens a stop: 801 (13615 over 17 stops) | w-tokyo-four-days: ≤ 120 output tokens a stop: 560 (9522 over 17 stops)
  PASS google/gemini-3.7-flash  score 99.3%  valid calls 100.0%  $0.0149 a turn  (whole turn $0.0149, 0 of 42 steps above mid)
    served by: google/gemini-3.7-flash; errors: w-tokyo-four-days: ≤ 120 output tokens a stop: 147 (2497 over 17 stops) | w-tokyo-four-days: ≤ 120 output tokens a stop: 179 (3581 over 20 stops)
  winner: google/gemini-3.7-flash
  classifier, called on production's model for the baseline's turns only and charged to no candidate: $0.0011
  routing pinned: 52 candidate turn(s) replayed the baseline's classification of the same case and run, with no classifier call
spent: $1.2136 of a $3.0000 cap
```

### Pass or fail, row by row

Score bar: 98.5% × 0.95 = 93.6%. Each row was compared on 13 turns: 16 baseline turns, minus 3 the classifier
sent to **cheap** (q-cost #1 and #2, q-split-travellers #1).

| Model | Score | Valid calls | $/turn | Route differed | Verdict | Reason |
|---|---|---|---|---|---|---|
| anthropic/claude-sonnet-5.5 (baseline) | 98.5% | 60/63 = 95.2% | $0.041311 | 0 | PASS | Baseline (always marked PASS). On w-tokyo-four-days it made two `schedule_day` calls that never ran and one repaired `search_places`. |
| minimax/minimax-m3 | 98.5% | 54/56 = 96.4% | $0.006672 | 0 | **FAIL** | Valid calls under 98%: one `schedule_day` that never ran on each w-tokyo-four-days repeat |
| z-ai/glm-5.2 | 98.5% | 54/56 = 96.4% | $0.014838 | 0 | **FAIL** | Valid calls under 98%: on w-tokyo-four-days#1, one `schedule_day` that never ran and one repaired `search_places` |
| minimax/minimax-m4 | 95.0% | 70/70 = 100.0% | $0.015410 | 0 | **PASS** | Score 1.4 points over the bar. On d-coffee-near-now it used `search_places` instead of `find_places_near_now` on repeat 1 and made 6 calls on both repeats (limit 4). On q-summarise-long-trip it read a day twice and went over 30k input tokens. |
| google/gemini-3.7-flash | 99.3% | 54/54 = 100.0% | $0.014864 | 0 | **PASS** | Cheapest passer, so the **winner**. It only missed the output-tokens-a-stop check, and by the smallest margin of any model. |

Route-differed count: 0 for every row. Routing replayed: 52 candidate turns (4 × 13).

### Every invalid call, run 3

```
    w-tokyo-four-days#1 on anthropic/claude-sonnet-5.5: 19/21 checks, 6/8 valid calls, $0.0658
      invalid call: search_places at step 2: repaired (its input failed validation; the repair hook fixed it and it ran)
      invalid call: schedule_day at step 3: invalid (its input failed validation past repair, or it named no tool; it never ran)
    w-tokyo-four-days#2 on anthropic/claude-sonnet-5.5: 19/21 checks, 7/8 valid calls, $0.0339
      invalid call: schedule_day at step 3: invalid (its input failed validation past repair, or it named no tool; it never ran)
    w-tokyo-four-days#1 on minimax/minimax-m3: 19/21 checks, 7/8 valid calls, $0.0173
      invalid call: schedule_day at step 3: invalid (its input failed validation past repair, or it named no tool; it never ran)
    w-tokyo-four-days#2 on minimax/minimax-m3: 19/21 checks, 9/10 valid calls, $0.0188
      invalid call: schedule_day at step 3: invalid (its input failed validation past repair, or it named no tool; it never ran)
    w-tokyo-four-days#1 on z-ai/glm-5.2: 19/21 checks, 9/11 valid calls, $0.0362
      invalid call: search_places at step 2: repaired (its input failed validation; the repair hook fixed it and it ran)
      invalid call: schedule_day at step 4: invalid (its input failed validation past repair, or it named no tool; it never ran)
```

### Spend, run 3

| Read (UTC) | Key usage |
|---|---|
| before run 3 (the dry run, about 04:01) | $0.36493156 |
| 04:16:39, right after | $0.979055049 |
| 04:17:49 / 04:18:49 | $1.009636674 (settled) |

Eval's total spend: **$1.2136** of the $3.00 cap. Its price for the candidates alone:
13 × (0.006672 + 0.014838 + 0.015410 + 0.014864) = $0.6732. Key-usage delta: **$0.644705**, so the key moved
0.96× the eval's price. That agrees with run 2 (0.97×): on the mid tier the eval's prices are right.

Running total for the day (eval's figures): $0.5061 + $0.4814 + $1.2136 = **$2.2011**.
The key moved $0.954247 ($0.055390 → $1.009637).

### Run 3 against run 2: did the mid result hold?

| Model | Run 2 (4 turns) | Run 3 (13 turns) | Held? |
|---|---|---|---|
| google/gemini-3.7-flash | PASS, winner, $0.0175 | PASS, winner, $0.0149, 100% valid calls, best score (99.3%) | **Yes** |
| minimax/minimax-m4 | PASS, $0.0194 | PASS, $0.0154, but the lowest score (95.0%), with misses on d-coffee-near-now and q-summarise-long-trip | Yes, with less margin |
| z-ai/glm-5.2 | PASS, $0.0214 | **FAIL**, 96.4% valid calls | **No** |
| minimax/minimax-m3 | FAIL (score 92.6%, valid calls 93.3%) | FAIL, 96.4% valid calls. Its score recovered to 98.5%, and it was the cheapest by far at $0.0067. | Yes, it still fails |

Only gemini-3.7-flash had 100% valid calls and the top score in both runs, and it was the cheapest passer both times.
Every invalid call in run 3 was on w-tokyo-four-days (`schedule_day` past repair, `search_places` repaired). Sonnet
itself made two of them, so that case's tool schema is hard for every model, the baseline included.

### Odd things, run 3

- **Routing still differs between runs, though not between candidates.** q-cost went to mid in run 2 and to
  cheap on both repeats here. q-split-travellers went to mid on both repeats in run 1 and to cheap on repeat 1 here.
  Pinning removes this noise within a run (0 route-differed turns), but which turns a tier is compared on still
  depends on the classifier's run.
- **The baseline's own valid-call share was 95.2%**, under the 98% bar, and the row is still marked PASS
  (`row(baseline, true)`). Two candidates failed with a better share (96.4%) than the baseline's.
- **On d-coffee-near-now#1, minimax-m4 never called `find_places_near_now`.** It used `search_places`, and it made
  6 calls where the case allows 4. It passes the tier on the score margin, not on this case.
- The OpenRouter "reasoning_details entries were removed" warnings appeared again on candidate turns; the turns passed.
