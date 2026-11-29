# M65 — Umami knows who a visitor became, and what they paid

**Status (2026-11-29): scoped.** Minted by Mitchell 2026-11-28 and placed **next, ahead of M53**
(see `docs/milestones/README.md`, *2026-11-28 — minted and placed: M65*). **Scoped 2026-11-29:**
Mitchell answered all seventeen decisions that day, every one as recommended, and approved the
interaction sketch below. Plan: `docs/plans/2026-11-29-M65-umami-knows-who-a-visitor-became.md`
(seven parts as one stack, part 7 on top, then part 0 last). Part 0 is `claude/m65-plan`. ADR-094.

Mitchell, 2026-11-28: *"Can you make a new milestone to more deeply integrate the analytics with
umami, move what we can into it, custom dashboards, connecting the IDs to our system, stripe
webhooks, etc"*, then *"It can be the next milestone"*. Asked first whether the operator
console's analytics could move to Umami, he pointed out that Umami has revenue reporting, and
asked that Umami's own documentation and source be read before answering. They were read
(the source at `umami-software/umami` 3.5.0, commit of 2026-11-23); what they say is under
*What Umami can and cannot do*.

Mitchell, 2026-11-29: *"Is there any means to pull in the Google SEO metrics into umami also? It
would be nice to have one place to see how well the SEO work is going"*. Self-hosted Umami cannot
(below), so the console's *Analytics* tab becomes that place. Then: *"Yes, modify the milestone to
add the search SEO analytics into our application as you suggested"*. That added decisions 16 and
17 and part 7.

## Why this exists

M64 put Umami on the box (decision 4), but it counts **pageviews only**: the app sends no custom
events, identifies nobody, and tells Umami nothing about payments
(`docs/ops/coolify-vps.md`, *Umami*). The script is one tag in `app/layout.tsx:167-172` (its comment and the tag).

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
- **Search Console is Cloud only too.** The *Searches* page (clicks, impressions, CTR and average
  position by query, page, country and device) and the Google Ads page are in the open source,
  but the menu shows them only when `cloudMode` is set (`useWebsiteNavItems.tsx`), and the route
  they read, `/api/integrations/google-search-console/query`, is not in the repo: it lives in the
  Cloud app. Importing Search Console rows as events would not work either, since Umami counts
  every event as a visit.

## What moves, what stays

| Console surface | Verdict | Why |
|---|---|---|
| Financial: revenue strip (MRR), revenue by plan, underwater payers, price check | **Stays** | Subscription state, and underwater needs the AI cost ledger. Umami holds neither |
| Users: tier panel and tier growth charts (M47) | **Stays** | Holdings per week from `tier_weekly`, filtered on `plan_livemode`. Umami has no holdings |
| Users: accounts table, account page, grants, test mode, MFA reset | **Stays** | Actions on one account. The account page gains a link into Umami (decision 4) |
| Users: *Signups by channel* (`signupsByRef`, `admin.ts:804`) and `pnpm signups-by-ref` | **Moves**, after parity (decision 10) | A server-sent `signup` event carries the same `signup_ref`, and Umami adds the visits before it |
| Library: the D21 tiles and weekly cards never drawn | **Built in Umami, not the console** | Events for share, save-by-someone-else and trip-from-playbook replace the missing ledger |
| Library: notebook table, reports queue | **Stays** | Rows and a work queue |
| Search performance from Google (new) | **Built in the console**, beside Umami's Search board (decision 16) | Umami's own Search Console page is Cloud only |
| AI models, Personas, Agents, Discover rank | **Stays** | The assistant ledger, agent sessions and ranking constants never reach a browser |

New questions (funnels, retention by signup cohort, revenue by channel, Playbook and SEO page
traffic) go to Umami from the start, not into new console panels.

## Decisions (proposed 2026-11-28, answered 2026-11-29)

**Answered 2026-11-29 by Mitchell: every recommendation accepted.** In particular, decision 5 is
live mode only (no test-mode Umami website), decision 6 is net revenue with `refund` events sent,
and decision 9 embeds the boards view-only. The plan is
`docs/plans/2026-11-29-M65-umami-knows-who-a-visitor-became.md`; the ADR is
`docs/architecture/ADR-094-analytics-identity-is-an-hmac-and-sends-never-fail-a-request.md`.

1. **Who is identified, and by what.** *Recommendation:* signed-in visitors only, by an opaque
   **distinct id**, `HMAC-SHA256(UMAMI_ID_SECRET, users.id)`, truncated to 32 hex characters.
   It is stable, so stitching works across devices, and it reveals no account id without the
   secret. No email, name or raw account id ever reaches Umami. Signed-out visitors stay
   anonymous; their session is claimed when they sign in (Umami's anonymous-session claim).
   The id is derived, never stored, so there is no migration.
   *Answered (Mitchell, 2026-11-29): accepted.*
2. **What the identity carries.** *Recommendation:* three session properties, refreshed on each
   identify: `plan` (`free`, `plus` or `premium`; held plan, live mode only, else `free`),
   `signup_week` (ISO week, for cohorts), and `ref` (the stored first-touch channel or
   `direct`). Nothing else. A property is a column every report can split by, so the list is
   closed and a test bars anything outside it.
   *Answered (Mitchell, 2026-11-29): accepted.*
3. **Server-side events for what the database records; client events for what only the browser
   sees.** *Recommendation:* a server module, `server/analytics/`, posts to Umami's internal URL
   on Coolify's network (`UMAMI_INTERNAL_URL`, server-only) inside `after()`, with a 2-second
   timeout. It never blocks a request and never fails one: an Umami outage loses events, never a
   signup or a webhook delivery. It sends a fixed User-Agent that passes `isbot`, proven by a
   test. Client events go through one `track()` in `lib/analytics.ts`, a no-op when the script is
   absent (local, CI, forks), as the script already is.
   *Answered (Mitchell, 2026-11-29): accepted.*
4. **Connecting the ids to our system.** *Recommendation:* the account page in the console shows
   *View in Umami*, a link to Umami's sessions filtered by that account's distinct id, computed
   on the server behind `requireAdmin`. Nothing goes the other way: Umami never learns an account
   id. Support and debugging get the path from an account to its visits without storing a
   mapping.
   *Answered (Mitchell, 2026-11-29): accepted.*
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
   *Answered (Mitchell, 2026-11-29): accepted.*
6. **Refunds.** *Recommendation:* add `charge.refunded` to the webhook's handled set **for the
   analytics send only** (no state change, nothing in `subscriptions`), sending `refund` with
   negative `revenue`, so Umami's revenue is net, as Cloud's importer makes it. It still records
   in `billing_events` like every handled event. *Alternative:* no refunds, and Umami's revenue
   reads as gross. Then the board says so in its title.
   *Answered (Mitchell, 2026-11-29): accepted.*
7. **The first event list.** *Recommendation*, for the plan to settle the names and payloads:
   - Server: `signup` {ref}, `trip-created` {source: blank, picker, playbook, import, api,
     assistant}, `playbook-added` {days}, `playbook-published` {days}, `notebook-shared` (made
     public, M58), `invite-accepted`, plus decision 5's four and decision 6's one.
   - Client: `new-trip-step` {step} for the M56 picker's funnel, `cta-click` {where} on the
     landing and pricing, `demo-opened` {slug}, `discover-search`, `install-prompt` {outcome}.
   One typed union lists every name and its payload, so an event that is not in it does not
   compile, and a test bars property keys that look like personal data (`email`, `name`,
   `phone`, `token`).
   *Answered (Mitchell, 2026-11-29): accepted.*
8. **Boards.** *Recommendation:* four, built by hand in Umami, each described line by line in a
   new `docs/ops/analytics.md` so they can be rebuilt:
   - **Growth:** visitors, signups and conversion; the funnel landing → signup → first trip →
     paid; signups by channel; retention by `signup_week`.
   - **Revenue:** net revenue, revenue per user, orders, revenue by channel, referrer and
     campaign, split by `plan`.
   - **Library:** Playbook and public-notebook views, adds, publishes, shares, trips started
     from a Playbook (the D21 tiles).
   - **Search:** traffic to country, city, tag and Playbook pages, entry pages, referrers. The
     console shows Google's side of search beside it (decision 16).
   Scripting boards through Umami's API is a candidate, not this milestone: the board schema is
   not documented, and four boards do not need code.
   *Answered (Mitchell, 2026-11-29): accepted.*
9. **Where the operator sees them.** *Recommendation:* a new console tab, *Analytics*, that
   embeds each board through its Umami share link, view-only. The share URLs live in a server env
   var (`UMAMI_BOARD_SHARE_URLS`) and render only behind `requireAdmin`. Umami's
   `ALLOWED_FRAME_URLS` names `https://caesura.today`, and the console's CSP gains Umami's
   origin in `frame-src`. A share link is readable by anyone who has it, so it shows aggregates
   only, which the distinct id keeps anonymous (decision 1). *Alternative:* links out to Umami,
   which needs an Umami login and no new CSP.
   *Answered (Mitchell, 2026-11-29): accepted.*
10. **Signups by channel moves, proved by test and walk.** *Recommendation:* an integration test
    proves the server `signup` event's `ref` equals the stored `users.signup_ref` for each
    channel (a direct signup and a ref'd signup). On the walk, Mitchell signs up 2-3 throwaway
    accounts through different `?ref=` links and sees each in Umami with the right ref. The
    deletion of *Signups by channel*, `SignupsByRefTable`, `signupsByRef` and
    `scripts/signups-by-ref.mjs` is part 7, **inside the stack**, with no waiting window.
    `users.signup_ref` stays: ADR-079's first touch is still the record, and the event is a copy
    of it.
    *Answered (Mitchell, 2026-11-29): accepted as first written (a 7-day production comparison
    before deleting). Revised 2026-11-29 after he saw the cost: "We really get almost no traffic
    so I don't know what 7 days of production data will prove". He then chose to prove parity by
    test and walk, with the deletion in the stack.*
11. **Ad blockers.** *Recommendation:* serve the script and its collect endpoint from Caesura's
    own origin, through a rewrite in `next.config.ts` to the internal Umami, with
    `TRACKER_SCRIPT_NAME` and `COLLECT_API_ENDPOINT` set to neutral paths. The CSP then needs
    `'self'` for both, and Umami's origin leaves `script-src` and `connect-src`. Lists that block
    `umami.caesura.today/script.js` by name stop matching, and the counts get closer to the
    truth. Server events are not blockable either way.
    *Answered (Mitchell, 2026-11-29): accepted.*
12. **What stays off.** *Recommendation:* session replay **off**: notebooks, chat and booking
    codes are private, and masking can miss one. Umami's error tracking **off**: Sentry has it.
    The MCP server **on**, read-only, behind an Umami API key, so Claude can answer analytics
    questions in a chat; the key lives in Mitchell's connector settings, not the repo.
    *Answered (Mitchell, 2026-11-29): accepted.*
13. **Do Not Track and the public pages.** *Recommendation:* the script respects Do Not Track
    and Global Privacy Control (`data-do-not-track`), for both the anonymous and the identified
    visitor. `/security` gains one plain sentence on what Caesura measures and that it never
    sends a name or email to its analytics. It does not name Umami: M64 decision 10's barred
    lists stay.
    *Answered (Mitchell, 2026-11-29): accepted.*
14. **Pin Umami.** *Recommendation:* the Coolify service pins `umami-software/umami` to a 3.5
    tag rather than `latest`, since decisions 1, 8 and 12 rely on 3.3–3.5 features. An upgrade is
    then a choice, written in `docs/ops/coolify-vps.md`.
    *Answered (Mitchell, 2026-11-29): accepted.*
15. **Placement.** *Recommendation:* M65 is current from now, ahead of M53, which is not started
    and not scoped. Mitchell: *"It can be the next milestone."*
    *Answered (Mitchell, 2026-11-29): accepted.*
16. **Search performance in the console** (added 2026-11-29). *Recommendation:* the *Analytics*
    tab gains a *Search* section next to the Search board, read from Search Console's
    `searchanalytics.query` for the `sc-domain:caesura.today` property.
    - **Access:** a Google service account that Mitchell adds to the property as a *restricted*
      (read-only) user. Its key lives in a server-only env var (`GSC_SERVICE_ACCOUNT_JSON`), and the
      section renders only behind `requireAdmin`.
    - **What it shows:** clicks, impressions, CTR and average position, for the last 28 days
      against the 28 before, and as a weekly line over Google's 16 months. Top queries and top
      pages. And **pages grouped by kind** (country, city, tag, Playbook, trip length, home,
      other), matched by URL pattern in one tested function, so the SEO strategy's targets read
      as groups rather than a list of URLs.
    - **No storage:** read live, cached on the server for 6 hours. Google's data lags two to three
      days, and the API has a daily quota. No table, no migration.
    - **Failure:** when Google errors or the key is missing, the section says *Search Console
      unavailable* and the rest of the tab renders.
    - *Alternative:* a nightly copy into a `search_daily` table, to keep history past 16 months
      and join it with our own page counts. Not now; a candidate if 16 months proves too short.
    *Answered (Mitchell, 2026-11-29): accepted.*
17. **Release markers** (added 2026-11-29). *Recommendation:* the production deploy workflow
    posts an Umami annotation (`POST /api/websites/:id/annotations`, `{date, note}`) for each
    deploy whose PR carries an `seo` label, with the PR title as the note. The API key is a
    GitHub secret (`UMAMI_API_KEY`). The Search board's charts then show when each SEO change
    shipped, and the console's Search line draws the same markers, read server-side from Umami's
    annotations with the same key. A failed post never fails a deploy. *Alternative:* annotations
    by hand in Umami.
    *Answered (Mitchell, 2026-11-29): accepted.*

## Interaction sketch (approved by Mitchell, 2026-11-29)

- **Console, new 8th tab *Analytics*,** after *Discover rank* (`/admin?tab=analytics`). It holds
  four stacked sections, in order **Growth, Revenue, Library, Search**. Each one is the Umami
  board embedded view-only (an iframe of its share link, decision 9) with an *Open in Umami*
  link beside its heading that opens the board in Umami in a new tab. Nothing in an embed edits
  anything.
- **Under Search, a *Search performance* section** (decision 16), read from Google. Top to
  bottom:
  1. Four figures for the last 28 days against the 28 before: clicks, impressions, CTR and
     average position, each with its change.
  2. A weekly line over Google's 16 months, with a marker on each SEO release (decision 17).
  3. Top queries.
  4. Top pages.
  5. Pages by kind (country, city, tag, Playbook, trip length, home, other).
  When Google errors or the key is missing, the section reads **"Search Console unavailable"**
  and the rest of the tab renders.
- **Account page** in the console: a **View in Umami** button that opens that account's Umami
  sessions in a new tab (decision 4).
- **`/security`** gains one sentence on what Caesura measures and that no name or email reaches
  its analytics (decision 13).
- **Nothing changes on screen for signed-in users.** Identity, events and the first-party script
  are invisible; Do Not Track and Global Privacy Control send nothing.

## Scope

Settled in the plan (`docs/plans/2026-11-29-M65-umami-knows-who-a-visitor-became.md`), seven
parts as one stack:

1. **The send path and the event contract** (decisions 3, 7): `server/analytics/`, the typed
   union, the PII test, `isbot` as a dev dependency for the User-Agent test.
2. **Identity and the first-party script** (decisions 1, 2, 11, 13, client half of 7): the
   distinct id and identify data on the layout's tag, the rewrite, the CSP, Do Not Track,
   `lib/analytics.ts` `track()`, the client events, the `/security` sentence. One part because
   they all change the layout's one tag.
3. **Server events at their call sites** (decision 7, server half).
4. **Stripe** (decisions 5, 6): the webhook's sends, `charge.refunded`, live mode only, no send
   on replay.
5. **Boards and the Analytics tab** (decisions 4, 8, 9, 12, 14): the tab with four embeds,
   `frame-src` on `/admin`, *View in Umami*, `docs/ops/analytics.md`, Umami's env, pin, MCP and
   replay notes.
6. **Search performance** (decisions 16, 17): the service-account client, the page-kind
   grouping, the 6-hour cache, the section, and the deploy step that posts an annotation.
7. **The move** (decision 10), **in the stack**: it needs no production window, since the
   parity test sits in part 3. Deleting *Signups by channel*, its table, `signupsByRef` and its
   script.
0. **The gate**: ADR-094, the evidence, the retro.

## Out of scope

- Moving MRR, tier counts, tier growth or underwater payers out of the console. Umami cannot hold
  subscription state.
- Umami Cloud and its Stripe importer. Self-hosted stays (M64).
- Back-filling past signups, trips or payments into Umami. Umami starts counting at deploy, as
  it did at M64.
- Umami's own Search Console and Google Ads pages (Cloud only). Decision 16 reads Search
  Console in the console instead. Google Ads stays out: Caesura buys no ads.
- Index coverage and URL inspection. Search Console's API reports neither in bulk (URL
  Inspection is per URL, on a daily quota), so coverage is read in Search Console itself.
- Search Console history past Google's 16 months (decision 16's alternative, a candidate).
- Scripting Boards through the API (decision 8).
- Assistant analytics in Umami. The ledger (M31) stays the record and the console reads it.

## Needs Mitchell

- Subscribe the live Stripe webhook endpoint to `charge.refunded` (a dashboard step; part 4
  names it in its PR body).
- Umami's `data-do-not-track` honours Do Not Track only, not Global Privacy Control. This is
  unverified, and the plan handles it in part 2 (a small client component mounts the script
  only when neither is set).

## Exit gate

- [x] **Decisions 1–17 are answered and recorded here**, with the interaction sketch approved.
  (2026-11-29)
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
- [ ] **Parity:** an integration test shows the server `signup` event's `ref` equals the stored
  `users.signup_ref` for a direct signup and a ref'd signup (seen red first). Then the table,
  `signupsByRef` and `pnpm signups-by-ref` are deleted in part 7, with `users.signup_ref` kept.
- [ ] **Search performance:** the page-kind grouping puts a known URL of each kind in its group
  (unit test), the section 404s to a non-admin and renders *Search Console unavailable* without
  breaking the tab when Google errors (integration tests), and a deploy of an `seo`-labelled PR
  leaves an annotation in Umami (checked by hand).
- [ ] **[walk]** On production Mitchell signs in on two devices and sees one visitor in Umami,
  opens it from *View in Umami* on his account page, takes a live payment and a refund (or a
  real customer's, if one lands first) and sees both on the Revenue board, asks Claude a
  question through Umami's MCP server, and reads the last 28 days of Google search by page kind
  in the console's *Search* section, with a marker for the last SEO release, and signs up 2-3
  throwaway accounts through different `?ref=` links and sees each in Umami's `signup` events
  with the right ref.
