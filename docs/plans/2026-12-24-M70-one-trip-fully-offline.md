# M70 plan — One trip, fully offline

Milestone: `docs/milestones/M70-one-trip-fully-offline.md` (decisions D1–D12, answered 2026-12-24). ADR: `docs/architecture/ADR-100-one-trip-is-saved-whole-and-the-service-worker-opens-it.md`, amending ADR-098.
Part 0 is the prose-only tracking PR on `claude/m70-plan`; it merges last.
Deleted at gate close (`docs/plans/README.md`).

Paths are relative to `apps/web/src/` unless they start with `packages/`, `apps/`, `public/` (`apps/web/public/`), `e2e/` (`apps/web/e2e/`) or `docs/`.
Line numbers are from `main` at `0a5779ab1`, so treat them as a starting point, not as fact.
**New** marks a file that does not exist yet.

## Order

| Part | Branch | Depends on | Can run beside |
|---|---|---|---|
| 1 Unsent edits kept on the device | `claude/m70-part1-durable-edits` | — | — |
| 2 Opens from scratch | `claude/m70-part2-cold-start` | 1 (never before it) | — |
| **Stop: Mitchell tries part 2 on his phone** | | | |
| 3 One active trip | `claude/m70-part3-active-trip` | 2 | — |
| 4 Ready means checked | `claude/m70-part4-ready` | 3 | — |
| 5 Status and *Keep offline* | `claude/m70-part5-status` | 4 | — |
| 6 Placeholders | `claude/m70-part6-placeholders` | 5 | — |
| 7 The lock opens on the phone | `claude/m70-part7-lock` | 6 | — |

One stack: part 1 branches from `main`; part K+1 branches from part K's head. Files more than one part touches: `lib/offline/policy.ts` and `lib/offline/warm.ts` (3, 4, 6), `lib/offline/store.ts` (1, 2, 3, 4), `components/offline/OfflineRouter.tsx` (2, 6), `components/home/HomeScreen.tsx` (5 only).

Rules for every brief:
- No offline branch in a screen or a data handler. It goes in the shared path or a shared component.
- Offline e2e must prove the **worker** has no network too: assert that an uncached fetch made by the worker fails. If `context.setOffline` does not cover the worker, stop the server instead.
- Playwright here is desktop Chrome only. Say what is unverified on a phone.

Facts the parts share (the survey, 2026-12-24):
- **The window today:** `keepsTrip` (`lib/offline/policy.ts:201-209`): under way, `SOON_DAYS = 3` before (`packages/pages/src/now.ts:19`, also used by the public API, so leave it), or `KEEP_DAYS_AFTER_END` after (`policy.ts:192`). Undated trips are never kept.
- **Warm runs only from `TripProvider.tsx:123`** (`warm.ts:195-201`). `warm.ts:159-162` and the sweep in `store.ts:236` delete a trip outside the window, so they would delete a hand-picked one.
- **Two copies of a page:** Overview reads `page:` (`OverviewLens.tsx:240`), notebook screens read `pageView:`. Warming one does not fill the other.
- **The copy attaches only once the session names a user** (`components/offline/DeviceCopy.tsx:18-21`), which never happens offline. The owner is in IndexedDB `tc-device`, `meta.account` (`store.ts:59-62`).
- **Board units** are keyed (`TripProvider.tsx:533`) and applied once (`server/commands.ts:123-205`, `commandReceipts.ts`).
- **Builds:** Next with Turbopack, no build id exposed to the client, no list of a route's files, and a deploy removes the old files (`Dockerfile:131`).
- **`sw.js` deletes `caesura-static-*` caches** on activate, so use another prefix.
- **CSP** `connect-src` excludes Unsplash (`next.config.ts:102`). `worker-src 'self' blob:` is enough.

## Part 1 — Unsent edits kept on the device (~12 files)

**Theme.** ADR-100 decision 1. A board unit is stored when it is made and removed when the server answers. The board stays read-only offline (D8).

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

## Part 2 — Opens from scratch (~15 files)

**Theme.** ADR-100 decisions 2, 3, 4 and the code half of 6. It works for whatever M69 already keeps.

| File | Entry point | Change | Test |
|---|---|---|---|
| `public/sw.js` | whole file | the listener, exactly as decision 2; `addRoutes` where it exists | `lib/serviceWorker.test.ts:45` rewritten to pin what is answered |
| `app/offline-shell/page.tsx` **New** | page | static, no personal data, draws the address through the router | beside it |
| `components/offline/OfflineRouter.tsx`, `offlineScreens.tsx` | mount | can start with no server screen under it; on signal, loads the address properly once nothing is unsent | `OfflineRouter.test.tsx` |
| `components/offline/DeviceCopy.tsx` | :18-21 | attaches for `meta.account` when the session cannot be asked | `DeviceCopy.test.tsx` |
| `apps/web/scripts/offline-files.mjs` **New** | after build | writes the list of files the shell and every trip screen need, with the build's name | script test |
| `lib/offline/codeSet.ts` **New** | `saveCodeSet` | saves the list as one set; swaps only when complete | beside it |
| `components/ServiceWorkerRegistration.tsx` :20 | registration | starts the code save once idle | its test |
| `components/PwaLockGate.tsx` | `signedIn` | the shell passes the device's account, so the lock is **not** skipped; until part 7 it stays locked offline | `PwaLockGate.test.tsx` |
| `proxy.ts` | :332 | the shell needs no sign-in | its test |

**Open question for the builder, first:** can the file list be read from Turbopack's output? If not, save every built file except the admin console's, and report the size.
**Red first:** `e2e/m70-cold-start.spec.ts` **New** (from scratch: Home, trip, each view, notebooks, a page). Update `e2e/m39-installable.spec.ts:15`.
**Also prove:** the unload spec 20 of 20 with the listener; a worker shipped with no listener turns it off; a signed-out phone draws nothing personal; a redirect to sign-in is never kept.
**Preview walk (Mitchell's phone, before part 3):** install the preview, open a trip under way, wait, close the app, airplane mode, open it. If the preview's password gets in the way of installing it, say so and find another way before asking him.

## Part 3 — One active trip (~14 files)

**Theme.** D1–D4, ADR-100 decision 5.

| File | Entry point | Change | Test |
|---|---|---|---|
| `lib/offline/activeTrip.ts` **New** | `activeTrip(trips, now, choice)` | D2's rule, with its own 7-day constant | table test beside it |
| `lib/offline/store.ts` | :59, sweep :236 | keeps the choice; drops every other trip, never an unsent write | `store.test.ts` |
| `lib/offline/policy.ts` | `keepsTrip` :201, left out :187 | asks for the active trip; weather becomes kept; rows for polls, recent chat and trip covers | `policy.test.ts` |
| `lib/offline/warm.ts` | :159, :195 | warms the active trip from the app shell; one page answer fills `page:` and `pageView:` | `warm.test.ts` |
| `components/trip/context/TripProvider.tsx` | :123 | no longer starts the warm | its test |
| `components/AppShell.tsx` | beside `OfflineBar` :75 | starts it, on any screen | its test |
| `components/pages/blocks/PollBlock.tsx` :44, `components/trip/NotebooksMenu.tsx` :79, recent chat | reads | through `cachedRead` | their tests |

Trip settings' people list must be read through the cached read (`PeopleSection`, deferred from PR 912).
Bounded: at most 4 requests at once, and it yields to what the person is doing.
**Red first:** `e2e/m70-active-trip.spec.ts` **New**: open only Home, go offline, open a page never visited.
**Preview walk:** open Home, wait, airplane mode, open any page of the trip.

## Part 4 — Ready means checked (~9 files)

**Theme.** D5's facts, without the screens. ADR-100 decisions 6 and 7.

| File | Entry point | Change | Test |
|---|---|---|---|
| `lib/offline/readiness.ts` **New** | `checkReady` | reads back every item and every code file; returns ready, or what is missing | beside it |
| `lib/offline/status.ts` | store | progress, result and confirmed-at, stored on the device (today `savedAt` is memory only) | `status.test.ts` |
| `lib/offline/warm.ts` | refresh | on open, return, reconnect and every 5 minutes; a cheap check first, and a full read only if the trip moved | `warm.test.ts` |
| `lib/offline/codeSet.ts` | build change | the old set stays until the new one is complete | its test |
| `lib/offline/device.ts` | storage | asks for persistent storage; a full disk is *Not ready*, never silence | `device.test.ts` |

**Red first:** delete one saved item and expect *not ready* with a count of one.
**Preview walk:** nothing on screen until part 5.

## Part 5 — Status and *Keep offline* (~12 files)

**Theme.** D2, D5, D7 (other trips), D11, and asking before a sign-out that loses unsent work (KI-20261221-c).

| File | Entry point | Change | Test |
|---|---|---|---|
| `components/offline/OfflineStatus.tsx` **New** | component | the one status, used everywhere | beside it |
| `components/home/HomeScreen.tsx` | :613 `tripMenu`, :796-913 | *Keep offline*; the *isn't saved* warning | `HomeScreen.test.tsx` |
| `components/home/TripCard.tsx` :303, `NextTripHero.tsx` :333 | status row | the status; dimmed, *Needs a connection* | their tests |
| `components/trip/TripHeader.tsx` | :275-323, :336 | the status; in the ⋯ menu on a phone | `TripHeader*.test.tsx` |
| `components/offline/OfflineBar.tsx` | copy | warns when older than 24 hours | `OfflineBar.test.tsx` |
| `lib/signOutHere.ts` | sign-out | asks when the outbox is not empty | `signOutHere.test.ts` |

Dimming comes from one shared answer (*can this trip open now?*), not from a check in each card.
**Red first:** `e2e/m70-status.spec.ts` **New**.
**Preview walk:** watch Home go from *Saving* to *Ready offline*; choose another trip; airplane mode; try a dimmed one.

## Part 6 — Placeholders (~14 files)

**Theme.** D7, D10, KI-20261221-b (moves made in code) and KI-20261222-e (missing code).

| File | Entry point | Change | Test |
|---|---|---|---|
| `components/offline/NeedsConnection.tsx` **New** | component | the one placeholder | beside it |
| `components/lenses/MapLens.tsx` | `MapOfflineState` :999 | the day's stops, each with *Open in Maps* | `MapLens.test.tsx` |
| `lib/directions.ts` | :25 | a link that shows a place, not a route | `directions.test.ts` |
| `components/pages/BlockView.tsx`, `useExternalInputs.ts:63` | weather, poll, chat | last value with *as of*, or the placeholder | `useExternalInputs.test.ts` and each block's |
| `components/cover/CoverImage.tsx` | fallback | a drawing from `public/offline-covers/` | `CoverImage.test.tsx` |
| `lib/net.ts` | `networkError` :608 | our words, never the browser's | `net.test.ts` |
| `components/offline/OfflineRouter.tsx` | `navigate` | one way to move in code; an error boundary | `OfflineRouter.test.tsx` |
| chat panel, share, snapshots, nearby, saved days | their openers | *Needs a connection*, from one shared control | their tests |

Widget types, each with an offline test: weather, poll, recent chat, internal link, directions, the four charts, sunrise, time from home, country facts. The rest draw from kept data; one table test covers them.
**Red first:** a table test over every widget type and trip screen that fails on *Failed to fetch*.
**Preview walk:** airplane mode; the map view; a page with weather and a poll; ⌘K to a notebook.

## Part 7 — The lock opens on the phone (~8 files)

**Theme.** D9, ADR-100 decision 8.

| File | Entry point | Change | Test |
|---|---|---|---|
| `lib/pwaLock.ts` | unlock :170-190 | offline: a local challenge, checked against the kept public key | `pwaLock.test.ts` |
| `lib/offline/store.ts` | `meta` | keeps the account's passkey public keys, emptied with the copy | `store.test.ts` |
| a session route that returns those keys | — | public keys only, to their owner | route int test |
| `components/PwaLockGate.tsx` | states | *Unlock* offline; the server's check again once online | `PwaLockGate.test.tsx` |

**Red first:** a signature from another key, and a replayed one, both stay locked. `e2e/m62-pwa-lock.spec.ts` gains an offline case.
**Extra review:** this part and part 2 get a second, fresh review pass.
**Unknown until a phone:** whether Android offers the passkey with no signal. If it does not, stop and ask Mitchell.
**Preview walk:** set the lock to its shortest time, airplane mode, reopen.

## Gate

The boxes are in the milestone. E2e evidence is CI on the top part. Two walks are Mitchell's: after part 2, and at the end.
