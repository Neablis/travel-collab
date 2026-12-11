-- ADR-094: embeddings come from our own TEI box, whose candidate models are
-- 384-wide, not OpenAI's 1536. A vector cannot be cast between widths, and a
-- vector from one model is meaningless to another, so the corpus is emptied
-- and every live day is queued to be embedded again.
--
-- Safe against the old code in the build window (or after a failed deploy)
-- only while (a) RAG_PLAN_RETRIEVAL is off and (b) OPENAI_API_KEY is absent on
-- caesura-web: with a key, the old sweep would embed the re-queued rows at 1536
-- and every upsert would fail on the new width, dead-lettering the corpus.
DROP INDEX "day_embeddings_embedding";--> statement-breakpoint
DELETE FROM "day_embeddings";--> statement-breakpoint
ALTER TABLE "day_embeddings" ALTER COLUMN "embedding" SET DATA TYPE vector(384);--> statement-breakpoint
ALTER TABLE "day_embeddings" ADD COLUMN "embedding_model" text;--> statement-breakpoint
CREATE INDEX "day_embeddings_embedding" ON "day_embeddings" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
-- The same rows `scripts/backfill-day-embeddings.mjs` queues: every
-- non-deleted playbook day and every active trip day. Unlike the script, a row
-- already `done` goes back to `pending` too, because its vector is gone.
INSERT INTO "pending_embeddings" ("id", "source_type", "source_id", "day_index", "status", "attempts", "created_at")
SELECT gen_random_uuid(), 'playbook', "id", day_index, 'pending', 0, now()
FROM "saved_days", generate_series(0, "day_count" - 1) AS day_index
WHERE "deleted_at" IS NULL
ON CONFLICT ("source_type", "source_id", "day_index")
DO UPDATE SET "status" = 'pending', "attempts" = 0;--> statement-breakpoint
INSERT INTO "pending_embeddings" ("id", "source_type", "source_id", "day_index", "status", "attempts", "created_at")
SELECT gen_random_uuid(), 'trip', "trip_id", day_index, 'pending', 0, now()
FROM "trip_details", generate_series(0, jsonb_array_length("doc"->'days') - 1) AS day_index
WHERE "doc"->>'status' = 'active'
ON CONFLICT ("source_type", "source_id", "day_index")
DO UPDATE SET "status" = 'pending', "attempts" = 0;
