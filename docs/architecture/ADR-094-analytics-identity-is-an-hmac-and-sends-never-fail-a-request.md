# ADR-094: Analytics identity is an HMAC of the account id, and an analytics send never fails a request

**Status:** **Accepted 2026-11-29.** Mitchell scoped M65 on 2026-11-29, every decision as
recommended (`docs/milestones/M65-umami-knows-who-a-visitor-became.md`, decisions 1–17).
**Deciders:** Mitchell (product/eng); Claude (drafted).
**Builds on:** M64 decision 4 (Umami on the box), ADR-076 (test mode beside live), ADR-079
(first-touch signup attribution), ADR-047 (the webhook is billing's only writer).

## Context

Umami (self-hosted, 3.5) counts pageviews only. It can stitch a visitor's sessions across devices
once told a stable id, take custom events with properties, and build a revenue report from events
carrying `revenue` and `currency`, but only if the app sends them: the Stripe importer is Umami
Cloud only (M65, *What Umami can and cannot do*). Its `POST /api/send` takes server-sent events
and drops any whose User-Agent `isbot` matches.

Two questions follow, and both outlive M65:

1. **What id does Umami hold for a person?** It must be stable across devices, so stitching works,
   and it must tell someone holding Umami's data, or a board's public share link, nothing about
   which account it is.
2. **What happens to a request when Umami is down?** Signups and Stripe webhook deliveries are
   the events that matter most to Umami's reports, and they are the last requests that may fail
   because of it.

## Decision

1. **The distinct id is `HMAC-SHA256(UMAMI_ID_SECRET, users.id)`, truncated to 32 hex
   characters.** It is derived on the server each time and never stored, so there is no
   migration and no mapping table. Without the secret it reveals no account id. Only signed-in
   visitors carry one; a signed-out visitor stays anonymous until Umami claims their session at
   sign-in.
2. **No email, name or raw account id reaches Umami.** Identity carries exactly three session
   properties: `plan` (live mode only, else `free`), `signup_week` and `ref`. Every event name
   and payload is one member of a typed union, so an event outside it does not compile. A test
   bars property keys that look like personal data (`email`, `name`, `phone`, `token`).
3. **The mapping runs one way: account to Umami.** The console's account page computes the
   distinct id behind `requireAdmin` and links to that visitor in Umami. Nothing in Umami leads
   back to an account.
4. **Server events are posted by `server/analytics/` to Umami's internal URL inside `after()`,
   with a 2-second timeout and every error swallowed.** A send never blocks a response and never
   changes its status. An Umami outage loses events, never a signup or a webhook delivery. The
   request carries a fixed User-Agent that a test proves `isbot` does not match.
5. **Stripe sends follow the webhook's own guarantees.** A send happens only after
   `applyStripeEvent` has applied a newly claimed event, and only for live mode, so a replay
   (refused by `claimEvent`) sends nothing and test mode is never seen (ADR-076). `charge.refunded`
   joins the handled set as claimed and recorded with no state change, so revenue is net.
6. **Where the database is the record, Umami holds a copy.** `users.signup_ref` stays the record
   of first touch (ADR-079); the `signup` event copies it. Subscription state (MRR, tiers,
   underwater payers) stays in the console, since Umami cannot model it.

## Consequences

- Rotating `UMAMI_ID_SECRET` splits every identified visitor into a new one. It is rotated only
  on a leak, and the split is the accepted cost.
- Umami's counts are a lower bound: events are lost during an outage, and the gate's parity
  check (decision 10) allows for that from the server log.
- Server-sent events carry the box's geography unless stitched to a browser session. Country
  reports read browser sessions only.
- Two concurrent requests that both pass a call site's own guard (a double-clicked publish, two
  tabs accepting one invite, a signup racing itself) each send their event. The send path keeps no
  record of what it sent, so Umami's counts for those events are approximate in both directions,
  and that is accepted (M65 retro).
- A new event is a change to the union and its test, not a free-form string at a call site.
- The PII guard is by key name, so a property's value is still the author's responsibility. The
  closed list of three identity properties keeps the surface small.
