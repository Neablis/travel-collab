# M69 — A trip reads without signal, and a cover goes where you put it

**Status (2026-12-20): scoped, every decision answered by Mitchell the same day; started beside
M65, which stays current until its walk.** ADR-098 and ADR-099. Plan:
`docs/plans/2026-12-20-M69-a-trip-reads-without-signal.md`. Part 0 is on
`claude/trusting-mayer-amgk19` (prose only, merges last).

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

- [ ] **Day Reposition (e2e):** the author drags a playbook day's cover on the band, saves, and it holds after a reload and on its Discover card. Keyboard: ↑/↓ and Enter save, and Esc sends no PATCH. Seen red.
- [ ] **No day Reposition on a phone:** the menu offers no *Reposition* at a phone viewport, and the saved position still shows there (e2e or component test, D8). Seen red.
- [ ] **Paste a link (e2e or route int test):** an accepted link sets the cover with its credit and alt text, at position 50. A refused link (not an image, private address) answers with its reason and changes nothing. This holds for trips and for playbook days. Seen red.
- [ ] **The limit:** the 31st cover set in an hour by one person is refused with its reason (int test). Seen red.
- [ ] **Offline read (e2e):** with the worker controlling the page (`navigator.serviceWorker.controller !== null`, M39), a trip under way is opened online, then `setOffline(true)`. The bar shows, and the board → notebook list → a page all render with no browser offline page. Seen red.
- [ ] **Offline notebook write (e2e):** text typed offline shows *Saved on this device*, and after `setOffline(false)` the PATCH lands and *Saved* shows. A second context's edit made meanwhile brings up the conflict bar, and *Keep mine* and *Keep theirs* both do what they say. Seen red.
- [ ] **The board refuses offline:** an edit control offline shows *Reconnect to edit*, and no unit is sent or lost. Seen red.
- [ ] **One policy row is enough:** a unit test registers a new key family with one policy row, and its reads are kept and answered offline with no other code. Seen red.
- [ ] **Retention and privacy:** signing out wipes the store, a different account at start-up wipes it, a trip more than 3 days past its end is dropped, and a 403 or 404 drops that trip (unit or int tests). Seen red.
- [ ] **No fetch listener, no lost unload flush:** `serviceWorker.test.ts` and the existing unload-flush coverage stay green on the top's CI.
- [ ] **One handler, enforced:** adding a raw `fetch` (and, separately, an `XMLHttpRequest`) to a browser component fails `pnpm lint`; an `eslint-disable` for the wall fails `check-lint-wall.mjs`; and the wall's disable count is zero on the top part. Seen red.
- [ ] **Optimistic by default:** a write with no options updates its cached read at once, and on a refusal rolls back and shows *Couldn't save* with no Retry (Retry stays for a lost connection, 5xx, 408 and 429; Mitchell, 2026-12-22). A write with its own `apply` uses it, and two overlapping writes roll back correctly (unit tests). Seen red.
- [ ] **Covers are optimistic:** with the server's answer delayed, a new cover position shows at once; with a refusal it rolls back and the notice offers no Retry (Retry stays for a lost connection, 5xx, 408 and 429; Mitchell, 2026-12-22) (component test or e2e). Seen red.
- [ ] **The opt-out list is pinned:** a test lists every `optimistic: false` write with its reason, and it fails when one is added without changing the list. Every write sends an `Idempotency-Key`. Seen red.
- [ ] **Contracts and docs:** `docs/contracts/CHANGELOG.md` records the app cover routes' url body, and ADR-098 and ADR-099 are accepted.
- [ ] **CI green** on the top part's PR, retargeted to `main`.
- [ ] **[walk]** Mitchell, on the top part's preview: a playbook day's cover repositioned on desktop, and no *Reposition* offered on his phone; a pasted link on a trip and on a day; on his phone, a trip under way opened, then airplane mode on: board, notebook and a page read; typing in a page, airplane mode off, and it saves.
