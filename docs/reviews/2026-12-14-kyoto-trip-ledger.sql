-- Read-only queries for the Kyoto trip review (docs/reviews/2026-12-14-kyoto-trip-build-review.md).
-- Run on production: Coolify -> the Postgres resource -> Terminal -> `psql -U caesura -d caesura`,
-- one query at a time. Nothing here writes.
--
-- `ai_usage` has no trip_id column, so turns are matched by the trip owner's user id and the
-- time window, then cross-checked against the trip's own event batches (query A). A turn the
-- owner asked on another trip in the same window would also appear in B to D; A's batch times
-- are how to tell them apart.

-- A. The trip's history: one row per batch of events (an applied proposal is one batch).
SELECT min(e.occurred_at)                                   AS at,
       e.batch_id,
       e.origin->>'kind'                                    AS origin,
       count(*)                                             AS events,
       string_agg(DISTINCT e.type, ',')                     AS types,
       string_agg(e.payload->>'title', ' | ' ORDER BY e.seq)
         FILTER (WHERE e.type = 'ActivityAdded')            AS stops_added
FROM events e
WHERE e.stream_id = 'fa9d9324-7868-4271-9320-a8d27ff58bf0'
GROUP BY e.batch_id, e.origin->>'kind'
ORDER BY at;

-- B. Every assistant turn by the trip's owner from creation to 12:00 UTC that day.
WITH owner_ AS (
  SELECT actor_id FROM events
  WHERE stream_id = 'fa9d9324-7868-4271-9320-a8d27ff58bf0' AND type = 'TripCreated'
)
SELECT u.created_at, u.id AS turn_id, u.endpoint, u.outcome, u.task_class, u.turn_model,
       u.steps, u.turn_tokens_in, u.turn_tokens_out, u.latency_ms, u.plan_examples,
       u.entry_persona, u.classifier_model, u.classifier_certainty
FROM ai_usage u
WHERE u.user_id = (SELECT actor_id FROM owner_)
  AND u.created_at BETWEEN '2026-12-14 04:40:00+00' AND '2026-12-14 12:00:00+00'
ORDER BY u.created_at;

-- C. Every step of those turns: the model that actually ran it (settles gemini vs Sonnet fallback).
WITH owner_ AS (
  SELECT actor_id FROM events
  WHERE stream_id = 'fa9d9324-7868-4271-9320-a8d27ff58bf0' AND type = 'TripCreated'
), turns AS (
  SELECT id, created_at FROM ai_usage
  WHERE user_id = (SELECT actor_id FROM owner_)
    AND created_at BETWEEN '2026-12-14 04:40:00+00' AND '2026-12-14 12:00:00+00'
)
SELECT t.created_at AS turn_at, s.turn_id, s.step_index, s.model, s.tier, s.provider,
       s.tokens_in, s.cache_read_tokens, s.tokens_out, s.finish_reason,
       s.escalated, s.pivoted, s.persona, s.duration_ms
FROM ai_usage_steps s JOIN turns t ON t.id = s.turn_id
ORDER BY t.created_at, s.step_index;

-- D. Every tool call of those turns, step by step (names and outcomes; the ledger keeps no arguments).
--    Steps are in order; calls WITHIN a step are not: `recordTurnLedger` stamps every call of a turn
--    with one `created_at` (usage.ts), so the list inside a step is sorted by call id for a stable
--    display, not by when each call ran.
WITH owner_ AS (
  SELECT actor_id FROM events
  WHERE stream_id = 'fa9d9324-7868-4271-9320-a8d27ff58bf0' AND type = 'TripCreated'
), turns AS (
  SELECT id, created_at FROM ai_usage
  WHERE user_id = (SELECT actor_id FROM owner_)
    AND created_at BETWEEN '2026-12-14 04:40:00+00' AND '2026-12-14 12:00:00+00'
)
SELECT t.created_at AS turn_at, c.turn_id, c.step_index,
       string_agg(c.tool || ':' || c.outcome || ' (' || coalesce(c.output_bytes, 0) || 'B)',
                  ', ' ORDER BY c.call_id)                 AS calls_unordered
FROM ai_usage_tool_calls c JOIN turns t ON t.id = c.turn_id
GROUP BY t.created_at, c.turn_id, c.step_index
ORDER BY t.created_at, c.step_index;
