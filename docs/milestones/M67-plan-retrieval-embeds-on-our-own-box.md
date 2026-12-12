# M67 — Plan retrieval embeds on our own box

**Status (2026-12-11): scoped; every decision answered by Mitchell on 2026-12-11; started beside M65,
which stays current.** Plan: `docs/plans/2026-12-11-M67-plan-retrieval-embeds-on-our-own-box.md`.
ADR-094. Part 0 on `claude/happy-bohr-otd1pa`.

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
- [ ] **[walk]** On production, Mitchell creates a Playbook, and within 15 minutes its day is in
  `day_embeddings` with the new model. He asks the assistant to plan a day like it, and the
  answer cites a similar Playbook.
- [x] **KI-2026-11-09-a is resolved**, moved to `resolved/`. `docs/ops/coolify-vps.md` names
  the TEI service, its memory, and `EMBEDDING_URL` for production and previews.
  *Evidence:* `docs/known-issues/resolved/KI-20261109-a-plan-retrieval-paused-without-an-openai-key.md` (its *Resolved* line); `docs/ops/coolify-vps.md`, *TEI* (app and uuid, 1536 MB limit and why, `EMBEDDING_URL` on `caesura-web` and `caesura-preview`).
