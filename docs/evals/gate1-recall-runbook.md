# Gate 1 runbook: offline recall@5 for plan retrieval

**What this decides.** Whether the RAG stack continues. The eval runs 25
hand-labeled plan queries through `embedText` → `retrieveDayChunks` and
reports macro-averaged recall@5.

- **PASS (≥ 0.7)** — the stack resumes (Part 4, serving).
- **FAIL (< 0.7)** — the stack STOPS. The report shows exactly which queries
  missed, which is the diagnosis input; do not re-tune and re-run until the
  miss pattern is understood.

Two modes: **fixture** (default — seeds fixtures into a throwaway DB) and
**production** (`RECALL_EVAL_PRODUCTION=1` — runs against the live database
with real data). Production measures recall on the corpus that will actually
serve, but see the note below: it has no allowed path from a laptop today.

## Production mode (no allowed path today)

**Production mode has no allowed path today.** The box's Postgres listens on
loopback only, the one tunnel key is the Actions deploy key, and
`docs/ops/coolify-vps.md` (*Postgres*) forbids running production database
commands from a laptop. This eval runs from a checkout with `DATABASE_URL`
pointed at the database, so it cannot run against production until Mitchell
decides how (a dispatched workflow, or a read-only operator key). Use fixture
mode meanwhile.

The steps below are what it would do. The SQL runs in the Postgres resource's
Coolify *Terminal* (`psql -U caesura -d caesura`); the sweep is the `curl`
below, which needs no database access.

Prerequisites: Node 22, pnpm, and `EMBEDDING_URL` / `EMBEDDING_MODEL` pointing at a TEI
service serving the same model (*Fixture mode*, below). No API key is needed.

**Step 0 — backfill the corpus.** The eval measures against `day_embeddings`;
production mode does not embed anything itself. Two steps, because the
backfill script only *queues* rows — the sweep does the embedding:

```sh
# 1. Queue every playbook/trip day for embedding:
DATABASE_URL=<production-url> pnpm --filter web db:backfill-embeddings

# 2. Drain the queue through the production sweep. Either wait for the
#    `*/15` Coolify scheduled task, or trigger it manually (repeat until the queue
#    is empty):
curl -H "Authorization: Bearer $CRON_SECRET" https://<your-prod-url>/api/cron/embed-days
```

Verify the queue drained before running the eval:

```sql
SELECT status, count(*) FROM pending_embeddings GROUP BY status;
-- expect: no rows with status 'pending' or 'processing'
```

The sweep is idempotent, so re-running either step is safe.

**Step 1 — find your user id.** The eval reads as `RECALL_EVAL_USER_ID` so
trip-day labels pass the privacy filter (the fixture default `eval-actor`
owns no production trips). In the Postgres resource's Terminal:

```sql
SELECT id, email FROM users WHERE email = '<your-email>';
```

**Step 2 — run the eval.** Bypass the `pnpm eval` wrapper (it refuses
non-local hosts); `eval:run` reads the exported `DATABASE_URL` directly.

```sh
RECALL_EVAL_PRODUCTION=1 RECALL_EVAL_USER_ID=<your-user-id> \
  RECALL_EVAL_CONFIRM=1 \
  RECALL_EVAL_JAPAN_TRIP_ID=<your-japan-trip-id> \
  DATABASE_URL=<production-url> \
  pnpm --filter web eval:run -- planRetrieval.recall
```

`RECALL_EVAL_JAPAN_TRIP_ID` pins the Japan trip by id instead of by name.
Trip titles are **not** unique — two real users can name trips the same, and
production already has two trips titled `"Japan: Tokyo → Kyoto → Osaka"`.
Name lookup fails loud on ambiguity; the id pin skips the lookup entirely.
Find the id in the same Terminal:

```sql
SELECT trip_id, doc->>'name' AS name FROM trip_details
WHERE doc->>'name' = 'Japan: Tokyo → Kyoto → Osaka';
```

Pick the trip_id of the trip whose days the labels describe (the 14-day
one). The variable is optional — without it the resolver falls back to the
name lookup, which works as long as the title is unique.

What happens: the eval verifies `day_embeddings` is non-empty (fails loud
otherwise — an empty corpus would score a lying 0), resolves all 25 labels
by name against your live `saved_days` / `trip_details` (fails loud on any
missing or ambiguous name), then embeds and retrieves each query. Only the
25 query embeds are made in this mode.

Expected output:

```
recall eval plan (production mode): 25 querie(s) x embed+retrieve@5, corpus = live database, ≈25 embedding calls on <model> via TEI
    production corpus: 231 embedded day-chunk(s)
    q-01 recall@5 1.00 (3/3): plan a 6-day food trip to Tokyo
    ...
recall eval [BAAI/bge-small-en-v1.5]: 25 queries, macro recall@5 = <score> — PASS (bar 0.7)
report: apps/web/eval-results/recall-gate1-<timestamp>.json
```

**Label resolution failures.** Five queries (q-01, q-09, q-18, q-19, q-20)
are labeled against the Japan trip (`"Japan: Tokyo → Kyoto → Osaka"`). If that
trip isn't in production, those labels fail to resolve and the run throws
before spending. If the title matches more than one trip, the error suggests
pinning `RECALL_EVAL_JAPAN_TRIP_ID` (see Step 2) — titles are never unique,
so the id pin is the reliable path. Options: pin the id, or exclude those
queries with `RECALL_EVAL_ONLY`.

**Test-trip exclusion.** Trips and playbooks whose names match `%TEST%`,
`%delete me%`, or `%throwaway%` (case-insensitive) are excluded from retrieval
in production mode. They stay in the database — nothing is deleted — but their
day-chunks never consume rank positions. The eval prints how many sources were
excluded at startup; an empty list is normal.

## Fixture mode (default)

**The usual way: the `recall-eval` workflow.** In Actions, dispatch `recall-eval` from the branch
you want measured and choose the `model` (`BAAI/bge-small-en-v1.5` or
`intfloat/multilingual-e5-small`). It starts pgvector Postgres and a pinned TEI CPU container as
service containers, runs `pnpm --filter web eval -- planRetrieval.recall` with
`RECALL_EVAL_CONFIRM=1`, prints the model id and the score in the job summary and the verdict line,
and uploads the report as an artifact. Run it once per candidate and keep the better one (ADR-094).

**What it costs.** 187 embedding calls (162 chunk embeds + 25 query embeds) against TEI: CPU
minutes, no API spend. Retrieval is local Postgres, and the database is a throwaway the lane
provisions and drops.

### Prerequisites

- Node 22, pnpm (the repo's pinned versions), on branch `sunny/rag-part3-gate1`.
- **Local Postgres 17 with pgvector.** The repo's `docker-compose.yml` ships
  plain `postgres:17`, which is NOT enough — migration 0054 runs
  `CREATE EXTENSION IF NOT EXISTS vector;`, which fails without the extension
  files. Run pgvector's image instead (a separate container, so the compose
  DB is untouched):

  ```sh
  docker run -d --name travel-pgvector \
    -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=travel \
    -p 5433:5432 pgvector/pgvector:pg17
  ```

  Point `DATABASE_URL` at it (the lane reads `.env.local` first, then the
  environment; `postgresql://postgres:postgres@127.0.0.1:5433/travel` matches
  the repo's default port). The lane refuses non-local hosts — this never
  touches production.

- **TEI.** `docker compose up -d embeddings` starts the repo's pinned CPU image on
  `localhost:8080` with `EMBEDDING_MODEL` (default `BAAI/bge-small-en-v1.5`). Export
  `EMBEDDING_URL=http://localhost:8080` and the same `EMBEDDING_MODEL`. The eval lane's network
  guard admits only that host, plus `api.anthropic.com`. No Anthropic key is needed for the recall
  eval alone.

### Step 1 — install

```sh
pnpm install
```

No manual `db:migrate`: the eval wrapper builds a migrated template database
on first run (including the `vector` extension via migration 0054) and clones
a throwaway copy per run, then drops it.

### Step 2 — run the eval

```sh
RECALL_EVAL_CONFIRM=1 \
  pnpm --filter web eval -- planRetrieval.recall
```

What happens, in order: the wrapper provisions the throwaway DB; the eval
prints its plan (query count, corpus size, embedding-call estimate) and refuses to
spend without `RECALL_EVAL_CONFIRM=1`; it seeds the corpus (the 19 bundles
under `content/playbooks/` through the importer's own server-side writers,
plus the 14-day Japan fixture trip); it drains the embed queue through the
production sweep (`runEmbedSweep`, the same function the cron route calls);
then it embeds and retrieves each query.

Expected output:

```
recall eval plan (fixture mode): 25 querie(s) x embed+retrieve@5, corpus ~162 day-chunks ...
    seeded 148 bundle playbook day(s) + 14 Japan trip day(s) = 162 chunks
    sweep pass 1: claimed 162, embedded 162, retried 0, dead 0, tombstoned 0
    q-01 recall@5 1.00 (3/3): plan a 6-day food trip to Tokyo
    ...
recall eval [BAAI/bge-small-en-v1.5]: 25 queries, macro recall@5 = <score> — PASS (bar 0.7)
report: apps/web/eval-results/recall-gate1-<timestamp>.json
```

Rough duration: a few minutes (162 chunk embeds dominate; the 25 queries are
seconds). The JSON report (git-ignored) carries per-query recall, hits,
misses, and the retrieved chunk ids for diagnosis.

To debug one query without paying for the corpus twice on a re-run (each run
re-embeds — the throwaway DB is dropped):

```sh
RECALL_EVAL_CONFIRM=1 RECALL_EVAL_ONLY=q-07 \
  pnpm --filter web eval -- planRetrieval.recall
```

## Step 3 — report the number back

Reply with the macro recall@5 and the verdict line, plus the report path.
PASS ≥ 0.7 resumes the stack; FAIL < 0.7 stops it — attach the per-query
misses from the report either way.

## Troubleshooting

- **`CREATE EXTENSION vector` fails / migration 0054 errors.** The local
  Postgres is not the pgvector image. `docker ps` should show
  `pgvector/pgvector:pg17`; the repo's `docker-compose.yml` postgres is plain
  `postgres:17` and will not work. (The box's Postgres is the
  pgvector image and migration 0054 creates the extension.)
- **`EMBEDDING_URL not set`, or every query "would not embed".** TEI is not reachable from the
  eval. The network guard admits only `EMBEDDING_URL`'s host; check `curl $EMBEDDING_URL/health`,
  and that `EMBEDDING_MODEL` is the model TEI serves.
- **Production: `day_embeddings is empty`.** Run the Part 2 backfill first
  (Step 0 above). The eval refuses to measure recall on an empty corpus.
- **Production: `label resolution failed`.** A named playbook/trip isn't in
  the database (or the name is ambiguous). The error lists every miss. For
  the Japan trip labels, pin `RECALL_EVAL_JAPAN_TRIP_ID` (see Step 2) rather
  than relying on the title — titles are not unique.
- **Production: trip-day labels resolve but recall is 0.** The eval actor
  (`RECALL_EVAL_USER_ID`) is not the trip's owner/member — the privacy
  filter hides those days. Set it to your user id.
- **Sweep shows `dead` rows, or the queue never drains.** The run throws
  instead of measuring a partial corpus. Check the sweep log lines for the
  failing `(sourceType, sourceId, dayIndex)`; `pending_embeddings` rows go
  dead after 5 attempts. Common cause: provider errors (key/quota) — the
  `retried` count climbs first.
- **Recall is 0 across the board / retrieval returns [].** The corpus did not
  embed (the eval throws on an empty queue, so this means embeds returned
  null — again, key/quota). Do not "fix" it by re-running blindly; the spend
  is per run.
- **One query misses its labels.** Open the JSON report: `missed` lists the
  labeled chunks that fell outside the top 5, `retrieved` shows what beat
  them. That is the whole diagnosis input for a FAIL.
- **The corpus changed?** It cannot mid-run: the database is provisioned fresh
  per run. If `content/playbooks/` or the Japan fixture changed on the branch,
  the free dataset test (`pnpm --filter web test -- planRetrieval.recall.dataset`)
  fails in CI first — labels are re-derived from the checked-in content.
