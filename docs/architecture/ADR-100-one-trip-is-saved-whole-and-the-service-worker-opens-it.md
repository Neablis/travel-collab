# ADR-100: One trip is saved whole, and the service worker opens it

**Status:** **Accepted 2026-12-24.** Mitchell accepted the direction on 2026-12-24 (M70 D1–D12).
**Deciders:** Mitchell (product/eng); Claude (drafted).
**Amends:** ADR-098: its decision 6 (what is kept), decision 7's *no fetch listener*, and its
rejection of a service-worker fetch listener. The rest stands: one policy table, one read path, one
`send()`, one outbox, one conflict bar, one offline router, and no offline code in a screen.
**Builds on:** ADR-066 (keyed units, applied once), KI-20261009-e, M62 (the app lock).

## Context

M69 kept several trips by a date window, only once each had been opened, and could not open the app
with no signal. On a phone that failed (M70, *Why this exists*). A phone often discards a page in
the background, so "while the app is open" is not a state a traveller can count on.

The earlier fetch listener lost the unload request that carries unsent edits, on 13 of 20 reloads. A
listener that declines a request still delays it. The loss was final because those edits lived only
in memory.

## Decision

1. **Unsent edits are durable before there is a listener.** A board unit is written to the outbox
   when it is made and removed when the server answers. The unload request stays, as the fast path.
   If it is dropped, the outbox sends the unit at the next open. The server applies a unit key once
   (`command_receipts`), so sending twice is safe. **Part 1 ships before the listener, always.**
2. **The worker answers two kinds of request, and nothing else.**
   - **A page load of an app address:** the network first. If that fails, or gives no answer in 5
     seconds, the saved offline shell. Sign-in, invites, public pages, `/admin`, `/api` and
     `/monitoring` are left alone.
   - **Amended 2026-12-24.** The installed app opened to Chrome's offline page on a phone. So, only
     if the shell is saved, the worker also answers `/` (an app installed before 2026-10-18 starts
     there), by redirecting to Home, and Home's Playbooks tab (`/playbooks`), with the shell.
     Playbooks gets the shell only after its load has **failed** (no network; a slow or refused one
     does not count). `/` also waits no more than 5 seconds, so a weak signal does not hold an older
     install on it; a signed-out browser with saved files on a slow signal therefore lands on
     `/home`. Public pages are otherwise left alone. `/offline-status` is answered like an app
     address, with its own saved page.
   - **Build files.** `/_next/static/**`: the saved copy first, because their names change with
     their content. The map worker, icons and `offline-covers` keep their names, so the network
     comes first and the saved copy stands in when it gives no answer; a `no-store` request (the
     save's own) is left to the browser.
   - API calls never reach the listener where the browser supports static routes (`addRoutes`).
     Elsewhere they pass through it undelayed, and decision 1 covers the loss.
3. **The offline shell is one static page with no personal data.** It draws whatever address it was
   opened at through the existing offline router, from the device copy. We do not save the server's
   HTML, because it carries a person's name and trips.
4. **With no session to ask, the shell uses the account that owns the device copy** (`meta.account`).
   An explicit sign-out empties the copy, so there is then nothing to draw. When the server can be
   reached, the session decides again, and the page is loaded properly once nothing is unsent.
5. **One active trip.** One function chooses it from the trips list, the clock and the person's
   choice, which is kept on the device. Saving runs from the app shell, not from a trip screen. The
   old window stops deciding what is kept.
6. **Data and code are saved as sets.** A set is swapped in only when it is complete, and the
   previous one stays usable until then. The code set names its build; a deploy starts a new one.
7. **Ready is a checked fact.** After saving, every item is read back and parsed, and every code
   file is found in the cache. The result, the missing items, and the time the server last confirmed
   the copy are stored, and checked again when the app starts.
8. **The lock can be opened on the device, for the saved trip only.** The passkey's public key is
   kept with the copy, and the signature is checked in the browser against a fresh random challenge.
   Once online, the server's check is needed again.

## Consequences

- Anyone holding an unlocked phone can read the saved trip with no signal, unless the app lock is
  on. The copy is still not encrypted, so a local unlock stops a person, not a tool.
- `serviceWorker.test.ts` and `m39-installable.spec.ts` assert there is no listener. They change to
  assert exactly which requests it answers.
- A broken worker could affect every page load. `sw.js` is never cached by the browser
  (`updateViaCache: "none"`), so shipping a worker with no listener turns it off. Part 2 proves that.
- A web app cannot update itself reliably while closed. The age is shown instead.
- Chrome's emulation is not a phone. The gate has two walks on a real Android phone. iPhone is
  untested.

## Rejected

- **A second worker under its own path.** It would open a launcher page safely, but a page the phone
  discarded reloads at `/trips/…`, where it would not apply. That is the common case on a hike.
- **Saving every trip.** Slower to finish, harder to explain, and *Ready* would mean little.
- **Saving the server's pages.** They hold personal data and go stale with each deploy.
- **A listener without part 1.** That is KI-20261009-e again.
