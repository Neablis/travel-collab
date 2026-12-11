# M67 plan — Plan retrieval embeds on our own box

Milestone: `docs/milestones/M67-plan-retrieval-embeds-on-our-own-box.md` (decisions D1–D6, answered 2026-12-11). ADR: `docs/architecture/ADR-094-plan-retrieval-embeds-with-a-model-on-our-own-box.md`.
Part 0 is the prose-only tracking PR on `claude/happy-bohr-otd1pa`; it merges last.
Deleted at gate close (`docs/plans/README.md`).

Paths are relative to `apps/web/src/` unless they start with `packages/`, `apps/`, `scripts/`, `.github/` or `docs/`.
Line numbers are from `main` at `b19bd7a`, so treat them as a starting point, not as fact.
**New** marks a file that does not exist yet.

## Order

| Part | Branch | Depends on | Can run beside |
|---|---|---|---|
| 1 The app embeds through TEI | `claude/m67-part1-tei-embeddings` | — | — |
| 2 The eval runs against TEI; ops docs | `claude/m67-part2-eval-and-ops` | 1 (stacked) | — |
| Ops track | on the box | 2's head, for the eval; the top PR merged, for production | — |

One stack: part 1 branches from `main` and targets `main`, and part 2 branches from part 1's head
and targets part 1. Both PRs are drafts. The top PR is retargeted to `main` at close.
`.env.example` is touched only by part 1.

Facts the parts share (the survey, 2026-12-11):
- The only embedding caller of a provider is `server/ai/embeddings.ts` (`embedText` :36). Its
  callers are `server/ai/planExamples.ts` (:80, a query), `server/ai/sweep.ts` (`runEmbedSweep`
  :84, passages) and the recall eval. `EMBEDDING_DIMENSIONS` is used only in `embeddings.ts`.
- `modelId.ts` `resolveEmbeddingModel` :44 hard-codes `provider: "openai"`. Its test
  (`modelId.test.ts` :28-37) asserts that.
- Schema: `server/db/schema.ts` `vector1536` customType :2253, `dayEmbeddings` :2268, `embedding`
  :2282, the HNSW index `day_embeddings_embedding` (`vector_cosine_ops`) :2307. The original
  migration is `apps/web/drizzle/0054_rag_day_embeddings.sql`. The next number is **0080**
  (`pnpm --filter web db:generate`, and the journal is checked by
  `scripts/check-migration-journal.mjs`).
- The sweep skips with "OPENAI_API_KEY is not set" (`sweep.ts` :111). With TEI, a missing
  `EMBEDDING_URL` takes that place.
- Test guards: `test-support/networkGuard.ts` (`LOCAL_HOSTNAMES` :54) allows only loopback in
  unit and integration tests, so a TEI call there is stubbed. `test-support/evalNetworkGuard.setup.ts`
  `EVAL_ALLOWED_HOSTS` :13 lists `api.anthropic.com` and `api.openai.com`.
- `src/server/**` may call bare `fetch` (`eslint.config.mjs` :23-25, :705-745). No gateway rule
  applies to embeddings.
- A cloud session has no Docker (`docs/guidelines/cloud-agent-sessions.md`, *Postgres*), so TEI
  cannot run locally here. The recall eval runs in Actions.
- TEI's API: `POST /embed` with body `{"inputs": [...], "normalize": true, "truncate": true}`
  returns `number[][]`. `GET /health` answers 200 once the model is loaded. Image
  `ghcr.io/huggingface/text-embeddings-inference:cpu-<pinned version>`, started with
  `--model-id <id>`.
- Prefixes: e5 uses `query: ` and `passage: `. bge-small-en-v1.5 uses
  `Represent this sentence for searching relevant passages: ` on queries, and nothing on passages.

## Part 1 — The app embeds through TEI (~16 files)

**Theme.** D1, D2 and D6 in code: the HTTP seam, prefixes, config, the migration and the removal
of OpenAI. It does not pick the model (part 2's eval does) and does not change the cron schedule
(that lives in Coolify).

| File | Entry point | Change | Test |
|---|---|---|---|
| `server/ai/embeddings.ts` | `embedText` :36, `EMBEDDING_DIMENSIONS` :10 | `embedText(text, kind: "query" \| "passage")` posts to `${EMBEDDING_URL}/embed` with the prefix, and checks for 384 dimensions. Fail-open is unchanged. Drops `@ai-sdk/openai`. | `server/ai/embeddings.test.ts` (stubbed `fetch`: ok, timeout, 5xx, ECONNREFUSED, wrong size, each prefix) |
| `server/ai/embeddingModels.ts` **New** | `EMBEDDING_MODELS` | Model id → `{ dimensions: 384, queryPrefix, passagePrefix }` for the two candidates. An unknown id throws. | `server/ai/embeddingModels.test.ts` **New** |
| `server/ai/modelId.ts` | `resolveEmbeddingModel` :44 | Removed (its one caller is `embeddings.ts`), or reduced to a lookup in `EMBEDDING_MODELS` | `server/ai/modelId.test.ts` :28-37 |
| `server/config.ts` | :54, :65-77 | `openaiApiKey` goes. `embeddingUrl` (`EMBEDDING_URL`) and `embeddingModel` (`EMBEDDING_MODEL`, default `BAAI/bge-small-en-v1.5`) are added. Timeout kept. | covered by `embeddings.test.ts` |
| `server/ai/planExamples.ts` | `getPlanExamples` :65, :80 | `embedText(question, "query")` | `server/ai/planExamples.test.ts` |
| `server/ai/sweep.ts` | `runEmbedSweep` :84, :111 | `embedText(chunk, "passage")`. Skips when `EMBEDDING_URL` is unset. Writes `embedding_model`. Re-embeds rows whose model differs. | `server/ai/sweep.int.test.ts` (`DIMS` :20 → 384, a model-mismatch case) |
| `server/ai/retrieval.ts` | `retrieveDayChunks` :118 | Filters to `embedding_model = configured` so a half-migrated corpus never mixes models | `server/ai/retrieval.int.test.ts` (`DIMS` :17) |
| `server/db/schema.ts` | :2253, :2268, :2282, :2307 | `vector384` and a `embeddingModel` text column | — |
| `apps/web/drizzle/0080_*.sql` **New** + meta | — | Empties `day_embeddings`, sets `vector(384)`, adds `embedding_model`, rebuilds HNSW, re-queues every live day into the pending queue | `sweep.int.test.ts` |
| `apps/web/scripts/backfill-day-embeddings.mjs` | :26-27 | The note on a full re-embed points at `embedding_model` | — |
| `apps/web/package.json` | :46 | Remove `@ai-sdk/openai` | `pnpm install` lockfile |
| `.env.example` | :314, :372, :375-378 | `EMBEDDING_URL=http://127.0.0.1:8080`, `EMBEDDING_MODEL`, no `OPENAI_API_KEY` | — |

Seen red: each fail-open case, the prefix per kind, and the model-mismatch re-embed.

**Preview walk:** nothing on screen. On the preview (with the shared TEI's `EMBEDDING_URL` set),
run its `embed-days` and read `embedded` above 0. Then ask the assistant to plan a day, and read
the `ai.ask` log for retrieved examples.

## Part 2 — The eval runs against TEI; ops docs (~10 files)

**Theme.** D3, D4 and D5: an eval that can pick the model, and the docs for running it on the
box. It changes no runtime code.

| File | Entry point | Change | Test |
|---|---|---|---|
| `.github/workflows/recall-eval.yml` **New** | `workflow_dispatch` with input `model` | Postgres pgvector and TEI (`--model-id ${{ inputs.model }}`) as service containers. Runs `pnpm --filter web eval -- planRetrieval.recall` in fixture mode, with `RECALL_EVAL_CONFIRM=1`. Uploads the report. | run it on part 2's head for each candidate |
| `apps/web/vitest.eval.config.ts` | :14-16, :46 | Drop the OpenAI key mapping. Recall alone does not require `TRAVEL_COLLAB_EVAL_KEY`. | — |
| `test-support/evalNetworkGuard.setup.ts` | `EVAL_ALLOWED_HOSTS` :13 | Remove `api.openai.com`, and allow `EMBEDDING_URL`'s host | `test-support/evalNetworkGuard.test.ts` |
| `server/ai/eval/planRetrieval.recall.eval.ts` | :76-79, :211, :252 | `embedText(q, "query")`. Prints the model id in the verdict line. | itself |
| `docker-compose.yml` | services :2 | Add `embeddings` (TEI CPU, pinned, `--model-id` from env, port 8080) | — |
| `docs/evals/gate1-recall-runbook.md` | :17-105, :123+ | Running it through `recall-eval`. The prerequisites are TEI, not OpenAI. | — |
| `docs/ops/coolify-vps.md` | :31, :121, :127, :138, :206, :545 | A TEI service section (image, model, memory, internal URL). The env rows for `EMBEDDING_URL` and `EMBEDDING_MODEL` on production and preview. The `*/15` cron. | — |
| `docs/guidelines/environments-and-deploys.md` | :366, :399-400 | Env names | — |
| `docs/architecture/ADR-075-…md` | :35, :47-49, :152 | An amendment line pointing to ADR-094 | — |

**Preview walk:** nothing on screen. Run `recall-eval` twice from part 2's head, once per
candidate. Record both scores in the milestone's Recall box, and pick the winner.

## Ops track (on the box)

1. In Coolify, add the TEI service. Use the CPU image (pinned) with `--model-id <winner>`, no public
   port, and a memory limit of 1 GB. Check that `/health` answers 200 from the web container.
2. Set `EMBEDDING_URL` (the internal hostname, port 80) and `EMBEDDING_MODEL=<winner>` on
   `caesura-web` and on the preview environment. Remove `OPENAI_API_KEY` if it is present.
3. After the top PR merges and `deploy-production` applies `0080`, run `embed-days` with *Execute
   now*. Read `pending` fall to 0, and run it again if the 240 s budget cuts the first run short.
4. Change the `embed-days` schedule to `*/15 * * * *`.
5. Set `RAG_PLAN_RETRIEVAL=1` and redeploy. Then record `free -m` and `docker stats`.

## Gate

The milestone's ten boxes. *No OpenAI*, *TEI call* and *Migration* read CI on the top PR. The
grep for *No OpenAI* is run locally. *Recall* reads the two `recall-eval` runs. *Memory*, *Queue
drained*, *Retrieval on* and *Previews* are recorded from the box and Coolify. *[walk]* is
Mitchell's, on production.
