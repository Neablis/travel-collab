# M65 — Umami knows who a visitor became, and what they paid

**Status (2026-11-28): proposed, not scoped.** Minted by Mitchell 2026-11-28 and placed **next,
ahead of M53** (see `docs/milestones/README.md`, *2026-11-28 — minted and placed: M65*). Every
decision below carries a recommendation and waits for his answer.

Mitchell, 2026-11-28: *"Can you make a new milestone to more deeply integrate the analytics with
umami, move what we can into it, custom dashboards, connecting the IDs to our system, stripe
webhooks, etc"*, then *"It can be the next milestone"*. Asked first whether the operator
console's analytics could move to Umami, he pointed out that Umami has revenue reporting, and
asked that Umami's own documentation and source be read before answering. They were read
(the source at `umami-software/umami` 3.5.0, commit of 2026-11-23); what they say is under
*What Umami can and cannot do*.

## Why this exists

M64 put Umami on the box (decision 4), but it counts **pageviews only**: the app sends no custom
events, identifies nobody, and tells Umami nothing about payments
(`docs/ops/coolify-vps.md`, *Umami*). The script is one tag in `app/layout.tsx:171-172`.

So three questions have no answer anywhere today:

- **What a visit became.** The console knows an account's first-touch channel (`users.signup_ref`,
  ADR-079), but nothing knows the visit before it: which page, which referrer, how many visitors
  per signup, or where the New-trip picker loses people.
- **What the library does for people.** DRIFT D21 left three Library tiles undrawn (*Shared*,
  *Saved by someone else*, *Trips started from one*) and the weekly cards, because no ledger
  records them.
- **Which channel pays.** Revenue is per plan (`server/billing/revenue.ts`), never per campaign,
  referrer or landing page.

Umami answers all three once it is told who a visitor is and what happened. Building those
answers as new console panels would mean new tables, rollups and charts for each; Umami
already has funnels, retention, cohorts, journeys, attribution, a revenue report and Boards.

## What Umami can and cannot do

Read from the 3.5.0 source and the docs, 2026-11-28. This shapes every decision below.

- **It can:** custom events with properties (`umami.track(name, data)`); **identity**:
  `umami.identify(id, data)` or the script's `data-distinct-id` attribute (3.4), with sessions
  stitched across visits and devices once identified (3.3); session properties that segments and
  cohorts filter on; funnels with per-step property filters; retention; journeys; goals;
  attribution; UTM; a **revenue report** (total, average order value, revenue per user, orders,
  unique customers, by channel, referrer and country) built from events carrying `revenue` and
  `currency`; **Boards**, custom dashboards that can be shared by link with chosen permissions
  (3.1, 3.2); embedding in another site when `ALLOWED_FRAME_URLS` names it; account API keys and
  a typed API (3.4); a read-only **MCP server** (3.4, off by default); annotations on charts;
  renaming the script and its collect endpoint (`TRACKER_SCRIPT_NAME`, `COLLECT_API_ENDPOINT`).
- **Its send endpoint accepts server-side events.** `POST /api/send` takes the same payload as
  the script, including the distinct `id` and a `timestamp`. It drops anything whose
  User-Agent `isbot` matches, and it takes geography from the request's IP, so a server-sent
  event has the box's location unless it is stitched to a browser session.
- **It cannot:** model subscriptions. Revenue is a sum of payment events. There is **no MRR,
  ARR, churn, tier count or per-mode (live/test) state** in the self-hosted source. The
  Stripe, Paddle and other importers that write `stripe:payment` events are **Umami Cloud only**:
  self-hosted Umami contains the code that reads those events, not the importer. A self-hosted
  instance gets payment events only if the app sends them.

## What moves, what stays

| Console surface | Verdict | Why |
|---|---|---|
| Financial: revenue strip (MRR), revenue by plan, underwater payers, price check | **Stays** | Subscription state, and underwater needs the AI cost ledger. Umami holds neither |
| Users: tier panel and tier growth charts (M47) | **Stays** | Holdings per week from `tier_weekly`, filtered on `plan_livemode`. Umami has no holdings |
| Users: accounts table, account page, grants, test mode, MFA reset | **Stays** | Actions on one account. The account page gains a link into Umami (decision 4) |
| Users: *Signups by channel* (`signupsByRef`, `admin.ts:804`) and `pnpm signups-by-ref` | **Moves**, after parity (decision 10) | A server-sent `signup` event carries the same `signup_ref`, and Umami adds the visits before it |
| Library: the D21 tiles and weekly cards never drawn | **Built in Umami, not the console** | Events for share, save-by-someone-else and trip-from-playbook replace the missing ledger |
| Library: notebook table, reports queue | **Stays** | Rows and a work queue |
| AI models, Personas, Agents, Discover rank | **Stays** | The assistant ledger, agent sessions and ranking constants never reach a browser |

New questions (funnels, retention by signup cohort, revenue by channel, Playbook and SEO page
traffic) go to Umami from the start, not into new console panels.

## Decisions (proposed 2026-11-28, waiting on Mitchell)

1. **Who is identified, and by what.** *Recommendation:* signed-in visitors only, by an opaque
   **distinct id**, `HMAC-SHA256(UMAMI_ID_SECRET, users.id)`, truncated to 32 hex characters.
   It is stable, so stitching works across devices, and it reveals no account id without the
   secret. No email, name or raw account id ever reaches Umami. Signed-out visitors stay
   anonymous; their session is claimed when they sign in (Umami's anonymous-session claim).
   The id is derived, never stored, so there is no migration.
2. **What the identity carries.** *Recommendation:* three session properties, refreshed on each
   identify: `plan` (`free`, `plus` or `premium`; held plan, live mode only, else `free`),
   `signup_week` (ISO week, for cohorts), and `ref` (the stored first-touch channel or
   `direct`). Nothing else. A property is a column every report can split by, so the list is
   closed and a test bars anything outside it.
3. **Server-side events for what the database records; client events for what only the browser
   sees.** *Recommendation:* a server module, `server/analytics/`, posts to Umami's internal URL
   on Coolify's network (`UMAMI_INTERNAL_URL`, server-only) inside `after()`, with a 2-second
   timeout. It never blocks a request and never fails one: an Umami outage loses events, never a
   signup or a webhook delivery. It sends a fixed User-Agent that passes `isbot`, proven by a
   test. Client events go through one `track()` in `lib/analytics.ts`, a no-op when the script is
   absent (local, CI, forks), as the script already is.
4. **Connecting the ids to our system.** *Recommendation:* the account page in the console shows
   *View in Umami*, a link to Umami's sessions filtered by that account's distinct id, computed
   on the server behind `requireAdmin`. Nothing goes the other way: Umami never learns an account
   id. Support and debugging get the path from an account to its visits without storing a
   mapping.
5. **Stripe webhook events.** *Recommendation:* after `applyStripeEvent` applies an event, and
   **only for live mode** (the verifying secret decides, ADR-076), the webhook sends:
   `payment` on `invoice.payment_succeeded` with `revenue` (amount paid, in major units) and
   `currency`; `subscription-started` on `checkout.session.completed`; `plan-changed` and
   `subscription-canceled` from `customer.subscription.updated` and `.deleted`. Each carries the
   distinct id from the account the event resolves to, and the plan. A replayed event
   (`claimEvent` refused it) sends nothing, so retries never double revenue. Test-mode events
   are never sent. *Alternative:* a second Umami website for test mode, so a test checkout can be
   seen end to end. Not recommended; ADR-076's rule is that the business sees nothing of test
   mode.
6. **Refunds.** *Recommendation:* add `charge.refunded` to the webhook's handled set **for the
   analytics send only** (no state change, nothing in `subscriptions`), sending `refund` with
   negative `revenue`, so Umami's revenue is net, as Cloud's importer makes it. It still records
   in `billing_events` like every handled event. *Alternative:* no refunds, and Umami's revenue
   reads as gross. Then the board says so in its title.
7. **The first event list.** *Recommendation*, for the plan to settle the names and payloads:
   - Server: `signup` {ref}, `trip-created` {source: blank, picker, playbook, import, api,
     assistant}, `playbook-added` {days}, `playbook-published` {days}, `notebook-shared` (made
     public, M58), `invite-accepted`, plus decision 5's four and decision 6's one.
   - Client: `new-trip-step` {step} for the M56 picker's funnel, `cta-click` {where} on the
     landing and pricing, `demo-opened` {slug}, `discover-search`, `install-prompt` {outcome}.
   One typed union lists every name and its payload, so an event that is not in it does not
   compile, and a test bars property keys that look like personal data (`email`, `name`,
   `phone`, `token`).
8. **Boards.** *Recommendation:* four, built by hand in Umami, each described line by line in a
   new `docs/ops/analytics.md` so they can be rebuilt:
   - **Growth:** visitors, signups and conversion; the funnel landing → signup → first trip →
     paid; signups by channel; retention by `signup_week`.
   - **Revenue:** net revenue, revenue per user, orders, revenue by channel, referrer and
     campaign, split by `plan`.
   - **Library:** Playbook and public-notebook views, adds, publishes, shares, trips started
     from a Playbook (the D21 tiles).
   - **Search:** traffic to country, city, tag and Playbook pages, entry pages, referrers.
   Scripting boards through Umami's API is a candidate, not this milestone: the board schema is
   not documented, and four boards do not need code.
9. **Where the operator sees them.** *Recommendation:* a new console tab, *Analytics*, that
   embeds each board through its Umami share link, view-only. The share URLs live in a server env
   var (`UMAMI_BOARD_SHARE_URLS`) and render only behind `requireAdmin`. Umami's
   `ALLOWED_FRAME_URLS` names `https://caesura.today`, and the console's CSP gains Umami's
   origin in `frame-src`. A share link is readable by anyone who has it, so it shows aggregates
   only, which the distinct id keeps anonymous (decision 1). *Alternative:* links out to Umami,
   which needs an Umami login and no new CSP.
10. **Signups by channel moves only after parity.** *Recommendation:* both run through the gate.
    The gate compares 7 days of the console table with Umami's `signup` events by `ref`. When they
    match (allowing for signups during an Umami outage, counted from the server log), the table
    and `scripts/signups-by-ref.mjs` are deleted in the gate's last part. `users.signup_ref`
    stays: ADR-079's first touch is still the record, and the event is a copy of it.
11. **Ad blockers.** *Recommendation:* serve the script and its collect endpoint from Caesura's
    own origin, through a rewrite in `next.config.ts` to the internal Umami, with
    `TRACKER_SCRIPT_NAME` and `COLLECT_API_ENDPOINT` set to neutral paths. The CSP then needs
    `'self'` for both, and Umami's origin leaves `script-src` and `connect-src`. Lists that block
    `umami.caesura.today/script.js` by name stop matching, and the counts get closer to the
    truth. Server events are not blockable either way.
12. **What stays off.** *Recommendation:* session replay **off**: notebooks, chat and booking
    codes are private, and masking can miss one. Umami's error tracking **off**: Sentry has it.
    The MCP server **on**, read-only, behind an Umami API key, so Claude can answer analytics
    questions in a chat; the key lives in Mitchell's connector settings, not the repo.
13. **Do Not Track and the public pages.** *Recommendation:* the script respects Do Not Track
    and Global Privacy Control (`data-do-not-track`), for both the anonymous and the identified
    visitor. `/security` gains one plain sentence on what Caesura measures and that it never
    sends a name or email to its analytics. It does not name Umami: M64 decision 10's barred
    lists stay.
14. **Pin Umami.** *Recommendation:* the Coolify service pins `umami-software/umami` to a 3.5
    tag rather than `latest`, since decisions 1, 8 and 12 rely on 3.3–3.5 features. An upgrade is
    then a choice, written in `docs/ops/coolify-vps.md`.
15. **Placement.** *Recommendation:* M65 is current from now, ahead of M53, which is not started
    and not scoped. Mitchell: *"It can be the next milestone."*

## Scope

A first cut of the parts, for the plan to settle:

1. **Identity** (decisions 1, 2, 4, 13): the distinct id, `data-distinct-id` and `identify` data
   from the layout, Do Not Track, and *View in Umami* on the account page.
2. **The send path and the event contract** (decisions 3, 7): `server/analytics/`,
   `lib/analytics.ts`, the typed union, the PII test, and the server events at their call sites.
3. **Stripe** (decisions 5, 6): the webhook's sends, `charge.refunded`, live mode only, no send
   on replay.
4. **Client events and first-party script** (decisions 7, 11): the client events, the rewrite,
   the CSP.
5. **Boards and the Analytics tab** (decisions 8, 9, 12, 14): `docs/ops/analytics.md`, the four
   boards, the tab, Umami's env (`ALLOWED_FRAME_URLS`, the pin, MCP on, replay off).
6. **The move** (decision 10): the parity check, then deleting *Signups by channel* and its
   script.
0. **The gate**: an ADR (identity and server-side analytics), the evidence, the retro.

## Out of scope

- Moving MRR, tier counts, tier growth or underwater payers out of the console. Umami cannot hold
  subscription state.
- Umami Cloud and its Stripe importer. Self-hosted stays (M64).
- Back-filling past signups, trips or payments into Umami. Umami starts counting at deploy, as
  it did at M64.
- Search Console and Google Ads (Cloud only).
- Scripting Boards through the API (decision 8).
- Assistant analytics in Umami. The ledger (M31) stays the record and the console reads it.

## Exit gate

- [ ] **Identity:** a signed-in page load carries the account's distinct id, the id is the HMAC
  of the account id and never the id itself, and the identify data has exactly `plan`,
  `signup_week` and `ref` (unit tests).
- [ ] **No personal data:** no event name or property outside the typed union compiles, and the
  test barring personal-data keys goes red when one is added (unit test, seen failing).
- [ ] **Server send never fails a request:** with Umami down or slow, a signup and a webhook
  delivery still succeed, and the send gives up within its timeout (integration tests).
- [ ] **Stripe:** a live `invoice.payment_succeeded` sends one `payment` with the paid amount and
  currency, a replay sends none, a test-mode event sends none, and `charge.refunded` sends a
  negative `refund` without changing subscription state (integration tests).
- [ ] **Do Not Track:** with Do Not Track or Global Privacy Control set, no event leaves the
  browser (e2e, `test:e2e:ci-like` or CI on the PR).
- [ ] **First-party script:** the script and collect endpoint answer from Caesura's origin, and
  the CSP no longer names Umami's origin for them (unit test on `next.config.ts`, and production
  checked by hand).
- [ ] **Boards:** the four boards exist in Umami with the contents `docs/ops/analytics.md`
  describes, and the console's *Analytics* tab shows them only to an operator (integration test
  for the 404 to a non-admin; the boards checked by hand on production).
- [ ] **Parity:** 7 days of *Signups by channel* and Umami's `signup` events by `ref` agree, with
  any gap explained from the server log. Then the table and `pnpm signups-by-ref` are deleted.
- [ ] **[walk]** On production Mitchell signs in on two devices and sees one visitor in Umami,
  opens it from *View in Umami* on his account page, takes a live payment and a refund (or a
  real customer's, if one lands first) and sees both on the Revenue board, and asks Claude a
  question through Umami's MCP server.
