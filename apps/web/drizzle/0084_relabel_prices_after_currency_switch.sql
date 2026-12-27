-- A trip's prices and budget follow its currency when it changes (ADR-008, amended 2026-12-27). A stored
-- trip_details that switched before that still says the old currency. This replays each such trip's log
-- for currencies alone, by the rule `evolveTrip` has, and writes the answer to the stored copy. Amounts
-- do not change. The code running now ignores a price's currency in every total, so it is unaffected.
-- Running it again changes nothing.
DO $$
DECLARE
  trip record;
  entry record;
  current_currency text;
  budget_currency text;
  labels jsonb;
BEGIN
  FOR trip IN SELECT DISTINCT stream_id FROM events WHERE type = 'TripCurrencySet' LOOP
    current_currency := 'USD';
    budget_currency := NULL;
    labels := '{}';
    FOR entry IN
      SELECT type, payload FROM events
      WHERE stream_id = trip.stream_id
        AND type IN ('TripCurrencySet', 'TripBudgetSet', 'ActivityAdded', 'ActivityUpdated')
      ORDER BY seq
    LOOP
      IF entry.type = 'TripCurrencySet' THEN
        SELECT coalesce(jsonb_object_agg(l.key, CASE WHEN l.value = current_currency THEN entry.payload ->> 'currency' ELSE l.value END), '{}')
          INTO labels FROM jsonb_each_text(labels) AS l;
        IF budget_currency = current_currency THEN
          budget_currency := entry.payload ->> 'currency';
        END IF;
        current_currency := entry.payload ->> 'currency';
      ELSIF entry.type = 'TripBudgetSet' THEN
        budget_currency := entry.payload #>> '{budget,currency}';
      ELSE
        labels := labels || jsonb_build_object(entry.payload ->> 'activityId', entry.payload #>> '{cost,currency}');
      END IF;
    END LOOP;

    UPDATE trip_details SET doc = jsonb_set(
      CASE WHEN budget_currency IS NOT NULL AND doc #>> '{budget,currency}' IS NOT NULL
        THEN jsonb_set(doc, '{budget,currency}', to_jsonb(budget_currency)) ELSE doc END,
      '{activities}',
      (SELECT coalesce(jsonb_object_agg(a.key,
          CASE WHEN a.value #>> '{cost,currency}' IS NOT NULL AND labels ->> a.key IS NOT NULL
            THEN jsonb_set(a.value, '{cost,currency}', labels -> a.key) ELSE a.value END), '{}')
        FROM jsonb_each(doc -> 'activities') AS a))
    WHERE trip_id = trip.stream_id AND jsonb_typeof(doc -> 'activities') = 'object';
  END LOOP;
END $$;
