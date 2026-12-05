# Analytics: Umami, its four boards, and how they reach the console

M65 (ADR-094). Umami (self-hosted, 3.5.1; `docs/ops/coolify-vps.md`, *Umami*) holds one
website. Its reports are four **boards**. M65 decision 8 had them built by hand because the board
schema was undocumented; they were built on 2026-12-04 through Umami's own API instead (the
schema is in Umami's source, below). This file is how to rebuild them, tile by tile, if the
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

Built 2026-12-04 on Umami 3.5.1, each a **Mixed** board on the one website, in rows of tiles.
A board opens on *Last 24 hours*: Umami saves no default range per board, so pick the range in
the board's header. After building, create each board's share link (below) and put all four in
`UMAMI_BOARD_SHARE_URLS`. A share link is readable by anyone who holds it, which is why a board
shows aggregates only: the distinct id keeps individuals anonymous.

**Saved reports first.** The *Funnel* and *Goal* tiles point at saved reports, so these exist
under the website (*Funnels* and *Goals*):

| Saved report | Type | Definition |
|---|---|---|
| Landing to paid | funnel | page `/`, event `signup`, event `trip-created`, event `subscription-started`; window 43,200 minutes (30 days) |
| Signups | goal | event `signup` |
| Orders | goal | event `payment` |
| Playbook adds | goal | event `playbook-added` |
| Playbook publishes | goal | event `playbook-published` |
| Notebook shares | goal | event `notebook-shared` |

A goal tile shows the event's count against the period's visitors, so *Signups* is also the
signup conversion rate.

### Growth

1. **Visitors and pageviews**: *Metrics bar* (visitors, visits, views, bounce rate, visit
   duration, each against the previous period).
2. **Signups (conversion over visitors)**: *Goal*, the *Signups* report. Beside it, **Signups by
   channel**: *Event properties*, event `signup`, property `ref`.
3. **Landing → signup → first trip → paid**: *Funnel*, the *Landing to paid* report.
4. **Visitors over time**: *Visitors chart*.

### Revenue

1. **Net revenue**: *Revenue metrics bar*, USD (total, average order, revenue per user, orders,
   unique customers). `refund` carries a negative `revenue`, so the figures are net.
2. **Revenue over time**: *Revenue chart*, USD.
3. **Orders**: *Goal*, the *Orders* report. Beside it, **Payments by plan**: *Event properties*,
   event `payment`, property `plan`.
4. **Revenue by channel** and **Revenue by referrer**: *Revenue metrics table*, USD, metric
   type Channels, then Referrers.
5. **Campaigns**: *UTM*, param Campaign.

The board stays empty until a live-mode payment: test-mode Stripe events are never sent.
Subscription state (MRR, tiers, underwater payers) is not here: Umami cannot model it, and the
console's *Financial* tab owns it.

### Library

1. **Playbook adds**, **Playbook publishes** and **Notebook shares**: three *Goal* tiles, one per
   saved report.
2. **Trips by source**: *Event properties*, event `trip-created`, property `source`; its
   `playbook` row is the trips started from a Playbook. Beside it, **Days per Playbook add**:
   *Event properties*, event `playbook-added`, property `days`.
3. **Pages**: *Metrics table*, Path, 20 rows (the `/playbooks` and `/n/` rows are the Playbook
   and public-notebook views). Beside it, **Library events over time**: *Events chart*.

### Search

Traffic that arrives by search. Google's own side (queries, impressions, position) is the
console's *Search performance* section beside this board (M65 decision 16).

1. **Channels** (its *Organic search* row) and **Referrers**: *Metrics table*, Channel, then
   Referrer.
2. **Entry pages** and **Pages**: *Metrics table*, Entry page, then Path, 20 rows each.
3. **Visitors over time**: *Visitors chart*.

### What the boards cannot show

The first design asked for four things Umami 3.5.1 has no tile for:

- **Retention by `signup_week`.** Retention is not a board tile, and Umami's Retention report
  cannot split cohorts by a session property. Not built.
- **A tile filtered to a path or a property value** (pageviews to `/playbooks` only; trips with
  `source = playbook` only). Tiles take no filter, so a table row or a breakdown carries it.
- **The sum of a property** (the total `days` added or published). *Event properties* shows a
  breakdown, not a sum.
- **A default date range** per board.

### Building them through the API

The board format is not in Umami's API docs; it is in its source (`src/lib/types.ts`,
`BoardComponentConfig`, and the tile list in `src/app/(main)/boards/boardComponentRegistry.tsx`).
A board's `parameters` is `{"rows": [{"id", "size", "columns": [{"id", "size", "component":
{"type", "title", "entityId": <website id>, "entityType": "website", "props": {…}}}]}]}`.
`POST /api/boards` creates one (`type: "mixed"`), `POST /api/boards/<id>` updates it. Saved
reports are `POST /api/websites/<id>/funnels` and `…/goals`, with `{name, parameters}`. A share
link is `POST /api/share` with `{entityId: <board id>, shareType: 4, name, parameters: {}}`, and
is served at `/share/<slug>`. A Umami API key (*Settings → API keys*) works on all of these;
signed in, the UI's own session token does too.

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
  It was created on 2026-12-04. Put it on a PR before it merges.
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
(M65 decision 12). It needs `MCP_ENABLED=1` on the Umami service, or `/mcp` answers 404. The
endpoint is `https://umami.caesura.today/mcp` and takes a self-hosted key (`umami_…`) as a
bearer token, which claude.ai's custom connectors do not send, so it is added to Claude Code:

```bash
claude mcp add --scope user --transport http umami https://umami.caesura.today/mcp --header "Authorization: Bearer umami_YOUR_KEY"
```

Run it in a terminal of your own, not through a chat, so the key stays out of transcripts.
