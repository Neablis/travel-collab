# M70 — One trip, fully offline

**Status (2026-12-24): reshaped by Mitchell the same day it was scoped; parts 1 and 2 are built, not
merged; part 3 is being built.** Offline is now a small separate view of one saved trip, not the whole
app. Part 1 is PR 911 (draft), part 2 is PR 912 (reviewed; a fix for reading the device copy landed
after that, 3941dd59, and is not yet confirmed on his phone), and parts 3 to 8 were re-planned. No
question is open. ADR-100, which amends ADR-098. Plan:
`docs/plans/2026-12-24-M70-one-trip-fully-offline.md`. Part 0 is PR 910 on `claude/m70-plan` (prose
only, merges last). M65 stays current.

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
| 1 | A board edit waiting to be sent is kept on the device until the server answers (D6). Nothing new on screen | PR 911, built |
| 2 | The service worker, the saved set of files, and opening from scratch (D6). Its screen is replaced by parts 3 and 4 | PR 912, built, not to be merged alone |
| 3 | The saved trip: overview, days, notebooks, read from the device (D13) | Being built |
| 4 | It opens with no signal, from about 50 files instead of 307, and what it replaces is removed (D6, D13). **Mitchell tries this on his phone before part 5 starts** | |
| 5 | The bar and its button in the open app; the old offline screens go (D14, D16) | |
| 6 | The trip under way or starting within 7 days is saved from any screen, kept current, and says so (D4, D5, D15) | |
| 7 | *Keep offline* on a trip, and the warning about another (D11, D15) | |
| 8 | The app lock opens the saved trip on the phone (D9) | |

## Out of scope

- Normal screens working offline: Home, the board, maps, search, the assistant.
- Editing anything in the saved trip.
- A reminder the day before a trip that isn't saved (candidate).
- More than one trip kept, and any update while the app is closed.
- Covers, map tiles, *Open in Maps*.
- iPhone, Safari and Firefox as a gate.

## Exit gate

Every box is ticked only with evidence. "From scratch" means every page is closed, the network is
off **for the worker too**, and a new page opens the address.

- [ ] **From scratch (e2e):** `/`, `/home`, a trip's address and a notebook page's address each open the saved trip with no signal, and its overview, a day's stops and every notebook can be read. Seen red.
- [ ] **No edit is lost to the worker (e2e):** `m6-unload-flush` passes 20 of 20 with the listener in control and 400 ms of latency. Separately, with the unload request dropped on purpose, the edits land once each at the next open. Seen red.
- [ ] **Never the wrong person's trip:** after sign-out, or another account signing in, the saved view draws none of the earlier trip. Seen red.
- [ ] **The saved set is small and whole:** a test reads the list from the built page and fails if a file the page needs is missing or the list passes 80 files; the saved view draws in full while every request beyond the list fails (e2e). Seen red.
- [ ] **A deploy does not break it (e2e):** after a new build is served, the old saved set still opens offline until the new one is complete. Seen red.
- [ ] **Nothing switches by itself (e2e):** with the app open and the signal gone, the page and its address stay as they are for 30 seconds, and after a tap on a link, when the bar says it needs a connection; the bar's button opens the saved trip; the signal returning does not leave the saved trip. Seen red.
- [ ] **The right trip is saved:** a unit table covers under way, 7 and 8 days before, two under way, undated, ended 3 and 4 days ago, none, and chosen by hand: far off, undated, against one under way, and ended with and without another trip due. Seen red.
- [ ] ***Keep offline* holds (e2e):** a trip more than 7 days away, chosen from its menu, is saved, survives a restart, and opens in the saved view with no signal; until it is whole the earlier trip still opens; choosing it again hands back to the automatic choice. Seen red.
- [ ] **Home warns (e2e):** a trip starting within 7 days that is not the one kept is named with its button, which saves it and ends the warning; with nothing else due there is no warning. Seen red.
- [ ] **Saved without opening it (e2e):** opening only Home online saves the trip, and every page of it then opens in the saved view though none was visited. Seen red.
- [ ] **It keeps current (e2e):** a stop and a page changed by someone else, while the app sits on Home online, are in the saved view afterwards. Seen red.
- [ ] ***Saved* is true:** removing any one saved item (a page, the detail, one code file) turns *Saved* into *Not saved* with a count, and *Retry* mends it. Seen red.
- [ ] **The age is true:** it is of the last time the server confirmed the copy, survives a restart, and warns after 24 hours. Seen red.
- [ ] **Every widget has something to show:** a table test draws every widget type in the saved view with no network, and none shows *Failed to fetch*, a spinner that never ends, or a control that does nothing. Seen red.
- [ ] **The lock offline:** a start from scratch past the idle time asks for the passkey and opens only the saved trip; a refused or cancelled check stays locked. Seen red.
- [ ] **Signing out asks** when something is unsent. Seen red.
- [ ] **No normal screen or handler carries offline code of its own** (Mitchell, 2026-12-20), and nothing on the plan's *What goes* list is left: review of the whole diff.
- [ ] **CI green** on the top part.
- [ ] **[walk, after part 4]** Mitchell, on his Android phone: the installed app closed, airplane mode on, opened again; overview, days, a notebook.
- [ ] **[walk]** Mitchell, on his Android phone: Home opened online until *Saved for offline*, airplane mode on with the app open, the bar's button; app swiped away and reopened; a notebook never visited before; airplane mode off, *Open Caesura*. Then the same the next morning, without opening it in between.
