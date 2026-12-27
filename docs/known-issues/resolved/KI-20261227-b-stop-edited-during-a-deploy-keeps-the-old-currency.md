### KI-2026-12-27-b — a stop edited from the old version around the deploy of migration 0084 keeps the old currency — RESOLVED
- **Severity:** data, small and one-off (trips that had switched currency before PR 926, edited in the minutes between its migration and its deploy, or later from a tab still on the old version).
- **Area:** `apps/web/drizzle/0084_relabel_prices_after_currency_switch.sql`.
- **Symptom / What happens:** the old code does not read `repriced`, so it still holds the stop's price in the old currency, and an edit of that stop writes it to the log after the migration's event. The price then stands beside the trip's total as another currency. A currency switch made by the old code in that window leaves every price behind.
- **Why not fixed here:** a migration runs before the code it ships with, so nothing in the same PR can run after the deploy.
- **Suggested fix:** once PR 926 is live, ship the same SQL as the next migration. Running it again repairs these and adds nothing to any other trip.
- **Also accepted, both rare:** a budget typed in the new currency just before two old switches does not follow the second; a price that once followed a switch, put back by an undo, is taken for the trip's own.
- **First noted:** 2026-12-27, reviewing PR 926.
- **Resolved:** 2026-12-27. Migration `0085` is `0084` word for word, shipped after PR 926 went live. Proved by the `0085` case in `currencyRelabel.int.test.ts`, seen red with the migration emptied. Not covered: a tab still on the old version that edits such a stop after `0085` has run. A person who used Undo on `0084`'s event before `0085` ran has it applied again.
