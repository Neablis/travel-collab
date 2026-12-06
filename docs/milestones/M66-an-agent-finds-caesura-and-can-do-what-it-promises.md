# M66 — An agent finds Caesura on its own, and can do everything its scopes promise

**Status (2026-12-06): scoped, every decision answered; started beside M65, which stays current.**
Minted by Mitchell 2026-12-06 from a cold-start report by an outside agent (Grok) that connected to
production knowing nothing about Caesura. D1, D2 and D6 were answered at minting; the rest were
answered the same day when the build started, every one as recommended except D3, which also
emits `rel="llms-txt"`. Plan: `docs/plans/2026-12-06-M66-an-agent-finds-caesura.md`; part 0 on
`ccr-6a908e23-dug8es`.

Mitchell, 2026-12-06: *"Read over the feedback, and figure out what is worth adding, then put
together a plan to do the work"*, then, on the three questions asked: *"1. Human 2. After current
milestone 3. Worth adding now"*. Then, the same day: *"Start m66"*, and on whether M65 (gate 0 of
10, part 0 PR 807 open) blocks it: **beside M65**.

## Why this exists

M55 put an MCP connector on `/api/mcp`, and M63 wrote `/llms.txt` and `/agents.md` for agents. An
agent handed only the host still has a hard time, and once it connects it finds the scopes
promise more than the tools do. Each point below was checked against `main` on 2026-12-06.

- **The homepage gives an agent nothing.** `app/layout.tsx` has no `<link>` to `llms.txt`, the
  API catalog or the MCP server, and `next.config.ts` sends no `Link` header. Grok found
  `llms.txt` only by guessing paths. `/.well-known/mcp.json` and `/.well-known/mcp` are 404.
- **`agents.md` is the best document, and it reads as optional.** `llms.txt` lists it under *For
  agents* after the API section. `buildServer()` (`server/mcp/server.ts`) sets no `instructions`,
  which is the one text an MCP client always shows the model on `initialize`.
- **`trips:write` and `notebook:write` promise what MCP cannot do.** The REST handlers exist
  (`POST /v1/trips`, `PATCH /v1/trips/{id}`, `POST …/days`, `POST …/activities`,
  `PATCH …/activities/{id}`, `POST …/playbook-applications`, `POST …/history/undo`,
  `POST …/pages`), but `app/api/mcp/tools.ts` has no row for any of them. An agent connected over
  MCP can read a trip and change its cover, and nothing else.
- **`create_playbook` costs trial and error.** `StopInput` (`server/public-api/playbooks.ts`) is
  `SavedStop` without `dayIndex`, so `timeWindow`, `location`, `notes`, `cost` (nullable) and
  `anchors`, `tags` (arrays) are all **required** keys in the served JSON Schema, though a model
  almost always wants them empty. There is no example in the description.
- **`list_my_playbooks` can only filter by visibility**, and always returns every stop. Checking
  for a duplicate meant reading all 133 of Mitchell's Playbooks in full.
- **Only `publish_playbook` returns a `url`** (`server/mcp/publishUrl.ts`). A private Playbook
  already opens for its author at the same `/playbooks/day/<slug>-<id>` path
  (`app/playbooks/live/day/[savedDayId]/page.tsx`), so an agent could hand back a review link and
  is never given one.
- **An inline Playbook's source reads as invented.** The body takes `sourceName`; the answer has
  `sourceTripName` and a `sourceTripId` minted by `randomUUID()`. That is by design (ADR-028/029:
  `source_trip_id` is NOT NULL and never a foreign key), but nothing in the answer says so.
- **A wrong pin reached a Playbook.** Riomaggiore geocoded to Manarola. `geocodeNameMatch.ts`
  (KI-39) answers exactly this question ("is this the place I asked for"), but only the seed
  script calls it; `search_places` and `create_playbook` do not.

## Decisions

| # | Decision | Answer |
|---|---|---|
| D1 | `authorKind` of a Playbook written over MCP, OAuth or a token | **`human`, unchanged** (Mitchell, 2026-12-06). The agent acts as the person, and only `ai` renders a badge. No code change; `agents.md` says nothing about it |
| D2 | Placement | **After M65, ahead of M53** (Mitchell, 2026-12-06). **Amended the same day: started beside M65**, which stays the current milestone, as M62 and M63 were built beside M59 |
| D3 | `rel="llms-txt"` on the homepage, as suggested | **Both** (Mitchell, 2026-12-06, against the recommendation of registered relations only): RFC 9727's `api-catalog` and RFC 8631's `service-desc` in a `Link` header, `rel="alternate" type="text/markdown"` for `/llms.txt` and `/agents.md`, **and** `rel="llms-txt"` on `/llms.txt`, though it is not a registered relation, because agents look for it |
| D4 | `/.well-known/mcp.json` | **Serve a minimal server card**, built from `SERVER_INFO` and the routes that exist: name, title, version, the endpoint `/api/mcp`, transport, OAuth discovery, and a link to `/agents.md`. The format is a draft (SEP-1649), so the card holds only fields we can keep true, and `/.well-known/mcp` redirects to it. *Answered as recommended (Mitchell, 2026-12-06)* |
| D5 | Where `agents.md` is pushed | **Three places:** a *Start here* line at the top of `llms.txt`; the MCP `instructions` on `initialize`; and the first sentence of `whoami`'s description. The `instructions` are a short digest built from the same constants as `agents.md` (quota, place-search allowance, `expectedVersion`, never publish without asking), never a second hand-typed copy. *Answered as recommended (Mitchell, 2026-12-06)* |
| D6 | Trip editing over MCP | **Add it now** (Mitchell, 2026-12-06): `create_trip`, `update_trip`, `add_day`, `add_stop`, `update_stop` (edit or move), `apply_playbook_to_trip`, `undo_trip_change`, `create_notebook_page` |
| D7 | Deletes over MCP | **Still none** (M55 D4 stands): no `remove_day`, `remove_stop`, `delete_trip`, `delete_notebook_page`. `agents.md` and the MCP `instructions` say so in one line, so the `trips:write` scope text (which serves REST too) stops reading as a promise the connector breaks. *Answered as recommended (Mitchell, 2026-12-06)* |
| D8 | Making `create_playbook` easy | **Fix the schema, then add one example.** `StopInput` gives `timeWindow`, `location`, `notes`, `cost` a `.default(null)` and `anchors`, `tags` a `.default([])`, so `io: "input"` serves them as optional; REST and MCP both gain it, and it is additive (a `CHANGELOG` entry). The description then carries one minimal body (one day, one stop with `title` and a `location` from `search_places`). *Answered as recommended (Mitchell, 2026-12-06)* |
| D9 | `list_my_playbooks` | **Add `q`** (name and city, case-insensitive substring) **and `view=summary`** (no stops: id, name, visibility, day count, cities, version, `url`). Filtered before paging, as `visibility` is. Additive on `GET /v1/playbooks`. *Answered as recommended (Mitchell, 2026-12-06)* |
| D10 | A `url` on every Playbook | **Yes, on every Playbook answer** (create, get, update, list, publish, unpublish), from the same `dayPath`. `withPublicUrl` becomes `withUrl`. The v1 `Playbook` gains `url` too, so REST and MCP agree. *Answered as recommended (Mitchell, 2026-12-06)* |
| D11 | The inline source | **Answer `sourceName` beside `sourceTripName`, and `sourceKind: "trip" \| "inline"`.** No migration: `sourceKind` is derived (an inline write and a file import mint the id; a keep names a real trip). `PLAYBOOK_SHAPE_DOC` says an inline `sourceTripId` names no trip. *Answered as recommended (Mitchell, 2026-12-06)* |
| D12 | Pin checks | **Warn, never refuse.** `search_places` gives each candidate a `nameMatch` (`match`, `mismatch`, `not-comparable`); `create_playbook` and `update_playbook` add a warning to the existing `warnings` array for each stop whose `location` name is a `mismatch` for its `title`. Refusing would break the Japan case the verdict was built for (KI-39's `not-comparable`). *Answered as recommended (Mitchell, 2026-12-06)* |

## Parts

One stack, four code parts and part 0 (prose), in the usual order.

**Part 1 — Discovery** (D3, D4, D5)
- `next.config.ts`: a `Link` header on `/` naming `/.well-known/api-catalog` (`api-catalog`),
  `/api/v1/openapi` (`service-desc`), `/llms.txt` and `/agents.md` (`alternate`,
  `text/markdown`), and `/api/mcp`. Matching `<link>` tags in `app/layout.tsx`.
- `app/.well-known/mcp.json/route.ts` (and the `/.well-known/mcp` redirect), outside the proxy
  matcher like `api-catalog`, with the same bot-protection exemption noted in
  `using-the-api.md`.
- `llms.txt`: a *Start here* line under the blockquote.
- `server/mcp/server.ts`: `instructions` from a new `agentDigest()` beside `agentsMd()`.
- Tests: `discovery.test.ts` follows every new link; one test that the digest names the
  current quota and allowance (seen failing by changing a constant).

**Part 2 — Trip and Notebook tools** (D6, D7)
- Eight rows in `app/api/mcp/tools.ts`, each adapting its existing handler. Hints:
  `create_trip`, `add_day`, `add_stop`, `create_notebook_page` not destructive;
  `update_trip`, `update_stop` destructive (they replace fields); `apply_playbook_to_trip`
  not destructive (appended or merged, one undoable change); `undo_trip_change` destructive
  and not idempotent.
- Descriptions say which scope also suffices (`current:write` for days and stops of a current
  trip) and that every trip change is undoable with `undo_trip_change`.
- `conformance.test.ts` already holds each row to its route; `dispatch.int.test.ts` gains one
  call per tool, and one proving a `trips:read`-only connection is refused on each write.
- The tool tables on `/developers` and in `agents.md` update themselves (`mcpToolScopes`).

**Part 3 — Playbook tools** (D8, D9, D10, D11)
- `StopInput` defaults; the example in `create_playbook`'s description.
- `q` and `view=summary` on `GET /v1/playbooks` and `list_my_playbooks`.
- `url`, `sourceName`, `sourceKind` on the v1 `Playbook`; `withUrl` on every Playbook tool.
- `docs/contracts/CHANGELOG.md` entries: all additive.

**Part 4 — Pins** (D12)
- `nameMatch` on `GET /v1/geocode` candidates, from `geocodeNameMatch` and LocationIQ's
  `ownNameOf`.
- The warning on Playbook writes.
- Fix the Riomaggiore pin on the Playbook that has it (operator action, recorded with the
  Playbook id in the evidence).

**Part 0 — Prose:** `agents.md` lines for D7 and the new tools, `docs/STATUS.md`, this file's
evidence and retro.

## Exit gate

- [ ] **[prod]** `curl -sI https://caesura.today/` shows a `Link` header naming the API catalog,
      `llms.txt` (as `alternate` and as `llms-txt`), `agents.md` and `/api/mcp`, and each URL answers 200 (the MCP one 401 with
      `WWW-Authenticate`).
- [ ] **[prod]** `/.well-known/mcp.json` answers a card whose endpoint is `/api/mcp`, and
      `/.well-known/mcp` redirects to it.
- [ ] **[prod]** The first non-heading line of `/llms.txt` points to `/agents.md`.
- [ ] **[prod]** An MCP `initialize` answers `instructions` that name `/agents.md`, the hourly
      limit and the place-search allowance with the numbers `agents.md` shows.
- [ ] **[prod]** Over MCP, a fresh connection creates a trip, adds a day, adds a stop found with
      `search_places`, moves it, applies a Playbook, undoes that, and creates a Notebook page;
      the trip in the app shows each step.
- [ ] **[prod]** A `trips:read`-only connection is refused on every new write tool.
- [ ] **[prod]** `create_playbook` succeeds with a body whose one stop has only `title` and
      `location`.
- [ ] **[prod]** `list_my_playbooks` with `q` and `view=summary` returns matching Playbooks without
      stops, each with a `url`; a private Playbook's `url` opens for its author and 404s signed out.
- [ ] **[prod]** An inline Playbook answers `sourceName` and `sourceKind: "inline"`.
- [ ] **[prod]** `search_places` for "Riomaggiore" marks a Manarola candidate `mismatch`, and a
      Playbook written with that pin answers a warning.
- [ ] **[walk]** Mitchell connects a fresh MCP client (one that has never seen Caesura) with only
      the host, and it finds `agents.md` before its first tool call.
- [ ] CI green on every part; no migration.

## Retro

*(Written at close.)*
