-- A trip's prices and budget follow its currency when it changes (ADR-008, amended 2026-12-27): the
-- event names them, in `repriced`. A trip that switched before that kept its prices in the old currency.
-- This appends one such event to each trip with a price or a budget left behind, and writes the same
-- currencies to its stored trip_details. No event is changed and no amount. Running it again adds nothing.
--
-- Left behind means set in the trip's currency of that moment. An edit that repeats a stop's price as it
-- stood says nothing new about it (the stop editor always sent it), and a price an undo put back is what
-- it was. The code running now reads the event without `repriced`: the currency the trip already has.
--
-- The lock holds other writers off the log, so no command takes the number this gives its event; one
-- that was waiting is refused as a conflict and tried again, as with any other concurrent edit.
LOCK TABLE events IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
DO $$
DECLARE
  trip record;
  entry record;
  item record;
  current_currency text;
  costs jsonb;    -- each live stop's price, and the budget under 'budget'
  follows jsonb;  -- those set in the trip's currency
  followed jsonb; -- every price that ever was, as {key: [price, ...]}
  item_key text;
  price jsonb;
  left_behind text[];
  head integer;
BEGIN
  FOR trip IN SELECT DISTINCT stream_id FROM events WHERE type = 'TripCurrencySet' LOOP
    current_currency := 'USD';
    costs := '{}';
    follows := '{}';
    followed := '{}';
    FOR entry IN
      SELECT type, payload FROM events
      WHERE stream_id = trip.stream_id
        AND type IN ('TripCurrencySet', 'TripBudgetSet', 'ActivityAdded', 'ActivityUpdated', 'ActivityRemoved')
      ORDER BY seq
    LOOP
      IF entry.type = 'TripCurrencySet' THEN
        current_currency := entry.payload ->> 'currency';
        FOR item IN
          SELECT jsonb_array_elements_text(entry.payload #> '{repriced,activityIds}') AS key
          UNION ALL SELECT 'budget' WHERE (entry.payload #>> '{repriced,budget}')::boolean
        LOOP
          CONTINUE WHEN costs -> item.key IS NULL;
          costs := jsonb_set(costs, ARRAY[item.key, 'currency'], to_jsonb(current_currency));
          follows := follows || jsonb_build_object(item.key, true);
          followed := followed || jsonb_build_object(item.key, coalesce(followed -> item.key, '[]') || jsonb_build_array(costs -> item.key));
        END LOOP;
      ELSIF entry.type = 'ActivityRemoved' THEN
        costs := costs - (entry.payload ->> 'activityId');
      ELSE
        item_key := CASE WHEN entry.type = 'TripBudgetSet' THEN 'budget' ELSE entry.payload ->> 'activityId' END;
        price := CASE WHEN entry.type = 'TripBudgetSet' THEN entry.payload -> 'budget' ELSE entry.payload -> 'cost' END;
        IF price IS NULL OR jsonb_typeof(price) <> 'object' THEN
          costs := costs - item_key;
        ELSIF price IS DISTINCT FROM costs -> item_key THEN
          costs := costs || jsonb_build_object(item_key, price);
          IF price ->> 'currency' = current_currency OR coalesce(followed -> item_key, '[]') @> jsonb_build_array(price) THEN
            follows := follows || jsonb_build_object(item_key, true);
            followed := followed || jsonb_build_object(item_key, coalesce(followed -> item_key, '[]') || jsonb_build_array(price));
          ELSE
            follows := follows - item_key;
          END IF;
        END IF;
      END IF;
    END LOOP;

    SELECT coalesce(array_agg(c.key ORDER BY c.key), '{}') INTO left_behind
      FROM jsonb_each(costs) AS c WHERE follows ? c.key AND c.value ->> 'currency' <> current_currency;
    CONTINUE WHEN cardinality(left_behind) = 0;

    SELECT max(seq) INTO head FROM events WHERE stream_id = trip.stream_id;
    INSERT INTO events (stream_id, seq, type, version, payload, actor_id, occurred_at, batch_id, origin)
    VALUES (trip.stream_id, head + 1, 'TripCurrencySet', 1,
      jsonb_build_object('tripId', trip.stream_id, 'currency', current_currency, 'repriced',
        jsonb_build_object('budget', 'budget' = ANY (left_behind), 'activityIds', to_jsonb(array_remove(left_behind, 'budget')))),
      'system', now(), gen_random_uuid(), '{"kind": "user"}');

    FOREACH item_key IN ARRAY left_behind LOOP
      UPDATE trip_details
        SET doc = jsonb_set(doc, CASE WHEN item_key = 'budget' THEN '{budget,currency}' ELSE ARRAY['activities', item_key, 'cost', 'currency'] END,
          to_jsonb(current_currency), false)
        WHERE trip_id = trip.stream_id;
    END LOOP;
  END LOOP;
END $$;
