---
name: ai-usage
description: Inspect the travel-collab assistant's live AI cost and quality — from the `ai_usage` ledger tables (per turn, per step, per tool call) and from `ai.ask` / `ai.proposal.apply` records in the app's container logs on Coolify — cost per turn, tool failure rates, tool efficiency, cached tokens, escalation, classifier health, failure rate. Reporting only; it does not change code. Use when asked "what is the assistant costing", "is usage getting better or worse", or before/after a change to tools, the system instruction, or the intent classifier.
---

# AI usage

There are two sources, and they answer different questions:

- **The ledger tables** (`ai_usage`, `ai_usage_steps`, `ai_usage_tool_calls`).
  These are durable, queryable over any window, and hold no user text. Use them
  for any **rate, percentile or trend**: which tools fail, how many tokens a turn
  spends, how much of it is cached, and how often turns escalate or reach a
  proposal. See *From the database* below. The per-step and per-tool tables
  exist from migration `0035` (M31 Phase 1); older turns have only their
  `ai_usage` row.
- **The `ai.ask` log line.** It has a short retention, but it carries what the
  tables deliberately do not: the question text, the tool arguments, and
  `uncalledTools`. Use it to see **why** one turn went the way it did.

This skill never changes code, a tool, or the classifier. It tells you whether
one is worth changing.

Read `apps/web/src/server/assistant/askAnalytics.ts` (the recorder and the
record), `apps/web/src/server/assistant/ledger.ts` (the ledger's types) and
`apps/web/src/server/ai/askIntent.ts` (the classifier) before trusting any
field name below. They are the source of truth, and this file can drift from
them.

## From the database

`.claude/skills/ai-usage/ledger.sql` holds twelve named, read-only queries:

1. tool failure rate per tool (`failed` and `repaired` together; `refused-by-grant`
   on its own);
2. p50 and p75 duration per tool;
3. calls per turn per tool;
4. tokens per turn at p50 and p75, with the cached-read share, per endpoint;
5. proposal-reached rate;
6. escalation rate, and the tokens spent after escalating;
7. turn latency by endpoint and outcome;
8. model time per step, p50 and p95 per model (M32: step `duration_ms` less its tool calls).
9. which AI Gateway provider served the steps, per model, with recent generation ids (0038).
10. the classifier's verdicts per day: off-topic refusals (`task_class = 'off_topic'`) and its certainty (0047).
11. cost per turn per surface (`endpoint`: `ask`, `ask.apply`, `ask.account` from M45): tokens per turn by model, steps and classifier apart, to price with `modelRates.ts`.
12. plan turns per day with their example count (`plan_examples`, 0066, M48): retrieval on beside off, tokens at p50.

Queries 4 and 7 are split by `endpoint` too; the per-tool and per-step
queries mix surfaces, so filter `u.endpoint` to read one.

Each starts with a `window_` CTE; change `since` there. Simulated turns are
excluded.

- **Production:** the box's Postgres is not reachable from a laptop, and the one tunnel key
  is Actions' (`docs/ops/coolify-vps.md`, *Postgres*, *Tunnel*). Run the queries on the box:
  Coolify → the Postgres resource → *Terminal*, then `psql -U caesura -d caesura`, pasting
  one query at a time. These are reads; never run a write through this skill. The `ai.ask`
  log records in the app's container logs need no database at all.
- **Locally:** `psql "$DATABASE_URL" -f .claude/skills/ai-usage/ledger.sql`.

**There are no dollars in SQL.** Price is the token counts joined to the dated
rate record in `apps/web/src/server/entitlements/modelRates.ts`, in TypeScript:
`costPerAccount` and `microUsdForSteps` in `entitlements/usage.ts`. A turn with
step rows is priced per step, at the model each step ran on, with cached reads at
the cached rate (KI-2026-09-17-c, resolved). To price a window by hand, take
query 4's token counts and multiply by `modelRates.ts`' entry in force on those
dates, keeping cached reads separate.

## What a turn was billed

**Since M59 Part 4 the assistant calls Anthropic and OpenAI directly, with no AI Gateway.**
The Gateway lookups below apply to turns before the cutover; after it, the billed cost is on
the provider's own dashboard, and `gateway_generation_id` is empty on new rows.

`modelRates.ts` prices every step of a model at ONE list rate, but AI Gateway sells a
model through many providers at different prices (`zai/glm-5.3-flash`: $0.075–0.45
input per MTok across about 20 of them, `GET /v1/models/zai/glm-5.3-flash/endpoints`),
and picks one per request unless `providerOptions.gateway.order`/`only` pins it. So the
SQL price is an estimate. Each step row (from migration `0038`) carries `provider`, the
Gateway's `routing.finalProvider`, and `gateway_generation_id`: query 9 says which
providers served a window, and the id is how the **real** billed cost is read. It is
never stored (no dollars on the ledger, `usage.noMoney.test.ts`).

- **One generation:** `GET https://ai-gateway.vercel.sh/v1/generation?id=gen_…` with
  `Authorization: Bearer <a key on this team>`. `total_cost` is what was debited (USD,
  surcharges included), `market_cost` the list price, and `provider_name` who served it.
  A just-finished generation can answer `Usage event not found` for a few seconds.
- **A window:** `GET /v1/report?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD&group_by=provider`
  (or `model`) gives billed totals the Gateway already summed (`total_cost`, `market_cost`).
  Not on Hobby or a Pro trial (`403`).
- **Lookups are free** (no model is called), but never print the key, and say which window
  or ids were read. Compare the billed total against query 4's tokens × `modelRates.ts`: a
  gap is the provider mix, and pinning a cheaper provider is a code change to argue from it.

**To test a change before it ships, run the eval, not this skill**:
`EVAL_CONFIRM=1 pnpm --filter web eval` (M33, `docs/milestones/M33-evals.md`) sends the live set
through the real `/ask` handler on production's models and fails on any broken expectation. It is
paid: without `EVAL_CONFIRM=1` it only prints the plan, and `EVAL_MAX_USD` caps it (default $0.10).
Say the turn count and cap before running it. This skill reads what
already happened in production; the eval says what will.

**A baseline for comparing two stacks** (M31's parity gate) is the live set,
`apps/web/src/server/ai/eval/live-set.json`. Run it with
`pnpm --filter web live-set` (`apps/web/scripts/assistant-live-set.mjs`), which prints the window and the account to put
into these queries.

## The records

`console.info("ai.ask", JSON.stringify(record))` — one per `/ask` turn:

```
event, tripId, userId, scope {kind, dayIndex?}, question (<=1000 chars),
turn: "opening" | "follow-up", simulated, model, steps,
toolCalls: [{name, input}], toolCallCount,
offeredTools[], uncalledTools[],
classification: {intent, source, context, model, verdict, failedOpen, latencyMs, usage} | null,
answered, outcome: "completed" | "error" | "abort",
cause: {name, message, statusCode} | null,   // null unless outcome is "error"
finishReason,
usage {inputTokens, outputTokens, totalTokens},
usageByStep: [{inputTokens, outputTokens, totalTokens}],
droppedCalls: [{type, code, refs, message}],  // no-op drops already filtered out
droppedInserts: [{name, reason}],  // a page turn's inserts that did not land (KI-2026-09-26-r)
pivots: [{from, to, reason, step}],  // switch_intent on a page; an escalation on the board (ADR-058)
latencyMs
```

`console.error("ai.ask.failed", …)` is a smaller, duplicate line for the same
failed turn (`tripId`, `userId`, `model`, `steps`, `cause`) — written at error
level only so the standard "search error/warning/fatal" habit finds it; the
full diagnosis lives on the `ai.ask` line, not this one.

`console.info("ai.proposal.apply", record)` — one per approval, the other half
of propose → review → approve:

```
event, tripId, userId, proposalId | null, commandCount,
outcome: "applied" | "refused", code: string | null, latencyMs
```

`console.info("ai.capability_gap", record)` — one per turn that ended in a
`hand_off` (M56, ADR-084 §2): a task the assistant understood and could not do
from where it was asked. It is the backlog of tools not yet built, so read it
grouped by `surface` and `to`, then by `task`:

```
turnId, surface ("trip" | "day" | "page" | "account" | a playbook page),
task (the model's words, through sanitizeForLog, <=200 chars),
to: "new_trip" | "plan_page" | "upgrade" | "nowhere"
```

`to: "nowhere"` is what nobody in the app can do (booking, payments); a run of
one `task` there is a product question, not a defect. Join to `ai.ask` by
`turnId`. Fetch it the same way as below, with `query: "ai.capability_gap"`.

**Since ADR-058 a page turn is classified too** (`compose` or `question`), so
`classification` is set on page turns, and an `outcome: "abort"` with a non-null
`cause` (`TimeoutError`, "…deadline…") is the SERVER ending a turn at its
240s deadline, not a user leaving (KI-2026-09-26-s).

`classification` is null for a viewer's turn (no write half to withhold) and
for a turn where `handleAskRequest` didn't call the classifier at all.
`classification.source` is `"affirmation"` when a bare "yes go ahead" matched
the agreement-word rule without a model call, `"continuation"` when the
card's *Continue with days…* was read as a plan turn by rule (M68), `"model"`
otherwise.
`classification.model` names which model produced the verdict — null for
`"affirmation"` — and matters because `AI_CLASSIFIER_MODEL` can point the
classifier at a different, cheaper model than `AskAnalyticsRecord.model`
answers with. `classification.verdict` is the raw structured-output JSON
string the model returned (e.g. `{"result":"question"}`), not a bare word —
the classifier moved off free-text parsing in PR #88 (KI-88) — so grepping
for a bare `question` or `write` will not match it.

## Fetching

**Coolify's logs for the `caesura-web` application** (the dashboard's Logs tab, or
`GET /api/v1/applications/<uuid>/logs` with a Coolify API token). A preview is its own
application copy, so pick the preview's logs for a preview window. Each line is
`"ai.ask " + JSON.stringify(record)`: filter for lines starting `ai.ask`, split on the
first space and `JSON.parse` the rest. **Cap the window.** A record carries a full tool-call
trace, per-step usage, and up to 1000 chars of question text; a wide window with no cap
will fill context with one afternoon's turns. Start around 20-50 records and widen only
if the question needs more. Coolify keeps only the container's recent output, so a window
older than the last redeploy may be gone: the `ai_usage` ledger is the durable record.

## Cost per turn

Look at `usageByStep[0]`, not `usage.totalTokens` — it is the fixed cost paid
before the model has read anything: system instruction plus every offered
tool's schema. That's the number that grows every time a tool is added and
the one worth watching for regression. `usage.totalTokens` mixes that fixed
floor with tool-result growth (each step re-sends the whole envelope plus
what earlier tool calls returned), so a rising total doesn't tell you which
half moved.

**The live baseline is committed, not remembered:**
`apps/web/src/server/ai/contextBudget.test.ts` measures every turn shape's
instruction plus tool schemas exactly as the SDK sends them, against
`contextBudget.baseline.json`, and fails on any change in either direction.
Read the per-tool and per-shape figures there first; the dated measurements
below are history. When production's `usageByStep[0]` disagrees with the
baseline's `approxTokens`, re-measure `CHARS_PER_TOKEN` in that file rather
than trusting either number.

**Baselines, measured 2026-08-29 against the real `/ask` endpoint**
(`askIntent.ts`'s own header comment) — a snapshot, not a contract; re-measure
rather than trusting these blind:

- system instruction: ~570 tokens
- a full (read + write, all 15 tools offered) step-1: ~4,900 input tokens
- of that, tool schemas: ~4,200 tokens (~85%)
- the write half alone (12 of the 15 tools): ~3,400 tokens

**Measured again 2026-08-30 on the preview deployment**, once the classifier
(above) was actually working — kept alongside the 2026-08-29 numbers rather
than replacing them, because the point is seeing the movement, not a single
snapshot. Two comparable opening turns, both 2 steps, both a single
`read_trip` call:

- before the classifier worked (`failedOpen: true`, full tool set handed
  over): 15 tools offered, `usageByStep[0]` = 4,911, total input 10,521
- after (classifier narrowed to read-only): 3 tools offered, `usageByStep[0]`
  = **1,332**, total input **3,363**
- so: step-1 floor −73%, total input −68%
- the classifier call itself: 198 input / 49 output / 247 total tokens,
  1,561 ms

If a classified question turn's `usageByStep[0]` is still near the full-set
number, **check `classification.failedOpen` first** — a throw, timeout, or
unrecognized verdict falls back to the full tool set by design, and that is
the failure actually observed live (KI-88). Only after ruling that out does
it become `classification` being null (classifier didn't run) or
`classification.intent` coming back `"write"` on a question.

## Tool efficiency

`uncalledTools` is measured, not inferred (`askAnalytics.ts`'s own header
comment): the offered set is what was handed to the agent, the called set is
what `onStepEnd` observed, and the difference is arithmetic. A tool absent
from every `toolCalls[]` across a real window is the evidence ADR-022 §1 asks
for — "a new tool is earned by a new computation or a new capability
boundary" — for reconsidering whether it earns its keep.

**The counter-argument the data can't rule out on its own:** a tool may be
uncalled because nobody's questions needed it yet, not because it's badly
designed. Judge across a window of turns and varied question shapes, not one
record — one unlucky sample of "how's the trip looking?" turns will make
every write tool look dead.

## Classifier health

For each turn with `classification` non-null, tally:

- how often `classification.intent` is `"question"` (the narrowing that
  saves ~3,400 tokens) vs `"write"`
- how often `classification.failedOpen` is true (a throw, timeout, or
  unrecognized verdict — falls back to the full tool set by design, but a
  rising rate means the classifier call itself is unhealthy)
- whether `classification.source` is `"affirmation"` or `"continuation"`
  (both free — no model call) or `"model"`

Because the record carries both `question` and `classification.context`
(the classifier's exact input), you can also spot-check: does any turn
classified `"question"` read, on the actual `question` text, like it should
have been `"write"`? That's a real misclassification, not a design question —
rule 1 in `askIntent.ts` is "bias to write on any uncertainty" specifically
because a wrongly-denied write breaks the turn outright, so a genuine
question-that-should-write miss is worth flagging immediately rather than
waiting for a trend.

## Failure rate

Count from `outcome`, never from `finishReason`. `finishReason` carries the
model's own vocabulary ("stop", "tool-calls", "length") on a completed turn
and this codebase's own word on an abandoned one — conflating the two means
guessing which values are whose. `outcome: "abort"` is a user navigating
away mid-turn, not a defect; only `outcome: "error"` is a failure, and its
`cause: {name, message, statusCode}` tells a 429 (rate limit) from a 5xx
(provider outage) without parsing prose.

## Dropped calls

`droppedCalls` non-empty means the model emitted a write the resolver
couldn't match to a real ref — a `RemoveActivity` naming an activity that
doesn't exist, for instance. (A command the domain correctly no-ops is
filtered out before this array; what's left is a real drop.) Empty across a
window is healthy; a `type`/`code` that repeats is a naming or prompting
problem worth a closer look, not this skill's job to fix.

## The one mistake that will wreck every average

**Exclude `simulated: true` records from any cost figure.** A simulated turn
costs zero tokens by construction (`simulatedModel`, no provider contacted),
and flag-off is the default in every environment — preview included.
Averaging cost across a mixed batch silently drags every number toward zero
and makes a real regression invisible. Filter on `simulated === false` before
computing anything about tokens or latency; `simulated: true` records are
still useful for tool-call-shape questions, just not for cost.

## Known noise, not a product defect

**KI-83 (resolved 2026-09-04)** — repeated local `test:e2e:ci-like` runs
against the same seeded user used to exhaust the per-user AI quota
(`aiQuotas()` in `quota.ts`) and produce a run of `outcome: "error"`,
`cause.statusCode: 429` records. The e2e lane now gets a private database per
run, so `rate_limit_counters` starts empty and the counters no longer carry
across runs. The reading advice outlives the cause: a 429 cluster that lines
up with a local test loop rather than with real traffic is still the quota
working as designed against one shared test account, not a live failure rate.

## Always sample a window

One record proves nothing about a trend — it's one question shape, one
model, one moment. Every section above assumes a batch of turns from a
comparable time range (before/after a change, or a rolling recent window),
not a single line pulled to answer "is it broken right now".
