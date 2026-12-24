# M69 — A trip reads without signal, and a cover goes where you put it

**Closed 2026-12-24, with the offline phone check FAILED.** 16 boxes ticked; the [walk] box and
one sentence of the opt-out box are amended, not ticked (see the gate). Offline does not work well
enough on Mitchell's phone. He accepted that, and M70 (*One trip, fully offline*, PR 910) replaces
the experience. ADR-098 and ADR-099. Parts 1 to 10 are PRs 892-900 and 902, then PRs 907 and 909;
part 0 is PR 889 (prose only, merges last). Scoped 2026-12-20, built beside M65, which stays current.

Mitchell, 2026-12-20: he is excited about two backlog items, *The trip works offline while you
are on it* (asked 2026-10-22, left out of M52 by decision 7) and *Reposition a playbook day's
cover* (asked 2026-10-25 on M49's preview). Asked whether a person should also be able to paste an
image link as a cover, he said yes. On offline he added: *"I don't want us to wear every data
handler in its own custom code to handle this. It either needs to be built into the general way we
read and write data so it just works magically in background, or it has a single way of syncing
that works for all data sets."* And later the same day: *"let's make it part of the plan to really
get a handle on network calls"*: one handler for every read and write, tests that enforce it,
writes optimistic by default with an opt-out, and, some day, any write working offline.

## Why this exists

- **Roaming abroad is when a trip's plan matters most.** Nothing of a trip is kept on the device
  today. Losing signal with the trip open breaks the next screen change and every reload, and a
  board edit still in memory is lost if the page dies.
- **A playbook day's cover can be moved only through the API.** The API, `move_playbook_cover`
  and the database already carry `position` for day covers (`saved_day_covers` spreads
  `coverColumns()`, migration 0068). The day band's menu offers only *Change cover* and *Remove*.
- **Claude can set a cover a person cannot.** The API and the MCP tools set covers from any image
  link (M49, ADR-081, M55 part 8), but the screen only searches Unsplash. That breaks AGENTS.md
  invariant 7 in reverse.

## Decisions

All answered by Mitchell on 2026-12-20, every one as recommended except D4, where he chose to keep
notebook typing done offline.

| # | Decision | Answer |
|---|---|---|
| D1 | What is in M69? | **Three items:** the trip works offline, *Reposition* on a playbook day's cover, and a person can paste an image link as a cover. |
| D2 | How far does offline reach? | **While the app is open.** No service-worker fetch listener (KI-20261009-e). Losing signal with the app open keeps the trip readable, and moving between the board, the notebook list and a notebook page works. Reopening the app with no signal shows the browser's offline page (accepted). |
| D3 | What is kept on the device? | **The whole trip (every day's stops) and every notebook page, for trips under way or starting within 3 days.** It is saved silently whenever such a trip is opened online, dropped 3 days after the trip ends, and wiped on sign-out. Cover photos and map tiles are not kept. |
| D4 | Can a trip be changed offline? | **The board is read-only**, and its controls say *Reconnect to edit*. **Notebook text typed offline is kept on the device** and sent when the signal is back. Under the page title, *Saved on this device* replaces *Saved*. |
| D5 | What if a page changed while you were offline? | **You choose.** A bar reads *This page changed while you were offline*, with *See both* / *Keep mine* / *Keep theirs*. *Keep theirs* can be undone for 10 seconds. If you leave the bar alone, your text stays a draft on the device. Nothing is overwritten without asking. |
| D6 | How is offline built? | **Into the shared read and write path (ADR-098).** The read cache (`cachedRead`) keeps a copy on the device and answers from it when there is no network. Every client request goes through one `send()`, and queued writes go to one outbox on the device. One policy table decides, for each data set, whether it is kept, whether it is filled when a trip opens, and whether its writes are queued or refused. There is one conflict bar and one offline router for a trip's screens. **A future data set gets offline with one policy row, and no handler carries its own offline code.** |
| D7 | How is offline shown? | **A bar: *Offline — showing your trip as saved at HH:MM*.** It goes away when the signal is back, and the trip refreshes. |
| D8 | Does *Reposition* show on a playbook day on phones? | **No (Mitchell, 2026-12-22, reversing the first answer of 2026-12-20).** It is offered where the day band is desktop-sized: drag, ↑/↓ for 1%, Shift+↑/↓ for 10%, Enter or *Save position* to save, Esc or *Cancel* to put it back. A phone shows the saved position and offers no *Reposition*. Choosing a new photo resets the position to 50, as it already does for trips and days (`coverRows.ts` `coverValues`). The saved position shows on every surface that draws the day cover. |
| D9 | How does a person paste an image link? | **In the cover picker, under the Unsplash grid: *Use an image link*.** It asks for the link, an optional credit (name and link) and an optional description (alt text), then *Use this image*. While it checks, the picker shows *Checking the image…*. A refused link shows its reason inline and changes nothing. An accepted link replaces the cover, centred. |
| D10 | Who may paste a link? | **Anyone who may change that cover**: a trip's editors and a playbook day's author, on any plan, the same as Unsplash covers. Each person may set at most **30 covers an hour**, so that our image proxy is not used as free hosting. |
| D11 | Where is a pasted link allowed? | **On trips and on playbook days, published or not**, with one line under the field: *Use an image you have the right to share.* A credit is optional and shown when given. This is the rule the API already has. |
| D12 | Which calls go through one handler? | **Every browser call to our origin** (about 122 today) goes through one `send()` (ADR-099): reads, writes, polls and keepalive flushes. The server's own calls to outside services keep their own guarded fetchers. |
| D13 | How is that enforced? | **The existing fetch wall, tightened** (`apps/web/eslint.config.mjs:703-747`, proved by `scripts/check-lint-wall.mjs`). Only `lib/net.ts` is exempt; the wall also bans `XMLHttpRequest`, `navigator.sendBeacon`, `EventSource` and `WebSocket`. `check-lint-wall.mjs` counts the `eslint-disable` lines that switch it off (33 in 25 files today); the count only falls, and is zero at the gate. |
| D14 | What does "optimistic" do? | **The screen updates at once.** A write names the cached reads it changes. `send()` updates them at once (by default merging the sent fields in; a write can pass its own update), then confirms in the background. On failure it rolls back and shows the shared notice, *Couldn't save · Retry*, through the existing `SaveLight`. `{ optimistic: false, reason }` waits for the server. |
| D15 | Which writes are optimistic in M69? | **Default on, with a pinned opt-out list.** The trip, notebook-page and cover writes become optimistic. Every other existing write carries `optimistic: false` with its reason, and a test pins the list, so new code is optimistic by default and the list only shrinks. Never optimistic: payments, sign-in and second factors, tokens, closing an account, admin, assistant asks, a pasted cover link, and creates that need a server id. The board's units keep their own queue (ADR-066). |
| D16 | Offline writes for everything? | **Not in M69; it is the direction (ADR-099 decision 6).** `send()` mints an `Idempotency-Key` on every write now. A later milestone moves each write family from *refuse* to *queue* once its route honours the key. |

### Interaction sketches (approved 2026-12-20)

**Day-cover Reposition** (the author only):

```
hover the band -> "Edit cover"; click, tap or Enter opens the menu
menu: Change cover / Reposition / Remove
Reposition -> the band becomes a slider
  drag the photo up or down (mouse or finger)
  ↑/↓ 1%, Shift+↑/↓ 10%
  Enter or [Save position] saves; Esc or [Cancel] puts it back
  a failed save keeps the slider open: "Couldn't save the position."
the new position shows on the day page, Discover cards and the public page
```

**Paste an image link:**

```
Change cover opens the picker
  [ Search Unsplash…            ]
  [grid of photos]
  Use an image link ›           <- click or Enter
  Image link  [ https://…          ]
  Credit      [ name ] [ link ]  (optional)
  Describe it [ alt text ]       (optional)
  Use an image you have the right to share.
  [ Use this image ]   Enter submits, Esc closes
checking: "Checking the image…"
refused: the reason inline ("That link isn't an image" / "Over 10 MB" /
  "We couldn't reach that address" / "Too many covers this hour"); nothing changes
accepted: cover replaced, position 50, credit under the band
```

**Offline:**

```
online, a trip under way or within 3 days is opened -> saved on the device, silently
signal lost, app open:
  ┌ Offline — showing your trip as saved at 14:32 ┐
  board, notebook list and pages all read; moving between them works
  board edit controls dimmed: "Reconnect to edit"
  notebook typing works; "Saved on this device" under the title
signal back: the bar goes, the trip refreshes, queued notebook text is sent
  page unchanged by others -> "Saved"
  page changed meanwhile ->
  ┌ This page changed while you were offline ┐
  │ [See both]  [Keep mine]  [Keep theirs]    │   Keep theirs: Undo 10s
app killed and reopened with no signal: the browser's offline page
```

## Parts

One stack. The parts and their files are in the plan.

| Part | Theme |
|---|---|
| 1 | *Reposition* on a playbook day's cover (D8) |
| 2 | Paste an image link as a cover (D9–D11) |
| 3 | One `send()` for the trip and notebook client modules, the wall tightened around it, and the pinned opt-out list started (D12, D13, D15). No behaviour change |
| 4 | Account, sign-in, the app lock and analytics onto `send()` (D12). No behaviour change |
| 5 | Admin, plans, OAuth consent and the rest onto `send()`; the wall's disable count reaches zero (D12, D13). No behaviour change |
| 6 | Optimistic by default: the interface, `SaveLight` as the notice, the trip, notebook and cover writes, the idempotency key (D14, D15, D16) |
| 7 | The read cache keeps a copy on the device, the policy table and the sign-out wipe (D3, D6) |
| 8 | Filling the copy when a trip opens, and the offline bar (D3, D7) |
| 9 | Moving between a trip's screens offline (D2, D6) |
| 10 | The outbox, the conflict bar and the read-only board (D4, D5, D6) |

## Out of scope

- Editing the board offline, and offline writes for any family but notebook pages (ADR-098 and ADR-099 decision 6 say how they come later).
- Converting every existing write to optimistic (D15 pins the opt-outs instead).
- Routing the server's own outbound calls through a handler.
- A cold start with no signal, an offline launcher page, and any service-worker fetch listener.
- Cover photos and map tiles offline.
- Uploading an image file as a cover (only links).
- Push notifications (still a candidate).

## Exit gate

Every box is ticked only with evidence. CI on the top part's head is the e2e evidence.

- [x] **Day Reposition (e2e):** the author drags a playbook day's cover on the band, saves, and it holds after a reload and on its Discover card. Keyboard: ↑/↓ and Enter save, and Esc sends no PATCH. Seen red.
      *Evidence:* `apps/web/e2e/m69-day-cover-reposition.spec.ts`, green in CI run 51094455530. The red on record at build time was unit and int only (PR 892), so the spec was seen red at the close, 2026-12-24: with `saveCoverPosition` sending 50 in place of the dragged position (`SharedDayScreen.tsx`), 3 of its tests failed (`Expected: 61  Received: 50`); restored, `4 passed` (ci-like).
- [x] **No day Reposition on a phone:** the menu offers no *Reposition* at a phone viewport, and the saved position still shows there (e2e or component test, D8). Seen red.
      *Evidence:* `SharedDayScreen.test.tsx`, *offers no Reposition on a phone*, and the spec's 390px case (the saved position shows). Seen red at the close, 2026-12-24: with the menu's `isPhone` condition removed, `expected [ 'Change cover', 'Reposition', …(1) ] to deeply equal [ 'Change cover', 'Remove' ]`.
- [x] **Paste a link (e2e or route int test):** an accepted link sets the cover with its credit and alt text, at position 50. A refused link (not an image, private address) answers with its reason and changes nothing. This holds for trips and for playbook days. Seen red.
      *Evidence:* `api/trips/[tripId]/cover/route.int.test.ts:412,435` and `api/saved-days/[savedDayId]/cover/route.int.test.ts:217,231` (not an image on a trip, a private address on a day). Red in PR 893's table. CI run 51094455530.
- [x] **The limit:** the 31st cover set in an hour by one person is refused with its reason (int test). Seen red.
      *Evidence:* *refuses the 31st link of the hour*, `trips/[tripId]/cover/route.int.test.ts:444` and `saved-days/[savedDayId]/cover/route.int.test.ts:240`. Red in PR 893's table.
- [x] **Offline read (e2e):** with the worker controlling the page (`navigator.serviceWorker.controller !== null`, M39), a trip under way is opened online, then `setOffline(true)`. The bar shows, and the board → notebook list → a page all render with no browser offline page. Seen red.
      *Evidence:* `m69-offline-read.spec.ts` (it polls for the controlling worker), green in CI run 51094455530. Red in PR 900. This is the automated check only: the phone walk below failed.
- [x] **Offline notebook write (e2e):** text typed offline shows *Saved on this device*, and after `setOffline(false)` the PATCH lands and *Saved* shows. A second context's edit made meanwhile brings up the conflict bar, and *Keep mine* and *Keep theirs* both do what they say. Seen red.
      *Evidence:* `m69-offline-notebook.spec.ts`, including *Keep mine* and *Keep theirs*, green in CI run 51094455530. Red in PR 902 (all four cases). Automated check only.
- [x] **The board refuses offline:** an edit control offline shows *Reconnect to edit*, and no unit is sent or lost. Seen red.
      *Evidence:* `m69-offline-notebook.spec.ts`, *the board refuses offline*. Red in PR 902 (badge gate off; the undo and batch gates removed one by one).
- [x] **One policy row is enough:** a unit test registers a new key family with one policy row, and its reads are kept and answered offline with no other code. Seen red.
      *Evidence:* `lib/offline/policy.test.ts`; red in PR 898 (`registerPolicyRow` made a no-op).
- [x] **Retention and privacy:** signing out wipes the store, a different account at start-up wipes it, a trip more than 3 days past its end is dropped, and a 403 or 404 drops that trip (unit or int tests). Seen red.
      *Evidence:* `lib/offline/store.test.ts`, `warm.test.ts`, `signOutHere.test.ts`, `queryCache.test.ts`; reds in PR 898 (wipe, wrong account, 403/404 drop) and PR 899 (dropped 4 days after the end).
- [x] **No fetch listener, no lost unload flush:** `serviceWorker.test.ts` and the existing unload-flush coverage stay green on the top's CI.
      *Evidence:* `lib/serviceWorker.test.ts` in `test / unit` and `m6-unload-flush.spec.ts` in the e2e shards, both green in CI run 51094455530 (head 73449ab1a).
- [x] **One handler, enforced:** adding a raw `fetch` (and, separately, an `XMLHttpRequest`) to a browser component fails `pnpm lint`; an `eslint-disable` for the wall fails `check-lint-wall.mjs`; and the wall's disable count is zero on the top part. Seen red.
      *Evidence:* `scripts/check-lint-wall.mjs` run at the close: raw `fetch` and `XMLHttpRequest` rejected, *0 eslint-disable lines switch the fetch wall off (ceiling 0)*. Reds in PR 894 (XHR, raw fetch, a disable over the ceiling) and PR 896 (ceiling 0).
- [x] **Optimistic by default:** a write with no options updates its cached read at once, and on a refusal rolls back and shows *Couldn't save* with no Retry (Retry stays for a lost connection, 5xx, 408 and 429; Mitchell, 2026-12-22). A write with its own `apply` uses it, and two overlapping writes roll back correctly (unit tests). Seen red.
      *Evidence:* `lib/net.test.ts`; reds in PR 897 (rollback, replay of the surviving write). *No Retry* was seen red at the close, 2026-12-24: with `retryable()` returning true (`net.ts`), 15 tests failed, among them *does not list a 400/403/404/409/422 refusal*. A first refusal is reported by the screen that made the write (on a cover, *Couldn't save the position.*), not by the save light; the save light names a refusal only when a Retry is refused.
- [x] **Covers are optimistic:** with the server's answer delayed, a new cover position shows at once; with a refusal it rolls back and the notice offers no Retry (Retry stays for a lost connection, 5xx, 408 and 429; Mitchell, 2026-12-22) (component test or e2e). Seen red.
      *Evidence:* `TripHeader.cover.test.tsx` (the slider closes before the server answers, red in PR 897; a refused write puts the cover back and *offers no retry*) and `net.test.ts`'s refusal cases, seen red at the close as above.
- [x] **The opt-out list is pinned:** a test lists every `optimistic: false` write with its reason, and it fails when one is added without changing the list. Seen red.
      *Evidence:* `lib/net.optOuts.test.ts`; reds in PR 894 (an unlisted opt-out) and PR 897 (the lists, and the minted key: `expected '' to match /^[0-9a-f-]{36}$/`).
- **Amended at the close, 2026-12-24, not ticked:** *Every write sends an `Idempotency-Key`.* It is
  not true of four board commands sent outside the unit queue: undo, redo, and Home's delete and
  restore of a trip send none (`TripProvider.tsx:704`, `HomeScreen.tsx:458,522`; `net.test.ts`,
  *is not minted for the board's units*). Every other write does. Filed as
  `KI-2026-12-24-d-board-commands-without-idempotency-key`. Merging PR 889 accepts this amendment.
- [x] **Contracts and docs:** `docs/contracts/CHANGELOG.md` records the app cover routes' url body, and ADR-098 and ADR-099 are accepted.
      *Evidence:* `docs/contracts/CHANGELOG.md`, the 2026-12-21 entry *`SetUrlCoverBody` moves into contracts*; both ADRs read **Accepted 2026-12-20** (they land with PR 889).
- [x] **CI green** on the top part's PR, retargeted to `main`.
      *Evidence:* the top of the stack, PR 902 at f074b6c34, run 50990596605; then PR 907 (run 51003366569) and PR 909 on `main`'s base (run 51094455530, head 73449ab1a). Lint, typecheck, unit, integration, scripts and both e2e shards succeeded.
- **[walk], amended at the close, 2026-12-24, not ticked:** ~~Mitchell, on the top part's preview: a
  playbook day's cover repositioned on desktop, and no *Reposition* offered on his phone; a pasted
  link on a trip and on a day; on his phone, a trip under way opened, then airplane mode on: board,
  notebook and a page read; typing in a page, airplane mode off, and it saves.~~
  - **The offline phone check FAILED** (walked on production, 2026-12-22 and 23). A swipe reloaded
    the app away (fixed, PR 907) and Home did not work offline (fixed, PR 909). After both:
    *"The offline functionality really isn't working well. Just the entire experience."* The app does
    not open from scratch, most listed trips fail to open, and notebooks showed *Failed to fetch*.
    Mitchell accepted M69 closing with this failed; M70 (*One trip, fully offline*, PR 910) replaces
    the experience.
  - **The online items are unconfirmed.** He reported no bugs in them, and did not name each one, so
    none is claimed as walked.

## Retro — written 2026-12-24 (16 of 16 boxes ticked, 2 items amended)

### What went well

- Ten parts landed as one stack on 2026-12-22 (PRs 892-900 and 902), with a red-first table in the
  part PRs and no migration.
- Every browser call goes through one `send()` and the fetch wall has no `eslint-disable` left (33
  before; PRs 894-896, `check-lint-wall.mjs`).
- No screen or handler got its own offline code, the rule Mitchell set (PRs 900 and 902 bodies).
- No bugs were reported in the online parts on his walk.
- Two faults the phone walk found were fixed the same day (PRs 907 and 909).

### What could be better

- **Offline failed on a real phone, the headline of the milestone.** PR 902 was called ready on green
  tests that only covered a trip already under way and opened online. No test opened a trip outside
  the date window, or the app from scratch. A test for each, or an acceptance walk on a phone before
  the handover, would have shown it.
- The agent walk of the preview never ran (its password was not set). This was said, and the
  milestone was still handed over.
- The date window that decided which trips were kept was never visible to the person using the app.
- D2 (no cold start) was accepted on a sketch and rejected in the hand. A scope that reads well as a
  sentence should be tried on the phone early; M70 does that after its part 2.
- Two boxes' tests had no recorded red (day Reposition e2e, the phone menu) until the close made them.
- Two agents died on a rate limit, and one fixer waited about 50 minutes on a permission prompt.

### Leftovers

- Offline: M70 (PR 910).
- `KI-2026-12-21-b`, `-c`, `-d` and the second-tab entry (`KI-20261221-second-tab-…`):
  `docs/known-issues/open/`.
- `KI-2026-12-22-a` to `-e`, `-g`, `-h` (Back to an earlier document stays open) and `-i` (an m42
  e2e timeout seen once).
- `KI-2026-12-24-d-board-commands-without-idempotency-key`, new at the close.
- The online walk items (cover reposition, no *Reposition* on a phone, pasted links): unconfirmed,
  Mitchell's call whether to walk them.

## Spend
<!-- session-metrics:milestone v1 -->

39 agents, 1,325 API calls, 36.95M units. One call is one assistant `message.id`; units = input + 1.25 × cache write + 0.1 × cache read (output excluded, transcripts understate it).

**By agent type**

| Who | Agents | Calls | Avg context | Peak context | Units | Share |
|---|---|---|---|---|---|---|
| `phase-implementer` | 20 | 887 | 162k | 365k | 24.70M | 66.8% |
| `orchestrator` | 1 | 202 | 222k | 335k | 6.28M | 17.0% |
| `part-reviewer` | 13 | 176 | 111k | 257k | 4.07M | 11.0% |
| `claude` | 3 | 33 | 121k | 181k | 1.00M | 2.7% |
| `Explore` | 1 | 14 | 235k | 365k | 749k | 2.0% |
| `phase-verifier` | 1 | 13 | 52k | 74k | 153k | 0.4% |

**Costliest agents**

| Agent (description) | Type | Calls | Avg context | Peak context | Units |
|---|---|---|---|---|---|
| Fix CI and Copilot, M69 parts 6-10 | `phase-implementer` | 115 | 200k | 365k | 4.02M |
| Fix last M69 review findings | `phase-implementer` | 89 | 181k | 254k | 2.93M |
| Make the remaining M69 writes instant | `phase-implementer` | 56 | 220k | 289k | 2.16M |
| Fix CI and Copilot, M69 parts 1-5 | `phase-implementer` | 61 | 173k | 256k | 1.62M |
| Finish M69 part 10 outbox | `phase-implementer` | 57 | 181k | 247k | 1.57M |
| Fix M69 zod load and Retry gaps | `phase-implementer` | 49 | 200k | 248k | 1.54M |
| Fix M69 optimistic review findings | `phase-implementer` | 61 | 155k | 212k | 1.41M |
| Fix M69 part 10 blockers | `phase-implementer` | 39 | 212k | 283k | 1.14M |
| Merge part 5 up and get CI green | `phase-implementer` | 42 | 81k | 116k | 1.07M |
| Finish M69 parts 6-9 fixes | `phase-implementer` | 46 | 172k | 219k | 1.03M |

**Orchestrator turns, by what started them**

| What started the turn | Turns | Units | Share of orchestrator | Idle |
|---|---|---|---|---|
| GitHub / trigger notification | 0 | 0 | 0.0% | 0 of 0 (0 units) |
| Subagent report | 36 | 2.35M | 37.4% | – |
| Subagent finished | 25 | 1.83M | 29.1% | – |
| Harness | 10 | 198k | 3.2% | – |
| Human | 13 | 1.90M | 30.3% | – |
| Other (unrecognised frame) | 0 | 0 | 0.0% | – |

**Follow-ups and cache re-writes**

| Measure | Count | Tokens |
|---|---|---|
| `SendMessage` calls by the orchestrator | 3 | – |
| Coordinator messages received mid-life, by 0 subagent(s) | 0 | – |
| Full cache re-writes in subagents | 33 | 5.20M |
| — directly after a coordinator message | 0 | 0 |

**Guard hooks**

| Hook | deny | note |
|---|---|---|
| `closed-agent-guard` | 2 | 0 |
| `implementer-brief-check` | 3 | 0 |
| `orchestrator-context-limit` | 0 | 32 |
| `reviewer-report-check` | 2 | 0 |

**Targets**

| Target | Result | Measured |
|---|---|---|
| Orchestrator share of units < 15% | missed | 17.0% |
| No phase-implementer averaging > 250k context | met | worst 220k |
| GitHub wakes per merged part < 5 | not measurable | needs --parts |
| Dollars per 1k lines added < 20 | not measurable | needs --cost-usd and --lines-added |
| Coordinator-message re-writes <= 2 | met | 0 |

### The other sessions

The block above is the third orchestrator session, which also planned M70 (session cost $75.96 at
2026-12-24 00:43Z). The others, as carried in their handoffs:

- Planning (2026-12-20 16:45Z to 2026-12-21 02:55Z): $15.26; cache read 21,379,133, cache write
  1,272,164, output 136,217; 80 tool calls, 64 requests, re-read multiplier 14.8x, peak context about
  285k; 5 Explore and 1 Plan subagents.
- Orchestrator 1: share 25.4% (missed), worst implementer context 172k, coordinator re-writes 0,
  brief-check denials 2.
- Orchestrator 2: share 15.7% (missed), worst implementer context 139k, re-writes 0, 1 `SendMessage`,
  closed-agent denials 1, brief-check denials 1.

The close session's own spend is not measured.

### Spend against the last milestone

- **Lines added:** 14,403 across PRs 892-900, 902, 907 and 909, without `docs/`, `*.generated.json`
  and `pnpm-lock.yaml`.
- **Dollars per 1,000 lines added under 20: not measurable.** No cost was carried for orchestrators 1
  and 2, and the third's $75.96 includes M70's planning. M68: not measurable.
- **Orchestrator share under 15%: missed** in all three build sessions (25.4%, 15.7%, 17.0%). M68:
  missed (22.7% to 73.0%). Human turns were 30.3% of the third session's orchestrator.
- **No builder averaging over 250k: met**, worst 220k. M68: not measured.
- **GitHub wakes per merged part under 5:** 0 in the third session; not measured for the others.
- **Cache re-writes after a coordinator message, 2 or fewer: met**, 0 in all three.
