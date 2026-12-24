# M70 plan — One trip, fully offline

Milestone: `docs/milestones/M70-one-trip-fully-offline.md` (decisions D1–D14, answered 2026-12-24; two questions open, for parts 5 and 6). ADR: `docs/architecture/ADR-100-one-trip-is-saved-whole-and-the-service-worker-opens-it.md`, amending ADR-098.
Part 0 is the prose-only tracking PR on `claude/m70-plan` (PR 910); it merges last.
Deleted at gate close (`docs/plans/README.md`).

**Re-planned 2026-12-24 around D13 and D14:** offline is one small page, and the normal screens are not made to work offline. Parts 1 and 2 are built; parts 3 to 7 are new.

Paths are relative to `apps/web/src/` unless they start with `packages/`, `apps/`, `public/` (`apps/web/public/`), `e2e/` (`apps/web/e2e/`) or `docs/`.
Line numbers in parts 3 to 7 are from PR 912 at `4e3ae13d`, and in part 1 from `main` at `0a5779ab1`: a starting point, not a fact.
**New** marks a file that does not exist yet.

## Order

| Part | Branch | Depends on | Can run beside |
|---|---|---|---|
| 1 Unsent edits kept on the device | `claude/m70-part1-durable-edits` (PR 911) | — | — |
| 2 Opens from scratch | `claude/m70-part2-cold-start` (PR 912) | 1 (never before it) | — |
| **Before part 4: PR 912's preview reads the device copy on Mitchell's phone** | | | |
| 3 The saved trip | `claude/m70-part3-saved-trip` | 2 | the fix on PR 912 |
| 4 It opens with no signal | `claude/m70-part4-opens-small` | 3, and the phone reading its copy | — |
| **Stop: Mitchell tries part 4 on his phone** | | | |
| 5 The bar and the button | `claude/m70-part5-offline-bar` | 4, question 2 | — |
| 6 Always saved and current | `claude/m70-part6-always-current` | 5, question 1 | — |
| 7 The lock opens on the phone | `claude/m70-part7-lock` | 6 | — |

One stack: part K+1 branches from part K's head. PR 912 is based on `main` for its CI run and contains part 1. Files more than one part touches: `public/sw.js` (2, 4), `components/offline/OfflineTrip.tsx` (3, 6, 7), `lib/offline/store.ts` (1, 2, 6, 7), `components/offline/OfflineBar.tsx` (5, 6).

**Why the phone comes first.** `/offline-status` on his phone could not read the device copy. The saved trip reads the same copy, so until that is fixed and seen on his phone, part 4 would show him *could not be read*. The fix is on PR 912, separately. If it turns out IndexedDB cannot be relied on there, stop and re-plan where the trip is stored.

Rules for every brief:
- The saved view imports no app provider, router, `cachedRead`, `send()` or map, and has no `import()`. It reads the device copy.
- No offline branch in a normal screen or a data handler.
- Offline e2e must prove the **worker** has no network too. `context.setOffline` does not cover it; use the forwarder in `e2e/m70-cold-start.spec.ts`.
- Playwright here is desktop Chrome only. Say what is unverified on a phone.

Facts the parts share (surveys, 2026-12-24):
- **Size, measured** by building PR 912 with a throwaway page holding `PwaLockGate`, `MacroView` with every widget, `ReadOnlyPageDoc`, the policy table and the store: its HTML names 35 files, and its stylesheets 15 fonts: **50 files, 2.3 MB, 0.9 MB compressed**. An almost empty page is 37 files and 1.4 MB, so most of it is the framework, styles and fonts. The same build's current list is 307 files, 12.6 MB.
- **The list can be read** from `.next/server/app/<page>.html`, because the page is static. What it names is all it needs, as long as it has no `import()`. The root layout's own lazy files (9 more) are not needed to draw.
- **The reader exists.** `PublicPageDoc` (`components/pages/editor/ReadOnlyPageDoc.tsx`) draws a notebook with no editor. `MacroView` resolves a widget from `detail`, `context` and `globals` with no provider. `ReadOnlyPageDoc` itself draws a widget as its title only, so it needs a way to be handed a widget renderer, and one for `repeat` (`resolveRepeat`, `sentenceLines` from `@tc/pages`).
- **Three pieces ask the network themselves:** `PollBlock.tsx:7`, `LinkCardBlock.tsx:128` (the missing-notebook card) and `people.tsx:60`. The saved view must not mount them as they are.
- **The device already holds what it needs:** `trip:<id>:detail`, `:globals`, `:pages`, `:access` and `:pageView:<page>`. `page:` is not needed: Overview is a notebook page too, chosen by `pickOverviewPage` (`lib/overviewPage.ts`), which shows Today from 3 days before the trip.
- **The next trip exists too:** `orderHomeTrips` (`lib/homeTripOrder.ts`), whose first trip is Home's *Next trip* card. It can also be an undated or past one, which is not kept.
- **The window today:** `keepsTrip` (`lib/offline/policy.ts:205`): under way, 3 days before, or 3 after. `warm.ts:159`, the sweep (`store.ts:239`) and `queryCache.ts:542` ask it. `SOON_DAYS` is shared with the public API; leave it.
- **Warm runs only from `TripProvider.tsx:125`.**
- **CSP** `connect-src` excludes Unsplash. `worker-src 'self' blob:` is enough.

## What goes from PR 912, and what stays

**Recommendation: strip it, in the same stack, and do not merge PR 912 by itself.** Merged alone it would ship the whole-app version, with a 12.6 MB download for every signed-in browser, and then have to be undone. Part 4 removes it when the replacement works, so `main` never has it. PR 912 stays open: it carries the phone fix and is where part 3 starts. Removing it in PR 912 itself would leave that PR with nothing to open offline, and its approval would no longer describe it.

| Goes | Where | Part |
|---|---|---|
| The app inside the shell | `components/offline/OfflineShell.tsx`, `app/offline-shell/` | 4 |
| `cold` mode: asking the session, reloading by itself, its waits (~160 lines) | `components/offline/OfflineRouter.tsx` | 4 |
| Reads that answer from the copy first: `setShellReads`, `setShellServerAnswers`, `shellRead` | `lib/queryCache.ts` | 4 |
| `DeviceAccount` | `components/offline/DeviceCopy.tsx` | 4 |
| Listing every built file: the console's chunks, what chunks load, MapLibre, icons, covers | `scripts/offline-files.mjs` | 4 |
| The rule for files that keep their names, and `/` redirecting to Home | `public/sw.js` | 4 |
| Most of the spec: Home, the views, moving between screens | `e2e/m70-cold-start.spec.ts` | 4 |
| M69's offline router, from `main`: `OfflineRouter`, `offlineScreens`, `popstateFirst` | `components/offline/`, `lib/popstateFirst.ts` | 5 |

| Stays | Why |
|---|---|
| All of part 1 | A listener without it loses edits |
| `lib/offline/codeSet.ts`, `ServiceWorkerRegistration.tsx` | The same save, of a shorter list |
| The worker's network-first load with its 5 seconds, maintenance header, notes and message | The same rules for one page |
| The manifest link, the proxy test, the lock's `userId`, `useSignOut` | Needed by the saved view, or right anyway |
| `networkError`'s and `notSaved`'s wording; `NotebooksMenu` through the cache | Right with or without offline |
| `/offline-status`, `deviceReport.ts`, `lastFailure.ts` | The only way to see why a phone fails. Part 6 removes the page if the phone walk after part 4 passed |

## Part 1 — Unsent edits kept on the device (built: PR 911)

**Theme.** ADR-100 decision 1. A board unit is stored when it is made and removed when the server answers. The board stays read-only offline (D8). Nothing in it changes with D13.

| File | Entry point | Change | Test |
|---|---|---|---|
| `components/trip/context/TripProvider.tsx` | `runDispatch` :549, `flushOnPageHide` :781 | store at dispatch; remove on confirm, refusal or undo; never a suggester's draft | `TripProvider*.test.tsx` |
| `components/trip/context/queueDrain.ts` | :27-37, :79 | the same for units that outlive the screen | its test |
| `lib/offline/outbox.ts` | `enqueue` :223-236 | a key per unit, so units never merge | `outbox.test.ts` |
| `lib/net.ts` | `heldBy` :277, `deliver` :689 | replay in order through the batch route; a board `no-op` (400) counts as landed, not as a conflict; never beside a live sender | `net.test.ts` |
| `lib/offline/policy.ts` | `units` :177 | says kept, still refused for new edits offline | `policy.test.ts` |

A stored unit must not light *Saved on this device* or the save light while it is simply on its way.
A refused replay says what was lost, through `SaveLight`. If the device has no storage, the board works as today.

**Red first:** `e2e/m6-unload-flush.spec.ts`, a new case: the unload request is dropped, the page reopens, and every edit lands once.
**Preview walk:** nothing on screen. Make several quick edits, close the tab at once, reopen: all there.

## Part 2 — Opens from scratch (built: PR 912)

**Theme.** The worker, the set of files, and a page that opens with no signal. Built for the whole app before D13. What is left of it is in the table above.

**What it still owes:** the device copy being readable on Mitchell's phone. Seen on his phone, on the preview: `/offline-status` lists the saved trips.

## Part 3 — The saved trip (~12 files)

**Theme.** D13, D7, D8, ADR-100 decisions 2 and 3. The page itself, reached by its address with a signal. The worker still opens the old shell. It shows what M69 already keeps.

| File | Entry point | Change | Test |
|---|---|---|---|
| `app/offline-trip/page.tsx` **New** | page | static, `noindex`, no session | beside it |
| `components/offline/OfflineTrip.tsx` **New** | component | the header, tabs, back and its empty and unreadable states, behind `PwaLockGate` | beside it |
| `components/offline/SavedDays.tsx` **New** | component | days and stops; a stop opens in place | beside it |
| `components/offline/SavedNotebook.tsx` **New** | component | the list, a page, and Overview, with the widgets resolved from the copy | beside it |
| `lib/offline/savedTrip.ts` **New** | `readSavedTrip` | one read of the copy, each entry parsed by its policy row: the trip, *nothing saved*, or *could not be read*. With several kept, the first in `orderHomeTrips` | beside it |
| `components/pages/editor/ReadOnlyPageDoc.tsx` | `ReadOnlyPageDoc` | takes what draws a widget and a repeat; without it, as today | `ReadOnlyPageDoc.test.tsx` |
| `components/pages/BlockView.tsx`, `blocks/LinkCardBlock.tsx`, `blocks/PollBlock.tsx` | poll, chat, link card | a *Needs a connection* form chosen by the caller; a link to a notebook of this trip is handed back to the view | their tests |
| `lib/offline/policy.ts` | weather row, `leaveOut` | the last weather read is kept, not fetched for it | `policy.test.ts` |
| `scripts/route-artboard-index.mjs` | list | the route has no artboard | `pnpm lint` |

The tab and the open notebook are in the address's `#`, so phone Back works. Check first that Next leaves a `#` change alone on a page drawn at another address.
Trip dates and *today* are the trip's (`tripNow`), not the phone's.
**Red first:** a table test draws every widget type with `fetch` failing, and expects no *Failed to fetch*, no spinner and no control that does nothing.
**Preview walk:** with a signal, open a trip under way, then `/offline-trip`: the three tabs, a stop, a notebook, phone Back.

## Part 4 — It opens with no signal (~14 files)

**Theme.** D6, ADR-100 decisions 4, 5 and 8. The worker answers with the saved trip, and part 2's version of it goes.

| File | Entry point | Change | Test |
|---|---|---|---|
| `apps/web/scripts/offline-files.mjs` | `offlineFiles`, `main` | the files `offline-trip.html` and its stylesheets name, and `/offline-status`'s; the build fails above 80 files | `offline-files.test.ts` |
| `public/sw.js` | `SHELL`, `fetch` listener | the saved page for app addresses, `/` and Playbooks; `/offline-trip` from the saved copy first; the named-file rule goes | `lib/serviceWorker.test.ts` |
| `lib/offline/codeSet.ts` | `SHELL_URL` | the new page | `codeSet.test.ts` |
| `components/offline/OfflineTrip.tsx` | header | [Try again] loads the address, or the trip when opened at `/offline-trip`; *You're back online* with [Open Caesura] | its test |
| `components/offline/OfflineShell.tsx`, `app/offline-shell/page.tsx` | — | deleted | — |
| `components/offline/OfflineRouter.tsx` | `cold` | back to `main`'s version | `OfflineRouter.test.tsx` |
| `lib/queryCache.ts` | `setShellReads`, `shellRead` | removed; `notSaved` stays | `queryCache.test.ts` |
| `components/offline/DeviceCopy.tsx` | `DeviceAccount` | removed | `DeviceCopy.test.tsx` |
| `proxy.test.ts`, `scripts/route-artboard-index.mjs` | — | the new address | — |

A phone holding part 2's worker and set must move to this one by itself (previews only, but Mitchell's phone is one).
**Red first:** `e2e/m70-cold-start.spec.ts`, rewritten: from scratch at `/`, `/home`, a trip and a notebook page, on no signal and on one that never answers; signed out; another account; a new build half saved.
**Also prove:** the unload spec 20 of 20 with the listener; a worker shipped with no listener turns it off.
**Extra review:** this part and part 7 get a second, fresh review pass.
**Preview walk (Mitchell's phone, before part 5):** open a trip under way, wait for `/offline-status` to say saved, close the app, airplane mode, open it: overview, days, a notebook. Then the signal back and [Open Caesura].

## Part 5 — The bar and the button (~12 files)

**Theme.** D14, ADR-100 decision 6, and asking before a sign-out that loses unsent work (KI-20261221-c). Needs question 2.

| File | Entry point | Change | Test |
|---|---|---|---|
| `components/offline/OfflineBar.tsx` | component | *You're offline* and [Open saved trip], a page load of `/offline-trip`; no button with nothing saved | `OfflineBar.test.tsx` |
| `components/offline/OfflineLinks.tsx` **New** | capture-phase click | offline: a link to another screen is held and the bar says so; the same path with another query is pushed, as M69 did | beside it |
| `components/offline/OfflineRouter.tsx`, `offlineScreens.tsx`, `lib/popstateFirst.ts` | — | deleted | — |
| `app/(app)/layout.tsx` :34, `instrumentation-client.ts` | mounts | the two above | — |
| `app/global-error.tsx` | component | offline: *This needs a connection*, and the same button | its test |
| `components/AccountMenu.tsx` :469, `account/AccountScreen.tsx` :301 | sign out | through `useSignOut`, which says how many | their tests |
| `e2e/m69-offline-read.spec.ts` | — | goes with the router; what still holds (an open page stays readable) moves to this part's spec | — |

Closes KI-20261222-g, KI-20261222-h and KI-20261224-a with the code they are about; KI-20261221-b becomes the limit in ADR-100 decision 6; KI-20261222-e is answered by the error page. `m69-offline-notebook` must still pass: typing in an open page is kept.
The bar also shows when reads fail though the browser claims a signal (`offlineStatus.served`), as today.
**Red first:** `e2e/m70-offline-bar.spec.ts` **New**: the signal goes, 30 seconds pass, a link is tapped; page and address are the same.
**Preview walk:** a trip open, airplane mode: the bar; tap Home; the button; signal back.

## Part 6 — Always saved and current (~14 files)

**Theme.** D2, D4, D5, ADR-100 decisions 7 and 9. Needs question 1; written for option A.

| File | Entry point | Change | Test |
|---|---|---|---|
| `lib/offline/nextTrip.ts` **New** | `savedTripOf(trips, today)` | the first of `orderHomeTrips` if under way or upcoming; else the last one ended no more than 3 days ago; else none | table test beside it |
| `lib/offline/policy.ts`, `rules.ts`, `store.ts`, `lib/queryCache.ts` :542 | `keepsTrip`, `inTripWindow`, `sweepExpired` | ask *is this the saved trip?*; every other trip is dropped, never an unsent write | their tests |
| `lib/offline/warm.ts` | `warmTrip`, `useWarmTrip` | from the shell; on open, return, reconnect and every 5 minutes; only pages whose `updatedAt` moved | `warm.test.ts` |
| `components/AppShell.tsx`, `components/trip/context/TripProvider.tsx` :125 | mounts | the first starts it, the second stops | their tests |
| `lib/offline/readiness.ts` **New** | `checkSaved` | reads back every item and finds every code file: saved, or what is missing | beside it |
| `lib/offline/status.ts` | store | the result and the confirmed-at time, kept on the device | `status.test.ts` |
| `components/offline/SavedStatus.tsx` **New** | component | the one line, used in both places | beside it |
| `components/home/NextTripHero.tsx`, `components/trip/TripHeader.tsx` | status row, ⋯ menu | draw it | their tests |

A full disk is *Not saved*, never silence. At most 4 requests at once, and none while the person waits on one. The old copy stays until the new trip is whole.
Option B of question 1 adds *Keep offline* to Home's trip menu and D11's warning: a part of its own.
If the phone walk after part 4 passed, `/offline-status` and its files go here.
**Red first:** `e2e/m70-saved.spec.ts` **New**: open only Home, go offline, read a page never visited. Then, on Home, somebody else changes a stop and it arrives.
**Preview walk:** Home until *Saved for offline*; change a stop on the computer; wait; airplane mode on the phone; it is there.

## Part 7 — The lock opens on the phone (~8 files)

**Theme.** D9, ADR-100 decision 10.

| File | Entry point | Change | Test |
|---|---|---|---|
| `lib/pwaLock.ts` | `unlockWithPasskey` | in the saved view with no signal: a local challenge, checked against the kept public key | `pwaLock.test.ts` |
| `lib/offline/store.ts` | `meta` | keeps the account's passkey public keys, emptied with the copy | `store.test.ts` |
| a session route that returns those keys | — | public keys only, to their owner | route int test |
| `components/PwaLockGate.tsx` | states | *Unlock* works in the saved view; the app still asks the server | `PwaLockGate.test.tsx` |

Until this part, a locked app stays locked with no signal. A local unlock must not count as activity for the app itself.
**Red first:** a signature from another key, and a replayed one, both stay locked. `e2e/m62-pwa-lock.spec.ts` gains an offline case.
**Unknown until a phone:** whether Android offers the passkey with no signal. If it does not, stop and ask Mitchell.
**Preview walk:** set the lock to its shortest time, airplane mode, reopen.

## Gate

The boxes are in the milestone. E2e evidence is CI on the top part. Two walks are Mitchell's: after part 4, and at the end.
