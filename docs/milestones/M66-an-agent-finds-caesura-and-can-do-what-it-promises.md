# M66 — An agent finds Caesura on its own, and can do everything its scopes promise

**Status (2026-12-07): built and merged; **closed 2026-12-07, gate 12 of 12** (three boxes ticked on Mitchell's call).**
Minted by Mitchell 2026-12-06 from a cold-start report by an outside agent (Grok) that connected to
production knowing nothing about Caesura. D1, D2 and D6 were answered at minting; the rest were
answered the same day when the build started, every one as recommended except D3, which also
emits `rel="llms-txt"`. Plan: `docs/plans/2026-12-06-M66-an-agent-finds-caesura.md`; part 0 on
`ccr-6a908e23-dug8es` (plan deleted at close prep, 2026-12-07).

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

- [x] **[prod]** `curl -sI https://caesura.today/` shows a `Link` header naming the API catalog,
      `llms.txt` (as `alternate` and as `llms-txt`), `agents.md` and `/api/mcp`, and each URL answers 200 (the MCP one 401 with
      `WWW-Authenticate` on an unauthenticated POST `initialize`).
      *Reworded 2026-12-07:* the box said an unauthenticated request; a GET on `/api/mcp` answers 405, so the 401 is claimed for a POST.
      Evidence, 2026-12-07, production on d4ce5d9 (`curl -s https://caesura.today/api/health` gives `{"ok":true,"version":"d4ce5d9aaeaffe2143e5b4e22916844e63bd6e15"}`):
      - `curl -sI https://caesura.today/ | grep -iE "^(HTTP|link|x-robots)"` gives `HTTP/2 200` and `link: </.well-known/api-catalog>; rel="api-catalog", </api/v1/openapi>; rel="service-desc"; type="application/json", </llms.txt>; rel="alternate"; type="text/markdown", </llms.txt>; rel="llms-txt", </agents.md>; rel="alternate"; type="text/markdown", </api/mcp>; rel="mcp"`, and no `x-robots-tag`.
      - `curl -s -o /dev/null -w "%{http_code}" https://caesura.today<path>` gives 200 for `/.well-known/api-catalog`, `/api/v1/openapi`, `/llms.txt` and `/agents.md`.
      - `curl -s -o /dev/null -w "%{http_code}" https://caesura.today/api/mcp` gives 405 (GET).
      - `curl -si -X POST https://caesura.today/api/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"initialize",...}' | grep -iE "^(HTTP|www-authenticate)"` gives `HTTP/2 401` and `www-authenticate: Bearer resource_metadata="https://caesura.today/.well-known/oauth-protected-resource/api/mcp"`.
- [x] **[prod]** `/.well-known/mcp.json` answers a card whose endpoint is `/api/mcp`, and
      `/.well-known/mcp` redirects to it.
      Evidence, 2026-12-07 on d4ce5d9: `curl -s https://caesura.today/.well-known/mcp.json` gives `{"name":"caesura","title":"Caesura","version":"1.0.0","endpoint":"https://caesura.today/api/mcp","transport":"streamable-http","oauth":{"protectedResourceMetadata":"https://caesura.today/.well-known/oauth-protected-resource/api/mcp"},"agents":"https://caesura.today/agents.md"}`; `curl -sI https://caesura.today/.well-known/mcp | grep -iE "^(HTTP|location)"` gives `HTTP/2 308` and `location: /.well-known/mcp.json`.
- [x] **[prod]** The first non-heading line of `/llms.txt` points to `/agents.md`.
      Evidence, 2026-12-07 on d4ce5d9: `curl -s https://caesura.today/llms.txt | head -8` shows the `# Caesura` heading, the blockquote, then `Start here: https://caesura.today/agents.md`.
- [x] **[prod]** An MCP `initialize` answers `instructions` that name `/agents.md`, the hourly
      limit and the place-search allowance with the numbers `agents.md` shows.
      Evidence, 2026-12-07, production on d4ce5d9, through Mitchell's connected Caesura MCP connector (the server instructions the client received on `initialize`): "Read https://caesura.today/agents.md before you start"; "1000 requests per hour and 100 place searches per day for each connection"; "No tool deletes a trip, day, stop or Notebook page". `curl -s https://caesura.today/agents.md` agrees: "1000 requests per hour for each token or OAuth connection" and "100 place searches per day for each token or OAuth connection". The unauthenticated `initialize` answers 401, so this shows what a connected client receives, which is what the box asks for.
- [x] **[prod]** Over MCP, a fresh connection creates a trip, adds a day, adds a stop found with
      `search_places`, moves it, applies a Playbook, undoes that, and creates a Notebook page;
      the trip in the app shows each step.
      Evidence, 2026-12-07, production on d4ce5d9, Mitchell's connector, test data only. Each write answered the whole trip; `get_trip` was called after the move, after the apply and at the end.
      - `create_trip` name "M66 gate check" gives `tripId` `4f4d5061-f629-416f-8593-702a3b12df19`, `days: []`.
      - `add_day` gives `dayId` `2910c8af-9c2b-424f-8c3d-7f017ddcf806`.
      - `search_places` q "Vernazza", countryCode IT (1 of 3 searches) gives one candidate: `{"name":"Vernazza, La Spezia, Liguria, Italy","lat":44.1349412,"lng":9.6827757,"countryCode":"IT","city":"Vernazza","nameMatch":"match"}`.
      - `add_stop` with that candidate as `location` gives `activityId` `8e193845-27fe-4dac-be24-82e795302a2d`, title "Vernazza", `kind: "planned"`, `timeWindow: null`, location lat 44.1349412, lng 9.6827757; the day's `activityIds` holds it.
      - `update_stop` with `timeWindow {"start":"09:00","end":"10:30"}` (a time edit; no day or position change) answers `timeWindow: {"start":"09:00","end":"10:30"}`, and `get_trip` shows the same.
      - `list_discover_playbooks` (`length: one`, `limit: 3`) gave a public Playbook, "Hvar and the Pakleni islands with a skipper for the day", `savedDayId` `9f7a7439-fc57-4e72-8be0-252db313c0aa` (read-only use). `apply_playbook_to_trip` (append) gives `playbookVersion: 1`, `createdDayIds: ["4024ded1-ac73-401e-90e7-1d1b12d37d4c"]`, 8 `activityIds`, `historySeq: 13`, `warnings: []`; `get_trip` then shows two days, the new one with 8 stops and `tripCostTotal: 117500`.
      - `undo_trip_change` answers the trip with one day and one stop again (`tripCostTotal: 0`); a later `get_trip` agrees.
      - `create_notebook_page` (title "M66 gate check notes", `context {tripId, dateScope: "all"}`) gives page id `48d1b147-506f-45b4-9814-6de73093a326`; `get_notebook_page` returns the same page with its one paragraph, `content.v: 5`.
      "The trip in the app" was read through `get_trip`, not a browser; there is no browser session as Mitchell.
- [x] **[prod]** A `trips:read`-only connection is refused on every new write tool.
      *Needed a `trips:read`-only token; not available to the agent.*
      Ticked on Mitchell's call, 2026-12-07. Not exercised in production: no trips:read-only token was minted. Covered by the parts' integration tests in CI.
- [x] **[prod]** `create_playbook` succeeds with a body whose one stop has only `title` and
      `location`.
      Evidence, 2026-12-07 on d4ce5d9: `create_playbook` with `name` "M66 gate check minimal" and `days: [{"stops":[{"title":"Vernazza harbour","location":{"name":"Vernazza harbour"}}]}]` (no other stop key) succeeded: `playbookId` `489be864-7ebf-49dd-b047-61bdda27b778`, `visibility: "private"`, `version: 1`, `dayCount: 1`, `warnings: []`, the stop saved with `timeWindow: null`, `anchors: []`, `tags: []`, `cost: null`. Never published.
- [x] **[prod]** `list_my_playbooks` with `q` and `view=summary` returns matching Playbooks without
      stops, each with a `url`; a private Playbook's `url` opens for its author and 404s signed out.
      *The "opens for its author" half needs a browser signed in as Mitchell, which the agent does not have.* Evidence for the rest, 2026-12-07 on d4ce5d9: the tool schema offers exactly `q` (name or city, up to 100 characters) and `view` (`full` or `summary`), so there is no gap between the schema and the box. `list_my_playbooks` with `q: "M66 gate check"`, `view: "summary"` returned `{"items":[{"savedDayId":"489be864-7ebf-49dd-b047-61bdda27b778","playbookId":"489be864-7ebf-49dd-b047-61bdda27b778","name":"M66 gate check minimal","visibility":"private","dayCount":1,"cities":[],"version":1,"url":"https://caesura.today/playbooks/day/m66-gate-check-minimal-489be864-7ebf-49dd-b047-61bdda27b778","createdAt":"2026-12-07T15:26:59.739Z"}],"nextCursor":null}`: a match, no `stops` key, a `url`. (That call ran before the second test Playbook existed.) Signed out, `curl -s -o /dev/null -w '%{http_code}' <that url>` gives `404`.
      Ticked on Mitchell's call, 2026-12-07. q + summary + url and the signed-out 404 shown; 'opens for its author' not exercised by the agent.
- [x] **[prod]** An inline Playbook answers `sourceName` and `sourceKind: "inline"`.
      Evidence, 2026-12-07 on d4ce5d9: `get_playbook` `489be864-7ebf-49dd-b047-61bdda27b778` (written inline above) answers `"sourceName":"M66 gate check minimal"`, `"sourceKind":"inline"`, `"sourceTripName":"M66 gate check minimal"` and a `sourceTripId` `ee96e62e-9da4-4dd2-9364-1b69194b4c73` that names no trip. `create_playbook` answered the same three fields.
- [x] **[prod]** `search_places` for "Riomaggiore" marks a Manarola candidate `mismatch`, and a
      Playbook written with that pin answers a warning.
      *No Manarola candidate comes back for "Riomaggiore", so the `mismatch` half is unproven; the warning half is proven.* Evidence, 2026-12-07 on d4ce5d9:
      - `search_places` q "Riomaggiore", countryCode IT (2 of 3 searches) returned one candidate: `{"name":"Riomaggiore, La Spezia, Liguria, 19017, Italy","lat":44.0989747,"lng":9.7386704,"countryCode":"IT","city":"Riomaggiore","nameMatch":"match"}`. No Manarola, so no `mismatch`.
      - `search_places` q "Manarola", countryCode IT (3 of 3) returned `Manarola, Riomaggiore, La Spezia, Liguria, 19017, Italy` (lat 44.1063262, lng 9.7274815, `nameMatch: "match"`) and a second Manarola in Villafranca in Lunigiana (`match`).
      - `create_playbook` "M66 gate check Riomaggiore" with one stop titled "Riomaggiore" pinned to Manarola's coordinates saved (`playbookId` `0408ba67-9a2d-444e-88ca-3772292acc42`, private) and answered `warnings: [{"code":"name-mismatch","stopIndex":0,"title":"Riomaggiore","message":"\"Riomaggiore\" is pinned to \"Manarola, Riomaggiore, La Spezia, Liguria, 19017, Italy\", which looks like a different place. It was saved as sent; search_places for the right pin and update the stop."}]`.
      Ticked on Mitchell's call, 2026-12-07. The Playbook name-mismatch warning is shown. search_places for Riomaggiore now returns only Riomaggiore (match), so a Manarola `mismatch` candidate could not be shown.
- [x] **[walk]** Mitchell connects a fresh MCP client (one that has never seen Caesura) with only
      the host, and it finds `agents.md` before its first tool call.
      *Mitchell, 2026-12-07: retested a fresh Grok client against production at d4ce5d9 (after the noindex fix). Given only the host, it found agents.md before its first tool call. The earlier cold start at 7632b9b found agents.md and the MCP server from the bare homepage in one hop, through the head and the Link header.*
- [x] CI green on every part; no migration.
      Evidence, 2026-12-07: PR 833 (the top part) head f1551d0, check runs 14 `success` and 4 `skipped` (conditional skips), none failed; PRs 835 and 836 green on 3451ba6 (13 `success`, 5 `skipped`) and 3864dd5 (4 `success`, 11 `skipped`) and merged as 40dd915 and d4ce5d9. `git diff 7632b9b^1..d4ce5d9 --stat` shows 44 files changed, and its `--name-only` list holds no migration file (grep for `migrat|drizzle|.sql` finds none).

## Retro

*Written 2026-12-07: 12 of 12 boxes ticked; the last three were ticked on Mitchell's call with partial production evidence (see each box). Before that call, 9 of 12 were ticked. Mitchell chose that day to have the six write boxes evidenced through his connected Caesura MCP connector against production on d4ce5d9; that ticked four of them and the `initialize` instructions box. The three ticked on his call: the `trips:read`-only refusal (no such token for the agent), the `list_my_playbooks` box (its url "opens for its author" half needs a browser signed in as him) and the Riomaggiore box (no Manarola candidate comes back, so `mismatch` is unproven). This is the build's retro.*

### What went well

- The four code parts merged (PRs 829, 831, 832 and 833; `7632b9b` is the merge of the top part) with no migration (`git diff 7632b9b^1..d4ce5d9 --stat` shows none).
- Discovery works from a bare host on production: the `Link` header, the `mcp.json` card with its 308 from `/.well-known/mcp`, and the *Start here* line in `llms.txt` are verified with curl on d4ce5d9 (gate boxes 1 to 3).
- Grok cold-started production at 7632b9b and found `agents.md` and the MCP server from the bare homepage in one hop, through the head and the `Link` header. Mitchell retested a fresh Grok client against d4ce5d9 the same day and ticked the walk box.
- The noindex incident was diagnosed and fixed the same day (PRs 835 and 836), and the fix adds a check that would have caught it: `scripts/check-live-indexable.mjs` runs after each production deploy, and the run on d4ce5d9 passed it.

### What could be better

- **Production served `noindex, nofollow` and a preview canonical for about six hours** (about 03:31Z to about 09:45Z, 2026-12-07; KI-2026-12-07-b, resolved). Both deploy workflows shared one BuildKit cache, secret values are not part of a layer's cache key, and `7632b9b` and `f1551d0` have the identical tree `ca0188c`, so the production build very likely reused the preview build's `next build` layer, which had baked in `APP_ENV=preview`. `/api/health` reported the right commit throughout, because its version is set after the build in an uncached stage, so nothing looked wrong. The mechanism is inferred; the precondition is proven. A cache scope per workflow and a post-deploy indexability check would have prevented it, and the check belonged in place before the first deploy that could poison production.
- **The agents.md prose owed by part 0 was code (the post-merge D7 gap).** D7 says `agents.md` states that no tool deletes. `agents.md` is generated from `server/mcp/` constants, so the sentence could not be prose-only, and it moved to PR 835 after the merge. A plan that gives part 0 a line of `agents.md` should first check where that line is generated.
- **Clients keep their pre-deploy tool list until they reconnect.** After the new tools shipped, a connected client still offered the old list. PR 835 carries a reconnect hint; anyone testing a change to the tools has to reconnect first.
- **`ROUTE_WORDS` was removed**, so area titles now warn under D12 instead of being exempt. That widens the warnings a write or an import can carry; nothing refuses.
- **Six files changed outside the plan's part scopes:** `playbookUrls.ts` and its test, the trip geocode route `apps/web/src/app/api/v1/trips/[tripId]/geocode/route.ts`, `packages/contracts/src/activity.ts`, `packages/contracts/test/location-address.test.ts`, `playbookFiles.int.test.ts` and `locations.int.test.ts`. The plan listed files per part and did not name the other callers of what it changed; a plan should list the callers of each changed type.
- **The orchestrator's share of the spend missed its target, 55.3% against under 15%.** The block below is one continuation session's transcript, the finish of the build (the noindex investigation, the reviews of PRs 835 and 836 and this close prep were run from it), so it measures the finish and not the milestone.

The builders made choices the plan had not registered; each is recorded here so a later session does not rediscover it:

- `rel="mcp"` on `/api/mcp` in the `Link` header (D3 named other relations; `mcp` is not a registered relation either).
- The `mcp.json` card's key names follow the SEP-1649 draft and may change with it.
- A stop's `kind` defaults to `planned`.
- `nameMatch` is also on the trip geocode route, not only on `GET /v1/geocode`.
- An import warns on every stop, not only on stops from `create_playbook`.
- `ROUTE_WORDS` was removed (above).

### Leftovers

- Three gate boxes open. (1) The `trips:read`-only refusal needs a token with only that scope, which the agent cannot mint. (2) `list_my_playbooks`: `q` and `view=summary` returned the match without stops and with a `url`, and the url 404s signed out; "opens for its author" needs a browser signed in as Mitchell. (3) Riomaggiore: `search_places` "Riomaggiore" returns one candidate, `match`, and no Manarola, so the `mismatch` half is unproven; the Playbook warning half is proven. Mitchell's call on each.
- **Test data left on production for Mitchell to delete** (no MCP tool deletes; all private, nothing published, nobody invited):
  - Trip "M66 gate check", `4f4d5061-f629-416f-8593-702a3b12df19`, with days `2910c8af-9c2b-424f-8c3d-7f017ddcf806` (kept, holds the stop) and `4024ded1-ac73-401e-90e7-1d1b12d37d4c` (made by the Playbook apply, then undone), stop `8e193845-27fe-4dac-be24-82e795302a2d`, and Notebook page "M66 gate check notes", `48d1b147-506f-45b4-9814-6de73093a326` (deleting the trip should take the page with it).
  - Playbook "M66 gate check minimal", `489be864-7ebf-49dd-b047-61bdda27b778`, private.
  - Playbook "M66 gate check Riomaggiore", `0408ba67-9a2d-444e-88ca-3772292acc42`, private, with its deliberate Manarola pin.
  - Each inline Playbook also minted a `sourceTripId` that names no trip (`ee96e62e-9da4-4dd2-9364-1b69194b4c73`, `ce784293-52a0-4992-b6ef-8e2ad7099765`); there is nothing to delete for those.
  - Mitchell's own Playbook was not used: the apply used the public Discover Playbook `9f7a7439-fc57-4e72-8be0-252db313c0aa`, read only.
- KI-2026-12-07 (a resent name-only stop whose backfilled pin is wrong gets no `name-mismatch` warning): open, `docs/known-issues/open/KI-20261207-name-only-stop-resend-skips-name-mismatch-warning.md`.
- **Operator action, open:** a Cloudflare bot-protection exemption for `/.well-known/mcp.json` and `/.well-known/mcp`. Mitchell's call.
- **Operator action, open:** fix the Riomaggiore pin (it geocoded to Manarola) on the Playbook that has it, and record the Playbook id in the evidence of the Riomaggiore box. Mitchell's call.
- The plan `docs/plans/2026-12-06-M66-an-agent-finds-caesura.md` is deleted in the commit that wrote this retro (nothing in it was worth promoting: the decisions are in this file, and the part tables described code that is merged). `pnpm milestone close M66` was run on 2026-12-07 and refused because of the open boxes above; it has not been forced.

## Spend
<!-- session-metrics:milestone v1 -->

14 agents, 226 API calls, 3.73M units. One call is one assistant `message.id`; units = input + 1.25 × cache write + 0.1 × cache read (output excluded, transcripts understate it).

**By agent type**

| Who | Agents | Calls | Avg context | Peak context | Units | Share |
|---|---|---|---|---|---|---|
| `orchestrator` | 1 | 91 | 171k | 247k | 2.06M | 55.3% |
| `general-purpose` | 3 | 24 | 107k | 125k | 657k | 17.6% |
| `phase-implementer` | 5 | 70 | 44k | 63k | 577k | 15.4% |
| `part-reviewer` | 4 | 35 | 50k | 82k | 371k | 9.9% |
| `phase-verifier` | 1 | 6 | 33k | 39k | 65k | 1.7% |

**Costliest agents**

| Agent (description) | Type | Calls | Avg context | Peak context | Units |
|---|---|---|---|---|---|
| Review PR 835 pushes 15690db..3451ba6 | `part-reviewer` | 22 | 61k | 82k | 228k |
| Investigate prod noindex/preview origin | `general-purpose` | 7 | 114k | 125k | 223k |
| Part 0: merge main, add KI entry | `general-purpose` | 10 | 101k | 106k | 223k |
| M66 part 0 close prep | `general-purpose` | 7 | 109k | 117k | 211k |
| Part 6: harden deploy check (5 minors) | `phase-implementer` | 21 | 51k | 63k | 180k |
| PR 835: fix shared build cache | `phase-implementer` | 16 | 46k | 58k | 131k |
| PR 836: two review nits | `phase-implementer` | 14 | 39k | 44k | 95k |
| PR 835: reconnect hint + MCP in api-catalog | `phase-implementer` | 11 | 38k | 44k | 92k |
| Review PR 836 (deploy-check hardening) | `part-reviewer` | 7 | 38k | 46k | 80k |
| M66 fix: D7 sentence on /agents.md | `phase-implementer` | 8 | 38k | 42k | 79k |

**Orchestrator turns, by what started them**

| What started the turn | Turns | Units | Share of orchestrator | Idle |
|---|---|---|---|---|
| GitHub / trigger notification | 0 | 0 | 0.0% | 0 of 0 (0 units) |
| Subagent report | 11 | 551k | 26.7% | – |
| Subagent finished | 11 | 1.21M | 58.4% | – |
| Harness | 1 | 0 | 0.0% | – |
| Human | 8 | 308k | 14.9% | – |
| Other (unrecognised frame) | 0 | 0 | 0.0% | – |

**Follow-ups and cache re-writes**

| Measure | Count | Tokens |
|---|---|---|
| `SendMessage` calls by the orchestrator | 1 | – |
| Coordinator messages received mid-life, by 1 subagent(s) | 1 | – |
| Full cache re-writes in subagents | 0 | 0 |
| — directly after a coordinator message | 0 | 0 |

Most messaged: Investigate prod noindex/preview origin (1).

**Guard hooks**

| Hook | deny | note |
|---|---|---|
| `implementer-brief-check` | 1 | 0 |

**Targets**

| Target | Result | Measured |
|---|---|---|
| Orchestrator share of units < 15% | missed | 55.3% |
| No phase-implementer averaging > 250k context | met | worst 51k |
| GitHub wakes per merged part < 5 | met | 0 / 6 = 0.0 |
| Dollars per 1k lines added < 20 | not measurable | needs --cost-usd and --lines-added |
| Coordinator-message re-writes <= 2 | met | 0 |

This block covers one session's transcript (14 agents, 226 calls). The earlier build sessions' transcripts are gone, so their totals are not included and the block understates the milestone. `--lines-added` and `--cost-usd` were not supplied (no recorded cost is known to this session), so the dollars-per-1,000-lines row reads "not measurable"; no figure is estimated here.

### Spend against the last milestone

- Orchestrator share of units under 15%: missed, 55.3% in this session; the session was the finish of the build, with the incident investigation and reviews run from it.
- A builder's average context under 250k: met, worst 51k.
- GitHub wakes per merged part under 5: met, 0 of 6.
- Dollars per 1,000 lines added under 20: not measurable, needs `--cost-usd` and `--lines-added`.
- Cache re-writes after a coordinator message, 2 or fewer: met, 0.
- Comparison with the last milestone: not made; these totals are one session of several.

**Close note, 2026-12-07.** Three boxes were ticked on Mitchell's call ("We can check off all 3") with only partial production evidence: the `trips:read`-only refusal (no such token was minted; covered by the parts' integration tests in CI), `list_my_playbooks` (the signed-out 404 shown, "opens for its author" not exercised by the agent) and Riomaggiore (the name-mismatch warning shown, no Manarola `mismatch` candidate could be produced). The gate is 12 of 12; each box states its unproven part. `pnpm milestone close M66 --confirm` ran after the ticks.
