# M70 — One trip, fully offline

**Status (2026-12-26): closed, gate 20 of 20.** All eight parts (PRs 911 to 918) landed on `main`
through PR 918 (`b39dfed8`), and `deploy-production` run 51825188278 finished green. No migration.
ADR-100, which amends ADR-098. Part 0 is PR 910 on `claude/m70-plan`. The *From scratch* evidence is
on PR 920, open at the close. M65 stays current. The plan is deleted; what outlived it is under
*Kept from the plan*.

Mitchell, 2026-12-23, after walking M69 on his phone: *"The offline functionality really isn't
working well. Just the entire experience."* And: *"Maybe we should pivot the experience to have 1
active trip that is offline available entirely with proactive fetching of content so the entire
content of that one trip will be available while you are on it. So even if I close and open app
from scratch it stays available."* And: *"I don't want someone surprised trip hasn't synced just
after they start hiking."*

## Why this exists

What failed on his phone, and why (survey of `main` at `0a5779ab1`, 2026-12-24, by reading):

| What he saw | Cause |
|---|---|
| Opening the app with no signal shows *You're offline* | By design in M69 (D2): `public/sw.js` answers no request, so nothing can load. |
| Home lists trips, and each one opened fails to load | Home keeps the list of every trip, but a trip's content is kept only when it is under way, 1 to 3 days from starting, or ended 3 days ago or less, **and** its board has been opened. Nothing says which trips are kept. |
| Notebooks shows *Failed to fetch (caesura.today)* | Most likely the same cause (not proved): no copy was kept, and the browser's own error text is drawn as it is. |
| Maps and some widgets are empty | They need the network, and most have no offline state. |

Two more gaps the survey found: a screen whose code was never loaded crashes, and an edit still
waiting to be sent when the signal drops is lost with the page.

## Decisions

D1 to D12 were answered on 2026-12-24. Later that day, after offline had still not worked on his
phone, Mitchell changed the shape with two more decisions. **D13 and D14 are final and win over
anything earlier.** The two questions they left open were answered the same day, as D15 and D16.

| # | Decision | Answer |
|---|---|---|
| **D13** | What does offline look like? | **A small separate view of the next trip: overview, days, notebooks. No AI ask, no maps.** Mitchell: *"a skimmed down offline experience where we just show what we have when offline"*. The trip keeps being fetched while online, so the view stays current. Offline support in the normal screens is dropped from the plan. |
| **D14** | What if the signal drops while the app is open? | **Nothing switches by itself.** A bar says you're offline and offers a button to open the saved trip. |
| **D15** | Which trip is saved? | **"Within 7 days + manual".** By itself, only a trip under way or starting within 7 days. *Keep offline* on a trip chooses it by hand, and Home warns when another trip needs saving. Not the recommended *always the next trip*. The rules are under *Which trip is saved*. |
| **D16** | What does a tap on a link do in the open app with no signal? | **The page stays**, and the bar says it needs a connection. Only the button opens the saved trip. |

What D13 and D14 leave of the first twelve:

| # | Decision | Now |
|---|---|---|
| D1 | How many trips are kept? | **One per device**, unchanged. |
| D2 | Which trip? | **As first answered, and confirmed by D15**: under way, or starting within 7 days, or chosen by hand. |
| D3 | What is kept? | **Every day, stop and notebook page, the last weather read, and the code of the saved view.** No longer: covers, polls, chat, and the code of every trip screen. |
| D4 | When is it saved? | **Whenever Caesura is opened online**, on any screen; then on reconnect, on returning to the app, and every 5 minutes while it is open. Unchanged. |
| D5 | How does a person know? | **A status on Home and in the trip**: saving, saved with its age, or not saved with what is missing. *Saved* shows only after every item has been read back. After 24 hours it warns. Unchanged. |
| D6 | Does it open from scratch with no signal? | **Yes**, to the saved view. Unsent edits are kept on the device first. Unchanged. |
| D7 | Maps, widgets, other trips | **No maps and no other trips** (D13). A widget that needs the network shows its last value with its age (weather) or *Needs a connection* (poll, chat). No raw browser error anywhere. |
| D8 | Can the trip be edited offline? | **Not in the saved view: it is for reading.** A notebook page already open when the signal drops can still be typed in, as in M69. |
| D9 | What if the app lock is on? | **It unlocks on the phone**, and opens only the saved view. Unchanged. |
| D10 | Unsplash covers offline | **Gone:** the saved view has no covers. |
| D11 | You chose a trip and another is about to start | **Yours stays, and Home warns**, with a button to switch (D15). |
| D12 | Which phones must pass? | **Android**, on Mitchell's phone. iPhone, Safari and Firefox are untested, and listed as such. Unchanged. |

**A limit we say out loud:** a web app cannot rely on updating while it is closed. So the age is
always shown. With D15 it also means a trip is saved only if Caesura is opened with a signal in its
last 7 days, or was chosen by hand before. The *Next trip* card says from which day.

### Which trip is saved

D15's rules. Mitchell decided the 7 days, the choice by hand and the warning (D2, D11, D15). Rows
marked † were worked out from those while planning, and are his to change. The first row that
matches wins:

| | The trip saved |
|---|---|
| 1 | The one chosen by hand, until its last day has passed. An undated trip has no last day, so it stays until the choice is changed |
| 2 | The trip under way. With two, the one that started last |
| 3 | The trip starting soonest, if that is within 7 days |
| 4 | The trip that ended last, for 3 days after its end, chosen by hand or not |
| 5 | None |

- **After a chosen trip ends**, the choice is forgotten.† A trip under way or starting within 7 days
  takes over at once; with none, the ended trip stays for its 3 days. Waiting out the 3 days first
  would leave a trip starting the next morning unsaved.
- **Two candidates:** one is saved, by the table, and Home warns about the other.† That covers a
  chosen trip against another, a trip under way with the next starting within 7 days, and two under way.
- **The old copy stays until the new trip is whole**, so changing the choice never leaves nothing.
  With no signal, the saved view shows whichever trip is actually on the phone.
- **The choice belongs to this phone** and this account, is emptied at sign-out, and is dropped if the
  trip is deleted or the person leaves it.
- *Keep offline* is not offered on a trip that has ended.†

### Interaction sketches

**Part 3, the saved trip** (Mitchell picked this sketch, 2026-12-24)

```
┌────────────────────────────────────┐
│ Offline · saved 6:17   [Try again] │   yesterday or older: "saved Tue 18:02"
│ Iceland                            │   after 24 h: "Saved 2 days ago. It may be out of date."
│ 12 – 19 Jan                        │
│ [Overview] [Days] [Notebooks]      │
├────────────────────────────────────┤
│ Tue 13 Jan · Vik          (today)  │
│  09:00  Reynisfjara beach        ▸ │
│  12:30  Lunch, Black Beach       ▸ │
│         Pack the drone             │
│ Wed 14 Jan · Höfn                  │
└────────────────────────────────────┘

opens on    Days, scrolled to today, while the trip is under way; Overview otherwise
tab         tap, or ← → with the keyboard
a stop      tap or Enter opens it in place: address, notes, booking details. Again closes it
Notebooks   the list; tap one to read it. Phone Back returns to the list, then to the last tab
a link to another notebook of the trip opens it here; any other link into the app is plain text
widgets     draw from the saved trip. Weather: "14° · as of 08:14". Poll, chat: "Needs a connection"
[Try again] loads the real page. With no signal still: "Still no connection."
never here  AI ask, maps, covers, editing, other trips
nothing saved: "No trip is saved on this phone. Open Caesura with a signal to save one."
copy unreadable: "The saved trip could not be read on this phone." (not "nothing saved")
```

**Part 4, opening the app**

```
app opened from scratch
  signal          the normal app
  no signal       the saved trip, at once
  weak signal     the normal app if it answers in 5 seconds, else the saved trip
signal returns while the saved trip is open:
  it stays. A line says "You're back online." [Open Caesura]
```

**Part 5, the signal drops while the app is open**

```
┌──────────────────────────────────────────┐
│ You're offline.        [Open saved trip] │   Tab then Enter; read out once by a screen reader
└──────────────────────────────────────────┘
  the page under it does not move
  a tap on a link: stays; the bar says "That needs a connection."   (D16)
  a tab of the same trip that is already loaded still switches
  nothing saved: "You're offline. No trip is saved on this phone."  (no button)
  signal back: the bar goes away
Sign out with something unsent: "2 changes haven't been sent. Sign out and lose them?" [Stay] [Sign out]
```

**Part 6, saved and current**

```
Home, on the Next trip card, and the trip's header (its ⋯ menu on a phone):
  Saving for offline…
  ✓ Saved for offline · 8 min ago
  ! Not saved for offline: 3 pages missing · [Retry]
  ! Saved 2 days ago. Updating…            (over 24 h)
  Next trip, more than 7 days away and not chosen:
  Saves for offline when Caesura is opened from 5 Jan
[Retry] saves again now. The rest is text; nothing to press.
```

**Part 7, *Keep offline* and the warning**

```
a trip's ⋯ menu, on its Home card and on the Next trip card; in the trip, the same item by its status
  Keep offline              tap or Enter: chosen. The menu closes; that trip's card shows
                            "Saving for offline…", then "✓ Saved for offline · just now"
  ✓ Keep offline            ticked = chosen by hand. Again: back to the automatic choice
  with no signal            the choice is remembered: "Not saved yet. Open Caesura with a signal."
                            the trip saved before still opens
  a trip that has ended     the item is not there

Home, one line above the Next trip card, when a trip under way or starting within 7 days
is not the one being kept:
  ! Portugal starts in 2 days and isn't saved for offline.   [Save it instead]
  ! Portugal is under way and isn't saved for offline.       [Save it instead]
  the trip under way is kept by itself, and Portugal is next:
  ! Portugal starts in 2 days. It saves after Iceland ends, when Caesura is opened.  [Save it instead]
[Save it instead]   chooses Portugal by hand; Iceland stays on the phone until Portugal is whole
several others      only the first, in Home's order
no dismiss          it goes when that trip is the one kept, or is over
```

**Part 8, the lock**

```
lock on, past its idle time, no signal, app opened
  the lock screen -> [Unlock] -> fingerprint or face, checked on the phone -> the saved trip
  refused or cancelled: stays locked, says why
signal back, [Open Caesura]: the server's own check, as today
```

## Parts

| Part | Theme | State |
|---|---|---|
| 1 | A board edit waiting to be sent is kept on the device until the server answers (D6). Nothing new on screen | PR 911, merged |
| 2 | The service worker, the saved set of files, and opening from scratch (D6). Its screen is replaced by parts 3 and 4 | PR 912, merged; its screen replaced by parts 3 and 4 |
| 3 | The saved trip: overview, days, notebooks, read from the device (D13) | PR 913, merged |
| 4 | It opens with no signal, from about 50 files instead of 307, and what it replaces is removed (D6, D13). **Mitchell tries this on his phone before part 5 starts** | PR 914, merged; walked on Android |
| 5 | The bar and its button in the open app; the old offline screens go (D14, D16) | PR 915, merged; walked on Android |
| 6 | The trip under way or starting within 7 days is saved from any screen, kept current, and says so (D4, D5, D15) | PR 916, merged |
| 7 | *Keep offline* on a trip, and the warning about another (D11, D15) | PR 917, merged |
| 8 | The app lock opens the saved trip on the phone (D9) | PR 918, merged |

## Out of scope

- Normal screens working offline: Home, the board, maps, search, the assistant.
- Editing anything in the saved trip.
- A reminder the day before a trip that isn't saved (candidate).
- More than one trip kept, and any update while the app is closed.
- Covers, map tiles, *Open in Maps*.
- iPhone, Safari and Firefox as a gate.

## Exit gate

Every box is ticked only with evidence. "From scratch" means every page is closed, the network is
off **for the worker too**, and a new page opens the address. Every spec and test named below ran in
CI run 51738586783 on `0b587c8e`, green, except where a box's evidence names another run.

- [x] **From scratch (e2e):** `/`, `/home`, a trip's address and a notebook page's address each open the saved trip with no signal, and its overview, a day's stops and every notebook can be read. Seen red.
  Evidence: PR 920 (`claude/m70-part10-cold-start-e2e`, head `e48f2717`, open at the close), CI run
  52009636626 green. `e2e/m70-cold-start.spec.ts` asserts the Overview tab, each day's stop and every
  notebook. Red: PR 920, planned stops, Overview content and a notebook's document each left undrawn.
  The same PR lists the Overview page among the saved trip's notebooks, so it can be read while a trip
  is on (Mitchell, 2026-12-26: all notebooks should be readable).
- [x] **No edit is lost to the worker (e2e):** `m6-unload-flush` passes 20 of 20 with the listener in control and 400 ms of latency. Separately, with the unload request dropped on purpose, the edits land once each at the next open. Seen red.
  Evidence: `e2e/m6-unload-flush.spec.ts:104` (dropped request) and `:200` (listener in control, 400 ms); `--repeat-each=20` on PR 914, 101 passed, 20 of 20 per test. Red: PR 911, `Expected: 4 Received: 0`.
- [x] **Never the wrong person's trip:** after sign-out, or another account signing in, the saved view draws none of the earlier trip. Seen red.
  Evidence: `e2e/m70-cold-start.spec.ts:285`. Red: PR 913 (`savedTrip`, hint check removed); PR 914 (the spec against part 2).
- [x] **The saved set is small and whole:** a test reads the list from the built page and fails if a file the page needs is missing or the list passes 80 files; the saved view draws in full while every request beyond the list fails (e2e). Seen red.
  Evidence: `e2e/m70-cold-start.spec.ts:170` (every loaded build file is in the cache, and the view draws offline); `scripts/offline-files.test.ts:16,33` (limit 80; 56 files on PR 914). Red: PR 914, against the earlier list.
- [x] **A deploy does not break it (e2e):** after a new build is served, the old saved set still opens offline until the new one is complete. Seen red.
  Evidence: `e2e/m70-cold-start.spec.ts:318` and `:354`. Red: PR 912 (`codeSet`, half sets); PR 914 (the spec against part 2).
- [x] **Nothing switches by itself (e2e):** with the app open and the signal gone, the page and its address stay as they are for 30 seconds, and after a tap on a link, when the bar says it needs a connection; the bar's button opens the saved trip; the signal returning does not leave the saved trip. Seen red.
  Evidence: `e2e/m70-offline-bar.spec.ts:46`. Red: PR 915, listener not attached.
- [x] **The right trip is saved:** a unit table covers under way, 7 and 8 days before, two under way, undated, ended 3 and 4 days ago, none, and chosen by hand: far off, undated, against one under way, and ended with and without another trip due. Seen red.
  Evidence: `lib/offline/nextTrip.test.ts:15,36`. Red: PR 916 (7 days made 8), PR 917 (chosen rows).
- [x] ***Keep offline* holds (e2e):** a trip more than 7 days away, chosen from its menu, is saved, survives a restart, and opens in the saved view with no signal; until it is whole the earlier trip still opens; choosing it again hands back to the automatic choice. Seen red.
  Evidence: `e2e/m70-keep-offline.spec.ts:37`. Red: PR 917, the spec before the implementation.
- [x] **Home warns (e2e):** a trip starting within 7 days that is not the one kept is named with its button, which saves it and ends the warning; with nothing else due there is no warning. Seen red.
  Evidence: `e2e/m70-keep-offline.spec.ts:37`. Red: PR 917, warning not mounted.
- [x] **Saved without opening it (e2e):** opening only Home online saves the trip, and every page of it then opens in the saved view though none was visited. Seen red.
  Evidence: `e2e/m70-saved.spec.ts:63`. It opens one never-visited notebook; that every page is on the device is the *Saved* check the test waits for (`lib/offline/readiness.test.ts:42`). Red: PR 916.
- [x] **It keeps current (e2e):** a stop and a page changed by someone else, while the app sits on Home online, are in the saved view afterwards. Seen red.
  Evidence: `e2e/m70-saved.spec.ts:63`. It asserts the change in the device copy the saved view reads, not on the drawn view. Red: PR 916.
- [x] ***Saved* is true:** removing any one saved item (a page, the detail, one code file) turns *Saved* into *Not saved* with a count, and *Retry* mends it. Seen red.
  Evidence: by unit layers, not one end-to-end run: `lib/offline/readiness.test.ts:42,47,52` (each item counted), `components/offline/SavedStatus.test.tsx:33,76` (the words and *Retry*), `lib/offline/warm.test.ts:356` and `codeSet.test.ts:114` (fetched again). Red: PR 916.
- [x] **The age is true:** it is of the last time the server confirmed the copy, survives a restart, and warns after 24 hours. Seen red.
  Evidence: `lib/offline/savedTrip.test.ts:33` (server-confirmed age, read back from the device), `lib/offline/warm.test.ts:346`, `components/offline/SavedStatus.test.tsx:33`. Red: PR 916, warn after 3 days.
- [x] **Every widget has something to show:** a table test draws every widget type in the saved view with no network, and none shows *Failed to fetch*, a spinner that never ends, or a control that does nothing. Seen red.
  Evidence: `components/offline/SavedNotebook.test.tsx:46,54`. Red: PR 913.
- [x] **The lock offline:** a start from scratch past the idle time asks for the passkey and opens only the saved trip; a refused or cancelled check stays locked. Seen red.
  Evidence: `e2e/m62-pwa-lock.spec.ts:115`; cancelled, `lib/pwaLock.test.ts:284`. Red: PR 918. Not tried on a phone.
- [x] **Signing out asks** when something is unsent. Seen red.
  Evidence: `components/AccountMenu.test.tsx:324`, `components/account/AccountScreen.test.tsx:260`. Red: PR 915.
- [x] **No normal screen or handler carries offline code of its own** (Mitchell, 2026-12-20), and nothing on the plan's *What goes* list is left: review of the whole diff.
  Evidence: whole-diff review of `0a5779ab..1e75f9a0`, passed. `TripProvider.tsx` and `queueDrain.ts`
  carry offline logic that ADR-100 decision 1 and plan part 1 require there. Three notes are not in the
  plan's tables and none blocks: N1 a resize listener in `TripHeader.tsx`, N2 the unsent warning in
  `CloseAccountSection.tsx`, N3 the passkey refresh in `lib/mfaClient.ts`.
- [x] **CI green** on the top part.
  Evidence: CI run 51738586783 on `0b587c8e`, green.
- [x] **[walk, after part 4]** Mitchell, on his Android phone: the installed app closed, airplane mode on, opened again; overview, days, a notebook.
  Evidence: Mitchell walked parts 4 and 5 on an Android phone and reported that all of it worked (reported in the orchestrator session, 2026-12-25).
- [x] **[walk]** Mitchell, on his Android phone: Home opened online until *Saved for offline*, airplane mode on with the app open, the bar's button; app swiped away and reopened; a notebook never visited before; airplane mode off, *Open Caesura*. Then the same the next morning, without opening it in between.
  Evidence: Mitchell's report, 2026-12-26: "I did the walk".

## Kept from the plan

- The saved view imports no app provider, router, `cachedRead`, `send()` or map, and has no
  `import()`: what its built page names is the whole saved set (ADR-100 decisions 3 and 4).
- A normal screen or data handler gets no offline branch.
- An offline e2e must take the **worker's** network away too. `context.setOffline` does not; use
  `apps/web/e2e/forwarder.ts`.
- Playwright here is desktop Chromium. Say what is unverified on a phone.

## Retro — written 2026-12-25, updated at the close 2026-12-26 (20 of 20 boxes ticked)

### What went well

- Eight parts landed as one stack through PR 918, with a red-first table in every part PR and no
  migration.
- Trying part 4 on a phone before building on it was done this time (M69's lesson), and parts 4
  and 5 worked there.
- Walk fixes: PR 919 (*Keep offline* tick and Home menu, level currency select) and PR 920 (the
  Overview page readable offline, and the *From scratch* assertions).
- The small view saves 56 files, 2.7 MB, where the whole app took 310 files, 13.3 MB (PR 914).
- Reviews found real faults before the merge, among them an error page that had lost its button
  (fixed in `0b587c8e`).

### What could be better

- **The first shape was built before it was tried.** Part 2 ran the whole app from saved files,
  did not work on Mitchell's phone, and most of it was removed by part 4. Six re-planned parts
  followed.
- **The one full CI run started red** (run 51728923573): 5 JSDoc, a folder cycle, the m22 CSP eval
  spec and the responsive layout spec. The lint ones were known before it started (PR 918 body).
  The run on `97e5c7e8` was green, and 51738586783 on `0b587c8e` after the error-page fix.
- **Two KI entries took the same id** (`KI-2026-12-24-d`), one on the M69 close branch and one on
  the part stack. The close renamed M69's to `-e`.
- **One exit box asked for more than its e2e asserts** (*From scratch*), and one asked for a
  whole-diff review that no step runs. Both were found at the close and met on 2026-12-26.

### Leftovers

- Whether Android offers the passkey with no signal is unknown.
- Offline, trip settings prints *No connection* under the people list.
- One high Dependabot alert on `main`, not looked at.
- `KI-2026-12-25`: signing out with no signal leaves you signed in once it returns. Mitchell chose
  to file it.
- `KI-2026-12-25-b`: an ES384 or ML-DSA passkey cannot unlock with no signal. New passkeys are
  limited to ES256, EdDSA and RS256. The Security tab says so on such a passkey since 2026-12-28.
- `KI-2026-12-25-c` and `-d`: two specs flaked once in CI, cause unknown.
- `KI-2026-12-24-d`: a page whose body stalls is not answered with the saved trip.
- From the earlier parts: `KI-2026-12-24` (a refused live edit leaves no record), resolved in
  PR 939, and `KI-2026-12-24-b` (React 418 just after sign-in).

## Spend
<!-- session-metrics:milestone v1 -->

Five sessions. The block below is the fifth (the orchestrator and this close), read while it was
still running; the others are as carried in their handoffs. Only the block is generated here.

| Session | Agents | Calls | Units | Cost (USD) |
|---|---|---|---|---|
| 1 (`session_01PDLEVUvCYrDsRTChVsgsg1`) | 18 | 372 | 9.00M | 19.31 |
| 2 (`session_01PDLEVVrKQwSfwTxMqHbotD`) | 17 | 336 | 9.52M | 23.65 |
| 3 (`session_01PDLEVSq1htv3q9uxaHsxDU`) | 22 | 431 | 10.84M | 25.28 |
| 4 (`session_01PDLEVThnf3fRpQWcrjp8mN`) | 24 | 467 | 9.50M | 20.93 |
| 5 (`session_01PDLEVVbcdWwNTAiBkFsbbP`) | see below | see below | see below | 1.97 |

Costs are each session's recorded `cost_usd`, read at the close; sessions 4 and 5 were still
running. Session 2 also did M69's close, which is not separated out. **No by-model breakdown:**
neither the block nor the session record gives one.

Session 4, by who: `phase-implementer` 12 agents, 273 calls, 5.26M (55.4%); orchestrator 93 calls,
average context 189k, peak 263k, 2.25M (23.7%); `part-reviewer` 10 agents, 94 calls, 1.81M (19.1%);
`general-purpose` 1, 7 calls, 179k (1.9%). Its orchestrator turns: subagent report 45.4%, finished
26.8%, human 27.8%.

### Session 5

2 agents, 33 API calls, 981k units, $1.97 recorded. One call is one assistant `message.id`; units = input + 1.25 × cache write + 0.1 × cache read (output excluded, transcripts understate it).

**By agent type**

| Who | Agents | Calls | Avg context | Peak context | Units | ≈ $ | Share |
|---|---|---|---|---|---|---|---|
| `general-purpose` | 1 | 16 | 177k | 248k | 569k | $1.14 | 58.0% |
| `orchestrator` | 1 | 17 | 135k | 147k | 412k | $0.83 | 42.0% |

**Costliest agents**

| Agent (description) | Type | Calls | Avg context | Peak context | Units | ≈ $ |
|---|---|---|---|---|---|---|
| Close M70 on part 0 | `general-purpose` | 16 | 177k | 248k | 569k | $1.14 |

**Orchestrator turns, by what started them**

| What started the turn | Turns | Units | ≈ $ | Share of orchestrator | Idle |
|---|---|---|---|---|---|
| GitHub / trigger notification | 0 | 0 | $0.00 | 0.0% | 0 of 0 (0 units) |
| Subagent report | 0 | 0 | $0.00 | 0.0% | – |
| Subagent finished | 3 | 240k | $0.48 | 58.2% | – |
| Harness | 0 | 0 | $0.00 | 0.0% | – |
| Human | 3 | 172k | $0.35 | 41.8% | – |
| Other (unrecognised frame) | 0 | 0 | $0.00 | 0.0% | – |

**Follow-ups and cache re-writes**

| Measure | Count | Tokens |
|---|---|---|
| `SendMessage` calls by the orchestrator | 0 | – |
| Coordinator messages received mid-life, by 0 subagent(s) | 0 | – |
| Full cache re-writes in subagents | 0 | 0 |
| — directly after a coordinator message | 0 | 0 |

**Guard hooks**

None recorded.

**Targets**

| Target | Result | Measured |
|---|---|---|
| Orchestrator share of units < 15% | missed | 42.0% |
| No phase-implementer averaging > 250k context | not measurable | no phase-implementer transcripts |
| GitHub wakes per merged part < 5 | met | 0 / 8 = 0.0 |
| Dollars per 1k lines added < 20 | see below | this row would count only this session's cost |
| Coordinator-message re-writes <= 2 | met | 0 |

### Spend against the last milestone

- **Lines added:** 7,980 in PR 918's merge, without `docs/`, `*.generated.json` and
  `pnpm-lock.yaml` (8,067 added and 2,052 removed over 162 files in all). M69: 14,403.
- **Dollars per 1,000 lines added under 20: met**, 11.4 (91.14 over 7,980). M69: not measurable.
- **Orchestrator share under 15%: missed** in session 4 (23.7%) and session 5 (below), whose work
  is mostly talking to Mitchell and one close agent. Not carried for sessions 1 to 3. M69: missed
  (25.4%, 15.7%, 17.0%).
- **No builder averaging over 250k:** not carried for sessions 1 to 4. M69: met, worst 220k.
- **GitHub wakes per merged part under 5:** 0 in session 4 by its turn table; not carried for 1 to 3.
- **Cache re-writes after a coordinator message, 2 or fewer:** not carried for sessions 1 to 4.
