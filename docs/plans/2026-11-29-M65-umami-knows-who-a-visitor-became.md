# M65 plan — Umami knows who a visitor became, and what they paid

Milestone: `docs/milestones/M65-umami-knows-who-a-visitor-became.md` (decisions 1–17, answered 2026-11-29, every one as recommended). ADR: `docs/architecture/ADR-094-analytics-identity-is-an-hmac-and-sends-never-fail-a-request.md`.
Part 0 is the prose-only tracking PR on `claude/m65-plan`; it merges last, after the stack (part 7 is the top part).
Deleted at gate close (`docs/plans/README.md`).

Paths are relative to `apps/web/src/` unless they start with `packages/`, `apps/`, `docs/`,
`scripts/` or `.github/`.
Line numbers are from `main` at `a705d17`, so treat them as a starting point, not as fact.
**New** marks a file that does not exist yet.

## Order

| Part | Branch | Depends on | Can run beside |
|---|---|---|---|
| 1 Send path and event contract | `claude/m65-part1-send-path` | — | — |
| 2 Identity and first-party script | `claude/m65-part2-identity` | 1 | — |
| 3 Server events at their call sites | `claude/m65-part3-server-events` | 1, 2 | — |
| 4 Stripe sends and refunds | `claude/m65-part4-stripe` | 1, 2 | — |
| 5 Analytics tab and boards | `claude/m65-part5-analytics-tab` | 2 | — |
| 6 Search performance | `claude/m65-part6-search-performance` | 5 | — |
| 7 Signups by channel moves | `claude/m65-part7-signups-move` | 3, 6 (branches from part 6) | — |

Parts 1–7 are one stack (`building-a-milestone.md` §1): part 1 branches from `main` and its PR
targets `main`; part K+1 branches from part K's head and its PR targets part K's branch. Every PR
is a draft; the top part's PR (part 7), retargeted to `main` and marked ready, carries the one
full CI run and lands parts 1–7.

**Part 7 is the top of the stack.** Decision 10 was revised 2026-11-29: Mitchell, *"We really get
almost no traffic so I don't know what 7 days of production data will prove"*. Parity is proved
by an integration test (in part 3, beside the signup event) and by the walk, so there is no
production window. Part 7 branches from part 6's head and its PR targets part 6's branch. Part 0
still merges last, right after the stack lands.

Files two parts touch, and who goes first:
- `app/layout.tsx` and `next.config.ts`: part 2 (the tag, rewrite, CSP), then part 5 adds a
  `frame-src` header scoped to `/admin` in `next.config.ts`.
- `server/config.ts` and `docs/ops/coolify-vps.md`'s env table: each of parts 1, 2, 5, 6 adds its
  own variables.
- `components/admin/AnalyticsTab.tsx` and `app/admin/page.tsx`: part 5 creates the tab, part 6
  adds its *Search performance* section.

Facts the parts share (the survey, 2026-11-29):
- The Umami tag is `app/layout.tsx:167-172` (comment and tag), reading `NEXT_PUBLIC_UMAMI_SRC`
  and `NEXT_PUBLIC_UMAMI_WEBSITE_ID` at `:111-112`; `app/layout.test.ts:56-75` covers both
  branches.
- The CSP is `next.config.ts:43-101`, one policy for `/:path*` (`:209`). Umami's origin is
  computed at `:12-24` and appended to `script-src` (`:58`) and `connect-src` (`:91`);
  `frame-src 'none'` is `:100`. There are **no rewrites** today. `next.config.test.ts` tests it.
- Billing: `server/billing/webhook.ts` (`HANDLED` `:68-75`, `claimEvent` `:115`,
  `applyStripeEvent` `:431`), route `app/api/stripe/webhook/route.ts:94`, tests
  `server/billing/webhook.int.test.ts`; `server/billing/soleWriter.test.ts` must stay green.
  `charge.refunded` needs a new **claimed, recorded, no state change** path.
- Console tabs: `components/admin/consoleTab.ts:9-15` (seven today); the page is
  `app/admin/page.tsx`, tested by `app/admin/admin.console.test.ts`; account page
  `components/admin/AccountPage.tsx`, data `server/admin/accountDetail.ts`; admin seam
  `server/entitlements/requireAdmin.ts`.
- Signup: `server/users.ts:497-499` in `recordSignIn` (`:431`), where `signupRef` is read and
  `upsertUser` creates the row. `signupsByRef` is `server/entitlements/admin.ts:804`.
- Trip creation from the browser goes through `POST /api/trips` (`app/api/trips/route.ts:35`,
  body `:30`) from three clients: `components/home/newTripSubmit.ts` (picker or blank),
  `lib/addDayToNewTrip.ts` (from a Playbook), `components/assistant/BeyondTripAssistant.tsx`
  (assistant). The New-trip step instrumentation goes in `components/home/HomeScreen.tsx`; the
  picker component is generic.
- `isbot` is not a dependency yet.
- Deploys: `.github/workflows/deploy-production.yml`. **No `seo` label exists** in the repo
  today; part 6 creates it.
- Server-only config lives in `server/config.ts`; the env table is `docs/ops/coolify-vps.md:109`.
  The Umami ops section is `docs/ops/coolify-vps.md:379`.

## Part 1 — Send path and event contract (~10 files)

**Theme.** Decisions 3 and 7 (the contract). The typed union of every event and its payload, a
server sender that posts to Umami's internal URL inside `after()` with a 2-second timeout and
never throws, a PII key test, and `isbot` as a dev dependency proving the User-Agent passes.
No call site sends anything yet.

| File | Entry point | Change | Test |
|---|---|---|---|
| `lib/analyticsEvents.ts` **New** | `AnalyticsEvent`, `ServerEvent`, `ClientEvent` | The closed union of decision 7's names and payloads (server: `signup`, `trip-created`, `playbook-added`, `playbook-published`, `notebook-shared`, `invite-accepted`, `payment`, `subscription-started`, `plan-changed`, `subscription-canceled`, `refund`; client: `new-trip-step`, `cta-click`, `demo-opened`, `discover-search`, `install-prompt`). In `lib/` so the client half can import it | `lib/analyticsEvents.test.ts` **New** (PII keys barred; seen red by adding `email`) |
| `server/analytics/send.ts` **New** | `sendEvent(event, { distinctId? })` | `after()` → `fetch(UMAMI_INTERNAL_URL + "/api/send")`, `AbortSignal.timeout(2000)`, fixed User-Agent, every error caught and logged once; a no-op when unset | `server/analytics/send.test.ts` **New** (timeout, refused connection, 500, unset URL, UA not matched by `isbot`) |
| `server/config.ts` | `serverConfig` (`:30`) | `UMAMI_INTERNAL_URL`, server-side website id | `server/config.test.ts` |
| `test-support/analytics.ts` **New** | `captureAnalytics()` | Records sends for later parts' tests | — |
| `apps/web/package.json`, `pnpm-lock.yaml` | devDependencies | `isbot` | — |
| `docs/ops/coolify-vps.md` | env table `:109` | `UMAMI_INTERNAL_URL` | — |

Gate boxes: **No personal data** (unit half, seen red); the timeout half of **Server send never
fails a request**.

**Preview walk:** nothing on screen. Verify with the unit tests; on the preview, Umami shows
nothing new yet.

## Part 2 — Identity and the first-party script (~22 files)

**Theme.** Decisions 1, 2, 11, 13 and the client half of 7. One part because all of it changes
the layout's one tag. The distinct id and identify data, the script and collect endpoint served
from our origin through a rewrite, Umami's origin out of `script-src` and `connect-src`, Do Not
Track **and** Global Privacy Control, the client `track()`, the five client events, and the
`/security` sentence. Not the console (part 5).

Umami's tracker honours `data-do-not-track` by checking Do Not Track only, not Global Privacy
Control. So the script is mounted by a small client component that mounts nothing when either is
set, rather than by the layout directly.

| File | Entry point | Change | Test |
|---|---|---|---|
| `server/analytics/distinctId.ts` **New** | `distinctIdFor(userId)` | `HMAC-SHA256(UMAMI_ID_SECRET, id)`, first 32 hex chars; `null` without the secret | `server/analytics/distinctId.test.ts` **New** (stable, 32 hex, never the raw id) |
| `server/analytics/identity.ts` **New** | `identityFor(userId)` | `{ plan, signup_week, ref }`, live-mode plan only, else `free`; `ref` defaults to `direct` | `server/analytics/identity.int.test.ts` **New** (exactly three keys; test-mode plan reads `free`) |
| `app/layout.tsx` | `:107-172` | Reads session, passes distinct id and identity to the mount component; script `src` becomes our first-party path | `app/layout.test.ts` |
| `components/analytics/AnalyticsScript.tsx` **New** | default export | Mounts the Umami script with `data-distinct-id`, `data-do-not-track`, `data-host-url`, then `umami.identify`; mounts nothing under DNT or GPC | `components/analytics/AnalyticsScript.test.tsx` **New** |
| `next.config.ts` | `:12-24`, `:58`, `:91`, new `rewrites()` | Rewrites the neutral script and collect paths to `UMAMI_INTERNAL_URL`; Umami's origin leaves `script-src` and `connect-src` | `next.config.test.ts` |
| `lib/analytics.ts` **New** | `track(name, data)` | Typed by `ClientEvent`; a no-op without `window.umami` | `lib/analytics.test.ts` **New** |
| `components/home/HomeScreen.tsx` | New-trip flow | `new-trip-step {step}` | `components/home/HomeScreen.test.tsx` |
| `components/front/LandingScreen.tsx`, `LandingPricing.tsx`, `components/plans/PlansScreen.tsx` | CTAs | `cta-click {where}` | `components/front/LandingPricing.test.tsx` |
| `components/demo/DemoTripScreen.tsx` | mount | `demo-opened {slug}` | `components/demo/DemoTripScreen.test.tsx` |
| `components/playbooks/DiscoverScreen.tsx` | search submit | `discover-search` | `components/playbooks/DiscoverScreen.test.tsx` |
| `components/install/InstallNudge.tsx` / `lib/useInstallPrompt.ts` | outcome | `install-prompt {outcome}` | `components/install/InstallNudge.test.tsx` |
| `components/front/SecurityScreen.tsx` | measurement paragraph | One sentence; never names Umami (M64 D10's barred list) | `components/front/SecurityScreen.test.tsx` |
| `e2e/m65-do-not-track.spec.ts` **New** | — | Stubbed script on the first-party path; DNT and GPC each send nothing | itself (`test:e2e:ci-like`) |
| `server/config.ts`, `docs/ops/coolify-vps.md` | env | `UMAMI_ID_SECRET`; Umami's `TRACKER_SCRIPT_NAME`, `COLLECT_API_ENDPOINT` | `server/config.test.ts` |

Gate boxes: **Identity** (unit), **Do Not Track** (e2e), **First-party script** (unit; production
by hand).

**Preview walk:** nothing changes on screen. Sign in on the preview, open dev tools: the script
loads from `preview…caesura.today/<neutral>.js`, collect posts go to our origin, and the tag
carries a 32-hex `data-distinct-id` that is not your account id. Turn on GPC (or DNT): no script
and no collect request. Read `/security` for the new sentence.

## Part 3 — Server events at their call sites (~16 files)

**Theme.** The server half of decision 7: `signup`, `trip-created`, `playbook-added`,
`playbook-published`, `notebook-shared`, `invite-accepted`, each sent through part 1's sender
with part 2's distinct id. Includes the integration test that a signup still succeeds with Umami
down. `trip-created` takes its `source` from an optional, validated body field on
`POST /api/trips`; duplicate and clone send nothing (they are not in decision 7's list).

| File | Entry point | Change | Test |
|---|---|---|---|
| `server/users.ts` | `recordSignIn` `:497-499` | `signup {ref}` for a new row only | `server/users.signupRef.int.test.ts` (and Umami down → sign-in still succeeds; **parity, written red first:** the captured `signup` event's `ref` equals the stored `users.signup_ref` for a direct signup and a ref'd signup) |
| `app/api/trips/route.ts` | `CreateTripBody` `:30`, `POST` `:35` | Optional `source` (`blank`, `picker`, `playbook`, `assistant`); `trip-created` | `app/api/trips/route.int.test.ts` |
| `lib/apiClient.ts` | `createTrip` `:160` | Passes `source` | — |
| `components/home/newTripSubmit.ts`, `lib/addDayToNewTrip.ts`, `components/assistant/BeyondTripAssistant.tsx` | `createTrip` calls | Name their source | `components/home/HomeScreen.test.tsx` |
| `app/api/v1/trips/route.ts`, `app/api/v1/trips/import/route.ts` | `POST` | `trip-created {source: api / import}` | `server/public-api/export.int.test.ts` |
| `server/assistant/tools/playbook.ts` | `startTripWithPlaybookTool` `:206` | `trip-created {source: assistant}` | its existing tool test |
| `server/savedDays.ts` | `insertSavedDay` `:1305`, `setSavedDayVisibility` `:714` | `playbook-added {days}`; `playbook-published {days}` on going public | `app/api/trips/[tripId]/saved-days/[savedDayId]/route.int.test.ts`, `app/api/saved-days/[savedDayId]/publish/route.int.test.ts` |
| `server/access/pageShares.ts` | `createPageShare` `:60` | `notebook-shared` | `app/api/trips/[tripId]/pages/[pageId]/shares/route.int.test.ts` |
| `server/access/invites.ts` | `acceptInvite` `:262` | `invite-accepted` | `server/access/invites.int.test.ts` |
| `docs/contracts/CHANGELOG.md` | — | `POST /api/trips` optional `source` | — |

Gate boxes: the signup half of **Server send never fails a request** and the test half of **Parity** (integration).

**Preview walk:** nothing on screen. Create a trip from the picker and from a Playbook, add a
Playbook day, publish one, make a notebook public, accept an invite; each appears in the
preview's Umami website under *Events* with the right name and properties (if the preview is
wired to an Umami website; otherwise read the captured sends in the integration tests).

## Part 4 — Stripe sends and refunds (~8 files)

**Theme.** Decisions 5 and 6. After `applyStripeEvent` applies a newly claimed **live** event,
send `payment`, `subscription-started`, `plan-changed` or `subscription-canceled`. A replay sends
nothing; test mode sends nothing. `charge.refunded` joins `HANDLED` on a new path that is
claimed and recorded in `billing_events` and changes no state, and sends `refund` with negative
`revenue`. A webhook with Umami down still answers 200.

| File | Entry point | Change | Test |
|---|---|---|---|
| `server/analytics/stripe.ts` **New** | `analyticsForStripeEvent(event, account)` | Pure map from a Stripe event to a `ServerEvent` or `null`; amounts in major units | `server/analytics/stripe.test.ts` **New** |
| `server/billing/webhook.ts` | `HANDLED` `:68-75`, `claimEvent` `:115`, `applyStripeEvent` `:431` | `charge.refunded` as claimed, recorded, no state change; send after apply, live only | `server/billing/webhook.int.test.ts` (one `payment`; replay none; test mode none; refund negative with subscriptions unchanged; Umami down → 200) |
| `app/api/stripe/webhook/route.ts` | `:94` | Passes the verified mode through, if the module does not have it | `server/billing/webhook.int.test.ts` |
| `server/billing/soleWriter.test.ts` | — | Stays green; extend only if the refund path needs naming | itself |
| `docs/guidelines/billing-without-spending-money.md` | — | How to see a `refund` (and that test mode sends nothing) | — |
| `docs/ops/coolify-vps.md` | — | Stripe's live endpoint must subscribe to `charge.refunded` (a dashboard step for Mitchell) | — |

Gate boxes: **Stripe** (integration), the webhook half of **Server send never fails a
request**.

**Preview walk:** nothing on screen. With Stripe test mode on the preview, a checkout sends
nothing to Umami (that is the test). Verify with the integration tests; live is checked on
production in the walk.

## Part 5 — Analytics tab and boards (~16 files)

**Theme.** Decisions 4, 8, 9, 12 and 14. The console's 8th tab, *Analytics*, after *Discover
rank*: four stacked sections (Growth, Revenue, Library, Search), each an iframe of its board's
view-only share link plus *Open in Umami*. Share URLs come from `UMAMI_BOARD_SHARE_URLS` and
render only behind `requireAdmin`. `frame-src` gains Umami's origin **on `/admin` only**. The
account page's *View in Umami* button opens that account's sessions in a new tab. The boards
themselves are built by hand in Umami from `docs/ops/analytics.md`.

| File | Entry point | Change | Test |
|---|---|---|---|
| `components/admin/consoleTab.ts` | `CONSOLE_TABS` `:9-15` | `{ value: "analytics", label: "Analytics" }` last | `components/admin/consoleTab.test.ts` |
| `components/admin/AnalyticsTab.tsx` **New** | default export | Four sections, embed + *Open in Umami*; an unset board says so | `components/admin/AnalyticsTab.test.tsx` **New** |
| `server/analytics/boards.ts` **New** | `boardShareUrls()` | Parses `UMAMI_BOARD_SHARE_URLS` (four named URLs) | `server/analytics/boards.test.ts` **New** |
| `app/admin/page.tsx` | tab switch | Renders the tab | `app/admin/admin.console.test.ts` (404 to a non-admin, as the other tabs) |
| `next.config.ts` | `headers()` `:209` | A `/admin/:path*` CSP with Umami's origin in `frame-src` | `next.config.test.ts` |
| `server/admin/accountDetail.ts`, `components/admin/AccountPage.tsx` | account detail | `umamiUrl` from `distinctIdFor`; *View in Umami* button, new tab | `components/admin/AccountPage.test.tsx` |
| `components/admin/ConsoleTabs.tsx` | strip | Fits eight tabs (phone width) | `components/admin/ConsoleTabs.test.tsx` |
| `e2e/m36-operator-console.spec.ts` | — | Only if it counts tabs | itself |
| `server/config.ts` | `serverConfig` | `UMAMI_BOARD_SHARE_URLS`, `UMAMI_PUBLIC_URL` | `server/config.test.ts` |
| `docs/ops/analytics.md` **New** | — | Each board line by line (decision 8), the event list, the identity properties | — |
| `docs/ops/coolify-vps.md` | *Umami* `:379` | Pin to a 3.5 tag; `ALLOWED_FRAME_URLS=https://caesura.today`; `TRACKER_SCRIPT_NAME`, `COLLECT_API_ENDPOINT`; MCP on and read-only behind an API key kept in Mitchell's connector; replay and error tracking off | — |

Gate box: the console half of **Boards** (integration); the boards themselves by hand on
production.

**Preview walk:** sign in as an operator, open `/admin?tab=analytics`: four sections in order,
each embedding its board (or saying it is not configured) with *Open in Umami* opening a new tab.
Open an account from *Users*: *View in Umami* opens that visitor in a new tab. As a non-admin,
`/admin?tab=analytics` is a 404.

## Part 6 — Search performance (~14 files)

**Theme.** Decisions 16 and 17. A Search Console client on a service-account key, the page-kind
grouping in one tested function, a report cached 6 hours in Redis (expendable, ADR-059), and the
*Search performance* section under Search: 28 days vs the prior 28 (clicks, impressions, CTR,
position), a weekly line with SEO release markers read from Umami's annotations, top queries,
top pages, pages by kind. On any Google error or a missing key it reads *Search Console
unavailable* and the tab still renders. The deploy workflow posts an Umami annotation for a
deploy whose PR carries `seo`, and never fails the deploy.

| File | Entry point | Change | Test |
|---|---|---|---|
| `server/searchConsole/client.ts` **New** | `querySearchAnalytics(req)` | Service-account JWT (RS256 with `node:crypto`, no new dependency) → token → `searchanalytics.query` for `sc-domain:caesura.today` | `server/searchConsole/client.test.ts` **New** |
| `server/searchConsole/pageKind.ts` **New** | `pageKindOf(url)` | country, city, tag, Playbook, trip length, home, other, from the routes under `app/playbooks/` | `server/searchConsole/pageKind.test.ts` **New** (a known URL of each kind) |
| `server/searchConsole/report.ts` **New** | `searchPerformance()` | The five parts of the section; 6-hour cache; `{ unavailable: true }` on error | `server/searchConsole/report.int.test.ts` **New** |
| `server/analytics/annotations.ts` **New** | `seoReleaseMarkers()` | Reads Umami annotations with `UMAMI_API_KEY`; empty on error | `server/analytics/annotations.test.ts` **New** |
| `components/admin/SearchPerformance.tsx` **New** | default export | The section; *Search Console unavailable* state; charts on the console's existing chart library | `components/admin/SearchPerformance.test.tsx` **New** |
| `components/admin/AnalyticsTab.tsx`, `app/admin/page.tsx` | Search section | Mount the section | `app/admin/admin.console.test.ts` (404 to a non-admin; Google error → unavailable, tab renders) |
| `server/config.ts` | `serverConfig` | `GSC_SERVICE_ACCOUNT_JSON`, `UMAMI_API_KEY` | `server/config.test.ts` |
| `.github/workflows/deploy-production.yml` | after deploy | Find the merge commit's PR; if labelled `seo`, `POST /api/websites/:id/annotations {date, note: title}`; `continue-on-error` | by hand (gate) |
| `docs/ops/analytics.md`, `docs/ops/coolify-vps.md` | — | The service account (restricted user on the property), the `seo` label, the `UMAMI_API_KEY` secret | — |

Ops steps for Mitchell, named in the PR body: create the `seo` label (`gh label create seo`; none
exists), add the service account to the property as a restricted user, set
`GSC_SERVICE_ACCOUNT_JSON` in Coolify, and `UMAMI_API_KEY` in Coolify and GitHub secrets.

Gate box: **Search performance** (unit and integration; the annotation by hand).

**Preview walk:** as an operator, `/admin?tab=analytics`, scroll past the Search board to
*Search performance*: four figures with their change, the weekly line, top queries, top pages,
pages by kind. With the key unset on the preview it reads *Search Console unavailable* and the
boards above still render.

## Part 7 — Signups by channel moves to Umami (top of the stack, ~6 files)

**Theme.** Decision 10. Delete the table and the script. No production window: parity is the
integration test in part 3 (see its table) plus the walk. `users.signup_ref` stays (ADR-079).
Branches from part 6's head; its PR targets part 6's branch. The parity test lives in part 3
because that part adds the `signup` event and already owns `server/users.signupRef.int.test.ts`;
part 7 then only removes that file's `signupsByRef` block, so the two parts do not both write
the same new test.

| File | Entry point | Change | Test |
|---|---|---|---|
| `components/admin/SignupsByRefTable.tsx`, `.test.tsx` | — | Deleted | — |
| `app/admin/page.tsx` | `:11`, `:217` | Import and render removed | `app/admin/admin.console.test.ts` |
| `server/entitlements/admin.ts` | `:787-806`, `:906` | `signups` field and `signupsByRef` removed | `server/users.signupRef.int.test.ts` (its `signupsByRef` block `:63` removed; the `signup_ref` tests stay) |
| `scripts/signups-by-ref.mjs`, root `package.json:18` | — | Deleted | — |

Gate box: **Parity** (the deletion half; the test is part 3's).

**Preview walk:** as an operator, *Users* no longer shows *Signups by channel*; the Growth board
in *Analytics* shows signups by channel instead.

## Gate

The exit gate is the milestone file's. Unit and integration boxes read CI on the top part's
(part 7's) head once it is ready against `main`; **Do Not Track** reads `e2e/m65-do-not-track.spec.ts`
in that run. **First-party script**, **Boards** and the annotation are checked by hand on
production after merge. **Parity** reads part 3's integration test and part 7's deletion. The **[walk]** is on production,
after the stack merges: two devices as one visitor, *View in Umami*, a live payment and a refund on the
Revenue board, a question through Umami's MCP server, and *Search performance* by page kind with
a marker for the last SEO release, then 2-3 throwaway signups through different `?ref=` links, each seen in Umami with the right ref.
