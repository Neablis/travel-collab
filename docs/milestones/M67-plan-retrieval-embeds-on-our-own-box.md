# M67 — Plan retrieval embeds on our own box

**Status (2026-12-12): closed. Shipped in PR 840 and PR 841 (merge commit 1ecb058); gate 10 of 10. Started 2026-12-11 beside M65, which stays current.** ADR-094. The plan was deleted at
the gate close; its content is in this file, ADR-094 and `docs/ops/coolify-vps.md`, *TEI*.

Mitchell, 2026-12-11, after hearing that new Playbooks have not been embedded since M59: *"I
believe we still aren't vectoring in the new playbooks since the migration and needs to be
fixed"*, then: *"Yes, let's migrate off open AI and do our own embedding model if we have the
headroom on the box to pull it off"*.

## Why this exists

Plan retrieval (M48, ADR-075) embeds every Playbook and trip day into `day_embeddings` and gives
the assistant the closest days as examples. It has been off in production since M59 part 4
(2026-11-09):

- The embeddings went through Vercel's AI Gateway, which went with the Vercel account. Anthropic
  has no embedding model, and there is no `OPENAI_API_KEY` in Coolify, so production runs with
  `RAG_PLAN_RETRIEVAL=0`.
- `embed-days` still runs, and embeds nothing. Its last logged run answered `"embedded":0,
  "pending":17`, and every Playbook written since is in the queue (KI-2026-11-09-a).
- **There is room on the box.** The Netcup VPS 1000 G12 has 4 vCPU and 8 GB. M64 measured 2123 MB
  used after cutover; Umami came later. A small embedding server takes about 300–500 MB.
- **The corpus is small.** The 25-query recall eval passes at 0.84 on OpenAI, against a bar of
  0.7 (`docs/evals/gate1-recall-runbook.md`). Small open models score close to OpenAI's small
  model on retrieval benchmarks.

## Decisions

All answered by Mitchell on 2026-12-11.

| # | Decision | Answer |
|---|---|---|
| D1 | Where does the model run? | **A separate container on the box**, not inside the web app. It is a Coolify service the app calls over HTTP. Memory is isolated, and the model can change without changing the app image. |
| D2 | Which server? | **Hugging Face text-embeddings-inference (TEI), CPU image.** It is built for embeddings and serves both candidate models. |
| D3 | Which model? | **The recall eval picks** between `BAAI/bge-small-en-v1.5` and `intfloat/multilingual-e5-small`. Both have 384 dimensions and about 33M parameters. The higher macro recall@5 ships. |
| D4 | What is the quality bar? | **0.7 macro recall@5**, the bar the OpenAI stack had to clear. The result is reported next to OpenAI's 0.84. |
| D5 | How soon is a new or edited day embedded? | **Every 15 minutes.** The Coolify `embed-days` task moves from `0 4 * * *` to `*/15 * * * *`. Embedding no longer costs money. |
| D6 | Do previews get their own container? | **No, they share production's.** TEI is stateless (text in, vector out) and holds no data. Previews reach it over Coolify's internal network. |

Settled in the plan, and not asked, because each follows from the answers above:

- **OpenAI leaves the code.** `@ai-sdk/openai`, `OPENAI_API_KEY`, the OpenAI branch of
  `resolveEmbeddingModel` and the eval's `TRAVEL_COLLAB_EVAL_OPENAI_KEY` are removed. A
  self-hosted model has no key.
- **The column becomes `vector(384)`, and every row records its model.** Migration `0080`
  empties `day_embeddings` and re-queues every day. It changes the column and rebuilds the HNSW
  index. A new `embedding_model` column closes ADR-075's *"rows do not record which model made
  their vector"*. After this, the sweep re-embeds a row whose model differs from the configured
  one, so a later model change needs no manual reset.
- **Queries and passages are embedded differently.** Both candidates expect a prefix. e5 wants
  `query: ` and `passage: `, and bge wants an instruction on queries only. `embedText` takes a
  `kind`, and the prefix comes from a table keyed by model id.
- **Embedding stays fail-open.** A timeout, a 5xx, a refused connection or a vector of the wrong
  size returns `null`, and the turn plans without examples. That is today's behaviour, unchanged.

## Parts

Two code parts as one stack, then an ops track on the box. Details are in the plan.

1. **The app embeds through TEI** (`claude/m67-part1-tei-embeddings`). `embedText` calls TEI's
   `/embed` with the per-model prefix. Config moves to `EMBEDDING_URL` and `EMBEDDING_MODEL`, and
   OpenAI is removed. Migration `0080` brings `vector(384)` and `embedding_model`, and re-queues
   every day. Unit and integration tests are updated.
2. **The eval runs against TEI, and the docs say how it runs**
   (`claude/m67-part2-eval-and-ops`). A `recall-eval` workflow (manual dispatch, TEI as a service
   container, model as input) runs gate 1 in Actions. Local `docker-compose.yml` gets TEI. The
   eval network guard allows the TEI host. `docs/ops/coolify-vps.md`, the runbook, `.env.example`
   and ADR-075's amendment are updated.
3. **Ops (on the box; Mitchell, or an agent with Coolify access).** Add the TEI service with the
   eval's winner, and set `EMBEDDING_URL` on production and previews. Deploy the top part, run
   `embed-days` once by hand, set the schedule to `*/15`, then set `RAG_PLAN_RETRIEVAL=1`.

## Out of scope

- Embedding anything other than plan-retrieval days (notebooks, stops, widget search).
- A GPU, or any model larger than about 150M parameters.
- Inverting Planning's import of the embed queue (KI-2026-10-17-a). It stays as it is.

## Exit gate

- [x] **No OpenAI:** `@ai-sdk/openai` is not a dependency, and no code, script, workflow or
  `.env.example` names `OPENAI_API_KEY` or `TRAVEL_COLLAB_EVAL_OPENAI_KEY` (historical docs
  aside). This is checked by grep, with the command and its empty output recorded.
  *Evidence (2026-12-12, main at 1ecb058):* `git grep -n -E "@ai-sdk/openai|OPENAI_API_KEY|TRAVEL_COLLAB_EVAL_OPENAI_KEY" -- . ':!docs/**' ':!*.md'` prints one line, a comment in the immutable migration `apps/web/drizzle/0080_tei_embeddings_384.sql:7` stating the deploy precondition (historical); no dependency, code, script, workflow or `.env.example` hit.
- [x] **TEI call, fail-open:** `embedText` posts to `${EMBEDDING_URL}/embed` with the model's
  prefix for `query` and for `passage`. It returns `null` on a timeout, a 5xx, a refused connection
  and a wrong-sized vector (unit tests, each seen red).
  *Evidence:* `apps/web/src/server/ai/embeddings.test.ts:56` to `:141` (post to `/embed`, prefix per kind, null on 5xx, refused, timeout, wrong dimension, bad body); each seen red in PR 840's body (*Red-first*), e.g. dropping the length check fails with `expected [ 0.1, … ] to be null`. Green in CI on PR 841's head f57d000, run 48878226919.
- [x] **Migration:** after `0080`, `day_embeddings.embedding` is `vector(384)`, the HNSW index
  exists, every row has `embedding_model`, and every live day is queued. The sweep re-embeds a row
  whose `embedding_model` differs from the configured one (integration tests, seen red).
  *Evidence:* `apps/web/drizzle/0080_tei_embeddings_384.sql:12-29` (`vector(384)`, `embedding_model`, the HNSW index, every playbook and trip day re-queued); `sweep.int.test.ts:390` re-embeds a foreign-model row, seen red in PR 840 (`expected 1 to be 2` without the `embedding_model` condition). Applied in production by `deploy-production` on 1ecb058 (81 of 81), and the re-queue drained 833 days (*Queue drained*).
- [x] **Recall:** the `recall-eval` workflow ran gate 1 against TEI for both candidates. Both
  scores are recorded here, and the winner is ≥ 0.7 macro recall@5. The winner is the model
  configured in production.
  *Evidence:* `recall-eval` run 48869413165: `BAAI/bge-small-en-v1.5` 0.827, `intfloat/multilingual-e5-small` 0.820 (bar 0.7, OpenAI 0.84), so bge ships. Run 48911654999, dispatched on main: `recall eval [BAAI/bge-small-en-v1.5]: 25 queries, macro recall@5 = 0.827 — PASS (bar 0.7)` (job 150428287707 log). Production `caesura-embeddings` serves `MODEL_ID=BAAI/bge-small-en-v1.5` and `caesura-web` has `EMBEDDING_MODEL=BAAI/bge-small-en-v1.5` (Coolify API).
- [x] **Memory:** with TEI, production and one preview running, `free -m` and `docker stats` are
  recorded here, ~~TEI's resident memory is under 600 MB~~ TEI stays under its 1536 MB limit, at
  least 2 GB is available, and the box is not swapping. *Bar amended by Mitchell on 2026-12-12:
  600 MB was set before any measurement; bge-small on TEI's CPU image idles above 1 GB.*
  *Not met as written (2026-12-12):* read by Mitchell ~00:50Z with production only, no preview, TEI still at its 1 GB limit: `free -m` total 7945, used 3428, available 4516, swap 450 of 2047; `docker stats` TEI 1015 MiB of 1024 (99%), web 405.9 MiB, Coolify 500 MiB, Umami 258.7 MiB, the rest under 120. TEI is far over the 600 MB bar, so the limit went to 1536 MB on Mitchell's call. Owed: a reading with a preview up at the new limit, and Mitchell's word on the bar.
  *Evidence (2026-12-12, read by Mitchell ~01:48Z, preview of PR 842 up, TEI at the 1536 MB limit):* `free -m` total 7945, used 3723, available 4221, swap 44 of 2047 (down from 450); `docker stats` TEI (`son3xz6gjrgcdrc4q8qbhxeb`) 1.138 GiB of 1.5 GiB (75.9%), `caesura-preview` 116.4 MiB, `caesura-web` 455.2 MiB, Coolify 498.8 MiB, Umami 259.7 MiB, the rest under 120 MiB. Meets the amended bar.
- [x] **Queue drained:** the first hand run of `embed-days` on production and the next scheduled
  run read `pending: 0`. The Coolify schedule reads `*/15 * * * *`, and both execution logs are
  recorded.
  *Evidence:* Coolify scheduled task `4d5397ccec94df965c02bce0` on `caesura-web`, executions read over the API: the first hand run started the drain, and 17 hand runs in all embedded 833 and tombstoned 26, ending `dead` 0, `pending` 0. Schedule changed from `0 4 * * *` to `*/15 * * * *`; the scheduled run at 2026-12-12T01:00:08Z claimed 0, `dead` 0, `pending` 0.
- [x] **Retrieval on:** production runs with `RAG_PLAN_RETRIEVAL=1`, and an `ai.ask` log line
  for a planning question shows examples retrieved (`docs/guidelines/observability-and-telemetry.md`).
  *Evidence (2026-12-12, production on cd29f9a):* Mitchell asked a planning question on a Tokyo trip ("Help me plan out this kid friendly tokyo trip…"). Turn `10fd8b66-1e2f-4625-85ae-301533b8132c`, read from `caesura-web`'s container log over the Coolify API: the `ai.ask` line has `classification.taskClass: "plan"`, `outcome: "completed"`, 21 tool calls; the same turn's `rag: plan examples` line lists 5 retrieved day ids (`count: 5`). Its `rag: plan examples used` line reads `used: []`: retrieval ran, and the answer did not visibly draw on an example (the *[walk]* box asks for that).
- [x] **Previews:** a preview of the top part embeds through the shared TEI. Its `embed-days`
  run reads `embedded` above 0.
  *Evidence (2026-12-12):* the preview of PR 842 (image `pr-842-d6e83f4`, main plus this docs change, so the whole milestone), `coolify-preview` run 48912610662 green. On Mitchell's word (preview writes may go to `caesura_preview` only, never production's database), `caesura-preview` got its own random `CRON_SECRET` and a disabled task `embed-days (manual)` (uuid `fdgsqbmmuz8mfonqhsswoshh`), run once by hand: execution at 01:34:17Z answered `200 {"claimed":50,"embedded":50,"dead":0,"pending":145}`.
- [x] **[walk]** On production, Mitchell creates a Playbook, and within 15 minutes its day is in
  `day_embeddings` with the new model. He asks the assistant to plan a day like it, and the
  answer cites a similar Playbook.
  *Evidence (2026-12-12):* Mitchell's report: "I did #1 and it worked" (create a Playbook, embedded within 15 minutes, a similar Playbook cited). Not independently read: no `embed-days` run on production embedded anything between 02:30Z and 07:00Z, and the container log was reset by the deploys of PR 844 and PR 845, so neither the embedding nor the turn's `rag: plan examples used` line could be read.
- [x] **KI-2026-11-09-a is resolved**, moved to `resolved/`. `docs/ops/coolify-vps.md` names
  the TEI service, its memory, and `EMBEDDING_URL` for production and previews.
  *Evidence:* `docs/known-issues/resolved/KI-20261109-a-plan-retrieval-paused-without-an-openai-key.md` (its *Resolved* line); `docs/ops/coolify-vps.md`, *TEI* (app and uuid, 1536 MB limit and why, `EMBEDDING_URL` on `caesura-web` and `caesura-preview`).

## Retro — written 2026-12-12 (10 of 10 boxes ticked; the [walk] on Mitchell's report)

### What went well

- **The eval chose the model, not a guess.** `recall-eval` ran gate 1 against TEI in Actions for
  both candidates: bge 0.827, e5 0.820, bar 0.7, OpenAI's old 0.84 (run 48869413165), and bge again
  on main (run 48911654999, 0.827). Recall dropped about 1.3 points for no per-call cost and no key.
- **Every box with code behind it was proven red first.** PR 840's body records the source edit
  and failure text for each fail-open case, the per-kind prefix and the model-mismatch re-embed.
- **The queue drained clean.** Migration `0080` re-queued every day; 17 hand runs of `embed-days`
  embedded 833 and tombstoned 26 with `dead` 0, and the `*/15` schedule has run empty since.
- **Production retrieves again.** Off since M59 part 4 (2026-11-09); Mitchell's first planning
  question after the flip retrieved 5 examples (turn `10fd8b66-…`).
- **The whole ops track ran over Coolify's API** (app, env, schedule, task execution, container
  logs), so only `free -m` and `docker stats` needed Mitchell at the console.

### What could be better

- **The memory estimate was wrong by 2×, and the box was written on it.** The plan said 300–500 MB
  and the box said under 600 MB; TEI's CPU image with bge-small sat at 1015 MiB of a 1 GB limit and
  1.138 GiB at 1.5 GB. Mitchell amended the bar. A box that bounds a number nobody has measured
  should say "record it" and set the bar after the first reading.
- **The preview could not run a sweep.** `caesura-preview` had no `CRON_SECRET` and no scheduled
  task, so the Previews box needed new Coolify config at gate time (its own secret, a disabled
  manual task). The plan should have named that step.
- **The recall eval's score lives only in the job log.** The workflow wrote no job summary, so
  reading a result meant downloading the log. The header now says where to look (PR 843); writing
  `$GITHUB_STEP_SUMMARY` would be better.
- **Retrieval runs, but the answer used none of the 5 examples** (`used: []` on the first turn).
  That is the question the [walk] and Gate 2 answer; this milestone does not.
- **Two sessions closed the gate at once.** A second session ticked Memory and added the Gate 2
  TODO onto PR 842 while this one worked the same PR; nothing collided, by luck.
- **Orchestrator share missed again** (below), for the usual reason: ops with Mitchell was run
  inline.

### Leftovers

- **Gate 2, the Anthropic quality eval, on TEI embeddings:** `TODO.md`, *Gate 2* (Mitchell,
  2026-12-12: a follow-up, not a gate box). It also answers whether retrieved examples get used.
- **`recall-eval` writes no job summary:** small; carried with the Gate 2 workflow work above.
- **KI-2026-11-11-b** recurred on PR 841 (run 48878226919); the entry has the occurrence.
- **The stale "Hetzner Cloud API token" secret** in this environment (the box is Netcup):
  Mitchell's call.

## Spend
<!-- session-metrics:milestone v1 -->

1 agents, 98 API calls, 2.04M units, $5.50 recorded. One call is one assistant `message.id`; units = input + 1.25 × cache write + 0.1 × cache read (output excluded, transcripts understate it).

**By agent type**

| Who | Agents | Calls | Avg context | Peak context | Units | ≈ $ | Share |
|---|---|---|---|---|---|---|---|
| `orchestrator` | 1 | 98 | 186k | 254k | 2.04M | $5.50 | 100.0% |

**Costliest agents**

No subagent transcripts found.

**Orchestrator turns, by what started them**

| What started the turn | Turns | Units | ≈ $ | Share of orchestrator | Idle |
|---|---|---|---|---|---|
| GitHub / trigger notification | 0 | 0 | $0.00 | 0.0% | 0 of 0 (0 units) |
| Subagent report | 0 | 0 | $0.00 | 0.0% | – |
| Subagent finished | 13 | 920k | $2.48 | 45.1% | – |
| Harness | 1 | 71k | $0.19 | 3.5% | – |
| Human | 5 | 1.05M | $2.83 | 51.4% | – |
| Other (unrecognised frame) | 0 | 0 | $0.00 | 0.0% | – |

**Follow-ups and cache re-writes**

| Measure | Count | Tokens |
|---|---|---|
| `SendMessage` calls by the orchestrator | 0 | – |
| Coordinator messages received mid-life, by 0 subagent(s) | 0 | – |
| Full cache re-writes in subagents | 0 | 0 |
| — directly after a coordinator message | 0 | 0 |

**Guard hooks**

None recorded.

**Targets**

| Target | Result | Measured |
|---|---|---|
| Orchestrator share of units < 15% | missed | 100.0% |
| No phase-implementer averaging > 250k context | not measurable | no phase-implementer transcripts |
| GitHub wakes per merged part < 5 | met | 0 / 2 = 0.0 |
| Dollars per 1k lines added < 20 | not measurable | needs --cost-usd and --lines-added |
| Coordinator-message re-writes <= 2 | met | 0 |

**Every session, summed.** Cost by model: all three sessions ran on Opus 5.5 only.

| Session | Role | Agents | Calls | Units | $ |
|---|---|---|---|---|---|
| `session_01PDLEVRTEjeaK7F3fMVTiaP` | build (parts 0–2, ops) | 16 | 326 | 5.53M | 16.11 |
| `session_01PDLEVS3nsRGsr5R4y54QcZ` | gate close (block above) | 1 | 98 | 2.04M | 5.50 |
| `session_01PDLEVRkv83YHneBFWB69Kk` | gate close, side session | – | – | not measured | 1.78 |
| **Total** | | | | **7.57M+** | **23.39** |

The build session's breakdown, from its own `session-metrics --milestone` run: orchestrator 1 agent,
141 calls, 3.24M (58.7%, peak 272k); phase-implementer 8 / 110 / 1.13M; part-reviewer 4 / 51 /
614k; general-purpose (triage) 3 / 24 / 539k. Costliest: build part 1 421k, review part 1 362k,
build part 2 230k. Lines added (PR 841's merge, without `docs/`, generated JSON and the lockfile):
5,979.

### Spend against the last milestone

- **Dollars per 1,000 lines added under 20: met,** $3.91 ($23.39 / 5.98k). M66: not measurable.
- **Orchestrator share under 15%: missed,** 69% across the two measured sessions (5.28M of
  7.57M; build session 58.7%, close 100%). M66: 55.3%. The ops track (Coolify, the drain, the
  flag) and the close were run inline with Mitchell, with no subagent.
- **A builder's average context under 250k: not measured here.** The handoff carried the build
  session's totals, not each builder's average; its orchestrator peaked at 272k.
- **GitHub wakes per merged part under 5: met,** 0 of 2 in the close; check-ins only.
- **Cache re-writes after a coordinator message, 2 or fewer: met,** 0.

**Close note, 2026-12-12.** The [walk] box is ticked on Mitchell's report ("Close it now, I did #1 and it worked"); the agent could not read its evidence (the box says why). The first planning turn read from the log retrieved 5 examples and used none (`used: []`); whether answers draw on retrieved days is Gate 2's question (`TODO.md`).
