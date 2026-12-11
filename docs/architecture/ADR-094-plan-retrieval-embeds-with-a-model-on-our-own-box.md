# ADR-094: Plan retrieval embeds with a model on our own box

**Status:** **Accepted 2026-12-11.** Mitchell scoped M67 on 2026-12-11
(`docs/milestones/M67-plan-retrieval-embeds-on-our-own-box.md`, D1–D6).
**Deciders:** Mitchell (product/eng); Claude (drafted).
**Amends:** ADR-075. Retrieval still runs on pgvector in our own Postgres. The vectors now come
from a self-hosted model, not OpenAI, and each row records which model made it.

## Context

ADR-075 embeds every Playbook and trip day with OpenAI's `text-embedding-3-small` (1536
dimensions) and retrieves the closest days for the assistant. The call went through Vercel's AI
Gateway. That gateway left with the Vercel account at M59, Anthropic has no embedding model, and
no OpenAI key was ever added to Coolify. Production has run with `RAG_PLAN_RETRIEVAL=0` since
2026-11-09. The queue has grown with every Playbook written since (KI-2026-11-09-a).

M64 moved production to a Netcup box (4 vCPU, 8 GB) that uses about a quarter of its memory.

## Decision

1. **A Hugging Face text-embeddings-inference (TEI) container runs on the box** as a Coolify
   service, with the CPU image. It has no public port. Production and every preview reach it on
   Coolify's internal network at `EMBEDDING_URL` (D1, D2, D6). It is stateless, so sharing it
   between production and previews leaks nothing.
2. **The model is the better of `BAAI/bge-small-en-v1.5` and `intfloat/multilingual-e5-small`**
   on the gate 1 recall eval, with a bar of 0.7 macro recall@5 (D3, D4). Both have 384
   dimensions, so the schema does not depend on which one wins. The model id is configuration
   (`EMBEDDING_MODEL`), and must match the model TEI serves.
3. **`day_embeddings.embedding` becomes `vector(384)`, and rows gain `embedding_model`.**
   Migration `0080` empties the table, changes the column, rebuilds the HNSW index and re-queues
   every live day. From then on, the sweep re-embeds a row whose `embedding_model` is not the
   configured model. This replaces ADR-075's manual reset for a model change.
4. **`embedText(text, kind)` adds the model's own prefix** for a `query` or a `passage`, from a
   table keyed by model id. A model missing from the table is a startup error, not a silent
   quality loss.
5. **Embedding stays fail-open.** Any failure returns `null`, logged. The turn plans without
   examples, and the sweep retries the row later.
6. **The sweep runs every 15 minutes** (D5). Embedding costs nothing per call, and a new Playbook
   should be retrievable the same hour.
7. **OpenAI leaves the code and the eval**, including `@ai-sdk/openai` and `OPENAI_API_KEY`.

## Consequences

- No per-call cost, and no third party sees trip or Playbook text for embedding.
- The box gains a service to watch. If TEI is down, retrieval degrades to no examples. It does
  not fail a turn. The `embed-days` summary reports the backlog, so an outage shows up as
  `pending` rising.
- Recall may be lower than OpenAI's 0.84. The bar stays 0.7, and the eval's per-query report is
  kept, so a regression can be traced to queries.
- The recall eval needs TEI. In Actions it runs as a service container. In a cloud session, which
  has no Docker, it is run through the workflow and not locally.
- A future model change is a configuration change plus a sweep. The `embedding_model` column
  makes the sweep redo the stale rows on its own, but a model with a different dimension still
  needs a migration.
