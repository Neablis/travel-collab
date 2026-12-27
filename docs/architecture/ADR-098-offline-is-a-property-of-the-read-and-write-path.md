# ADR-098: Offline is a property of the read and write path, not of each data handler

**Status:** **Accepted 2026-12-20.** Mitchell scoped M69 on 2026-12-20
(`docs/milestones/M69-a-trip-reads-without-signal.md`, decisions D2–D7). **Amended 2026-12-24 by ADR-100**: the offline router (decision 5, removed), what is kept (decision 6), and the ban on a
service-worker fetch listener (decision 7 and *Rejected*).
**Deciders:** Mitchell (product/eng); Claude (drafted).
**Builds on:** ADR-046 (the read cache is a window, not a store), ADR-049 (realtime is a cursor
poll), ADR-066 (keyed units, applied once), KI-20261009-e (the service worker that dropped the
unload flush), M52 decision 7 and M39 (offline left out, *its own ADR*).

## Context

A trip is most needed when its traveller has no signal: roaming abroad, underground, on a plane.
Until M69 nothing of a trip was kept on the device. The board's pending edits live in memory, and a
notebook edit is kept in `localStorage` only once a save has failed (`components/pages/pageDraft.ts`).

Three things constrain any answer:

1. **No service-worker fetch listener.** M39's static-cache listener sat in the path of every
   request and lost the `pagehide` keepalive flush on 13 of 20 reloads (KI-20261009-e).
   `public/sw.js` forbids one, and `src/lib/serviceWorker.test.ts` fails if one appears. So the
   browser cannot load a page with no signal. Offline can reach only a page that is already open.
2. **There is no live transport** (ADR-049). The client polls an events cursor and re-reads the
   whole trip when it moves. It does not apply events one by one.
3. **Mitchell, 2026-12-20:** *"I don't want us to wear every data handler in its own custom code
   to handle this. It either needs to be built into the general way we read and write data so it
   just works magically in background, or it has a single way of syncing that works for all data
   sets."*

The survey (2026-12-20) found that nearly every trip and notebook read already goes through
`cachedRead` (`lib/queryCache.ts`), with every key built in `lib/queryKeys.ts`. Writes have no
choke point: about 89 hand-written `fetch` calls across `lib/apiClient.ts`, `lib/pagesClient.ts`
and `lib/savedNotebooksClient.ts`. The trip board, the notebook list and a notebook page are three
App Router routes. A client navigation between them needs a fresh server (RSC) payload, which
fails offline.

## Decision

Offline is built into the shared read path and one write path. One policy table decides which data
sets take part. No screen and no data handler carries offline code of its own.

1. **Reads: the read cache keeps a copy on the device.** An IndexedDB store sits under
   `cachedRead`, keyed by the same `queryKeys`. An answer for a family the policy keeps is written
   to that copy as well. When a read gets no network answer (status 0), `cachedRead` returns the
   device copy, and a separate offline-status store records when the copy was saved. `ApiResult`
   and the screens do not change. ADR-046 still holds: the device copy is used only when the
   network has failed, and never in place of a fresh read.
2. **Writes: one `send()`.** Every request in the client data modules (`lib/apiClient.ts`,
   `lib/pagesClient.ts`, `lib/savedNotebooksClient.ts`) goes through one function, `lib/net.ts`,
   and every write declares its family. ADR-099 widens this to every browser request, enforced by
   the tightened fetch wall. The policy gives each family one of two modes:
   - `queue`: the write goes to an IndexedDB outbox with its base version. The outbox merges by
     key, and replays in order on `online` and at app start, in one tab at a time (Web Locks).
   - `refuse`: the screen shows *Reconnect to edit*.
3. **One conflict record and one bar.** A replay the server refuses as stale (the base version
   moved) becomes one conflict record. One shared `ConflictBar` shows it: *See both* / *Keep mine*
   / *Keep theirs*, with Undo for 10 seconds. A queued write is never overwritten without asking.
4. **One policy table** (`lib/offline/policy.ts`). Each row names a key family (`family`,
   `matches`) and says:
   - `persist`: whether it is kept on the device.
   - `warm`: whether it is filled when a trip opens online.
   - `writes`: its write mode.
   - `parse`: how a stored value is re-checked when read.
   - `refusal`: what a 403 or 404 on a read of the key says is gone. `trip` (the default) drops the
     trip's whole copy; `key` drops that entry alone (a page another member deleted).
   - `refill` (optional): the family's new value, taken from the answer to a write that went
     through.
   - `gone` (optional): whether a value says its whole trip is gone (a detail with status
     `deleted`).

   A write never drops a copy in order to refresh it. `send()` calls `refillFromWrite`, which
   rewrites the copies under the write's scope by each row's `refill`. A copy whose new value the
   answer does not carry stays as last seen. Entries are removed only for what was deleted, left or
   revoked: the write names those keys in `removes`, or a refilled value is `gone`. A refill never
   starts a new copy.

   So a data set that only reads is one row, plus a warm step if the row says `warm`. If writes
   change it, the row also needs `refill`. If writes delete it, those writes need `removes`. It must
   already follow the conventions: keys in `queryKeys`, reads through `cachedRead`, writes through
   `send()`.

   The warm steps are not in the rows. They live in a `warmSteps` map in `lib/offline/warm.ts`,
   because a step holds a fetcher, the fetchers (`apiClient`, `pagesClient`) import the cache, and
   the cache imports the table: a row carrying its fetcher would close an import cycle.
   `warm.test.ts` fails if the warm rows and the steps differ, in either direction.

   `cachedRead` takes two options that bear on the copy. `authoritative` is for a read that must be
   the server's own answer (the warm step, a conflict check): with no network it fails instead of
   answering from the device. `keepWith` is for a caller that writes what it reads to the device
   itself (the warm step, which must learn of a refused write): it is called with each answer the
   cache takes as current, never one a write overlapped, and the cache does not write it again.
5. **One offline router for a trip's screens.** A trip-level client layout serves its child
   routes as usual while online. Offline, it handles links within the same trip itself, and draws
   the matching client screen from a small route table. A new trip screen is one row in that
   table. When the signal returns, it calls `router.refresh()`.
6. **What is kept, and for how long.** Kept: the whole trip and every notebook page, for trips
   under way or starting within 3 days. A trip's copy is dropped 3 days after the trip ends. A 403
   or 404 on a read drops at once what the row's `refusal` names, and a write that deletes, leaves
   or revokes something removes it. The store is marked with the signed-in account. Cover photos
   and map tiles are not kept. When the store is emptied:
   - **An explicit sign-out** wipes it, whether or not the page had the copy attached. *Amended
     2026-12-27 (KI-2026-12-25):* only once the server has ended the session. With no answer from the
     server nothing is wiped, and the app says it needs a connection.
   - **Another account taking the device** wipes it, when that account's copy is opened.
   - **A session confirmed ended while online** (expired, or ended from elsewhere) removes
     everything that was read, but keeps unsent writes and conflict records, which are sent only
     under the same account. Keeping them lands with the outbox (part 10); until then the whole
     store is wiped.
   - **Offline, or while the session is not yet known**, nothing is wiped.

   *Amended 2026-12-27 (KI-2026-12-21):* an open tab is covered. The tab that signs out, or opens
   another account's copy, says so on a `BroadcastChannel`, and a tab left on the earlier account lets
   go of its copy and goes to Home, which is sign-in when nobody is signed in. A tab that never hears it still reads nothing: a read checks
   whose copy it is. A tab holding a suggestion not yet sent asks before it leaves, so its author can
   keep it open; it has let go of the copy either way.
7. **The unload flush stays outside the outbox.** The board's `pagehide` keepalive batch and the
   notebook's keepalive PATCH keep their own paths (KI-20261009-e), and there is still no fetch
   listener.

## Consequences

- **A future data set gets offline with no code of its own on any screen.** Trip chat, polls or
  bookings need a policy row (and what decision 4 lists beside it for warming, changing and
  deleting), provided they keep the conventions above.
- **The board can become editable offline later** by switching its family to `queue`. Its units are
  already keyed (ADR-066), so a replayed unit applies once. Conflicting edits would feed the same
  conflict bar. M69 leaves it as `refuse`.
- **Cold start with no signal shows the browser's offline page.** That is the price of having no
  fetch listener, and Mitchell accepted it (M69 D2). An offline launcher page with its own narrowly
  scoped worker remains possible later, without touching the main app's worker.
- **Data on the device is not encrypted.** M62's lock covers the screen, not storage. The short
  retention window and the wipes of decision 6 are the mitigation.
- **Safari can evict the store** after 7 days without a visit in a browser tab (installed apps are
  exempt). The app calls `navigator.storage.persist()`, says *Saved on this device* only while it
  is true, and keeps the `localStorage` page draft as a second copy.
- **Stored entries carry a schema version** and are re-parsed with the contracts' zod schemas when
  read. A cache entry that fails to parse is dropped. An outbox entry is never dropped silently.

## Rejected

- **A service-worker fetch listener.** Ruled out by KI-20261009-e.
- **One snapshot per trip, read by an offline branch in each screen.** Every screen would need its
  own offline path, and every new data set would widen the snapshot endpoint. That is the
  per-handler code Mitchell ruled out.
- **Router prefetch with `staleTimes`.** The router cache is in memory and limited in size. It
  would need a prefetch per notebook page, would load the server on every trip open, and would
  break when entries expire.
