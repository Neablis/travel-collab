# ADR-099: Every browser request goes through one `send()`, and a write is optimistic unless it opts out

**Status:** **Accepted 2026-12-20.** Mitchell, while scoping M69
(`docs/milestones/M69-a-trip-reads-without-signal.md`, decisions D12–D16).
**Deciders:** Mitchell (product/eng); Claude (drafted).
**Builds on:** ADR-098 (offline is a property of the read and write path), ADR-046 (the read cache
is a window, not a store), ADR-066 (keyed units, applied once), ADR-012 (trip client state).

## Context

ADR-098 put the trip and notebook client modules behind one `send()` so offline could live in one
place. Mitchell, 2026-12-20, asked for more than offline needs: *"let's make it part of the plan to
really get a handle on network calls"*:

- all writes and reads go through the same handler;
- tests enforce that no API call goes around it;
- every call is optimistic by default, and the interface lets a call opt out;
- someday any write works offline and fast-forwards when the signal is back (not in M69).

The survey (2026-12-20) counted about 122 browser `fetch` calls to our `/api`:
- 89 in `lib/apiClient.ts`, `lib/pagesClient.ts` and `lib/savedNotebooksClient.ts`;
- about 33 spread across account, admin, plans and checkout, OAuth consent, the app lock and
  import screens.

Optimism today is per feature. The board has its own queue (`components/trip/context/optimistic.ts`,
ADR-066). A notebook page edits locally and commits once per session. Most other writes wait for
the server.

## Decision

1. **One handler.** Every browser request to our origin goes through `send()` in `lib/net.ts`:
   reads, writes, keepalive flushes and polls. The server's own calls to outside services
   (Unsplash, OpenRouter, LocationIQ, Stripe) are not browser calls. They keep their own guarded
   fetchers and quotas.
2. **Enforced by the existing fetch wall, tightened.** `apps/web/eslint.config.mjs` already has
   *THE FETCH WALL* (KI-2026-09-05-q, `:703-747`): `no-restricted-globals` bans `fetch` in
   `src/**`, except server code, `app/api`, tests and the three client modules. `scripts/check-lint-wall.mjs`
   (`fetchWallFixture`, `:975-983`) proves the rule fires. M69 tightens it:
   - The only file exempt is `lib/net.ts`. The three client modules lose their exemption.
   - The wall also bans `XMLHttpRequest`, `navigator.sendBeacon`, `EventSource` and `WebSocket`.
   - `check-lint-wall.mjs` counts `eslint-disable` lines that turn the wall off. There are 33 in
     25 files today. The count may only fall, and at the M69 gate it must be zero, so the rule
     cannot be switched off in one file unnoticed.

   Server-only code (`server/**`, route handlers, modules marked `server-only`) stays outside the
   wall.
3. **A write is optimistic unless it opts out.** A write names the cached reads (`queryKeys`) it
   changes. `send()` updates those reads at once, then confirms with the server in the background:
   - By default it merges the fields it sent into each named read. A write can pass its own
     `apply` instead.
   - On a refusal or a network failure it rolls the reads back and shows the shared notice,
     *Couldn't save · Retry*. That notice is the existing `SaveLight`
     (`components/SaveLight.tsx`, mounted at `app/layout.tsx:175`), which the board and notebook
     already report to.
   - `{ optimistic: false, reason }` waits for the server as before. The reason is required, so
     an opt-out is never silent.
4. **The opt-out list only shrinks.** In M69 the trip, notebook-page and cover writes become
   optimistic. Every other existing write carries `optimistic: false` with its reason, and a test
   pins the list:
   - Never optimistic: payments and checkout, sign-in and second factors, tokens and connected
     apps, closing an account, admin actions, assistant asks, a pasted cover link (it needs the
     refusal reason), and creates that need an id from the server.
   - The board's units keep their own queue (ADR-066), which is already optimistic. They pass
     through `send()` opted out of the generic layer, with that reason.

   New code is optimistic by default. Taking an entry off the list is the only way the list
   changes, apart from adding a never-optimistic write with its reason.
5. **Every write carries an idempotency key.** `send()` mints a key per logical write and sends it
   as an `Idempotency-Key` header. When this was decided only the board's
   units honoured such a key on the server. *Amended 2026-12-27 (Mitchell):* so do the notebook page
   edit (a title, or words that name no revision), the cover routes and the member routes, through
   `writeOnce` (`server/repeatedWrite.ts`), so sending one again never undoes what somebody else did
   since. A key is known for 24 hours. The header costs nothing elsewhere, and it is the client half
   of the future in decision 6.
6. **Direction, not M69 scope.** The aim is that any write works offline and fast-forwards on
   reconnect. Under ADR-098 that means each write family moves from `refuse` to `queue` once its
   server route honours the idempotency key and answers a stale base as a conflict. No client
   rework should be needed: the key, the outbox and the conflict bar are already in place.

## Consequences

- **One place sees every request.** Offline (ADR-098), retries, the shared failure notice, request
  ids and any future tracing all live in `lib/net.ts`.
- **Behaviour changes for the trip, notebook and cover writes only.** Everything else behaves as it
  does today, behind an explicit, reasoned opt-out.
- **The default merge is shallow.** A write whose result is not "the sent fields, merged into the
  read" must pass its own `apply`, or the screen shows a wrong state until it is confirmed. The
  optimistic part's tests cover both the default merge and a custom `apply`.
- **Rolling back after a later write.** If a second optimistic write lands on the same read before
  the first fails, the rollback replays the surviving writes rather than restoring a snapshot. The
  optimistic part owns that rule and its test.

## Rejected

- **Routing the server's outbound calls through the same handler.** That is a different path with
  its own safety (ADR-081's guard), and it is unrelated to offline.
- **Converting every write to optimistic in M69.** It would change many screens' behaviour at once.
  A pinned opt-out list gets the same default for new code without a big-bang change.
- **Optimism that only unblocks the caller and refetches afterwards.** The screen would show the
  change only after the refetch, and that is not what "optimistic" means to a person.
