# M69 plan — A trip reads without signal, and a cover goes where you put it

Milestone: `docs/milestones/M69-a-trip-reads-without-signal.md` (decisions D1–D16, answered 2026-12-20). ADRs: `docs/architecture/ADR-098-offline-is-a-property-of-the-read-and-write-path.md`, `docs/architecture/ADR-099-every-browser-request-goes-through-one-send-optimistic-by-default.md`.
Part 0 is the prose-only tracking PR on `claude/trusting-mayer-amgk19`; it merges last.
Deleted at gate close (`docs/plans/README.md`).

Paths are relative to `apps/web/src/` unless they start with `packages/`, `apps/` or `docs/`.
Line numbers are from `main` at `03908fd`, so treat them as a starting point, not as fact.
**New** marks a file that does not exist yet.

## Order

| Part | Branch | Depends on | Can run beside |
|---|---|---|---|
| 1 Day-cover Reposition | `claude/m69-part1-day-cover-reposition` | — | — |
| 2 Paste an image link | `claude/m69-part2-cover-from-a-link` | 1 (stacked; same cover routes and `apiClient` cover block) | — |
| 3 One `send()`, the wall tightened | `claude/m69-part3-one-send` | 2 (stacked; moves part 2's new client calls too) | — |
| 4 Account, sign-in, app lock onto `send()` | `claude/m69-part4-account-calls` | 3 | — |
| 5 Admin, plans, OAuth and the rest; wall at zero | `claude/m69-part5-remaining-calls` | 4 | — |
| 6 Optimistic by default | `claude/m69-part6-optimistic` | 5 | — |
| 7 Read cache keeps a device copy | `claude/m69-part7-device-copy` | 6 | — |
| 8 Fill on open, offline bar | `claude/m69-part8-fill-and-bar` | 7 | — |
| 9 Offline trip router | `claude/m69-part9-offline-router` | 8 | — |
| 10 Outbox, conflict bar, read-only board | `claude/m69-part10-outbox-and-conflicts` | 9 | — |

One stack: part 1 branches from `main` and its PR targets `main`; part K+1 branches from part
K's head and its PR targets part K's branch (`plan-a-milestone` step 5). Files more than one part touches:
- `lib/apiClient.ts`: part 1 (day position fn), part 2 (`setUrl` fns), part 3 (every `fetch(` onto `send()`), part 6 (optimistic writes), part 10 (write families).
- `lib/net.ts`: created in part 3; optimism in part 6; the outbox hook in part 10.
- `apps/web/eslint.config.mjs` and `scripts/check-lint-wall.mjs`: part 3 (tighten), part 5 (disable count to zero).
- `app/api/saved-days/[savedDayId]/cover/route.ts` and `app/api/trips/[tripId]/cover/route.ts`: part 1 (PATCH), part 2 (PUT url body).
- `components/playbooks/SharedDayScreen.tsx`: part 1 (menu), part 2 (`CoverApi.setUrl`).
- `lib/queryCache.ts`: part 3 (`beginWrite`/`endWrite` called from `send()`), part 6 (apply and roll back), part 7 (the device copy).
- `components/pages/PageScreen.tsx`: part 6 (optimistic page writes), part 7 (direct reads into `cachedRead`), part 10 (queued commits).

Facts the parts share (the survey, 2026-12-20):
- **No migration.** `saved_day_covers` and `trip_covers` both spread `coverColumns()` (`server/db/schema.ts:998-1022`, `:1618-1628`), including `position` (0-100, default 50) and url-cover columns, from 0068.
- **A new photo resets the position to 50** already, for trips and days: `server/coverRows.ts:132-150` (`coverValues`), url covers `input.position ?? 50` (`:172`).
- **ADR-081's safe fetch exists**: `server/external/remoteImage/guard.ts` (`assertPublicAddress` :101, `guardedLookup` :124), `fetchImage.ts` (`fetchRemoteImage` :156); setters `server/tripCovers.ts:59`, `server/savedDayCovers.ts:72`. A refusal is a 422 `cover-url-rejected` with a reason. Int tests run behind `src/test-support/networkGuard.setup.ts`, so the fetcher is stubbed in tests, never reaching the internet.
- **`SetUrlCoverBody` is not in contracts.** It is defined twice locally (`app/api/v1/trips/[tripId]/cover/route.ts:14`, `app/api/v1/playbooks/[playbookId]/cover/route.ts:24`). Part 2 moves it into `packages/contracts/src/cover.ts` and logs it in `docs/contracts/CHANGELOG.md`.
- **Quotas:** `server/quota.ts` (`consumeQuota` :715, `quotaRefusal` :1102, precedent `unsplashPickQuota` :625).
- **Reads:** nearly all trip and notebook reads go through `cachedRead` (`lib/queryCache.ts:264`) with keys from `lib/queryKeys.ts` (`tripKeys` :21, `coverKeys` :53). Exceptions: `PageScreen.tsx:614` (`fetchPageView` + `fetchTripDetail`, uncached; `fetchPageView` has no key) and `:780` (`fetchPage` refetch). Poll reads (`TripProvider.tsx:303`, `:334`) may simply fail offline.
- **Browser calls (ADR-099):** about 122. The three client modules hold 89 (`lib/apiClient.ts` 74: 32 read, 41 write, `callPoll` :548 both; `lib/pagesClient.ts` 11: 6/5; `lib/savedNotebooksClient.ts` 4: 1/3). Shared helpers `apiUrl` :125, `networkError` :138, `refusal` :149. 33 more sit in 25 files, each behind an `eslint-disable-next-line no-restricted-globals` (listed in parts 4 and 5). No `EventSource`, `WebSocket` or real `sendBeacon` exists. `lib/linkPreview.ts:40` is server-only in practice (used by `generateMetadata`) but has no `server-only` import.
- **The fetch wall exists:** `apps/web/eslint.config.mjs:703-747` (*THE FETCH WALL*, KI-2026-09-05-q) bans the `fetch` global in `src/**`, ignoring server, `app/api`, `.well-known`, the three client modules, tests, test-support and mocks. `scripts/check-lint-wall.mjs:975-983` (`fetchWallFixture`, test `scripts/__tests__/check-lint-wall.test.mjs`) proves it, run from the root `pnpm lint`.
- **Export totality tests:** `lib/apiClient.test.ts:687` ("no helper ever rejects", `import *` at :4) and `lib/pagesClient.test.ts:5`. They must keep passing through `send()`.
- **The shared notice:** `components/SaveLight.tsx` (`SaveLightProvider` :44, `usePublishSaveState` :56, `SaveLightMark` :92, "Couldn't save — N not sent" :123, with retry); provider at `app/layout.tsx:175`, mark at `AppHeader.tsx:31`; `TripProvider.tsx:1078` and `PageScreen.tsx` already publish to it.
- **Keepalive flushes:** `TripProvider.tsx` `flushOnPageHide` :759 (`sendTripUnits` keepalive :776, listener :803); `queueDrain.ts` `sendUnit` :20-24, `flushHeld` :79 (:83), listener :58; `useEditSession.ts` `onPageHide` :227 → `PageScreen.tsx:734` `updatePage(..., { keepalive })` → `pagesClient.ts:236` (:240); `sendTripUnits`' own fetch `apiClient.ts:357`. They go through `send()` with `keepalive`, never through the outbox.
- **Writes, by kind (for part 6):** COVER: `setTripCover` :1014, `setTripCoverPosition` :1019, `clearTripCover` :1033, `setSavedDayCover` :1052, `clearSavedDayCover` :1057 (+ part 1's day position fn; key `coverKeys`). PAGE: `updatePage` :222 (`tripKeys.page`, `tripKeys.pages`), `deletePage` :252, `resetPageToDefault` :282, `restorePageVersion` :293, `addMissingDefaultNotebooks` :271 (server computes the result: own `apply` or opt out). TRIP: `leaveTrip` :413, `createTripInvite` :591, `revokeTripInvite` :611, `setTravelling` :659, `changeMemberRole` :664, `removeMember` :673, `updateGuest` :746, `removeGuest` :754, `linkGuest` :762, `unlinkGuest` :767, `resolveSuggestionChange` :882, `acceptSuggestionChanges` :909, `restoreTripSnapshot` :1125, `insertSavedDay` :1359. UNITS (own queue, opted out): `sendTripCommand` :289, `sendTripCommandBatch` :327, `sendTripUnits` :341. Never optimistic: creates needing an id (`createTrip` :165, `duplicateTrip` :382, `createGuest` :741, `acceptInvite` :807, `createTripShare` :1151, `cloneSharedTrip` :1194, `createSavedDay` :1328, `createPage` :203, `createPageShare` :179, `instantiateSavedNotebook` :55), assistant (`askAssistant` :2118, `stopAsk` :2228, `postTurnOutcome` :2281, `applyAssistantProposal` :2310), admin (`actOnReport` :1709), and every account, auth, money and admin write in parts 4–5. OTHER (chat, polls, snapshots, reviews, publish, preferences): opted out with *not yet converted* in M69.
- **Read-only board exists:** `lib/tripRole.ts:54` (`boardMode`), `TripProvider.tsx:361-362` (`readOnly`, `canEditBoard`), dispatch gate `:653`, exposed `:1040`. Offline folds into `readOnly`.
- **Stale page writes are already refused:** `PATCH /api/trips/[tripId]/pages/[pageId]` answers 409 `code: "page-changed"` (`route.ts:82`, raised `server/pageCommands.ts:158`; `PAGE_CHANGED_CODE` `packages/contracts/src/pages.ts:492`), and `PageScreen.tsx:736` already handles it ("offers mine", `PageScreen.test.tsx:1932`, `:1992`). Part 10 generalises that path into the outbox and `ConflictBar`.
- **Trip phase:** `packages/pages/src/now.ts` (`SOON_DAYS = 3` :19, `tripNow` :54, phases `planning|soon|underway|ended`). The 3-day window of D3 reuses it.
- **Trip routes:** `app/(app)/trips/[tripId]/(board)/page.tsx` (server seed via `lib/tripFirstData.ts`), `pages/page.tsx` (`NotebookScreen`), `pages/[pageId]/page.tsx` (`PageScreen`). No `layout.tsx` under `trips/` or `[tripId]`. `next.config.ts` sets no `staleTimes`.
- **Service worker:** `public/sw.js` has install/activate only; `lib/serviceWorker.test.ts:45` fails on a fetch listener; registration is production-only (`components/ServiceWorkerRegistration.tsx:20`). Offline e2e must assert `navigator.serviceWorker.controller !== null` (M39 `:155-159`), so it runs in the ci-like lane (production build).
- **IndexedDB:** no `fake-indexeddb`, `idb` or `idb-keyval` in any `package.json`; jsdom 29 has no IndexedDB. Part 7 adds `fake-indexeddb` as a dev dependency for one adapter test and puts an in-memory adapter behind the store interface for the rest.
- **`lib/useOnline.ts:22`** (`useOnline`) exists, used by `useDayReviews.ts` and `useAiEntitled.ts`; no test.

## Part 1 — Reposition on a playbook day's cover (~9 files)

**Theme.** D8. *Reposition* joins the day band's menu on every viewport, reusing the trip band's slider. No contract change (the body is `SetCoverPositionBody`, `packages/contracts/src/cover.ts:113`).

| File | Entry point | Change | Test |
|---|---|---|---|
| `app/api/saved-days/[savedDayId]/cover/route.ts` | GET :20, PUT :31, DELETE :41 | **New** `PATCH` mirroring the trip route's PATCH :44: author check (`requireSavedDayAuthor`), `SetCoverPositionBody`, `null` → `no-cover` | same folder `route.int.test.ts` |
| `server/savedDayCovers.ts` | `setSavedDayCoverPosition` :97 | reuse as is (check that it clears the library cache) | `server/savedDayCovers.int.test.ts` |
| `lib/apiClient.ts` | beside `setTripCoverPosition` :1019 and the saved-day block :1038-1060 | **New** `setSavedDayCoverPosition` | `lib/apiClient.test.ts` |
| `components/trip/cover/RepositionCover.tsx` → `components/cover/RepositionCover.tsx` | `RepositionCover` :48, `dragToPosition` :13 | move to the shared folder (importers: `TripCoverBanner.tsx:12`, its test :4) | `components/cover/RepositionCover.test.tsx` (moved) |
| `components/trip/cover/TripCoverBanner.tsx` | `TripCoverBanner` :72 | import path only | — |
| `components/playbooks/SharedDayScreen.tsx` | `CoverBand` :1321, `actions` :1352, author handler :583-600 | add `"reposition"`; lay `RepositionCover` over the band; save through the new client fn; prime `coverKeys` | `components/playbooks/SharedDayScreen.test.tsx` (describe "a day's cover" :1714; replace the :1745 "no Reposition" assertion) |
| `components/cover/CoverMenu.tsx` | `CoverAction` :17 (already has `"reposition"`) | none expected | **new** `components/cover/CoverMenu.test.tsx` only if the menu changes |
| `apps/web/e2e/m37-playbook-cover.spec.ts` or **new** `apps/web/e2e/m69-day-cover-reposition.spec.ts` | model: `apps/web/e2e/m49-cover-reposition.spec.ts` :96, :142 | drag + save + reload + Discover card; keyboard + Esc sends no PATCH; a 390px phone drag (m37 :101 is the phone precedent) | itself |

Gate boxes: *Day Reposition (e2e)*, *No day Reposition on a phone*.

**Preview walk:** sign in as a playbook's author, open the day, hover the cover band → *Edit cover* → *Reposition*, drag, *Save position*, reload; check its Discover card. Repeat at phone width with a finger drag.

## Part 2 — Paste an image link as a cover (~12 files)

**Theme.** D9–D11. The picker's *Use an image link* mode, for trips and days. The app PUT routes take a url body, call the existing setters, and are limited to 30 an hour per person. The credit and alt text are optional, and the rights line sits under the field. No upload.

| File | Entry point | Change | Test |
|---|---|---|---|
| `packages/contracts/src/cover.ts` | `SetCoverBody` :58, `TripCover` :89 | **New** exported `SetUrlCoverBody` (`url`, `alt`, `credit`); the app PUT body accepts candidate or url | `packages/contracts/test/cover.test.ts` |
| `docs/contracts/CHANGELOG.md` | — | entry for the app routes' url body and the moved schema | — |
| `app/api/v1/trips/[tripId]/cover/route.ts`, `app/api/v1/playbooks/[playbookId]/cover/route.ts` | :14, :24 | import the contracts schema instead of the local copies | their `route.int.test.ts` |
| `app/api/trips/[tripId]/cover/route.ts` | PUT :30 | url body → `setTripCoverFromUrl` (editor), 422 reason passed through, quota | same folder `route.int.test.ts` |
| `app/api/saved-days/[savedDayId]/cover/route.ts` | PUT :31 | url body → `setSavedDayCoverFromUrl` (author), quota | same folder `route.int.test.ts` |
| `server/quota.ts` | beside `unsplashPickQuota` :625 | **New** `coverLinkQuota` (30/hour/person), `quotaRefusal` :1102 | `server/quota.test.ts` |
| `server/coverRoutes.ts` | `coverPick` :93 | **New** sibling `coverFromUrl`, shared by both PUTs | via the route int tests |
| `lib/apiClient.ts` | cover block :1004-1060 | **New** `setTripCoverFromUrl`, `setSavedDayCoverFromUrl` client fns; refusal reasons surfaced | `lib/apiClient.test.ts` |
| `components/cover/CoverPicker.tsx` | `CoverApi` :32, `CoverPicker` :103 | `CoverApi.setUrl`; *Use an image link* mode: link, credit name + link, alt, rights line, *Checking the image…*, inline reasons, Enter submits, Esc closes | **new** `components/cover/CoverPicker.test.tsx` |
| `components/trip/cover/CoverSection.tsx` | `useMemo<CoverApi>` :38 | add `setUrl` | same folder `CoverSection.test.tsx` |
| `components/playbooks/SharedDayScreen.tsx` | `coverApi` :295 | add `setUrl` | `SharedDayScreen.test.tsx` |

Gate boxes: *Paste a link*, *The limit*, part of *Contracts and docs*. The int tests stub `fetchRemoteImage`; no test reaches the internet.

**Preview walk:** on a trip and on a playbook day, *Change cover* → *Use an image link*, paste a public image link with a credit → the cover changes, credit under the band. Paste a link to a web page → *That link isn't an image*, nothing changes.

## Part 3 — One `send()` for the client modules, and the wall tightened (~9 files)

**Theme.** D12, D13, D15; ADR-099 decisions 1, 2 and 4. Every `fetch(` in the three data modules goes through `lib/net.ts`, which takes over `apiUrl`, `networkError`, `refusal` and `beginWrite`/`endWrite`, and takes a `family` on each write. **Behaviour is unchanged**, and the existing client tests must pass as they are. Every write carries `optimistic: false` with a reason, until part 6 brings in the default: either a never-optimistic reason, or *not yet converted (M69 part 6)*. The fetch wall is tightened: only `lib/net.ts` is exempt, and `XMLHttpRequest`, `navigator.sendBeacon`, `EventSource` and `WebSocket` are banned too. `check-lint-wall.mjs` counts the wall's `eslint-disable` lines and refuses any rise above 33.

| File | Entry point | Change | Test |
|---|---|---|---|
| **New** `lib/net.ts` | `send(request, { family?, optimistic?, reason?, keepalive? })` | one choke point for reads, writes, polls and keepalive | **new** `lib/net.test.ts` |
| `lib/apiClient.ts` | 74 `fetch(`; helpers :125, :138, :149; `sendTripUnits` :357 | onto `send()`; helpers move to `net.ts`; each write tagged | `lib/apiClient.test.ts` (totality :687 stays green) |
| `lib/pagesClient.ts` | 11 `fetch(`; `updatePage` :222 (keepalive :240) | onto `send()` | `lib/pagesClient.test.ts` |
| `lib/savedNotebooksClient.ts` | 4 `fetch(` (:13, :24, :44, :55) | onto `send()` | **new** `lib/savedNotebooksClient.test.ts` |
| `lib/queryCache.ts` | `beginWrite` :183, `endWrite` :189 | called from `send()` | `lib/queryCache.test.ts` |
| `apps/web/eslint.config.mjs` | THE FETCH WALL :703-747 | only `lib/net.ts` exempt; ban the four other globals | via `check-lint-wall` |
| `scripts/check-lint-wall.mjs` | `fetchWallFixture` :975-983 | fixtures for the new globals; count wall disables, refuse more than 33 | `scripts/__tests__/check-lint-wall.test.mjs` |
| **New** `lib/net.optOuts.test.ts` | — | pins every `optimistic: false` write with its reason; fails on an unlisted one | itself |

Red first: a fixture with a raw `fetch` in `lib/apiClient.ts` (no longer exempt) and one with `new XMLHttpRequest()` both fail the wall check; an unlisted opt-out fails the pin test. **Preview walk:** nothing on screen; the trip and notebook flows behave as before (CI's e2e is the proof).

## Part 4 — Account, sign-in, the app lock and analytics onto `send()` (~14 source files)

**Theme.** D12. Mechanical; behaviour unchanged. Each call loses its `eslint-disable` line, and each write carries `optimistic: false` with a never-optimistic reason (money, auth, tokens, account). The wall's disable count falls by 20, leaving 13.

| File | Entry point (call) | Test |
|---|---|---|
| `components/account/AccountScreen.tsx` | :101 GET plan | `AccountScreen.test.tsx`, `AccountScreen.security.test.tsx` |
| `components/account/CloseAccountSection.tsx` | :49 POST close | `CloseAccountSection.test.tsx` |
| `components/account/ConnectedAppsSection.tsx` | :74 GET, :92 DELETE | `ConnectedAppsSection.test.tsx` |
| `components/account/FreshCheckOnDemand.tsx` | :29 GET factors | **new** `FreshCheckOnDemand.test.tsx` only if behaviour needs it |
| `components/account/PlanSection.tsx` | :186 GET, :217 POST portal | `PlanSection.test.tsx` |
| `components/account/TokensSection.tsx` | :199 GET, :228 POST, :306 DELETE | `TokensSection.test.tsx` |
| `components/account/TwoStepSection.tsx` | :154 GET, :247 PATCH | `TwoStepSection.test.tsx` |
| `components/account/useReferralLink.ts` | :23 POST, :67 GET | `useReferralLink.test.tsx` |
| `components/account/useSessionUser.ts` | :163 GET session | `useSessionUser.test.tsx` |
| `components/PwaLockGate.tsx` | :56 GET factors | `PwaLockGate.test.tsx` |
| `lib/mfaClient.ts` | :12 shared POST/DELETE | `lib/mfaClient.test.ts` |
| `lib/pwaLock.ts` | :158 POST verify | `lib/pwaLock.test.ts` |
| `lib/useAiEntitled.ts` | :30 GET plan | `lib/useAiEntitled.test.tsx` |
| `lib/analytics.ts` | :50 GET identity | `lib/analytics.test.ts` |
| `lib/net.optOuts.test.ts` | — | the new opt-outs listed |

Red first: the disable-count check's new ceiling, seen red with one disable left in place. **Preview walk:** Account → plan, tokens, two-step and connected apps load and act as before; the app lock unlocks.

## Part 5 — Admin, plans, OAuth consent and the rest onto `send()`; the wall at zero (~11 source files)

**Theme.** D12, D13. Mechanical; behaviour unchanged. The last 13 disables go. `lib/linkPreview.ts` gains `import "server-only"`, since it is not a browser call. `check-lint-wall.mjs` now refuses **any** wall disable, so the count is zero.

| File | Entry point (call) | Test |
|---|---|---|
| `components/admin/AccountGrants.tsx` | :78 DELETE grants | **new** `AccountGrants.test.tsx` only if needed |
| `components/admin/AccountMfaReset.tsx` | :60 POST | `AccountMfaReset.test.tsx` |
| `components/admin/AccountTestMode.tsx` | :48 PUT | `AccountTestMode.test.tsx` |
| `components/admin/AgentsTab.tsx` | :80 PUT/DELETE | `AgentsTab.test.tsx` |
| `components/admin/GrantForm.tsx` | :77 POST | **new** `GrantForm.test.tsx` only if needed |
| `components/plans/PlansScreen.tsx` | :174 GET, :309 GET, :327 POST change | `PlansScreen.test.tsx` |
| `components/oauth/ConsentScreen.tsx` | :122 POST authorize | `ConsentScreen.test.tsx` |
| `components/board/LocationInput.tsx` | :58 GET geocode | `LocationInput.test.tsx` |
| `components/home/ImportTripButton.tsx` | :80 POST import | `ImportTripButton.test.tsx` |
| `components/access/useInviteJoin.ts` | :55 HEAD invite page | **new** `useInviteJoin.test.ts` only if needed |
| `lib/linkPreview.ts` | :40 | `import "server-only"` (out of the wall's scope) |
| `scripts/check-lint-wall.mjs` | disable count | zero allowed | `scripts/__tests__/check-lint-wall.test.mjs` |

Gate box: *One handler, enforced*. **Preview walk:** the operator console's grants, test mode and agents tabs; Plans → change plan as far as Stripe's page (no charge, `docs/guidelines/billing-without-spending-money.md`); connecting an app shows the consent screen; New trip's location search; importing a trip file.

## Part 6 — Optimistic by default (~12 files)

**Theme.** D14, D15, D16; ADR-099 decisions 3–5. `send()` gets the optimistic default. A write names its `affects` keys, and `send()` applies to the cached reads at once: the sent fields merged in by default, or a write's own `apply`. Confirmation runs in the background. A refusal or a network failure replays the surviving writes rather than restoring a snapshot, and reports to `SaveLight` with Retry. COVER, PAGE and TRIP writes drop their *not yet converted* tag; a write with no cached read keeps an opt-out with that reason. UNITS stay opted out (own queue, ADR-066). Every write sends a minted `Idempotency-Key`.

| File | Entry point | Change | Test |
|---|---|---|---|
| `lib/net.ts` | `send()` | optimistic default, `affects`, `apply`, rollback by replay, `Idempotency-Key` | `lib/net.test.ts` |
| `lib/queryCache.ts` | `primeCached` :346, `subscribeQueryCache` :91 | optimistic layer over cached entries; rollback | `lib/queryCache.test.ts` |
| `components/SaveLight.tsx` | `usePublishSaveState` :56, mark :92 | accepts `send()`'s failures; *Couldn't save · Retry* | **new** `components/SaveLight.test.tsx` (or the existing one) |
| `lib/apiClient.ts` | COVER and TRIP writes (shared facts) | `affects` + default merge or own `apply` | `lib/apiClient.test.ts` |
| `lib/pagesClient.ts` | PAGE writes | `affects`; `reset`/`restore`/`addMissing` take an own `apply` or keep an opt-out | `lib/pagesClient.test.ts` |
| `components/trip/cover/TripCoverBanner.tsx`, `components/playbooks/SharedDayScreen.tsx`, `components/trip/cover/CoverSection.tsx` | cover callers | drop local waiting where `send()` now applies | `SharedDayScreen.test.tsx`, `CoverSection.test.tsx` |
| `components/pages/PageScreen.tsx` | `updatePage` call :734 | keepalive flush still bypasses optimism | `components/pages/PageScreen.test.tsx` |
| `lib/net.optOuts.test.ts` | — | the list shrinks to never-optimistic and *no cached read* entries | itself |

Gate boxes: *Optimistic by default*, *Covers are optimistic*, *The opt-out list is pinned*. **Preview walk:** with devtools throttled to Slow 3G, reposition a cover: it moves at once. Block the request: it snaps back and the save light says *Couldn't save · Retry*; Retry saves it. Rename a member's role and toggle *travelling*: both show at once.

## Part 7 — The read cache keeps a copy on the device (~12 files)

**Theme.** D3, D6, ADR-098 decisions 1, 4 and 6. The IndexedDB store under `cachedRead`, the policy table, the offline-status store, the sign-out and wrong-account wipe, and the drop on 403/404. It also routes `PageScreen`'s direct reads through `cachedRead`. Nothing is filled on open yet (part 8), and nothing on screen changes.

| File | Entry point | Change | Test |
|---|---|---|---|
| **New** `lib/offline/store.ts` | `openDeviceStore(accountKey)`, adapter interface | IndexedDB adapter + in-memory adapter; entries carry `schemaVersion`, re-parsed with contracts' zod schemas on read | **new** `lib/offline/store.test.ts` (fake-indexeddb) |
| **New** `lib/offline/policy.ts` | `offlinePolicy`, `policyFor(key)` | rows per key family: persist, warm, writes `queue`/`refuse`; the trip window from `packages/pages/src/now.ts` `tripNow` :54 | **new** `lib/offline/policy.test.ts` (the *one policy row is enough* box) |
| **New** `lib/offline/status.ts` | `offlineStatus` store, `savedAt` per trip | for the bar (part 8) | **new** `lib/offline/status.test.ts` |
| `lib/queryCache.ts` | `cachedRead` :264, `primeCached` :346, `clearQueryCache` :394 | write kept families to the device copy; on status 0 answer from it | `lib/queryCache.test.ts` |
| `lib/queryKeys.ts` | `tripKeys` :21 | **New** `pageView` key | **new** `lib/queryKeys.test.ts` |
| `lib/pagesClient.ts` | `fetchPageView` :103 | keyed read | `lib/pagesClient.test.ts` |
| `components/pages/PageScreen.tsx` | :614, :780 | through `cachedRead` | `components/pages/PageScreen.test.tsx` |
| `lib/signOutHere.ts` | `signOutHere` :20 | wipe the store | **new** `lib/signOutHere.test.ts` |
| `apps/web/package.json` | devDependencies | `fake-indexeddb` | — |
| `apps/web/vitest.unit.config.ts` / `apps/web/vitest.setup.ts` | setupFiles :54 | only if the adapter test needs a setup hook | — |

Gate boxes: *One policy row is enough*, *Retention and privacy* (wipe, wrong account, drop on 403/404; the 3-days-after-end drop is part 8's).

**Preview walk:** nothing on screen. In devtools → Application → IndexedDB, opening a trip under way shows its entries; signing out empties the store.

## Part 8 — Filling the copy when a trip opens, and the offline bar (~9 files)

**Theme.** D3, D7. When a trip in the window opens online, the policy's warm step fills the whole trip and every notebook page, the server seed is kept, entries past the window are dropped, and `navigator.storage.persist()` is requested. Also the bar *Offline — showing your trip as saved at HH:MM*. No navigation change yet (part 9).

| File | Entry point | Change | Test |
|---|---|---|---|
| **New** `lib/offline/warm.ts` | `warmTrip(tripId)` | runs each policy row's warm step (list pages → `cachedRead` each); stops on a storage error; drops ended trips past 3 days | **new** `lib/offline/warm.test.ts` |
| `lib/tripFirstData.ts` | `primeTripSeed` :85 | write the seed to the device copy | `lib/tripFirstData.test.ts` |
| `components/trip/context/TripProvider.tsx` | `primeTripSeed` call :89 | call `warmTrip` after load when the trip is in the window | `components/trip/context/TripProvider.test.tsx` |
| **New** `components/offline/OfflineBar.tsx` | `OfflineBar` | reads `useOnline` + `offlineStatus`; `data-offline-saved-at` on the page for e2e | **new** `components/offline/OfflineBar.test.tsx` |
| `lib/useOnline.ts` | `useOnline` :22 | none expected | **new** `lib/useOnline.test.ts` |
| `components/AppShell.tsx` | `AppShell` :46 | mount `OfflineBar` (the notebook index does not render `TripHeader`) | `components/AppShell.test.tsx` |
| `components/pages/NotebookScreen.tsx` | reads :274-275 | none expected; warm keys must match | `components/pages/NotebookScreen.test.tsx` |

Gate box: the 3-days-after-end part of *Retention and privacy*.

**Preview walk:** open a trip whose dates include today, then turn the network off in devtools: the bar shows with the time. The board still reads; moving to the notebook still fails until part 9.

## Part 9 — Moving between a trip's screens offline (~6 files)

**Theme.** D2, ADR-098 decision 5. A trip-level client layout. Offline, it handles same-trip links (capture phase, `history.pushState`, `popstate`) and draws the client screen from a route table: board (its providers, `initial=null`), notebook list, page. When the signal returns, it calls `router.refresh()`.

| File | Entry point | Change | Test |
|---|---|---|---|
| **New** `app/(app)/trips/[tripId]/layout.tsx` | default export | renders `children`; mounts `OfflineTripRouter` | **new** `app/(app)/trips/[tripId]/layout.test.tsx` |
| **New** `components/offline/OfflineTripRouter.tsx` | `OfflineTripRouter` | link capture, history, route table rendering | **new** `components/offline/OfflineTripRouter.test.tsx` |
| **New** `components/offline/tripRoutes.ts` | route table | board (`TripProvider > FocusProvider > EditorHost > LensRouter > TripBoardScreen`, per `(board)/page.tsx`), `NotebookScreen`, `PageScreen` | in the router test |
| `components/trip/context/TripProvider.tsx` | `TripProvider` :93 | accepts `initial=null` and loads from `cachedRead` (check it already does) | `TripProvider.test.tsx` |
| **New** `apps/web/e2e/m69-offline-read.spec.ts` | — | worker controlling; open a trip under way; `setOffline(true)`; bar; board → notebook list → page, no browser offline page | itself |

Gate box: *Offline read (e2e)*.

**Preview walk:** open a trip under way on a phone, turn on airplane mode, and tap through the board, the notebook and a page. Turn it off: the trip refreshes.

## Part 10 — The outbox, the conflict bar and the read-only board (~12 files)

**Theme.** D4, D5, ADR-098 decisions 2, 3 and 7. The device outbox behind `send()` for `queue` families (notebook page writes), replayed in one tab (Web Locks) on `online` and at start. `refuse` families (board units) fold into `readOnly` with *Reconnect to edit*. The existing `page-changed` handling becomes one conflict record and one `ConflictBar`, and *Saved on this device* replaces *Saved*. The keepalive unload paths stay outside the outbox.

| File | Entry point | Change | Test |
|---|---|---|---|
| **New** `lib/offline/outbox.ts` | `enqueue`, `replay` | IndexedDB outbox; merge by key; ordered replay; Web Locks; never drops silently | **new** `lib/offline/outbox.test.ts` |
| **New** `lib/offline/conflicts.ts` | conflict record store | from a 409 `page-changed` on replay | **new** `lib/offline/conflicts.test.ts` |
| `lib/net.ts` | `send()` | offline + `queue` → outbox; offline + `refuse` → a typed refusal | `lib/net.test.ts` |
| `lib/offline/policy.ts` | rows | notebook pages `queue`, board units `refuse` | `lib/offline/policy.test.ts` |
| **New** `components/offline/ConflictBar.tsx` | `ConflictBar` | *See both* / *Keep mine* / *Keep theirs*, Undo 10s; leaving it keeps the draft | **new** `components/offline/ConflictBar.test.tsx` |
| `components/pages/useEditSession.ts` | `useEditSession` :94 | queued state; *Saved on this device* | `components/pages/useEditSession.test.tsx` |
| `components/pages/PageScreen.tsx` | commit path :726-780, `PAGE_CHANGED_CODE` :736, title rename :1217 | route the existing page-changed path through the conflict record and `ConflictBar` | `components/pages/PageScreen.test.tsx` (:1932, :1992 keep passing) |
| `components/pages/pageDraft.ts` | `rememberPageDraft` :38 | stays as the second copy | **new** `components/pages/pageDraft.test.ts` |
| `components/trip/context/TripProvider.tsx` | `readOnly` :361-362, gate :653 | `readOnly` also when offline; *Reconnect to edit* | `TripProvider.test.tsx`, `unloadFlush.test.ts` stays green |
| **New** `apps/web/e2e/m69-offline-notebook.spec.ts` | — | type offline → *Saved on this device* → online → *Saved*; second context edits meanwhile → bar → *Keep mine* / *Keep theirs*; a board control offline shows *Reconnect to edit* | itself |

Gate boxes: *Offline notebook write (e2e)*, *The board refuses offline*, *No fetch listener, no lost unload flush* (with `apps/web/e2e/m6-unload-flush.spec.ts` and `lib/serviceWorker.test.ts` green).

**Preview walk:** on a phone, in a trip under way, airplane mode on, type in a page (*Saved on this device*), try to move a stop (*Reconnect to edit*), airplane mode off: *Saved*. With a second browser editing the same page meanwhile, the conflict bar appears.

## Gate

The milestone file's exit gate is the list. Its e2e boxes are read from CI on the top part's PR,
retargeted to `main` and marked ready: `m69-day-cover-reposition` (or the extended m37),
`m69-offline-read` and `m69-offline-notebook`, plus every earlier spec staying green, above all
`m6-unload-flush` and `m49-cover-reposition`. The wall's own proof is `scripts/check-lint-wall.mjs` in the root `pnpm lint`, and the opt-out pin is `lib/net.optOuts.test.ts`. Mitchell's [walk] is on the top part's preview,
desktop and phone, with airplane mode.

## Retro data (for the close; goes when this plan is deleted)

**Outcome of Mitchell's phone walk, 2026-12-22 and 2026-12-23, on production:** no bugs reported in the online parts. Offline **failed**: a swipe reloaded the app away (fixed, PR 907), Home did not work offline (fixed, PR 909), and after both, *"The offline functionality really isn't working well. Just the entire experience."* The app does not open from scratch, most listed trips fail to open, and notebooks showed *Failed to fetch*. M70 replaces the experience. He did not name each walk item separately, so do not tick one he did not mention.

**Merged:** parts 1 to 10, PRs 892-900 and 902, 2026-12-22 (902 is `175aee709`); then PR 907 (`3db40397b`) and PR 909 (`0a5779ab1`), deployed 2026-12-22 15:48Z.

**What to learn from:** PR 902 was called ready on green tests that only covered a trip already under way and opened online. No test opened a trip outside the window, or from scratch. The agent walk of the preview never ran (its password was not set), and this was said, but the milestone was still handed over. The date window was never visible to the person using it.

**Other sessions:**
- Plan (Opus, 2026-12-20 16:45Z to 2026-12-21 02:55Z): $15.26, cache read 21,379,133, cache write 1,272,164, output 136,217; 80 tool calls, 64 requests, re-read multiplier 14.8x, peak context about 285k, 5 Explore and 1 Plan subagents.
- Orchestrator 1: share 25.4% (missed), worst implementer context 172k, coordinator re-writes 0, brief-check denials 2.
- Orchestrator 2: share 15.7% (missed), worst implementer context 139k, re-writes 0, 1 `SendMessage`, closed-agent denials 1, brief-check denials 1.
- Two agents died on a rate limit; one fixer stalled about 50 minutes on a permission prompt.

**Orchestrator 3** (this includes planning M70 on 2026-12-23 and 24; session cost $75.96 at 2026-12-24 00:43Z):

$ node scripts/session-metrics.mjs --milestone /root/.claude/projects/-home-user-travel-collab/c9f3f1ed-8d35-57a2-87a3-e251c5dbfc1d.jsonl
## Spend
<!-- session-metrics:milestone v1 -->

39 agents, 1,325 API calls, 36.95M units. One call is one assistant `message.id`; units = input + 1.25 × cache write + 0.1 × cache read (output excluded, transcripts understate it).

**By agent type**

| Who | Agents | Calls | Avg context | Peak context | Units | Share |
|---|---|---|---|---|---|---|
| `phase-implementer` | 20 | 887 | 162k | 365k | 24.70M | 66.8% |
| `orchestrator` | 1 | 202 | 222k | 335k | 6.28M | 17.0% |
| `part-reviewer` | 13 | 176 | 111k | 257k | 4.07M | 11.0% |
| `claude` | 3 | 33 | 121k | 181k | 1.00M | 2.7% |
| `Explore` | 1 | 14 | 235k | 365k | 749k | 2.0% |
| `phase-verifier` | 1 | 13 | 52k | 74k | 153k | 0.4% |

**Costliest agents**

| Agent (description) | Type | Calls | Avg context | Peak context | Units |
|---|---|---|---|---|---|
| Fix CI and Copilot, M69 parts 6-10 | `phase-implementer` | 115 | 200k | 365k | 4.02M |
| Fix last M69 review findings | `phase-implementer` | 89 | 181k | 254k | 2.93M |
| Make the remaining M69 writes instant | `phase-implementer` | 56 | 220k | 289k | 2.16M |
| Fix CI and Copilot, M69 parts 1-5 | `phase-implementer` | 61 | 173k | 256k | 1.62M |
| Finish M69 part 10 outbox | `phase-implementer` | 57 | 181k | 247k | 1.57M |
| Fix M69 zod load and Retry gaps | `phase-implementer` | 49 | 200k | 248k | 1.54M |
| Fix M69 optimistic review findings | `phase-implementer` | 61 | 155k | 212k | 1.41M |
| Fix M69 part 10 blockers | `phase-implementer` | 39 | 212k | 283k | 1.14M |
| Merge part 5 up and get CI green | `phase-implementer` | 42 | 81k | 116k | 1.07M |
| Finish M69 parts 6-9 fixes | `phase-implementer` | 46 | 172k | 219k | 1.03M |

**Orchestrator turns, by what started them**

| What started the turn | Turns | Units | Share of orchestrator | Idle |
|---|---|---|---|---|
| GitHub / trigger notification | 0 | 0 | 0.0% | 0 of 0 (0 units) |
| Subagent report | 36 | 2.35M | 37.4% | – |
| Subagent finished | 25 | 1.83M | 29.1% | – |
| Harness | 10 | 198k | 3.2% | – |
| Human | 13 | 1.90M | 30.3% | – |
| Other (unrecognised frame) | 0 | 0 | 0.0% | – |

**Follow-ups and cache re-writes**

| Measure | Count | Tokens |
|---|---|---|
| `SendMessage` calls by the orchestrator | 3 | – |
| Coordinator messages received mid-life, by 0 subagent(s) | 0 | – |
| Full cache re-writes in subagents | 33 | 5.20M |
| — directly after a coordinator message | 0 | 0 |

**Guard hooks**

| Hook | deny | note |
|---|---|---|
| `closed-agent-guard` | 2 | 0 |
| `implementer-brief-check` | 3 | 0 |
| `orchestrator-context-limit` | 0 | 32 |
| `reviewer-report-check` | 2 | 0 |

**Targets**

| Target | Result | Measured |
|---|---|---|
| Orchestrator share of units < 15% | missed | 17.0% |
| No phase-implementer averaging > 250k context | met | worst 220k |
| GitHub wakes per merged part < 5 | not measurable | needs --parts |
| Dollars per 1k lines added < 20 | not measurable | needs --cost-usd and --lines-added |
| Coordinator-message re-writes <= 2 | met | 0 |
