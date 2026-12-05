### KI-2026-11-30-b — two rare Stripe orderings lose an analytics event: `plan-changed` after a 500 mid-delivery, and `subscription-started` when checkout lands stale

- **Severity:** cleanup (Umami's counts are documented as a lower bound, ADR-094; no account state is wrong, only the analytics copy).
- **Area:** `apps/web/src/server/billing/webhook.ts` (`finish`, around line 470, and the subscription write at line 352), `apps/web/src/server/analytics/stripe.ts` (`planChangedEvent`, line 59; `subscription-started`, line 90).
- **Symptom / What happens:**
  1. `plan-changed`: if the handler fails with a 500 after the plan write and before the claim is stamped, Stripe redelivers. The redelivery reads the row as already holding the new plan, so it sees no change and sends nothing, and the first attempt sent nothing either (a throw never reaches `finish`).
  2. `subscription-started`: when the checkout's write lands stale (a later subscription event got there first), no start is reported.
- **Why not fixed here:** both need a record of "analytics sent for this event" that the database does not keep, which would be a column or table for a copy of the data. ADR-094 accepts lost events over a heavier send path, and both orderings are rare. Tripwire: a Revenue board figure that disagrees with Stripe by more than a handful of events.
- **Cross-reference:** ADR-094; M65 part 4 (PR 811) and its review.
- **First noted:** 2026-11-30, closing M65 (from part 4's review).
