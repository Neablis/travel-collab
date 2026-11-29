# Analytics: Umami, its four boards, and how they reach the console

M65 (ADR-094). Umami (self-hosted, pinned to a 3.5 tag; `docs/ops/coolify-vps.md`,
*Umami*) holds one website. Its reports are four **boards** that are built **by hand** in
Umami's UI, because the board schema is not documented and scripting it is a candidate, not
this milestone (M65 decision 8). This file is how to rebuild them, line by line, if the
Umami database is lost or the site is recreated.

The operator console shows them in *Analytics* (`/admin?tab=analytics`), each as an embedded
view-only board, and the account page links into Umami (*View in Umami*).

## What Umami is sent

**Identity.** A signed-in visitor's distinct id is `HMAC-SHA256(UMAMI_ID_SECRET, users.id)`,
32 hex characters, derived on the server and never stored. The session carries exactly three
properties, and nothing else may be added (a test bars it):

| Property | Value |
|---|---|
| `plan` | `free`, `plus` or `premium`: the held plan, live mode only, else `free` |
| `signup_week` | ISO week of signup, for cohorts |
| `ref` | The stored first-touch channel (`users.signup_ref`), or `direct` |

**Events.** One typed union lists every name and payload (`lib/analyticsEvents.ts`).

| Event | Sent by | Properties |
|---|---|---|
| `signup` | server | `ref` (absent when the signup had no channel) |
| `trip-created` | server | `source`: blank, picker, playbook, import, api, assistant |
| `playbook-added` | server | `days` |
| `playbook-published` | server | `days` |
| `notebook-shared` | server | none (a notebook made public) |
| `invite-accepted` | server | none |
| `payment` | server, Stripe webhook, live mode only | `revenue` (major units), `currency`, `plan` |
| `refund` | server, Stripe webhook, live mode only | `revenue` (negative), `currency` |
| `subscription-started` | server, Stripe webhook | `plan` |
| `plan-changed` | server, Stripe webhook | `plan` |
| `subscription-canceled` | server, Stripe webhook | `plan` |
| `new-trip-step` | browser | `step` |
| `cta-click` | browser | `where` |
| `demo-opened` | browser | `slug` |
| `discover-search` | browser | none (the query stays out of Umami) |
| `install-prompt` | browser | `outcome` |

Test-mode Stripe events are never sent (ADR-076). Umami's counts are a lower bound: events
are lost while Umami is down (ADR-094 decision 4).

## The four boards

Build each board under the one website. Date range defaults to the last 30 days. After
building, open the board's **share** control, create the share link, and put all four in
`UMAMI_BOARD_SHARE_URLS` (below). A share link is readable by anyone who holds it, which is
why a board shows aggregates only: the distinct id keeps individuals anonymous.

### Growth

1. **Visitors and pageviews**, a stat tile pair with the previous-period comparison on.
2. **Signups**: the count of the `signup` event; beside it **conversion**, signups over visitors.
3. **Funnel: landing → signup → first trip → paid.** Four steps in the Funnel report:
   page `/` (or the landing path in force), event `signup`, event `trip-created`, event
   `subscription-started`. Window: 30 days.
4. **Signups by channel**: the `signup` event, broken down by its `ref` property.
5. **Retention by `signup_week`**: the Retention report, with the session property
   `signup_week` as the cohort split.

### Revenue

1. **Net revenue**: the Revenue report over the `payment` and `refund` events, currency set
   to the billing currency. `refund` carries a negative `revenue`, so the figure is net.
2. **Revenue per user**: net revenue over distinct ids that paid.
3. **Orders**: the count of `payment`.
4. **Revenue by channel, referrer and campaign**: the same report, split by `ref`, then by
   referrer, then by UTM campaign.
5. **Split by `plan`**: net revenue and orders by the `plan` property.

Subscription state (MRR, tiers, underwater payers) is not here: Umami cannot model it, and the
console's *Financial* tab owns it.

### Library

The D21 tiles. Each is the count of one event over the period, with the previous period
alongside.

1. **Playbook and public-notebook views**: pageviews filtered to `/playbooks` and `/n/`.
2. **Adds**: `playbook-added`, and the sum of its `days`.
3. **Publishes**: `playbook-published`, and the sum of its `days`.
4. **Shares**: `notebook-shared`.
5. **Trips started from a Playbook**: `trip-created` filtered to `source = playbook`.

### Search

Traffic that arrives by search. Google's own side (queries, impressions, position) is the
console's *Search performance* section beside this board (M65 decision 16).

1. **Traffic to country, city, tag and Playbook pages**: pageviews by path, grouped by the
   route prefixes under `app/playbooks/`.
2. **Entry pages**: the Entry filter on pageviews.
3. **Referrers**: referrer breakdown, with search engines filtered in.

## Wiring them to the console

| Variable | Where | Value |
|---|---|---|
| `UMAMI_BOARD_SHARE_URLS` | app, runtime, server-only | One JSON object naming the four boards: `{"growth":"https://umami.caesura.today/share/<id>/growth","revenue":"…","library":"…","search":"…"}`. A missing or non-http(s) value leaves that board reading *Not configured* |
| `UMAMI_PUBLIC_URL` | app, runtime, server-only | Umami as an operator's browser reaches it (`https://umami.caesura.today`), for *View in Umami*. Not `UMAMI_INTERNAL_URL` |
| `UMAMI_WEBSITE_ID` | app, runtime | The website *View in Umami* opens; falls back to `NEXT_PUBLIC_UMAMI_WEBSITE_ID` |

Three more pieces make the embed work, and each is a place it fails:

- Umami's own `ALLOWED_FRAME_URLS=https://caesura.today`, or Umami refuses to be framed.
- The app's CSP: `next.config.ts` gives `/admin` (only) a `frame-src` naming the origin of
  `NEXT_PUBLIC_UMAMI_SRC`. That origin must be the host the share links are on. It is read at
  build time.
- The share links render only behind `requireAdmin`.

**A blank board with a working *Open in Umami* link is this mismatch.** The app's CSP blocks a
frame whose origin is not the `frame-src` one (or when `NEXT_PUBLIC_UMAMI_SRC` was unset at
build), and the panel shows an empty box with no message. A preview host is the usual case:
Umami's `ALLOWED_FRAME_URLS` names only `https://caesura.today`, so previews show blank
embeds by design. Verify the boards on production.

*View in Umami* opens `<UMAMI_PUBLIC_URL>/websites/<website id>/sessions?distinctId=<id>` in a
new tab. The id is computed on the server behind `requireAdmin`; Umami never learns an account
id, and nothing in Umami leads back to one. Confirm on the preview that Umami's sessions page
honours `distinctId` in its query string: that parameter was taken from Umami's filter
fields, not exercised against 3.5 from the build environment.

## Search performance

Under the Search board, *Search performance* reads Google's Search Console live (28 days
against the 28 before, a weekly line over 16 months, top queries and pages, pages by kind)
and caches the report on the server for six hours. It needs three setup steps, none of which
the repo can do:

1. **A service account.** In Google Cloud, create a service account and a JSON key for it; no
   roles are needed. Enable the *Google Search Console API* on the project.
2. **Add it to the property.** In Search Console, *Settings → Users and permissions* on
   `sc-domain:caesura.today`, add the service account's email as a **restricted** user
   (read-only).
3. **Set `GSC_SERVICE_ACCOUNT_JSON`** on the Coolify app to the key file's contents as one
   line. Unset or refused by Google, the section reads *Search Console unavailable* and the
   boards above it render; a failure is not cached, so a fix shows on the next load.

**Release markers.** A deploy whose PR carries the `seo` label posts an Umami annotation
(`POST /api/websites/:id/annotations`, `{date, note: <PR title>}`) from
`deploy-production.yml`, and the section's weekly line draws every annotation as a dashed
marker. Both use one Umami API key, created in Umami's settings:

- `UMAMI_API_KEY` on the Coolify app (the server reads annotations with it) and as a GitHub
  **Actions secret** of the same name (the deploy posts with it).
- Create the label once: `gh label create seo --description "Ships an SEO change; marks a release in Umami" --color 0e8a16`.
  None exists. Put it on a PR before it merges.
- The step is `continue-on-error`: a missing key, a missing label or an Umami outage never
  fails a deploy. Read its line in the run's summary to see why a marker did not appear.
- The annotation endpoint and its auth were taken from the plan, not exercised against Umami
  3.5 from the build environment. Confirm by hand: label a PR `seo`, merge it, and look for the
  marker in Umami and on the console's line. The server offers the key as both a bearer token
  and an `x-umami-api-key` header; keep whichever your Umami accepts.

## What stays off

Session replay is **off** (notebooks, chat and booking codes are private, and masking can
miss one). Umami's error tracking is **off** (Sentry has it). Umami's MCP server is **on**,
read-only, behind an API key kept in Mitchell's connector settings, never the repo
(M65 decision 12).
