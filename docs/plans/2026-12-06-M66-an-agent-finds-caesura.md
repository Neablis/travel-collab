# M66 plan — An agent finds Caesura on its own, and can do everything its scopes promise

Milestone: `docs/milestones/M66-an-agent-finds-caesura-and-can-do-what-it-promises.md` (decisions D1–D12, answered 2026-12-06). ADR: none (every decision extends M55/M63's surfaces; no new mechanism).
Part 0 is the prose-only tracking PR on `ccr-6a908e23-dug8es`; it merges last.
Deleted at gate close (`docs/plans/README.md`).

Paths are relative to `apps/web/src/` unless they start with `packages/`, `apps/` or `docs/`.
Line numbers are from `main` at `ac01004`, so treat them as a starting point, not as fact.
**New** marks a file that does not exist yet.

## Order

| Part | Branch | Base | PR targets |
|---|---|---|---|
| 1 Discovery | `claude/m66-part1-discovery` | `main` | `main` |
| 2 Trip and Notebook tools | `claude/m66-part2-trip-tools` | part 1's head | part 1 |
| 3 Playbook tools | `claude/m66-part3-playbook-tools` | part 2's head | part 2 |
| 4 Pins | `claude/m66-part4-pins` | part 3's head | part 3 |

One stack; every part's PR is a draft and lands through the top part's PR (part 4, retargeted to
`main` at close). `app/api/mcp/tools.ts` is touched by every part, in different rows; a fix to a
lower part is merged upward to the top.

Facts the parts share (the survey, 2026-12-06):
- **No migration** in any part. `sourceKind` is derived (D11); the rest is zod, serializers and
  the OpenAPI snapshot.
- A tool row in `app/api/mcp/tools.ts` (`TOOLS`, L49) is `{name, title, description, handler, path,
  offers?, fixed?, answer?, annotations}`, holding an imported v1 route export.
  `server/mcp/conformance.test.ts` holds each row to its route; `server/mcp/dispatch.int.test.ts`
  calls them. `mcpToolScopes(TOOLS)` (L226) feeds `/developers` and `agents.md`'s tool tables, so
  those update themselves.
- **Lint wall:** `server/**` cannot import `app/**`. `buildServer(tools, caller)` already takes
  `tools` from `app/`; the MCP `instructions` reach it the same way, or the digest lives in
  `server/mcp/` and `agentsMd.ts` imports it.
- Quota constants: `API_TOKEN_QUOTA` (`server/public-api/route.ts` L350) and
  `placeSearchTokenQuota()` (`server/quota.ts` L308); `agentsMd()` reads both at L27–28.
- Public API version: `API_VERSION` in `server/public-api/openapi.ts` L43; regenerate
  `app/api/v1/openapi.json` with `pnpm --filter web openapi:generate`. Parts 3 and 4 each bump it
  (additive, minor) and add a `docs/contracts/CHANGELOG.md` entry on top.

## Part 1 — Discovery (~10 files)

**Theme.** D3, D4, D5. An agent handed only the host finds `/agents.md`, the API catalog and
the MCP endpoint, and the MCP server tells it where to read. Not the D7 prose (part 0).

| File | Entry point | Change | Test |
|---|---|---|---|
| `apps/web/next.config.ts` | `headers` L219; `redirects` L197 | `Link` on `/`: `/.well-known/api-catalog` `api-catalog`; `/api/v1/openapi` `service-desc`; `/llms.txt` and `/agents.md` `alternate; type="text/markdown"`; `/llms.txt` also `rel="llms-txt"` (D3); `/api/mcp`. `/.well-known/mcp` → `/.well-known/mcp.json` redirect | `apps/web/next.config.test.ts` |
| `app/layout.tsx` | `<head>` L125 | Matching `<link>` tags | `server/public-api/discovery.test.ts` |
| `app/.well-known/mcp.json/route.ts` **New** | `GET` | Server card from `SERVER_INFO`: name, title, version, endpoint `/api/mcp`, transport, OAuth discovery URL, `/agents.md` link; only fields we keep true (D4). Copy `app/.well-known/api-catalog/route.ts` | `discovery.test.ts` new `describe`, incl. the proxy-matcher check at L233 |
| `app/llms.txt/route.ts` | `GET` L88 | *Start here: /agents.md* line directly under the blockquote | `discovery.test.ts` `/llms.txt` L128 |
| `app/api/mcp/agentsMd.ts` (or `server/mcp/agentDigest.ts` **New**) | `agentsMd` L25; `agentDigest()` **New** | Short digest from the same constants: hourly quota, place-search allowance, `expectedVersion`, never publish without asking, no deletes over MCP (D7), read `/agents.md` | `app/api/mcp/agentsMd.test.ts` **New** — seen red by changing a constant |
| `server/mcp/server.ts` | `SERVER_INFO` L19; `buildServer` L45 | Pass `instructions` to `new Server` | `app/api/mcp/route.int.test.ts` (initialize answers `instructions`) |
| `app/api/mcp/tools.ts` | `whoami` row L50 | Description's first sentence points to `/agents.md` | `server/mcp/conformance.test.ts` |
| `docs/guidelines/using-the-api.md` | bot-protection table L102 | Exemption rows for `/.well-known/mcp.json` and `/.well-known/mcp` | — |

**Preview walk:** `curl -sI <preview>/` shows the `Link` header; open `/.well-known/mcp.json` and
`/.well-known/mcp` (redirects); `/llms.txt` opens with the *Start here* line; an MCP `initialize`
against `/api/mcp` with a token answers `instructions`.

## Part 2 — Trip and Notebook tools (~6 files)

**Theme.** D6, D7. Eight MCP rows over existing v1 handlers, no new handler logic. No deletes.

| File | Entry point | Change | Test |
|---|---|---|---|
| `app/api/mcp/tools.ts` | `TOOLS` L49; imports L1–12 | Rows: `create_trip` (`app/api/v1/trips/route.ts` POST L85), `update_trip` (`[tripId]/route.ts` PATCH L53), `add_day` (`[tripId]/days/route.ts` POST L10), `add_stop` (`[tripId]/activities/route.ts` POST L28), `update_stop` (`[tripId]/activities/[activityId]/route.ts` PATCH L43, edit or move), `apply_playbook_to_trip` (`[tripId]/playbook-applications/route.ts` POST L132), `undo_trip_change` (`[tripId]/history/undo/route.ts` POST L10), `create_notebook_page` (`[tripId]/pages/route.ts` POST L48). Hints per the milestone's Part 2. Descriptions name `current:write` where it suffices and point to `undo_trip_change` | `server/mcp/conformance.test.ts`; `server/mcp/dispatch.int.test.ts` (one call per tool; a `trips:read`-only caller refused on each write) |
| `server/mcp/toolScopes.ts` | `mcpToolScopes` L24 | Read only | `server/mcp/toolScopes.test.ts` |

Handlers and their tests are unchanged (`server/public-api/surface.int.test.ts`,
`currentScopes.int.test.ts`, `playbooks.int.test.ts`).

**Preview walk:** connect an MCP client to the preview, create a trip, add a day, add a stop from
`search_places`, move it, apply a Playbook, undo it, create a Notebook page; the trip in the app
shows each step. `/developers` and `/agents.md` list the eight tools with their scopes.

## Part 3 — Playbook tools (~10 files)

**Theme.** D8, D9, D10, D11. Additive on REST v1 and MCP alike.

| File | Entry point | Change | Test |
|---|---|---|---|
| `server/public-api/playbooks.ts` | `StopInput` L85; `PLAYBOOK_SHAPE_DOC` L44; `Playbook` L59; `asPlaybook` L67 | `.default(null)` on `timeWindow`, `location`, `notes`, `cost`; `.default([])` on `anchors`, `tags` (D8). `url`, `sourceName`, `sourceKind` on the v1 `Playbook`, set in `asPlaybook` (D10, D11). The doc says an inline `sourceTripId` names no trip | `server/public-api/playbooks.int.test.ts` (L481 inline, L592 PATCH, L697 read) |
| `server/public-api/library.ts` | `savedDayCollection` L52; `VisibilityFilter` L44; filter L73–83 | `q` (name and city, case-insensitive substring) and `view=summary` (no stops: id, name, visibility, day count, cities, version, `url`), filtered before paging (D9) | `playbooks.int.test.ts`; `server/public-api/collections.int.test.ts` |
| `app/api/v1/playbooks/route.ts` | `GET` L14 | `item`/`view` follow summary mode | `playbooks.int.test.ts` |
| `server/mcp/publishUrl.ts` | `withPublicUrl` L10 | Becomes `withUrl`, on every Playbook answer incl. lists and `{playbook, warnings}` | `server/mcp/publishUrl.test.ts` **New** |
| `app/api/mcp/tools.ts` | Playbook rows L88–150 | `answer: withUrl` on each; one minimal example body in `create_playbook`'s description; `q`/`view` on `list_my_playbooks` | `server/mcp/dispatch.int.test.ts` (create L126, update L206, publish L237); `conformance.test.ts` |
| `server/public-api/openapi.ts` + `app/api/v1/openapi.json` | `API_VERSION` L43 | Minor bump; regenerate | `server/public-api/openapi.test.ts` |
| `docs/contracts/CHANGELOG.md` | top | Additive entries | — |

**Preview walk:** `create_playbook` with one stop holding only `title` and `location` succeeds and
answers a `url`; `list_my_playbooks` with `q` and `view=summary` returns matches without stops;
a private Playbook's `url` opens signed in and 404s signed out; an inline Playbook answers
`sourceKind: "inline"`.

## Part 4 — Pins (~9 files)

**Theme.** D12. Warn, never refuse.

| File | Entry point | Change | Test |
|---|---|---|---|
| `packages/contracts/src/publicApi.ts` | `GeocodeCandidates` L553 | Candidate is `Location` plus `nameMatch` (`match` / `mismatch` / `not-comparable`); `Location` itself unchanged | `server/public-api/openapi.test.ts` |
| `app/api/v1/geocode/route.ts` | `GET` L38 | `nameMatch` per candidate | `server/public-api/placeSearch.int.test.ts` L87 |
| `server/public-api/locations.ts` | `candidateLocation` L395 | Compute it here or in the route | `server/public-api/locations.test.ts` |
| `server/ai/geocodeNameMatch.ts` | `placeNameVerdict` L202; `NameVerdict` L30 | Reused; a candidate-only entry point if needed | `server/ai/geocodeNameMatch.test.ts` |
| `server/public-api/library.ts` | `PlaybookWarning` L123; `warningsFor` L132 | A name-mismatch warning code | `playbooks.int.test.ts` |
| `server/public-api/playbooks.ts` | `warningsFor` call sites L269, L338, L473 | One warning per stop whose `location` name is a `mismatch` for its `title` | `playbooks.int.test.ts` |
| `app/api/mcp/tools.ts` | `search_places` L58 | Description mentions `nameMatch` | `conformance.test.ts` |
| `server/public-api/openapi.ts`, `docs/contracts/CHANGELOG.md` | | Minor bump, entry | `openapi.test.ts` |

Operator action at close: fix the Riomaggiore pin on the Playbook that has it, with its id in the
evidence.

**Preview walk:** `search_places` "Riomaggiore" marks a Manarola candidate `mismatch`; a Playbook
written with that pin answers a warning and is saved.

## Gate

The milestone file's exit gate: ten **[prod]** boxes read on production after the top merges, one
**[walk]** (Mitchell connects a fresh MCP client with only the host), and CI green on the top
part's PR (the stack's one full run). No migration.
