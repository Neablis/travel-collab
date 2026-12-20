# M69 plan — A trip reads without signal, and a cover goes where you put it

Milestone: `docs/milestones/M69-a-trip-reads-without-signal.md` (decisions D1–D11, answered 2026-12-20). ADR: `docs/architecture/ADR-098-offline-is-a-property-of-the-read-and-write-path.md`.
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
| 3 One `send()` | `claude/m69-part3-one-send` | 2 (stacked; moves part 2's new client calls too) | — |
| 4 Read cache keeps a device copy | `claude/m69-part4-device-copy` | 3 | — |
| 5 Fill on open, offline bar | `claude/m69-part5-fill-and-bar` | 4 | — |
| 6 Offline trip router | `claude/m69-part6-offline-router` | 5 | — |
| 7 Outbox, conflict bar, read-only board | `claude/m69-part7-outbox-and-conflicts` | 6 | — |

One stack: part 1 branches from `main` and its PR targets `main`; part K+1 branches from part
K's head and its PR targets part K's branch (`plan-a-milestone` step 5). Files more than one part touches:
- `lib/apiClient.ts`: part 1 (day position fn), part 2 (`setUrl` fns), part 3 (every `fetch(` onto `send()`), part 7 (write families).
- `app/api/saved-days/[savedDayId]/cover/route.ts` and `app/api/trips/[tripId]/cover/route.ts`: part 1 (PATCH), part 2 (PUT url body).
- `components/playbooks/SharedDayScreen.tsx`: part 1 (menu), part 2 (`CoverApi.setUrl`).
- `lib/queryCache.ts`: part 3 (`beginWrite`/`endWrite` called from `send()`), part 4 (the device copy).
- `components/pages/PageScreen.tsx`: part 4 (direct reads into `cachedRead`), part 7 (queued commits).

Facts the parts share (the survey, 2026-12-20):
- **No migration.** `saved_day_covers` and `trip_covers` both spread `coverColumns()` (`server/db/schema.ts:998-1022`, `:1618-1628`), including `position` (0-100, default 50) and url-cover columns, from 0068.
- **A new photo resets the position to 50** already, for trips and days: `server/coverRows.ts:132-150` (`coverValues`), url covers `input.position ?? 50` (`:172`).
- **ADR-081's safe fetch exists**: `server/external/remoteImage/guard.ts` (`assertPublicAddress` :101, `guardedLookup` :124), `fetchImage.ts` (`fetchRemoteImage` :156); setters `server/tripCovers.ts:59`, `server/savedDayCovers.ts:72`. A refusal is a 422 `cover-url-rejected` with a reason. Int tests run behind `src/test-support/networkGuard.setup.ts`, so the fetcher is stubbed in tests, never reaching the internet.
- **`SetUrlCoverBody` is not in contracts.** It is defined twice locally (`app/api/v1/trips/[tripId]/cover/route.ts:14`, `app/api/v1/playbooks/[playbookId]/cover/route.ts:24`). Part 2 moves it into `packages/contracts/src/cover.ts` and logs it in `docs/contracts/CHANGELOG.md`.
- **Quotas:** `server/quota.ts` (`consumeQuota` :715, `quotaRefusal` :1102, precedent `unsplashPickQuota` :625).
- **Reads:** nearly all trip and notebook reads go through `cachedRead` (`lib/queryCache.ts:264`) with keys from `lib/queryKeys.ts` (`tripKeys` :21, `coverKeys` :53). Exceptions: `PageScreen.tsx:614` (`fetchPageView` + `fetchTripDetail`, uncached; `fetchPageView` has no key) and `:780` (`fetchPage` refetch). Poll reads (`TripProvider.tsx:303`, `:334`) may simply fail offline.
- **Writes:** 89 `fetch(` calls: `lib/apiClient.ts` 74, `lib/pagesClient.ts` 11, `lib/savedNotebooksClient.ts` 4. Shared helpers `apiUrl` :125, `networkError` :138, `refusal` :149. Account and admin screens call `fetch` directly and are out of scope (ADR-098 decision 2).
- **Read-only board exists:** `lib/tripRole.ts:54` (`boardMode`), `TripProvider.tsx:361-362` (`readOnly`, `canEditBoard`), dispatch gate `:653`, exposed `:1040`. Offline folds into `readOnly`.
- **Stale page writes are already refused:** `PATCH /api/trips/[tripId]/pages/[pageId]` answers 409 `code: "page-changed"` (`route.ts:82`, raised `server/pageCommands.ts:158`; `PAGE_CHANGED_CODE` `packages/contracts/src/pages.ts:492`), and `PageScreen.tsx:736` already handles it ("offers mine", `PageScreen.test.tsx:1932`, `:1992`). Part 7 generalises that path into the outbox and `ConflictBar`.
- **Trip phase:** `packages/pages/src/now.ts` (`SOON_DAYS = 3` :19, `tripNow` :54, phases `planning|soon|underway|ended`). The 3-day window of D3 reuses it.
- **Trip routes:** `app/(app)/trips/[tripId]/(board)/page.tsx` (server seed via `lib/tripFirstData.ts`), `pages/page.tsx` (`NotebookScreen`), `pages/[pageId]/page.tsx` (`PageScreen`). No `layout.tsx` under `trips/` or `[tripId]`. `next.config.ts` sets no `staleTimes`.
- **Service worker:** `public/sw.js` has install/activate only; `lib/serviceWorker.test.ts:45` fails on a fetch listener; registration is production-only (`components/ServiceWorkerRegistration.tsx:20`). Offline e2e must assert `navigator.serviceWorker.controller !== null` (M39 `:155-159`), so it runs in the ci-like lane (production build).
- **IndexedDB:** no `fake-indexeddb`, `idb` or `idb-keyval` in any `package.json`; jsdom 29 has no IndexedDB. Part 4 adds `fake-indexeddb` as a dev dependency for one adapter test and puts an in-memory adapter behind the store interface for the rest.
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

Gate boxes: *Day Reposition (e2e)*, *Day Reposition on a phone*.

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

## Part 3 — One `send()` for the client data modules (~6 files)

**Theme.** D6, ADR-098 decision 2. Mechanical: every `fetch(` in the three data modules goes through `lib/net.ts`, which owns `apiUrl`, `networkError`, `refusal` and `beginWrite`/`endWrite`, and takes a `family` on writes. **No behaviour change**: the existing client tests must pass unchanged. Account and admin screens are out of scope.

| File | Entry point | Change | Test |
|---|---|---|---|
| **New** `lib/net.ts` | `send(request, { family? })` | one choke point; reads and writes; a family on each write | **new** `lib/net.test.ts` |
| `lib/apiClient.ts` | 74 `fetch(`; helpers :125, :138, :149 | onto `send()`; helpers move to `net.ts` | `lib/apiClient.test.ts` (totality suite stays green) |
| `lib/pagesClient.ts` | 11 `fetch(`; `updatePage` :222 (keepalive :240 kept) | onto `send()` | `lib/pagesClient.test.ts` |
| `lib/savedNotebooksClient.ts` | 4 `fetch(` (:13, :24, :44, :55) | onto `send()` | **new** `lib/savedNotebooksClient.test.ts` |
| `lib/queryCache.ts` | `beginWrite` :183, `endWrite` :189 | called from `send()` | `lib/queryCache.test.ts` |
| a guard test | — | fails if a raw `fetch(` appears in the three modules | in `lib/net.test.ts` |

Red first: the guard test, seen red against an untouched module. **Preview walk:** nothing on screen; the trip and notebook flows behave as before (CI's e2e is the proof).

## Part 4 — The read cache keeps a copy on the device (~12 files)

**Theme.** D3, D6, ADR-098 decisions 1, 4 and 6. The IndexedDB store under `cachedRead`, the policy table, the offline-status store, the sign-out and wrong-account wipe, and the drop on 403/404. It also routes `PageScreen`'s direct reads through `cachedRead`. Nothing is filled on open yet (part 5), and nothing on screen changes.

| File | Entry point | Change | Test |
|---|---|---|---|
| **New** `lib/offline/store.ts` | `openDeviceStore(accountKey)`, adapter interface | IndexedDB adapter + in-memory adapter; entries carry `schemaVersion`, re-parsed with contracts' zod schemas on read | **new** `lib/offline/store.test.ts` (fake-indexeddb) |
| **New** `lib/offline/policy.ts` | `offlinePolicy`, `policyFor(key)` | rows per key family: persist, warm, writes `queue`/`refuse`; the trip window from `packages/pages/src/now.ts` `tripNow` :54 | **new** `lib/offline/policy.test.ts` (the *one policy row is enough* box) |
| **New** `lib/offline/status.ts` | `offlineStatus` store, `savedAt` per trip | for the bar (part 5) | **new** `lib/offline/status.test.ts` |
| `lib/queryCache.ts` | `cachedRead` :264, `primeCached` :346, `clearQueryCache` :394 | write kept families to the device copy; on status 0 answer from it | `lib/queryCache.test.ts` |
| `lib/queryKeys.ts` | `tripKeys` :21 | **New** `pageView` key | **new** `lib/queryKeys.test.ts` |
| `lib/pagesClient.ts` | `fetchPageView` :103 | keyed read | `lib/pagesClient.test.ts` |
| `components/pages/PageScreen.tsx` | :614, :780 | through `cachedRead` | `components/pages/PageScreen.test.tsx` |
| `lib/signOutHere.ts` | `signOutHere` :20 | wipe the store | **new** `lib/signOutHere.test.ts` |
| `apps/web/package.json` | devDependencies | `fake-indexeddb` | — |
| `apps/web/vitest.unit.config.ts` / `apps/web/vitest.setup.ts` | setupFiles :54 | only if the adapter test needs a setup hook | — |

Gate boxes: *One policy row is enough*, *Retention and privacy* (wipe, wrong account, drop on 403/404; the 3-days-after-end drop is part 5's).

**Preview walk:** nothing on screen. In devtools → Application → IndexedDB, opening a trip under way shows its entries; signing out empties the store.

## Part 5 — Filling the copy when a trip opens, and the offline bar (~9 files)

**Theme.** D3, D7. When a trip in the window opens online, the policy's warm step fills the whole trip and every notebook page, the server seed is kept, entries past the window are dropped, and `navigator.storage.persist()` is requested. Also the bar *Offline — showing your trip as saved at HH:MM*. No navigation change yet (part 6).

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

**Preview walk:** open a trip whose dates include today, then turn the network off in devtools: the bar shows with the time. The board still reads; moving to the notebook still fails until part 6.

## Part 6 — Moving between a trip's screens offline (~6 files)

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

## Part 7 — The outbox, the conflict bar and the read-only board (~12 files)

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
`m6-unload-flush` and `m49-cover-reposition`. Mitchell's [walk] is on the top part's preview,
desktop and phone, with airplane mode.
