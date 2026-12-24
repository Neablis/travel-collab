# Candidate ideas (unscheduled)

Captured so they are not lost; **not committed to a milestone yet**. Moved out
of `TODO.md` on 2026-09-21: it was 39KB of this file's 107KB, and a session
asking "what is next" never needs it, while `TODO.md` is the file `CLAUDE.md`
points every session to for exactly that question.

`pnpm candidates` lists these as one line each — title, date, and whether an
entry is unplaced, placed into a milestone, or due for deletion at a gate.

**The lifecycle, which is a rule and not a convention.**
`docs/milestones/README.md` states that an entry absorbed into a milestone is
*"annotated in place and deleted at those gates"*. An entry that says a gate
deletes it is **deleted by `pnpm milestone close`** when that gate closes —
not by anybody remembering. That automation exists because the rule was being
skipped: M23's entry survived its own gate closing on 2026-09-19 and was still
here two days later.

- **Writes made through an API token or a connected app say so (asked 2026-10-27).**
  Moved out of M55 at scoping (decision 10): Mitchell widened D10 to build these labels, then
  withdrew that the same day to keep M55 simple. Today History knows only one origin label,
  `SuggestionVia = ["assistant"]` (`packages/contracts/src/history.ts:10`), rendered by `withVia`
  (`apps/web/src/components/board/SuggestionActions.tsx:106`) in
  `apps/web/src/components/board/HistoryPanel.tsx:133-140`. Playbooks record no changed-by at all,
  only `authorKind` human/ai (`packages/contracts/src/saved.ts:246`). The idea: a write through a
  `tc_` token or an OAuth grant records the client's name on the event envelope's `Origin`, so
  History reads *"via <client>"*, and a Playbook gains a changed-by column its owner's view shows.
  The Playbook field is in the published v1 `Playbook`, so it needs a **public API minor**
  (`API_VERSION`) and a migration for the column. Open: should a Playbook created through a
  connector set `authorKind: "ai"` (M55 leaves `authorKind` as it is today), and what a token
  with no client name is labelled as.

- **The operator console shows a person's API tokens and connected apps (asked 2026-10-27).**
  Moved out of M55 at scoping (decision 10): M55's *Connected apps* is in Account → Profile only.
  The M36 account page (`apps/web/src/components/admin/AccountPage.tsx`) shows no tokens today.
  The idea is a read-only list there of the account's `api_tokens` (name, prefix, scopes, last
  used, expired or revoked and why) and its `oauth_grants` (client name, redirect host, scopes,
  last used), so support can answer *"why did my integration stop"* without a database query.
  Open: whether an operator may revoke on a person's behalf, and whether that leaves a record.

- **Live assistant progress in trip chat (asked 2026-10-25).** Left out of the motion pass
  (`docs/specs/2026-10-25-motion-pass-design.md`, decision 13). Ask shows a status line per tool
  step because its turn streams. Trip chat's `@assistant` reply lands whole (M52 decision 18),
  so the motion pass gives it only the dots (`ChatPanel.tsx`'s `thinkingUntil`). Showing
  "Searching places…" there means getting tool progress into the chat thread: streamed, or
  carried on the events poll. That meets the poll limits of ADR-049 (the
  "X is typing" idea that shared them was dropped 2026-12-19).

- **Push notifications (asked 2026-10-22).** Left out of M52 (decision 7). `public/sw.js` has no
  push handler, and adding one is its own ADR (VAPID keys, a subscriptions table, per-person
  opt-in, iOS's installed-PWA-only rule). What would use it first: "leave in 15 minutes" for the
  next stop, a chat message that mentions you (already asked in *Trip chat follow-ups*), and live
  flight status (above).

- **The trip works offline while you are on it (asked 2026-10-22).** Left out of M52 (decision 7),
  and the stronger case of the two: roaming abroad is exactly when today's plan is most needed.
  `sw.js` forbids a fetch listener today (`:5-19`), and its comments say offline needs its own ADR.
  The smallest version is a read-only cache of an under-way trip's *During the trip* notebook and
  today's stops, refreshed whenever the trip opens online. **Placed in M69 (scoped 2026-12-20, ADR-098); M69's gate deletes this entry at close.**

- **Real reviews replace the landing's sample ratings (asked 2026-10-20).** M51 gives the
  landing's sea of day cards sample ratings in `ratingLine`'s format (*★ 4.8 · 37 reviews*, about
  one in nine *"No reviews yet"*). That reverses M50 part 9's no-invented-rating call for the
  landing only. Mitchell, verbatim: *"just add the sample ratings, and we will re-address as
  reviews come in and use the real trips then"*. **What reopens it:** library days with real
  reviews in production. Then the build-time snapshot (`apps/web/scripts/landing-demo.ts`, the
  sea's generator from M51 part 1) takes each day's real rating and count at generation time, and
  the sample values go. Open: the threshold for showing a real count, and whether the sea prefers
  well-reviewed days. Unplaced; no gate deletes this entry yet.

- **Gesture and keyboard follow-ups left out of M41 (2026-10-10).** Considered while scoping M41
  and left for later, in rough order of value:
  - **Multi-select drag:** shift-click several stops and drag them as one batch.
  - **Resize by keyboard:** M41 gives moving a keyboard path (the editor's Day field) but not
    changing a stop's length.
  - **Pinch or ⌘-scroll to zoom the river's time scale:** the scale is tuned, and pinch already
    zooms the page on a phone.
  - **Follow Google Maps short links on paste:** a `maps.app.goo.gl` link is what the Maps app's
    Share button gives on a phone. M41's paste-to-add (`lib/pasteToStop.ts`) puts it in the notes
    and leaves the title empty, because reading the place out of it needs a server request to
    Google per paste, against a redirect that is not a documented API. Worth it if people are seen
    pasting short links and retyping the place.

- **User memory: the assistant knows who you are and what trips you like
  (asked 2026-10-02).** Deferred out of ADR-062 by agreement. The expected shape is
  a per-user profile derived from the command and event log, recalled through
  eve's memory slot, rather than embeddings. It opens with two decisions ADR-062
  §6 leaves open: whether conversation text is stored at all, and how memory
  behaves on a shared trip. It depends on the eve port (the entry above), which is
  deferred.

- **Reposition a playbook day's cover, as the trip band does (asked 2026-10-25).** Mitchell,
  walking M49's preview: *"Is it expected i cant reposition the playbook covers?"*, then *"make it
  a follow-up"*.
  - **What exists.** M49 shipped *Reposition* for the trip cover only. `TripCover.position`
    (0–100, default 50) came with migration 0068, and the trip band's drag mode lives in
    `RepositionCover.tsx`, reached from the hidden cover menu of decision 10 as amended. The day
    band uses the same `CoverMenu`, but it offers only *Change cover* and *Remove*.
    Playbook-day covers are on the public API since 1.30.0 (`GET`/`PUT`/`PATCH`/`DELETE`
    `/v1/playbooks/{playbookId}/cover`, author-only, position included); the day band's menu
    is what still lacks *Reposition*.
  - **The idea.** Put *Reposition* in the day band's menu, reuse the drag mode, and render the
    saved position on every surface the day cover appears on.
  - **Decisions it needs.** Whether the day cover's stored shape already carries `position`. If
    it does not, this needs a migration and a contract change logged in
    `docs/contracts/CHANGELOG.md`. Also whether choosing a new photo resets the position, as it
    does for trips. **Placed in M69 (scoped 2026-12-20, part 1); M69's gate deletes this entry at close.**

- **Trip chat follow-ups from M46's preview walk (asked 2026-10-13).** Mitchell, testing PR 439:
  - **Link a notebook from a chat message.** *Shipped in PR 446 (2026-10-14), with people as
    well: `@` mentions a person or a notebook, checked server-side against the trip.*
  - **Notify the person a message mentions** (PR 446's body, 2026-10-14). Mentioning someone
    today only draws their name; nothing tells them.
  - **Group a run of messages.** When one person sends several messages in a row within 30 minutes,
    show the author once and draw the run as one visual block.

- **The trip page renders its first data on the server (found by PR 481's audit, 2026-10-18).**
  The biggest load-time item that pass left out: it was larger than a cleanup.
  - **The trip page itself: done in PR 486 (part 1).** `(board)/page.tsx` reads the board's first
    answers in-process (`server/tripFirstData.ts`) after one `requireTripAccess`, with the GET
    routes' own view builders (`server/tripViews.ts`), and `TripProvider`'s `initial` seeds the
    query cache in the browser. The header and cover band draw on the server, the band hidden on
    a phone by CSS and a `<picture>` whose phone source is blank. Measured in PR 486.
  - **Same pattern, smaller (what is left of this entry):** `/s/[token]` (`SharedTripScreen`
    fetches in an effect), the `/playbooks/profile/[userId]` and `/playbooks/board` pages
    (`useLibraryRead` without `initial`), and `/demo/[slug]` (static shell, then six API reads;
    build the demo's `TripDetail` at build time).
  - **Measure first and after:** the Vercel Real Experience Score and Sentry, which PR 481 had no
    access to. Its numbers came from a local production build.

- **Trip requests stop re-reading the whole trip (found by PR 481's audit, 2026-10-18).** Every
  `/api/trips/[tripId]/**` request runs `requireTripAccess`, which reads and Zod-parses the whole
  trip document plus 3–7 member, entitlement and guest queries. The events poll does this every 2s
  per open tab, about 9–13 queries a poll. Opening a trip fires 5–9 such requests. PR 481 only made
  `readTrip`'s guests read run in parallel.
  - A light `tripRoleFor(userId, tripId)` for routes that need only the role (`events`, `chat`,
    `globals`, `pages`, `weather`, `suggestions`): `trip_summaries.members` plus the
    `trip_memberships` primary key, with the entitlement check only for a membership-row role. It
    must give the same answer as `effectiveMembers`, lapse cap included. That is access control:
    an ADR, and tests on every denial path.
  - Collapse the poll's head-seq, access-rev and chat-rev reads into one statement. Keep a
    `suggestions_rev` counter like `trip_chat_revs` instead of hashing every open change row.
  - Have `readTrip` return `guests` and `collaboratorsEntitled`, so the access, members, chat and
    history routes stop re-running them (chat runs the entitlement check twice per request).
  - Optionally a bootstrap endpoint: detail, history, access and pages after one access check.
  - Consider a 4–5s poll with idle back-off.

- **Smaller query and fetch follow-ups left by PR 481 (2026-10-18).** Each is small. Grouped so
  none is lost.
  - **The embedding sweep** (`server/ai/sweep.ts`) re-reads the whole trip document for each
    claimed day row, so editing one trip makes N document reads. Group by source, batch-load with
    `inArray`, build chunks once per source, and batch the status updates.
  - **Geocode quota** is charged one stop at a time (`geocodeEnrichment.ts` `affordable`,
    `assistantPorts.ts` place search). Batching needs a capped bump on `QuotaCounters` to keep
    today's stop-at-first-refusal charging, which touches the interface, the Postgres store and
    every fake.
  - **Discover, signed in** (`server/playbooks.ts`): it runs the same filter twice per request,
    and the keyset clause recomputes `matchedCount` per row, so it can't use an index.
    `ownerNames` uses two correlated subqueries per row where one join would do.
  - **`listPageRows`** selects whole page rows, `content` JSONB included, to build summaries.
  - **`day_embeddings`**: check with EXPLAIN that the dense leg's `ORDER BY embedding <=> $q, id`
    still uses HNSW. Ordering by distance alone inside the leg may be needed.
  - **⌘K's trip read** now pays for `GET /api/trips`' spend reads it ignores: every listed trip's
    document read and parsed, at idle on every `(app)` page and on each opening. A list variant
    without `spend` is the fix if it shows up in the ledger or Sentry.
  - **Client reads the server already has:** `PageScreen` calls `fetchTripDetail` outside
    `cachedRead`, `PreferencesProvider` fetches preferences the layout could pass, Settings'
    `PlanSection` and `TokensSection` re-fetch what the layout resolved, and the admin layout's
    `PreferencesProvider` fetches without `noSessionCookie`.

- **The major upgrades Dependabot is told to skip (2026-10-18, PR 481).** `dependabot.yml`
  ignores majors because each is a migration. PR 481 took every in-range bump and left these. Do
  each on its own branch, with its upgrade notes read:
  - `eslint-config-next` 15 → 16 (matching `next` 16): it should drop the `braces` advisory
    pulled in through `fast-glob` → `micromatch`, which has no patched release.
  - `zod` 3 → 4 (contracts and every consumer), `typescript` 5 → 7, `eslint` 9 → 10, `vitest` /
    `@vitest/coverage-v8` 4 → 5, `msw` 2 → 3, `jsdom` 29 → 30, `@vitejs/plugin-react` 4 → 6,
    `@types/node` 24 → 26.
  - `@sentry/nextjs` / `@sentry/profiling-node` 10 → 11.
  - `@atlaskit/pragmatic-drag-and-drop` 3 → 4, together with auto-scroll ≥3.2.1, which
    `dependabot.yml` pins until this migration (`check-singletons`).

- **The share page shows a stop is booked (found 2026-11-02, M44 pre-walk).** M44's share API
  already returns `booking: { provider }` for a booked stop (no code, no link), but the share
  page (`/s/**`) renders no Booked chip or provider: `BookingChip` is only rendered by the board's
  `apps/web/src/components/board/RiverBlock.tsx`. Found on the PR 684 preview pre-walk; Mitchell
  deferred it ("share chip later"). The idea: render the chip and provider on the share page's
  stop rows from the field the API already sends, so no contract change. Never the code.
  Recorded in `docs/milestones/M44-a-stop-knows-what-was-booked.md` under Out of scope.

- **Offer Retry after a refusal (asked 2026-12-22).** Mitchell decided for now that a write the
  server refuses (a 4xx such as 403 or 422) rolls back and shows *Couldn't save* with no Retry;
  Retry stays for a lost connection, 5xx, 408 and 429 (M69, ADR-099). The idea, to build later:
  offer Retry after a refusal too, for the case where what caused it has since changed.

- **Remind someone the day before a trip that isn't saved offline (2026-12-24).** A web app cannot
  rely on updating while it is closed, so a trip can start with nothing saved on the phone. The idea:
  a message the day before that says so, once M70's status exists. Left out of M70 by Mitchell's
  accepted proposal (2026-12-24). It needs a way to know, on the server, what a phone has saved.
