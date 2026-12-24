# ADR-100: One trip is saved whole, and the service worker opens it

**Status:** **Accepted 2026-12-24**, and reshaped by Mitchell the same day, before any of it merged
(M70 D13 to D16): with no signal the worker opens one small view of the one saved trip, not the whole app.
This text replaces the first version; *Rejected* keeps what it said.
**Deciders:** Mitchell (product/eng); Claude (drafted).
**Amends:** ADR-098: its decision 5 (the offline router, removed), decision 6 (what is kept), decision
7's *no fetch listener*, and its rejection of a service-worker fetch listener. The rest stands: one
policy table, one read path, one `send()`, one outbox, one conflict bar, and no offline code in a
normal screen.
**Builds on:** ADR-066 (keyed units, applied once), KI-20261009-e, M62 (the app lock).

## Context

M69 kept several trips by a date window, only once each had been opened, and could not open the app
with no signal. On a phone that failed (M70, *Why this exists*). A phone often discards a page in
the background, so "while the app is open" is not a state a traveller can count on.

The first version of this ADR ran the whole app from saved files. PR 912 built it. It works in
desktop Chromium, and has not yet worked end to end on Mitchell's phone. It is also large: the build
does not say which files a screen will ask for, so every built file is saved, 307 of them and 12.6 MB,
and every screen, link and widget of the app needs an answer for *no signal*. One of 307 files failing
is enough for nothing to open.

The earlier fetch listener lost the unload request that carries unsent edits, on 13 of 20 reloads. A
listener that declines a request still delays it. The loss was final because those edits lived only
in memory.

## Decision

1. **Unsent edits are durable before there is a listener.** A board unit is written to the outbox
   when it is made and removed when the server answers. The unload request stays, as the fast path.
   If it is dropped, the outbox sends the unit at the next open. The server applies a unit key once
   (`command_receipts`), so sending twice is safe. **Part 1 ships before the listener, always.**
2. **Offline is one page, `/offline-trip`, separate from the app.** It shows the saved trip's
   overview, days and notebooks, for reading. It has no app header, no router, no session, no
   assistant, no map and no editor. It is static and holds nothing about a person: everything on
   screen is read from the device copy in the browser.
3. **It reads the device copy directly**, not through the app's read path. Nothing in it waits for,
   or falls back from, the network, so a weak signal cannot slow it. Each entry is still parsed by its
   policy row. It draws for the account that owns the copy, and only while the signed-in hint is set.
   An explicit sign-out empties the copy. A copy that cannot be read says so, and is not reported as
   *nothing saved*.
4. **Its files are exactly what its built page names.** The page imports everything up front (no
   `import()` of its own), so the list is read from the page's own prerendered HTML and stylesheets.
   Measured on 2026-12-24 with a throwaway page holding the notebook reader, every widget, the lock
   and the device copy: **50 files, 2.3 MB** (0.9 MB compressed), against 307 and 12.6 MB. A test holds the
   list to the page.
5. **The worker answers two kinds of request, and nothing else.**
   - **A page load** of an app address, `/` or Playbooks: the network first; the saved page, in place, if
     that fails or, except for Playbooks, gives no answer in 5 seconds. Playbooks waits for a real
     failure. `/offline-trip` itself: the saved copy first, so the button in the open app never waits.
     Sign-in, invites, other public pages, `/admin`, `/api` and `/monitoring` are left alone. Maintenance
     mode's own notice is shown. The server's pages are never saved.
   - **Build files** under `/_next/static/`: the saved copy first, because their names change with
     their content.
   - API calls never reach the listener where the browser supports static routes (`addRoutes`).
     Elsewhere they pass through it undelayed, and decision 1 covers the loss.
6. **Nothing switches by itself while a page is open** (D14). The app shows a bar with a button to
   `/offline-trip`. The saved view shows a button back. Neither moves on a signal change. ADR-098's
   offline router, which drew normal screens with no signal, is removed.
   **A limit:** when Next cannot fetch a screen it falls back to a page load, which the worker answers
   with the saved trip. A link tapped with no signal is held, and the bar says it needs a connection (D16), so that this does not
   happen. A move made in code, or Back to
   an earlier document, can still end there.
7. **One trip is saved, from the app shell, on any screen.** One function chooses it from the trips
   list, the clock and the choice made by hand (D15): the chosen trip until its last day has passed; else the
   one under way; else the next one starting within 7 days; else one that ended in the last 3 days; else none.
   The old window stops deciding what is kept. The choice is kept on the device, per account, and emptied
   with the copy. The earlier trip stays until the new one is whole, and the saved view reads the trip
   recorded as whole, not the one the clock would choose. Home warns of a trip under way or starting
   within 7 days that is not the one kept. While online the saved trip is fetched again on open, on
   return, on reconnect and every 5 minutes; only pages whose `updatedAt` moved are read again. What a
   screen reads in between is kept too.
8. **Code is swapped in as a set.** A set is used only when complete, and the previous one stays until
   then. It names its build; a deploy starts a new one.
9. **Saved is a checked fact.** After saving, every item is read back and parsed, and every code file is
   found in the cache. The result, the missing items, and the time the server last confirmed the copy
   are stored, and checked again when the app starts.
10. **The lock can be opened on the device, for the saved view only.** The passkey's public key is
    kept with the copy, and the signature is checked in the browser against a fresh random challenge.
    Online, the server's check is needed again.

## Consequences

- Home, the board, maps and search do not work with no signal, and are not meant to. A new screen or
  widget costs offline nothing, except that a new widget must draw in the saved view (a table test).
- The saved view reuses the notebook reader and widgets, so it can break when they change. It shares
  no provider, router or cache with the app.
- What M69 gave the open app partly goes: moving between Home, a trip and its notebooks with no signal.
  An open page stays readable, and notebook typing is still kept and sent later.
- A tab of the board whose code was never loaded cannot open offline. The app's error page offers the
  saved trip instead of *Application error* (KI-20261222-e).
- Anyone holding an unlocked phone can read the saved trip with no signal, unless the app lock is
  on. The copy is still not encrypted, so a local unlock stops a person, not a tool.
- `serviceWorker.test.ts` and `m39-installable.spec.ts` assert exactly which requests are answered.
- A broken worker could affect every page load. `sw.js` is never cached by the browser
  (`updateViaCache: "none"`), so shipping a worker with no listener turns it off.
- A web app cannot update itself reliably while closed. The age is shown instead.
- A trip nobody chose is saved only if the app is opened with a signal in the 7 days before it. Someone who
  does not open it then has nothing offline. Home names the day saving starts; it cannot do more.
- Chrome's emulation is not a phone. The gate has two walks on a real Android phone. iPhone, Safari and
  Firefox are untested.

## Rejected

- **The whole app from saved files** (this ADR's first version, built in PR 912). Six times the files,
  an offline answer owed by every screen, and still a worse trip to read on a hike.
- **Switching to the saved view when the signal drops.** Mitchell, D14. Signal comes and goes, and the
  page would move under a person's hands.
- **A page built outside Next** (one HTML file with its own bundler). Smaller still, but a second build,
  a second copy of the styles and a second notebook reader. Look again if 50 files prove too many.
- **A saved-trip file of its own**, beside the device copy. It would be a second copy to keep in step.
- **A second worker under its own path.** A page the phone discarded reloads at `/trips/…`, where it
  would not apply. That is the common case on a hike.
- **Always the next trip, however far off.** Recommended, for having nothing to choose or warn about.
  Mitchell chose 7 days and a choice by hand (D15).
- **Saving every trip.** Harder to explain, and *Saved* would mean little.
- **Saving the server's pages.** They hold personal data and go stale with each deploy.
- **A listener without part 1.** That is KI-20261009-e again.
