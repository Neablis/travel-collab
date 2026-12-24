# M70 — One trip, fully offline

**Status (2026-12-24): scoped, every decision answered by Mitchell; not started.** ADR-100, which
amends ADR-098. Plan: `docs/plans/2026-12-24-M70-one-trip-fully-offline.md`. Part 0 is on
`claude/m70-plan` (prose only, merges last). M65 stays current.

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

D1 to D8 were proposed on 2026-12-23 and accepted as a whole on 2026-12-24 (*"Plan it this way"*).
D9 to D12 were asked one by one on 2026-12-24, and answered as recommended.

| # | Decision | Answer |
|---|---|---|
| D1 | How many trips are kept? | **One per device, the active trip, in full.** This replaces M69 D3. |
| D2 | Which trip is active? | **The trip under way, or else the next one starting within 7 days.** With two under way, the one that started last. *Keep offline* on any trip chooses it by hand; an undated trip can only be chosen by hand. An active trip stays kept until 3 days after it ends. |
| D3 | What is kept? | **Every day, stop, notebook page and cover image we serve ourselves, the last value of weather, poll and chat widgets, and the code of every trip screen.** |
| D4 | When is it saved? | **Whenever Caesura is opened online**, on any screen, not only on that trip. Then on reconnect, on returning to the app, and every 5 minutes while it is open. |
| D5 | How does a person know? | **A status on Home and in the trip:** *Saving 12 of 18*, *Ready offline · updated 8 min ago*, or *Not ready: 3 pages missing · Retry*. ***Ready* shows only after every item has been read back from the device.** After 24 hours without an update it warns. |
| D6 | Does it open from scratch with no signal? | **Yes.** The service worker answers page loads when the network cannot. This reverses the *no fetch listener* rule (KI-20261009-e, M69 D2). Edits waiting to be sent are first kept on the device, so a dropped request cannot lose them. |
| D7 | What do maps, widgets and other trips show offline? | **Maps:** a placeholder with the address and *Open in Maps*. **Widgets:** the last value and its age, or a placeholder. **Other trips on Home:** dimmed, *Needs a connection*, and they do not open. No screen shows a browser's raw error. |
| D8 | Can the trip be edited offline? | **As in M69:** notebook text can be typed, and the board is read-only. |
| D9 | What if the app lock is on? | **It unlocks on the phone.** The passkey check is verified on the device, and opens only the saved trip. It is weaker than the server's check. |
| D10 | What does an Unsplash cover show offline? | **A drawing**, one of the three in `public/offline-covers/`. Unsplash photos are loaded from its own site and are not copied. Covers from an image link are kept. |
| D11 | What if you chose a trip and another is about to start? | **Yours stays, and Home warns:** the other trip starts soon and isn't saved, with a button to switch. |
| D12 | Which phones must pass? | **Android**, on Mitchell's phone. iPhone is expected to work and is listed as untested. |

**A limit we say out loud:** a web app cannot rely on updating while it is closed. So saving starts
a week ahead, and the age is always shown.

### Interaction sketches

```
Home, online
  ┌ Iceland · starts in 4 days ──────────────┐
  │ Saving for offline · 12 of 18             │
  └───────────────────────────────────────────┘
  then:  ✓ Ready offline · updated 8 min ago
  or:    ! Not ready: 3 pages missing · [Retry]
  over 24 h: ! Saved 2 days ago. Open with a signal to update.

  trip menu (⋯) -> Keep offline          (any trip; Enter or tap)
     chosen: "Keep offline" is ticked; choosing again hands back to the automatic choice
     another trip starts within 7 days and is not the one kept:
     ! Portugal starts in 2 days and isn't saved. [Save it instead]

Trip header: the same status; on a phone it is in the ⋯ menu and, when not ready, a line under the title

No signal, app opened from scratch
  app lock on  -> fingerprint or face, checked on the phone -> Home
  Home: the kept trip opens; the others are dimmed, "Needs a connection"
  nothing kept: "No trip is saved on this phone. Open Caesura with a signal to save one."
  bar: Offline — showing your trip as saved at 14:32

Map view:   "The map needs a connection."  list of the day's stops, each [Open in Maps]
Weather:    "14° · as of 08:14"
Sign out with something unsent: "2 changes haven't been sent. Sign out and lose them?" [Stay] [Sign out]
```

## Parts

| Part | Theme |
|---|---|
| 1 | A board edit waiting to be sent is kept on the device until the server answers (D6). Nothing new on screen |
| 2 | The app opens from scratch with no signal (D6). **Mitchell tries this on his phone before part 3 starts** |
| 3 | One active trip: the choice, and saving all of it from any screen (D1–D4) |
| 4 | Ready means checked: the read-back, progress and freshness (D4, D5) |
| 5 | The status on Home and in the trip, *Keep offline*, and the warnings (D2, D5, D7, D11) |
| 6 | Maps, widgets, covers and errors offline (D7, D10) |
| 7 | The app lock opens on the phone (D9) |

## Out of scope

- Editing the board offline.
- A reminder the day before a trip that isn't saved (candidate).
- More than one trip kept, and any update while the app is closed.
- Map tiles and Unsplash photos offline.
- iPhone as a gate.

## Exit gate

Every box is ticked only with evidence. "From scratch" means every page is closed, the network is
off **for the worker too**, and a new page opens the address.

- [ ] **From scratch (e2e):** with the active trip *Ready*, `/home`, the trip, each of its views, the notebook list and a page all open from scratch with no signal. Seen red.
- [ ] **No edit is lost to the worker (e2e):** `m6-unload-flush` passes 20 of 20 with the listener in control and 400 ms of latency. Separately, with the unload request dropped on purpose, the edits land once each at the next open. Seen red.
- [ ] **Never the wrong person's trip:** after sign-out, or another account signing in, a start from scratch with no signal draws none of the earlier trip. Seen red.
- [ ] **The right trip is active:** a unit table covers under way, 7 and 8 days before, undated, ended, two under way, and chosen by hand; a chosen trip outside the window survives a restart. Seen red.
- [ ] **Saved without opening it (e2e):** opening only Home online saves the active trip, and every page of it then opens offline though none was visited. Seen red.
- [ ] **Ready is true:** removing any one saved item (a page, the detail, one code file) turns *Ready* into *Not ready* with a count, and *Retry* mends it. Seen red.
- [ ] **A deploy does not break it (e2e):** after a new build is served, the old saved set still opens offline until the new one is complete. Seen red.
- [ ] **Freshness is shown:** the age is of the last time the server confirmed the copy, survives a restart, and warns after 24 hours. Seen red.
- [ ] **Placeholders:** every widget type and map in the plan's list has its offline state in a test, and no screen shows *Failed to fetch*. Seen red.
- [ ] **Other trips (e2e):** offline they are dimmed and do not open. Seen red.
- [ ] **The lock offline:** a start from scratch past the idle time asks for the passkey and opens only the saved trip; a refused or cancelled check stays locked. Seen red.
- [ ] **Signing out asks** when something is unsent. Seen red.
- [ ] **No screen or handler carries its own offline code** (Mitchell, 2026-12-20): review of the whole diff.
- [ ] **CI green** on the top part.
- [ ] **[walk, after part 2]** Mitchell, on his Android phone: the installed app closed, airplane mode on, opened again.
- [ ] **[walk]** Mitchell, on his Android phone: Home opened online until *Ready offline*, airplane mode on, app swiped away and reopened; the trip, map, widgets, notebooks and a page never visited before; typing in a page; airplane mode off, and it saves. Then the same the next morning, without opening it in between.
