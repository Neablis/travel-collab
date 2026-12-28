# Contracts changelog

Every change to `packages/contracts` (commands, events, DTOs, Conflict types)
gets an entry here, in the same PR as the change and all consumer updates.

Format:

```
## YYYY-MM-DD — short title
- What changed (schema names)
- Why
- Consumers updated (packages/apps touched)
- Breaking? yes/no — if yes, migration notes
```

## 2026-12-28 — an invite's stops say when a place is unconfirmed; a guest rename takes `Idempotency-Key` (public API 2.18.0)
- `PreviewPlace` (`invitePreview.ts`) gains optional `verified: false`, copied from `Location.verified`, so the invite's map draws a guess hollow as the board's does.
- `PATCH /v1/trips/{tripId}/guests/{guestId}` honours `Idempotency-Key`: the same key again answers the first result and changes nothing. A key already used for another request is a 400, one still running a 409, which now carries `Retry-After` here and on every other keyed v1 endpoint — and `openapi.json` documents that header on every 409, as it already did on 429 and 503.
- Why: KI-2026-11-04; KI-2026-12-27-c (a rename sent again after its answer was lost could go over somebody's newer one).
- Consumers updated: `apps/web` (`server/access/invitePreview.ts`, `server/public-api/route.ts`, `openapi.json`).
- Breaking? no: an optional field and an optional header. `PreviewPlace` is strict, so an invite page opened before the deploy cannot read a trip holding an unconfirmed place until it reloads.

## 2026-12-27 — MCP error results drop `structuredContent` (connector 1.1.1)
- A tool error (`isError: true`) now answers its text block alone. 1.1.0 also carried v1's error envelope as `structuredContent: { error: { code, message, details? } }`; that cannot conform to the advertised `outputSchema`, which describes the success shape, and a strict client validates error results against it. MCP Inspector refused a bogus-id `get_trip` error with required-property validation errors (`-32602`) instead of showing the refusal. Success answers keep `structuredContent` beside the text, unchanged; every error text is byte-identical, code and 400 details included.
- Why: the client walk owed by the 1.1.0 entry below, run Dec 27, 2026; the reviewer-flagged conformance risk was real.
- Consumers updated: `apps/web` (`server/mcp/{dispatch,server}.ts` and their tests); `packages/contracts` is untouched and no v1 shape changes. The tool table is unchanged, so `MCP_TOOLS_FINGERPRINT` does not move; the version bump is a patch because no conforming caller could have depended on a field that failed its own schema.
- Breaking? no for conforming callers: a client that read the error envelope from `structuredContent` loses it, and gains errors that validate. The code remains in the text.

## 2026-12-27 — OpenAPI names every operation and documents its errors (public API 2.17.0)
- Every operation in `openapi.json` now carries a stable `operationId`, derived from its method and route (`listTrips`, `deleteTripShare`) with a declared override where the route noun would mislead (`searchPlaces`, `applyPlaybookToTrip`). A duplicate id fails generation.
- The schema-less `4XX` on every operation is replaced by the statuses that operation can answer, each referencing a named `ApiError<status>` component: the `ApiError` envelope with `code` narrowed to the codes that status carries. Wrapper statuses (400, 401, 403, 429, 500, 503) are derived for all operations, 402 from a Premium scope, 404 from a named trip or path id, the in-flight 409 from `idempotent`; a handler's own 409/422 is declared in the new `errors` field beside the handler. 401 documents `WWW-Authenticate`, 429 and 503 `Retry-After`.
- Path parameters are typed: uuid `*Id` parameters publish `format: uuid`, `guestId` publishes `pattern: ^guest_` (guest ids are minted `guest_<uuid>`, not bare uuids), `seq` an integer from 1, `conflictId` a non-empty string.
- Why: the Dec 27, 2026 API review — 0/68 operations had an `operationId` or an error schema, so generated clients invented unstable names and could not type a failure.
- Consumers updated: `apps/web` (`server/public-api/openapi.ts` and `route.ts`, route declarations carrying overrides or `errors`, `openapi.json` regenerated, `API_VERSION` 2.17.0 with a new `API_FINGERPRINT`). `packages/contracts` is untouched; the envelope and codes already existed there.
- Breaking? no: documentation only, additive in the document. Nothing on the wire changes — including the 409s and the one 422 that answer `invalid-request` today, which the narrowed enums now say out loud.

## 2026-12-27 — MCP structured results and grant-filtered `tools/list` (connector 1.1.0)
- Every MCP tool advertises an `outputSchema` derived from its v1 handler's response schema (a collection's `{ items, nextCursor }` envelope around its item schema), and a successful call answers `structuredContent` beside the text block, the same value both ways. A refusal answers `structuredContent: { error: { code, message, details? } }`, v1's envelope, beside its text.
- `tools/list` is filtered by the caller's grant: only tools whose scope (or `orScope`) the grant holds and its plan allows are listed. A legacy grant that named no scope at consent holds every scope, so it lists everything its plan allows; a scopeless grant lists the public reads. Descriptions name the `orScope` twin and the Premium gate.
- The connector version (`SERVER_INFO`, the server card) moves 1.0.0 → 1.1.0 and gains the REST reference's discipline: `MCP_TOOLS_FINGERPRINT` pins the served table, and a changed table fails `conformance.test.ts` until version and fingerprint move together.
- Why: the Dec 27, 2026 review (`01-ai-and-api.md` item 5) — models parsed JSON out of text, clients could not validate, and a free read-only grant was offered all 17 writes to learn via 402/403.
- Consumers updated: `apps/web` (`server/mcp/{server,schemas,dispatch}.ts`, `app/api/mcp/route.ts`); `packages/contracts` is untouched and no v1 shape changes.
- Breaking? no for callers: text blocks are unchanged, and a tool a grant cannot call was never callable. A client that enumerated tools it could not call now sees fewer.

## 2026-12-27 — totals are per currency; a trip's prices follow its currency (public API 2.16.0)
- `costSubtotal`, `unscheduledCostSubtotal`, `tripCostTotal` and `budgetRemaining` count the trip's own currency only. They added every price as if it were in it.
- New optional `otherCosts: Money[]` (one sum per other currency, absent when there is none) on `TripDetail`, its days, `SharedTripView` and its days, `TripPreview`, `TripGlobalsDay` and `ListedTripSummary.spend`; `unscheduledOtherCosts` on `TripDetail` and `SharedTripView`.
- New exports `OtherCosts`, `CurrencyTotals`, `splitByCurrency`, `stopTotals`.
- `TripCurrencySet` gains optional `repriced: { budget, activityIds }`: what took the new currency with it, by the same numbers. Without it, as in every event before this, no price moves. Migration `0084` appends one to each trip that had already switched and left prices behind.
- Why: KI-2026-09-24-p; ADR-008's 2026-12-27 amendment.
- Consumers updated: `packages/domain` (`rollupCosts`, `evolveTrip`, the over-budget conflict), `packages/pages` (every cost widget and the repeat sentence), `apps/web` (budget chip and settings, Home cards, shared trip, invite preview, calendar cards, board and stop editor, trip globals, the assistant's read tools, mocks, `openapi.json`).
- Breaking? no: added optional fields. The totals of a trip with one currency do not change.

## 2026-12-27 — `ConnectedAppRevokedReason` gains `client`
- `ConnectedAppRevokedReason` (`packages/contracts/src/publicApi.ts`) accepts `client`: the app revoked its own refresh token over RFC 7009. It was recorded as `owner`, as if the person had pressed Disconnect; grants revoked before this keep `owner`.
- Why: KI-2026-10-27-g.
- Consumers updated: `apps/web` (`oauth/tokens`, the `oauth_grants_revoked_reason` check in migration `0083`, `ConnectedAppsSection`'s wording).
- Breaking? no: an added enum value. A tab opened before the deploy refuses a list holding one until it reloads.

## 2026-12-21 — `SetUrlCoverBody` moves into contracts; the app's cover `PUT` takes a link (M69 part 2)
- New exported `SetUrlCoverBody` (`url`, `alt`, `credit`, `position`) in `packages/contracts/src/cover.ts`, the shape both `/api/v1` cover routes each defined locally. Unchanged on the wire for them.
- `PUT /api/trips/{tripId}/cover` (an editor) and `PUT /api/saved-days/{savedDayId}/cover` (the author) accept either `{ candidate }` (as before) or a `SetUrlCoverBody`. A link the guarded fetcher refuses answers 422 `{ error: "cover-url-rejected", reason }`; each person may set 30 covers from links an hour (429, as every quota refusal).
- Why: M69 D9-D11, the picker's *Use an image link*.
- Consumers updated: `apps/web` (both v1 cover routes, both app cover routes, `coverRoutes`, `quota`, `apiClient`, `CoverPicker`, `CoverSection`, `SharedDayScreen`).
- Breaking? no: a new accepted body shape.

## 2026-12-12 — `AskStreamMetadata` gains `missingDays` (M68 part 7)
- `AskStreamMetadata` gains the optional sibling `missingDays: number[]` (`WITH_SIBLINGS`, `packages/contracts/src/assistant.ts`), beside a `proposal` or `suggested`: the 1-based days a plan turn was asked to plan that still have no timed activity once its draft and its own changes are counted. Absent when none, and on every turn that is not a plan. An older client ignores it, as it ignores any unknown key.
- A message of the form `Continue with days 12–14` classifies as `plan` by rule, without a classifier call; the card's *Continue with days…* sends it.
- Why: ADR-095 decision 6.
- Consumers updated: `apps/web` (`handleAskRequest`, `planCoverage`, `apiClient` (`missing-days` event), `useAskThread`, `Transcript`, `AssistantRail`, `ProposalCard`).
- Breaking? no: an additive optional field.

## 2026-12-12 — `/ask` request gains an optional `draft` (M68 part 5)
- `POST /api/trips/{tripId}/ask` accepts `draft: { commands, inserts? }`, the commands (and library inserts) of a card the asker has not decided. The turn reads and proposes against the trip with them applied, and its proposal holds the draft's changes first, then its own. Commands are parsed and dry-run server-side; a draft that is malformed, names another trip, no longer fits, or holds more than `MAX_DRAFT_COMMANDS` changes or `MAX_PROPOSAL_INSERTS` library days is dropped with a sentence in the proposal's `skipped`, never a 400 or 500 (only a draft that is not an object of arrays is a 400). An old client that omits it gets today's behaviour. The request schema is `AskRequest` in `server/assistant/admission.ts` (the turn's own library days count toward the same `MAX_PROPOSAL_INSERTS` cap as the draft's); the client's `ProposalDraft` is derived from `AssistantProposal`.
- `AskStreamMetadata` gains the optional sibling `draftDropped: true` (`WITH_SIBLINGS`, `packages/contracts/src/assistant.ts`), beside a `proposal` or `suggested`: the draft the asker sent was dropped, so the earlier card is not replaced and stays waiting. An older client ignores it, as it ignores any unknown key.
- The web client's `ProposalStatus` gains `replaced`: the older card once a follow-up's proposal (card or stored suggestion) lands. Client state only; nothing is stored.
- Why: ADR-095 decision 1.
- Consumers updated: `apps/web` (`useAskThread`, `apiClient` (`draft-dropped` event, `askAssistant`), `ProposalCard`, `handleAskRequest`, `admission`, `proposalDraft`).
- Breaking? no: an additive optional field.

## 2026-12-12 — New conflict kind `tight-transfer` (M68 part 3)
- `Conflict.kind` is a free `z.string()`, so no schema changes. `detectConflicts` now also emits `tight-transfer`: two consecutive timed, located stops on a day whose gap is shorter than straight-line km x 1.3 / a per-mode speed (walk 4.5, transit 25, drive 40 km/h; a timed transit stop between them names the mode, else transit). Consumers (banner, chip, editor, assistant reads) show `description` and are unchanged.
- Breaking? no. Stored conflicts re-derive on rebuild.

## 2026-12-12 — The public library reads ask for no scope (public API 2.14.0, gap 9)
- `GET /v1/cities` drops `scope: "trips:read"` and `GET /v1/discover/playbooks` drops `scope: "library:read"` with its `current:read` alternative. Both declare `signedOut: true` and no scope: a public read in `route()` now asks for no scope from any caller, token, OAuth grant or signed-out Personal Agent Session. `declare` refuses a missing scope anywhere else and a scope beside `signedOut`, so the two spellings cannot drift.
- Why: both answer with published data only (city counts over published days; published Playbooks, never a private one), so the scopes asked for more than the data needs. A grant that unticks `trips:read` and `library:read` keeps `search_library_cities` and `list_discover_playbooks`. Mitchell, 2026-12-12, ahead of free read-only connector access.
- Consumers updated: `apps/web` (`server/public-api/route.ts`, `discover.ts`, `openapi.ts` with `API_VERSION` 2.14.0 and a new `API_FINGERPRINT`, `app/api/v1/cities/route.ts`, `app/api/v1/openapi.json` regenerated, `server/mcp/toolScopes.ts` and `server.ts`, `app/api/mcp/agentsMd.ts`, `components/front/DevelopersScreen.tsx`); `packages/contracts` is untouched and the scope catalogue does not change.
- Breaking? no: additive. Every credential that could call either endpoint still can, and more can now; the MCP tool table and `tools/list` say "none (public read)" / "no scope is needed" for the two tools instead of naming a scope.

## 2026-12-13 — Free read-only connector and token access; Premium scopes (public API 2.15.0)
- `packages/contracts/src/publicApi.ts` gains `SCOPE_REQUIRES_PREMIUM`, `scopeRequiresPremium`, `FREE_READ_SCOPES` and `PREMIUM_SCOPES`. Free on every plan: `trips:read`, `notebook:read`, `library:read`, `account:read`, `current:read`. Premium: `trips:write`, `notebook:write`, `library:write`, `sharing:write`, `current:write`, and `places:read`, the read-named exception because every lookup spends the shared geocoding budget (the same reason `current:read` never carried it). The `places:read` catalogue copy now says it is Premium.
- A free account may mint a read token and consent to read scopes. Minting or consenting to a Premium scope without Premium is refused whole (402 `api-not-entitled` with `premiumScopes`), never silently narrowed. The no-scope authorize default (all eleven offered) is unchanged; the consent page ticks only the reads the plan may grant and disables Premium boxes, so a free grant is read-only, and after upgrading the person allows the app again to add writing.
- Credentials verify on any plan. `verifyToken` and `verifyAccessToken` return the owner's Premium standing instead of a `not-entitled` refusal, so a lapse keeps reading and disables Premium scopes without revoking anything; re-subscribing restores writing with the same credential.
- A granted Premium scope used without Premium answers 402 `not-entitled` from `route()`, with `error.details` carrying `required`, `premiumScope`, `premium: true` and `upgradeUrl`, and no `WWW-Authenticate` challenge, so over MCP it is a tool error rather than a dead credential. A scope never granted stays 403 `insufficient-scope`.
- Why: decision 10 of the 2026-12-12 connector decisions (free read-only connector access, writes require Premium), with `places:read` kept Premium for its shared spend.
- Consumers updated: `apps/web` (api-tokens, oauth verify and authorize, public-api actor and route, consent screen, account tokens section, developers, security and AI pages, agents.md, llms.txt, `/api/v1` index, plan copy, `openapi.ts` `API_VERSION` 2.15.0 with a new `API_FINGERPRINT`, `openapi.json` regenerated).
- Breaking? no for callers: reads that answered 402 now succeed, and the Premium-scope 402 keeps its code while gaining `details`. A client that treated any 402 as a dead credential should now read the code per call.

## 2026-12-07 — Pins: `nameMatch` on place-search candidates, `name-mismatch` Playbook warning (public API 2.13.0, M66 part 4)
- `GET /v1/geocode` and `GET /v1/trips/{tripId}/geocode`: each candidate is a `Location` plus `nameMatch` (`match`, `mismatch` or `not-comparable`): whether its own name is the place `q` asked for, by the rule a stop write's name lookup uses. `GeocodeCandidates.results` is now `GeocodeCandidate[]` (`packages/contracts/src/publicApi.ts`); `Location` is unchanged, and a candidate sent back as a stop's `location` still writes (see `LocationWrite` below).
- `LocationWrite` (a stop's `location` and `endLocation` on the activity writes) accepts an optional `nameMatch` and drops it, so a candidate can be sent back unchanged: the schema is strict, and without this a candidate was a 400.
- `nameMatch` allows for a city in `q`: the candidate's own geography is context, so "Colosseum Rome" matches "Colosseum, Rome, Lazio, Italy". Every other word of `q` must still be in the candidate's own name.
- `PlaybookWarning.code` gains `name-mismatch`: `POST /v1/playbooks` (a Playbook written inline, not one kept from a trip), `PATCH /v1/playbooks/{playbookId}` and `POST /v1/playbooks/import` add one warning per stop whose `location` name is a `mismatch` for its `title`. The write is never refused; `not-comparable` passes silently. `warnings` was already an array answered on these writes.
- A title is prose, so it is judged more loosely than a search: one identifying word in common with the pin's own name is a `match`, and a title naming no place ("Check in", "Dinner in Rome") is not judged. "Dinner at Gonpachi" on "Gonpachi Nishiazabu" does not warn; "Riomaggiore" on Manarola does.
- On PATCH, only a stop that is new, or whose `title` or `location` differs from the stored stop at that index, can warn; days resent unchanged do not. Import warns for every stop, as each is new to the caller and the file is the caller's to have checked.
- `POST /v1/library` answers the same `PlaybookWarning` schema, so its `code` enum lists `name-mismatch` too; it never emits one there (a keep copies a trip's own stops).
- The MCP `search_places` description names `nameMatch`.
- Why: M66 decision D12.
- Consumers updated: `apps/web` (`server/ai/geocodeNameMatch.ts`, `server/public-api/locations.ts`, `library.ts`, `playbooks.ts`, both geocode routes, `app/api/mcp/tools.ts`, `app/api/v1/openapi.json`).
- Breaking? no: an additive response field and an additive enum value (a client that switches exhaustively on `code` should add a case).

## 2026-12-06 — Playbooks: optional stop fields, `q` and `view=summary`, `url`, `sourceName`, `sourceKind` (public API 2.12.0, M66 part 3)
- `POST /v1/playbooks` and `PATCH /v1/playbooks/{playbookId}` (`StopInput`, `apps/web/src/server/public-api/playbooks.ts`): a stop's `timeWindow`, `location`, `notes` and `cost` default to null, `anchors` and `tags` to `[]` and `kind` to `planned`, so the published input schema lists them as optional. A stop with only a `title` is now accepted; every body that was accepted still is.
- `GET /v1/playbooks` gains `q` (a Playbook's name or a city contains it, ignoring case and accents: `sao paulo` finds "São Paulo") and `view=summary`, which answers each Playbook as `PlaybookSummary` (`savedDayId`, `playbookId`, `name`, `visibility`, `dayCount`, `cities`, `version`, `url`, `createdAt`) with no stops. Both filter before paging. `/v1/library` is unchanged.
- The v1 `Playbook` gains `url` (the app's page for it, from `dayPath`), `sourceName` (the same value as `sourceTripName`) and `sourceKind` (`trip` or `inline`, derived: `inline` when `sourceTripId` names no trip, as on every Playbook written in a request or imported from a file). The MCP Playbook tools answer the `url` on every Playbook, lists and `{ playbook, warnings }` included.
- The `GET /v1/playbooks` list item schema is now a union (`anyOf` `Playbook`, `PlaybookSummary`), so a client generated from it must narrow on `view` (or on the presence of `stops`) before reading stops, even if it never sends `view`. The default view's wire shape only gains fields.
- Why: M66 decisions D8 to D11.
- Consumers updated: `apps/web` (`server/mcp/publishUrl.ts` `withUrl`, `app/api/mcp/tools.ts`, `app/api/v1/openapi.json`); `packages/contracts` is untouched.
- Breaking? no: additive fields and optional input.

## 2026-11-29 — `POST /api/trips` takes an optional `source` (M65 part 3)
- The app's own `POST /api/trips` body (`CreateTripBody`, `apps/web/src/app/api/trips/route.ts`) gains an optional `source`: `blank`, `picker`, `playbook` or `assistant`. It names where the trip was started, for the `trip-created` analytics event, and nothing else reads it. Absent reads as `blank`; any other value (including the `/api/v1` sources `api` and `import`) is a 400. Not part of `packages/contracts` and not in `openapi.json`: `/api/trips` is the browser's route, not the public API.
- Why: M65 decision 7.
- Consumers updated: `apps/web` (`lib/apiClient.ts` `createTrip`, `components/home/newTripSubmit.ts`, `NewTripWizard.tsx`, `lib/addDayToNewTrip.ts`, `components/assistant/BeyondTripAssistant.tsx`).
- Breaking? no: optional.

## 2026-11-29 — Described-tag values and cost helpers as zod-free consts, so the homepage's panels drop zod
- `ACTIVITY_TAG_DESCRIBED` (`packages/contracts/src/activityTags.ts`): the tags a description can name as a plain const array, in contract order — every category except the modifier and Lodging. `ActivityTagDescribed` in `activity.ts` now derives from it (`z.enum(ACTIVITY_TAG_DESCRIBED)`) instead of `ActivityTagCategory.exclude(["lodging"])`; the value set and order are unchanged, and the web test pins the list to those twelve values.
- New package subpath `@tc/contracts/costs`, so a client that only needs the cost helpers (`travellerIds`, `stopHeadcount`, `stopTotal`, `stopPeople`, `balances`, `isCommittedCost`) imports `packages/contracts/src/costs.ts` without the contracts barrel, and without zod. `costs.ts` imports only types, so nothing in it changes.
- `TRIP_VIEWS` and `TripView` move from `assistant.ts` to `packages/contracts/src/tripViews.ts`, unchanged, with a new `@tc/contracts/tripViews` subpath and the same re-export from the barrel, so the lens router — reached from the homepage's panels through the palette — reads the four view names without the barrel. `assistant.ts` derives its view pattern from the moved list.
- Why: the homepage's feature panels render the river and the tag picker, and both reached zod only through the contracts barrel — the picker for the described-tag list, the people provider for `travellerIds`. Server-side and API validation still use the same zod schemas, unchanged.
- Consumers updated: `apps/web` (`components/ui/picker.tsx` reads the const array, `components/pages/people.tsx` reads the costs subpath, `components/trip/context/LensRouter.tsx` reads the `tripViews` subpath, `lib/dayChips.ts` reads `@tc/pages/dayCity`).
- Breaking? no: additive subpath, same schema values, same re-exports.

## 2026-11-29 — Tag and cover-credit values as zod-free consts, so the homepage's first load drops zod
- `ACTIVITY_TAGS` and `ACTIVITY_TAG_MODIFIERS` (`packages/contracts/src/activityTags.ts`): the closed tag vocabulary as plain const arrays, the single source of truth the zod enums now derive from (`ActivityTag = z.enum(ACTIVITY_TAGS)`, `ActivityTagModifier = ActivityTag.extract(ACTIVITY_TAG_MODIFIERS)` in `activity.ts`). No schema values change.
- `UNSPLASH_HOME` and `unsplashCreditHref` move from `cover.ts` to `coverCredit.ts`, unchanged; `cover.ts` re-exports them, so existing imports keep working.
- New package subpaths `@tc/contracts/activityTags` and `@tc/contracts/coverCredit`, so a client bundle that only needs the value list (the homepage's tag picker and cover credit) imports those without the contracts barrel, and without zod.
- Why: the homepage's first load carried zod (391,747 bytes uncompressed) only because the tag list and the credit links were reachable solely through zod-importing barrels. Server-side and API validation still use the same zod schemas, unchanged.
- Consumers updated: `apps/web` (`lib/activityTags.ts` reads the const arrays, `components/cover/CoverCredit.tsx` reads the credit subpath).
- Breaking? no: additive subpaths, same schema values, same re-exports.

## 2026-11-21 — Scope descriptions say only what the routes grant, and `current:read` reads one Playbook (public API 2.11.0)
- `GET /v1/playbooks/{playbookId}`, `GET /v1/playbooks/{playbookId}/export` and `GET /v1/library/{savedDayId}` gain `orScope: "current:read"` (`apps/web/src/server/public-api/playbooks.ts`, `server/public-api/library.ts`), so a `current:read`-only token reads a single Playbook, its file and its saved day, not only the lists. The `current:read` copy already promised "your saved-days library, Playbooks and account", and the lists, the cover and Discover already accepted it.
- `SCOPE_CATALOGUE` (`packages/contracts/src/publicApi.ts`), prose only: `trips:read`, `trips:write`, `notebook:read`, `library:read` and `account:read` name their `current:` twin where an endpoint accepts it; `current:write` no longer says it changes "a current trip" in general. It covers days, stops and undo, redo or revert, and editing or deleting the trip itself still needs `trips:write`. `places:read` says a trip's own place search (`GET /v1/trips/{tripId}/geocode`) takes `trips:write` instead.
- Why: an external review of PR 788 found the copy (rendered on `/developers#scopes`, the consent screen, the token form and `openapi.json`, so it is what a person grants against) promising more than the routes delivered. Item 1 follows the PR 761 precedent and changes the endpoints to match the copy; items 2 to 4 change the copy to match the endpoints. `openapi.test.ts` now derives five checks from the generated document so the two cannot drift apart again: a base scope names every alternative an endpoint accepts for it, every "this scope or …" has an endpoint behind it, every `library:read`/`account:read`/`notebook:read` endpoint takes `current:read`, `current:write` is accepted only on days, stops and history, and `places:read` only outside a trip.
- Consumers updated: `apps/web` (`server/public-api/openapi.ts`: `API_VERSION` 2.11.0 with a new `API_FINGERPRINT`; `openapi.json` regenerated). The consent screen, token form, `/developers`, `poppy.json` and `llms.txt` render `SCOPE_CATALOGUE` by reference, so their code does not change.
- Breaking? no: additive (one more scope accepted on three existing endpoints) and prose.

## 2026-11-21 — `x-codeSamples` on every operation (public API 2.10.0)
- Every operation in the OpenAPI document gains `x-codeSamples` (curl, JavaScript `fetch`, Python `requests`), generated by `codeSamplesFor` from the method, path and request schema. No schema or endpoint changes. The document's `servers` is now absolute (`https://caesura.today/api`, was relative `/api`) so external importers (a ChatGPT GPT Action, Gemini) resolve it; the Scalar reference page keeps its own relative server and so the current origin.
- Why: M63 decision 8; Scalar draws them in the reference in place of its own snippet.
- Consumers updated: `apps/web` (`server/public-api/codeSamples.ts`, `openapi.ts` with `API_VERSION` 2.10.0 and a new `API_FINGERPRINT`; `openapi.json` regenerated).
- Breaking? no: additive document extension.

## 2026-11-15 — `GET /v1/trips/{tripId}/shares` accepts `current:read` (public API 2.9.0)
- `GET /shares` gains `orScope: "current:read"` plus the current-trip guard (`apps/web/src/app/api/v1/trips/[tripId]/shares/route.ts`), so a `current:read`-only token can list a current trip's share links — the `current:read` consent copy already promised them. A non-current trip answers with the trip's own 404.
- Why: part-review finding 1 on PR #761 — the copy is the contract the user grants against, so the endpoint delivers it rather than the copy being stripped.
- Consumers updated: `apps/web` (`server/public-api/openapi.ts`; `API_VERSION` 2.9.0 with a new `API_FINGERPRINT`; `openapi.json` regenerated).
- Breaking? no: additive (one more scope accepted on an existing endpoint). A token holding neither new scope sees no change.

## 2026-11-15 — `current:read` and `current:write` scopes for the trip under way now or starting within three days (public API 2.8.0)
- `ApiScope` gains `current:read` and `current:write` (`packages/contracts/src/publicApi.ts`), with consent copy in `SCOPE_CATALOGUE` and hints in `SCOPE_HINTS` (`current:read`: changes `none`; `current:write`: changes `irreversible`, it can delete days and stops). A current trip is one whose `tripNow` phase is `underway` or `soon` (start within `SOON_DAYS = 3`); undated and ended trips are never current. `current:read` also carries the read-only scopes that are not trip-scoped (`library:read`, `account:read`) and the Notebook on a current trip, but never `places:read`, whose every lookup spends the shared geocoding budget. `current:write` changes days and stops and undoes, redoes or reverts, on a current trip only — no trip creation, no sharing, no Notebook or library writes.
- Why: an agent that only needs the trip a person is on (e.g. Muse) should not also read every planned and past trip. Least privilege, same DTOs as `trips:read`, filtered — not a new shape (Mitchell, 2026-11-15).
- Consumers updated: `apps/web` (`server/public-api/route.ts` accepts an `orScope` alternative on the gated endpoints, `server/public-api/activeTrips.ts` generalises the scan to underway-or-soon, `server/public-api/current.ts` is the current-trip guard the handlers call, `server/public-api/openapi.ts`; `API_VERSION` 2.8.0 with a new `API_FINGERPRINT`).
- Breaking? no: additive (two scopes, one optional declaration field). A token holding neither new scope sees no change.

## 2026-11-14 — `servers: /api` in `openapi.json`, and scope descriptions name what needs them (Poppy 1.0; public API 2.7.0)
- `openapi.json`: a `servers: [{ url: "/api" }]` entry, so a relative path read off the document resolves — without it an agent read `/v1/discover/playbooks` and got a 404, because the routes live under `/api`. Relative, so one document serves production and previews. `API_VERSION` 2.7.0 with a new `API_FINGERPRINT`.
- `SCOPE_CATALOGUE` (`packages/contracts/src/publicApi.ts`): every scope description gains a second sentence naming which tasks need the scope and whether a task completes without it (Poppy 1.0 §4.7 guidance). Prose only; no behaviour change. The same sentences appear in `openapi.json`'s description, the consent screen, and the token UI.
- Why: the Nov 14 Poppy walkthrough failed on both counts — the Discover 404, and a Personal Agent that signed in for the domain getting no MCP token (fixed by the grant change in the same PR, migration 0078; no API change).
- Consumers updated: `apps/web` (`server/public-api/openapi.ts`, `server/poppy/discovery.ts` for the `protocol_version` 1.0 bump, which is a separate version from this API version).
- Breaking? no: additive (`servers`) and prose (scope sentences).

## 2026-11-14 — `ProposedInsert.author`: whose library day the approval card offers (KI-2026-09-08-c)
- **New optional field** `author: string` (min 1) on `ProposedInsert` (`packages/contracts/src/assistant.ts`): the
  inserted saved day's owner as the public library names them (`publicNameFor`, via `publicNamesOf`).
- Why: the proposal card drew a real library day and a stop the model made up the same way. It now names a library
  day's author, and marks an `AddActivity` with no server-resolved location as the assistant's suggestion (derived
  from `commands`, no field needed). Card-only, like `name`: the apply door never reads it.
- Consumers updated: `apps/web` (`server/assistant/deps.ts` `SavedDayLibrary`/`CollectedInsert`,
  `server/ai/assistantPorts.ts`, `server/assistant/tools/insertPlaybookDay.ts`, `server/ai/writeTools.ts`
  `buildProposal`, `components/assistant/ProposalCard.tsx`). The model's `insert_playbook_day` receipt is unchanged.
- Breaking? no: optional and additive; a proposal drafted before it parses and its card names the day without an author.

## 2026-11-11 — `sort=top` on `GET /v1/discover/playbooks` and `list_discover_playbooks` (M61 part 4; public API 2.6.0)
- `openapi.json`: the `sort` query parameter gains the value `top`, the app's Discover rank order; the MCP tool's input
  schema is derived from the same route, so it gains it too. **The default is unchanged** (`most-added`). `API_VERSION`
  2.6.0 with a new `API_FINGERPRINT`. No schema in `packages/contracts` changed.
- Consumers updated: `apps/web` (`server/public-api/discover.ts`, `openapi.ts`, `openapi.json`; `server/assistant/admission.ts`, which
  accepts `top` and now defaults to it, as the route does; `server/ai/assistantPorts.ts`, which reads the library by
  `top`). The MCP `list_discover_playbooks` tool serves the new value with no code change, its schema being derived
  from the route's.
- Breaking? no: a new enum value, optional, on a parameter that already had a default.

## 2026-11-09 — `AdminAgentReport`, and `AdminAgentList.reports`: reports in the Agents tab (M60 part 5)
- **New schema** `AdminAgentReport` in `packages/contracts/src/adminAgents.ts` (`id`, `clientId`,
  `agentName`, `domain`, `task`, `description`, `createdAt`); **new required field** `reports` on `AdminAgentList`.
- Why: a Personal Agent's feedback (Poppy 9.3, ADR-089 decision 11) is listed under the agents table,
  newest first, as plain text.
- Consumers updated: `apps/web` (`app/api/admin/agents/route.ts`, `app/admin/page.tsx`,
  `components/admin/AgentsTab.tsx` and its tests). Admin-only; nothing else parses `AdminAgentList`.
- Breaking? no: it was added in part 4, which has not shipped.

## 2026-11-09 — `GET /v1/discover/playbooks` is documented as readable signed out (M60 part 4; public API 2.5.0)
- `openapi.json`: that operation's `security` is `[{}, { bearerAuth: ["library:read"] }]`, so a Personal Agent reading the
  document learns a Poppy Session alone is enough (Poppy 3.2, ADR-089 decision 5). Every other operation is unchanged.
  `API_VERSION` 2.5.0 with a new `API_FINGERPRINT`. No schema in `packages/contracts` changed.
- Text only, still 2.5.0 (unreleased): that operation's description and `info.description` no longer say a token is
  required, since a Poppy Session alone may read signed out; `info.description` also says an unallowed agent's lookups
  are limited per address and answered 429 with `Retry-After`.
- Breaking? no, additive.

## 2026-11-09 — `AdminAgent`, `AdminAgentList`, `AdminAgentBlock`: the console's Agents tab (M60 part 4)
- **New schemas** in `packages/contracts/src/adminAgents.ts`: `AdminAgent` (a Personal Agent seen:
  `clientId`, `name`, `logoUri`, `domain`, `sessions30d`, `accounts`, `lastSeenAt`, `blocked`),
  `AdminAgentList` and `AdminAgentBlock` (`{ clientId, blocked }`).
- Why: `/admin?tab=agents` lists the agents and blocks or unblocks one by `client_id` (ADR-089 decision 3).
- Consumers updated: `apps/web` (`app/api/admin/agents/route.ts`, `…/[clientId]/block/route.ts`,
  `components/admin/AgentsTab.tsx`). Admin-only endpoints, not in the public API.
- Breaking? no, additive.

## 2026-11-09 — `ConnectedApp.personalAgent`: a Personal Agent's row (M60 part 3)
- **New required field** on `ConnectedApp` (`packages/contracts/src/publicApi.ts`):
  `personalAgent: { logoUri: string | null } | null`. Set for a client whose metadata document says
  `private_key_jwt` (Poppy 4.1); `null` for every other app. Backed by migration 0075:
  `oauth_grants.token_endpoint_auth_method` (the grant's own, written when the person allows the
  client) and `oauth_clients.logo_uri`.
- Why: Account → Connected apps shows a Personal Agent with its name, logo and a *Personal agent*
  label, beside the same Disconnect (ADR-089).
- Consumers updated: `apps/web` (`oauth/grants.ts` `createGrant` and `listGrants`,
  `api/account/connected-apps/route.ts`, `ConnectedAppsSection.tsx` and its tests). The field is
  produced only by that route, so no other consumer parses it.
- Breaking? no for stored data (a column default); a client building a `ConnectedApp` by hand must add
  the field. `GET /api/account/connected-apps` is session-only and not in the public API.

## 2026-11-09 — `SCOPE_HINTS`: what each scope can change (M60 part 1)
- **New export** `SCOPE_HINTS` (`packages/contracts/src/publicApi.ts`), exhaustive over `ApiScope` like
  `SCOPE_CATALOGUE`: `{ changes: "none" | "reversible" | "irreversible", personal_data: boolean }` per
  scope, plus the `ScopeHint` and `ScopeChanges` types. Published as `scope_hints` in
  `/.well-known/poppy.json` (ADR-089 decision 9).
- Consumers updated: `apps/web` (`server/poppy/discovery.ts`). No schema or wire type changed.
- Breaking? no — additive.

## 2026-11-04 — Polls: `poll_votes`, `poll_closes` and the `poll` widget (M58 part 5)
- **New tables** (migration 0074; access-style CRUD beside the event log, never events): `poll_votes`
  (one row per person per poll, unique on `trip_id, poll_id, user_id`) and `poll_closes` (primary key
  `trip_id, poll_id`). Both are keyed by trip, so a poll id that appears on a second trip is a
  separate poll there.
- **New endpoints** (app routes, any seat reads and votes, editor and above closes):
  `GET`/`PUT /api/trips/{tripId}/polls/{pollId}` and `POST .../polls/{pollId}/close`. Answers
  `PollResults` (`closed`, `counts`, `votes`, `mine`, `canClose`), named for members; 409
  `poll-closed` once closed. Not in the public API.
- **New widget** `poll` (`packages/pages`): params `pollId` (uuid, minted on insert and required for a
  usable poll: a node without one reads as empty, it is not invented on read), `question`,
  `options` (a list of `{ id, label }`; a vote stores the id, so renaming keeps votes; the
  comma-separated text is still read, each label its own id), `multi`, `closesAt`. New widget input
  type `list` and an optional `MacroDef.seed` hook, run by `insertWidget`. A stranger's public
  notebook gets counts only (`WidgetContext.pollTallies`).
- Why: Mitchell, 2026-11-04 (M58 decision 8, ADR-088 §8).
- Consumers updated: `apps/web` (`server/polls/votes.ts`, the poll routes, `publicNotebook.ts`,
  `apiClient.ts`, the poll block and the `list` control), `packages/pages`, the assistant's widget
  input schema (`tools/widgets.ts`).
- Breaking? no. Additive; 0074 has not shipped.

## 2026-11-04 — `PageShare`, a public notebook's link (M58 part 2; public API 2.4.0)
- **New** (`packages/contracts/src/share.ts`): `PageShare` (`shareId`, `tripId`, `pageId`, `token`,
  `createdBy`, `createdAt`, `revokedAt`), beside `TripShare` but with no pin: the link reads the
  page live (ADR-088 §2). A new `page_shares` table (migration 0073) backs it. It is an access row,
  not an event.
- **New endpoints**: `GET`/`POST /v1/trips/{tripId}/pages/{pageId}/shares` and
  `DELETE .../shares/{shareId}`, editor and above. `POST` answers 422 for the seeded Bookings,
  Money and During-the-trip (`today`) pages. The app's `GET /api/trips/{tripId}/shares` also returns
  `pageShares`, the trip's public notebooks.
- Why: Mitchell, 2026-11-04 (M58 decisions 2-4, ADR-088 §1).
- Consumers updated: `apps/web` (`server/access/pageShares.ts`, the app and v1 routes,
  `exposure.ts`, `openapi.json`); `API_VERSION` 2.4.0 with a new `API_FINGERPRINT`. The UI that
  reads the shape arrives in part 4.
- Breaking? no. Additive.

## 2026-11-04 — A widget instance's `hideWhenPublic` (M58 part 1; public API 2.3.0)
- **New** (`packages/contracts/src/pageDoc.ts`): `MacroNode.attrs.hideWhenPublic`, an optional
  boolean beside `params`. Absent means `false` and stays absent, so every stored page parses and
  saves back unchanged. It is on the attrs rather than in `params` because each widget's params
  schema strips keys it does not know.
- Why: Mitchell, 2026-11-04 (M58 decision 5, ADR-088 §4): every widget shows on a public
  notebook unless its instance is hidden.
- Consumers updated: `packages/pages` (`renderMacro` takes the flag and answers `not-shared` for a
  public reader before `resolve` runs); `apps/web` (`MacroView` draws *Not shared*; the editor's
  node attribute and its control arrive in M58 part 4); `openapi.json`, since `PageNode` carries
  the widget node.
- Public API: every widget node in `openapi.json` gains the optional `hideWhenPublic` property;
  `API_VERSION` 2.3.0, with a new `API_FINGERPRINT`.
- Breaking? no. Optional on a strict node; an older client that parses a page carrying it would
  reject the key, so the flag is only ever written by part 4's control.

## 2026-11-04 — `Location.verified`: a coordinate no geocoder confirmed (public API 2.2.0)
- **New** (`packages/contracts/src/activity.ts`): `Location.verified`, optional, and only ever
  `false`. It marks coordinates no vendor corroborated. Today that means an assistant's guess that
  enrichment kept because its lookup found nothing, was refused, failed, or never ran. Absent means
  unknown, as an absent `precision` does, so every stored location still parses. There is no `true`.
  A refinement refuses it without `lat`/`lng` (`verified requires coordinates`).
- Why: Mitchell, 2026-11-03, settling the gap `precision`'s comment left open. A model guess reached
  the map looking exactly like a located venue. It is a field of its own rather than a fourth
  `precision` value for two reasons. `precision` says what a coordinate describes, not how far it is
  trusted. And `TripDetail` is parsed strictly on the client, so a new enum value would make a cached
  bundle fail to load the whole trip, while an unknown key is dropped.
- Consumers updated:
  - `packages/domain`: `sameLocation` compares it, so confirming a guess at the same point is not a
    no-op.
  - `apps/web`, writer: `geocodeEnrichment.ts` writes it, the product's only writer, and clears
    it when a vendor answer or a city pin replaces the coordinates. A v1 caller may send it about
    its own coordinates. The model may not: the planning tools hide it, and `groundCitedPlaces`
    strips it as it strips `precision`.
  - `apps/web`, map: `mapRailData.ts` carries it as `unconfirmed`. `MapLens.tsx` draws a hollow
    teardrop for it and rebuilds markers when it changes. `MapLegend.tsx` has a "Not confirmed" key.
  - `packages/fixtures`: one demo stop carries it (`UNCONFIRMED_STOP_IDS`, `expectations.unconfirmed: 1`).
- Public API: every `Location` in `openapi.json` gains the optional `verified` property; same
  `API_VERSION` 2.2.0 as the entry below, with a new `API_FINGERPRINT`. A v1 write may
  send `verified: false`; nothing accepts `true`.
- Breaking? no. Optional on every shape that stores or reads it; an old client drops the key.

## 2026-11-04 — `LocationWrite`, and `GeocodeOutcome` gains `city` and `rejected` (KI-2026-11-03; public API 2.2.0)
- **New** (`packages/contracts/src/activity.ts`): `LocationWrite`, `Location` with unknown keys refused,
  its own and its `address`'s, every refinement kept (`safeExtend`). The v1 stop writes
  (`POST /v1/trips/{tripId}/activities`, `PATCH …/activities/{activityId}`) take it for `location` and
  `endLocation`. `Location` itself, the stored and command shape, is unchanged and still strips.
- **Added** (`packages/contracts/src/publicApi.ts`): two `GeocodeOutcome` values. `city`: the name
  lookup's answer was refused and the stop is pinned at its `city`'s centre, `precision: "city"`.
  `rejected`: the answer was refused and the stop is saved without coordinates.
- Why: a v1 name lookup stored the vendor's top hit unchecked, and Ria's Wines was pinned in Atlanta
  (KI-2026-11-03). It is now judged by the assistant's acceptance rule, moved into one shared module
  (`apps/web/src/server/ai/placeAcceptance.ts`), which `savedDayPins.ts` also uses. And a location key the schema did not know
  (`latitude`) was dropped without a word, so the server geocoded the name over coordinates the
  client believed it had sent.
- Consumers updated: `apps/web` (the two v1 stop routes, `public-api/locations.ts`, `openapi.json`,
  `docs/guidelines/using-the-api.md`). The assistant's enrichment (`geocodeEnrichment.ts`) calls the
  same rule, now with KI-39's name check (KI-2026-09-20-a), and keeps the approved name.
- Public API: `API_VERSION` 2.1.0 → **2.2.0** (2.1.0 went to M44's bookings while this was open),
  new `API_FINGERPRINT`. `openapi.json` changes only in
  the `Geocode-Outcome` description: the generator does not emit `additionalProperties`, so the
  strictness is in the guide, not the document.
- Breaking? In principle, two ways, and minor by the 1.27.0 precedent (nothing that worked stops
  working). A location with an unknown key is now a 400; the key never did anything, and dropping it
  is the defect. A name lookup that used to store the vendor's top hit may now store the city or no
  coordinates, with `Geocode-Outcome` saying which; that hit was the bug. A client switching
  exhaustively on `Geocode-Outcome` meets two new values.

## 2026-11-02 — A booking's code is for editors (M44 part 3; public API 2.1.0)
- **Changed** (`activity.ts`): `ActivitySnapshot.booking.provider` may be `null`, which only a read
  below editor carries: a code-only booking is served as `{ provider: null }`, so a viewer still
  sees the stop is booked. The log never holds one; clone and export drop it.
- **Changed** (`saved.ts`): `SavedStop.booking` narrows from the whole booking to `{ provider }`
  (`provider` may be `null`) or `null`. A saved day is read by whoever it is published to, so it keeps who a stop was booked
  with and never the code or the link; a stored row that holds them is cleaned on read (the
  object strips the other keys). `stopsForDay` and the bundle importer keep the provider only.
- **The rule** (`server/access/bookingRedaction.ts`, ADR-086 decision 2): editors and owners read
  the whole `booking`; viewers and suggesters read `{ provider }`; share links (`/s/**`), saved
  and published days carry at most `{ provider }`. The member trip read and every public API read
  follow the caller's role (redacted in `tripAccessFor`, and again on the replays and the events
  poll, which read the log by another road); trip export and clone strip the
  code and link unless the caller is editor or owner on the source. The assistant's read tools
  report `booked` (boolean) and `provider` (fenced as untrusted) only, whatever the role.
- Public API `2.0.0` to `2.1.0`, minor: `booking` on a stop in a read is now role-shaped and the
  saved-stop schema in the library endpoints narrows. No field is removed from a response an
  editor receives.
- Why: M44 decision 2 and ADR-086; a confirmation number is a credential.
- Consumers updated: `apps/web` (access, share view, saved days, clone, assistant read tools,
  OpenAPI document), `@tc/fixtures` (importer).
- Breaking? no for owners and editors; a viewer reading `confirmation` or `url` from a trip now
  gets neither.

## 2026-11-02 — A stop's `booking` (M44 part 2; public API 2.1.0)
- **Added** (`activity.ts`): `Booking` (`confirmation`, `provider`, each trimmed 1-100 characters;
  `url`, an http or https link up to 2000), every part optional. An optional `booking` on
  `AddActivity`, nullable-optional on `UpdateActivity` (omitted = unchanged, null = cleared, the
  whole object replaced), defaulted `null` on `ActivitySnapshot` (so on `ActivityAddedV1` and
  `ActivityUpdatedV1`), `ActivityView` (`detail.ts`) and `SavedStop` (`saved.ts`). Unlike
  `flightNumber` it is on any kind, so it is not in `KIND_DETAIL_FIELDS`. The decider stores a
  booking with none of its parts as `null`, never `{}`. `@tc/fixtures`' `BundleStop` gains it.
- Why: M44 decision 1 and ADR-086. No redaction yet (part 3) and no UI (part 4): this part is
  the shape and the replay.
- Consumers updated: `@tc/domain` (decide, evolve, `FIELD_EQUAL`, diff, hydrate, detail),
  `@tc/factories`, `@tc/fixtures` (bundle schema, export, import, playbooks), `apps/web` (clone,
  MSW handlers, preview context, saved stops carry `booking: null` until part 3 decides, the
  assistant's `AddActivity`/`UpdateActivity` tools hide the field from the model: its schema
  alone took the edit step past the pre-split budget). `openapi.json` and the landing JSON
  regenerated; public API `2.0.0` to `2.1.0`, minor (an optional request field and a defaulted
  response field), with the fingerprint of this part's document. Part 3 re-records both.
- Breaking? no: optional on request bodies, defaulted on responses. Every event and
  `trip_details.doc` written before it reads as `null`
  (`packages/domain/test/m44-booking.test.ts` replays a pre-M44 log against its stored projection).

## 2026-11-01 — `AskStreamMetadata` carries the server's turn id (M57 part 2)
- **New** (`packages/contracts/src/assistant.ts`): an optional `turnId` (a GUID) beside `paletteCommands`
  on every branch of `AskStreamMetadata`. It is a sibling, not an outcome, so the one-outcome rule
  and `OUTCOME_KEYS` are untouched; the silent branch accepts it too. The shared object was renamed
  from `WITH_COMMANDS` to `WITH_SIBLINGS` (file-local).
- Why: ADR-085 decision 5. A turn's later outcomes (a proposal applied, a suggestion accepted) are
  joined to its ledger rows by the id the server minted, which the client never had.
- Consumers updated: `apps/web` — `handleAskRequest.ts` puts it on the final chunk of both doors
  (and keeps it through `suggestOnFinish`), `lib/apiClient.ts` reads it as a `turn` event, and
  `useAskThread.ts` keeps it on the assistant turn.
- Breaking? no for a current client; **one narrow loss for a stale one.** The field is optional, a client
  that ignores it is unchanged, and a pre-M57 server sends none. But a PWA bundle cached from before this
  deploy still parses with the old strict `silent` branch, which rejects the unknown `turnId`. A turn
  whose final chunk carried only `paletteCommands` (the navigate tools) now also carries `turnId`, so that
  stale client drops the chunk and the palette command (for example "take me to the map") until it
  reloads. Non-silent branches strip the key and are unaffected; a turn with an outcome is unaffected. No
  schema change: the loss ends at the next reload, and a separate metadata path was not worth a second
  way to carry the id.

## 2026-10-31 — `OpenClass`, `ChoicesRef` and `OpenClassRef`: *What needs you*'s class filter (M43 part 4)
- **New** (`packages/contracts/src/pages.ts`): `OpenClass`, the three row classes `open` draws
  (`conflict`, `empty-day`, `parked`); `ChoicesRef(values)`, the one stored shape of a `choices`
  input over any closed list (ADR-037 decision 9): the values picked, each once in `values` order,
  never empty, absent for all; and `OpenClassRef = ChoicesRef(OpenClass)`, the stored value of
  `open`'s `class` param.
- Why: M43 decision 5. The filter offers the row classes, not `Conflict.kind`, which is an open
  string; a closed list of its values would make any kind added later unreachable. A widget param
  is persisted in every document carrying it, so its shape is the contract's (ADR-037 decision 9).
- Consumers updated: `packages/pages` — `open` takes `class` and the `dates` filter, declares a
  day `selection` (so it is now a primitive and follows a page's date scope), and a new
  `WidgetInput` type `choices`, whose options `get_widget` lists as the param's values
  (`search_widgets` points at `get_widget` for them); `apps/web` — `ChoicesFilter.tsx` and `widgetBind.tsx` (the control
  in the settings column, the phone sheets and the insert step, and the "Showing" line) and
  `server/assistant/tools/widgets.ts` (`get_widget`'s output schema lists a `choices` input), in
  this same PR.
- Public API: no change. Page content is not in `openapi.json`.
- Breaking? no. Additive: a stored `open` has `{}` params, which reads as every class and day.

## 2026-10-31 — `Page.kind` replaces `PageContext.kind` (M43 part 1; public API 2.0.0)
- **Retired** (`packages/contracts/src/pages.ts`): `PageContext.kind`. A create or a PATCH naming
  it has it stripped, as any unknown context key is.
- **New:** `PageKind` (`"overview"`), `OVERVIEW_KIND`, `Page.kind` (and so `PageSummary.kind`,
  `PageListEntry.kind`), present on the trip's Overview only, and `pageKindOf(seedKey)`: the
  Overview's seed key is the Overview. No input carries a kind, and only the seeder writes a seed
  key, so only seeding makes an Overview. `pages.kind` is a column with a partial unique index,
  one Overview per trip (migration `0070`, which backfills it from the `overview` seed key 0032
  chose off `context->>'kind'`, and strips `kind` from every stored context).
- **Events** (`pageEvents.ts`): `PageCreatedV1.payload.context` still reads the old marker on an
  event written before this (`LoggedPageContext`), for `seedKeyOf` alone; `pageContextOf` drops it.
  No event is rewritten and no new event field is added.
- Why: M43 decision 2 (Mitchell, 2026-10-31). Both page-create routes accepted
  `context.kind = 'overview'` from an editor and made a second, undeletable Overview.
- Consumers updated: `@tc/domain` (`undeletableReason` reads `kind`, the fold takes
  `pageContextOf`), `@tc/pages` (`isOverviewPage`/`isUndeletablePage` read `kind`; the Overview
  template's context is `{ tripId }`; `OVERVIEW_KIND` moved here from `@tc/pages`), `apps/web`
  (schema, projection, lazy seeder, `deleteSkippedRow`, the lens, link picker, Overview pick, MSW,
  `openapi.json`), in this same PR.
- Public API: `API_VERSION` 1.31.0 → **2.0.0**, new `API_FINGERPRINT`, `openapi.json`
  regenerated. Page responses carry `kind` on the Overview and no longer carry `context.kind`; a
  field removed from a response is a major bump by `openapi.ts`'s rule.
- Breaking? yes for a reader of `context.kind`, which now never appears. Migration `0070` must run
  before this build serves. **Rolling production back past this deploy is unsafe once 0070 has
  run:** the previous build decides undeletability from `context.kind`, which 0070 strips, so it
  would offer Delete on the Overview, and an unedited lazily seeded Overview would be deleted.
  Roll forward instead.

## 2026-10-30 — `AssistantAsk.options` at most `MAX_OPTION_CARDS` (4) (M56 part 15)
- **Changed** (`packages/contracts/src/assistant.ts`): `AssistantAsk.options` is 2 to
  `MAX_OPTION_CARDS`, down from 2 to 6, the same constant `AssistantOptions.cards` uses (PR 652).
  `AskAnswer.optionIds` stays at most 6, so an answer to an older six-option question still reads.
- Why: Mitchell, 2026-10-30: "same cap everywhere, keep behaviour consistent".
- Consumers updated: `apps/web` — `server/assistant/tools/ui.ts` (`ask_user` input caps `options`
  at the constant, its description says so, a call over it is cut to its first four by
  `repairToolInput`'s array clamp as `show_options` is, and its note names the options shown) and
  `server/ai/contextBudget.baseline.json` (`ask_user` +21 chars, every shape that grants it), in
  this same PR. The picker (`TurnWidget.tsx`) draws whatever options arrive and needs no change.
- Public API: no change. The ask stream is session-only and not in `openapi.json`.
- Breaking? no. Only the server produces it, live on the final chunk, and a turn's widget is never
  stored (`askThreadStore.ts` drops it).

## 2026-10-30 — `AssistantOptions.cards` at most `MAX_OPTION_CARDS` (4) (M56 part 9)
- **New** (`packages/contracts/src/assistant.ts`): `MAX_OPTION_CARDS`, 4.
- **Changed:** `AssistantOptions.cards` is 1 to `MAX_OPTION_CARDS`, down from 1 to 6. A single
  card is now drawn as a yes or no about it, so its `prompt` is that question (doc comment only;
  the shape is unchanged).
- Why: Mitchell, 2026-10-30, on production: five Choose rows "looks bad when theres too many",
  and one place as a one-row list should be a yes/no.
- Consumers updated: `apps/web` — `server/assistant/tools/ui.ts` (`show_options` input caps
  `places` and `days` at the same constant, and its description tells the model the limit; a call
  over it is cut to its first four by `repairToolInput`'s existing array clamp) and
  `components/assistant/TurnWidget.tsx` (`ConfirmCard`), in this same PR.
- Public API: no change. The ask stream is session-only and not in `openapi.json`.
- Breaking? no. Only the server produces it, live on the final chunk; a turn's widget is never
  stored (`askThreadStore.ts` drops it), so no saved value holds five or six cards.

## 2026-10-30 — `AssistantHandOff.prefill` and `.asks`, `NewTripPrefill`, `CarriedAsk` (M56 part 6)
- **New** (`packages/contracts/src/assistant.ts`): `NewTripPrefill` (`place` as search text, never
  a pick; `days` 1 to `NEW_TRIP_DAYS_MAX`, 60; `tags` of `ActivityTagDescribed`), `CarriedAsk`
  (`said`, and `kind` from `CARRIED_ASK_KINDS`: `itinerary`, `library`, `pages`), and `CarriedAsks`,
  at most `MAX_CARRIED_ASKS` (6).
- **Changed:** `AssistantHandOff` takes optional `prefill` and `asks`, kept by its transform only
  when `to` is `new_trip`, as `command` is kept only for `plan_page`.
- Why: ADR-084 §5, M56 D5. A request Home cannot do ("plan me two weeks of food…, and add a mezcal
  tasting") hands New trip what it said: length and tags prefill as answers, the place fills
  Where's search box, and the part only the trip can do waits on it as a chip run only when
  pressed. The record that carries it through the browser (`lib/pendingCarriedAsks.ts`) is written
  from model output, so its shapes are the contract's, not the client's.
- Consumers updated: `apps/web` — `server/assistant/tools/ui.ts` (`hand_off` input and outcome),
  `server/assistant/capabilities.ts` (the `new_trip` route's words), `server/ai/simulatedModel.ts`
  (a scripted prefilled hand-off), `components/assistant/TurnWidget.tsx` (banks it on press),
  `lib/pendingCarriedAsks.ts`, `components/home/newTripScript.ts` (`LENGTH_MAX` is
  `NEW_TRIP_DAYS_MAX`), `NewTripWizard.tsx`, `FirstTripStart.tsx`, `HomeScreen.tsx`,
  `AssistantRail.tsx` and `board/TripBoardScreen.tsx` — in this same PR.
- Public API: no change. The ask stream is session-only and not in `openapi.json`.
- Breaking? no (optional fields; a reader on the previous build drops them).

## 2026-10-30 — `SetTripStyle`, `TripStyleSet`, `TripDetail.pace` and `.tags` (M56 part 4; public API 1.31.0)
- **New** (`packages/contracts/src/trip.ts`): `TripPace` (`"slow" | "balanced" | "packed"`);
  the command `SetTripStyle { tripId, pace: TripPace | null, tags: ActivityTagDescribed[] }`,
  whole-value replace, null and `[]` clear, tags refused when one repeats; and its event
  `TripStyleSet` v1 with the same payload. In `TripCommand` and `TripEvent`, **not** in
  `BatchableCommand` (ADR-084 §6): that union generates an assistant planning tool.
- **Changed** (`packages/contracts/src/detail.ts`): `TripDetail` gains `pace`
  (`.default(null)`) and `tags` (`.default([])`), so every stored `trip_details.doc` written
  before them still parses. No migration: the doc is JSONB.
- Why: M56 D4, the picker's pace and tags answers reach the trip, and the trip's assistant reads
  them (`read_trip`, and a `Trip pace and tags` data block in the trip instruction).
- Consumers updated: `packages/domain` (decide, evolve, diff, equality, hydrate, detail, history),
  `packages/factories`, `apps/web` (`accessPolicy` editor-minimum; `mocks/handlers`;
  `newTripSubmit` dispatches it; `assistant/tools/read.ts`; `ai/handleAskRequest.ts`;
  `cloneTrip` keeps the style on a copy, since `executeTripCreation`'s follow-up takes
  `SetTripStyle` alongside `BatchableCommand`s) — in this same PR.
- Public API: `API_VERSION` 1.31.0 with its new `API_FINGERPRINT`. Every v1 response that
  carries a `TripDetail` (16 operations: `GET`/`PATCH`/`DELETE /v1/trips/{tripId}`,
  `POST /v1/trips`, `POST /v1/trips/import`, restore, the day and activity writes, conflict
  dismiss, and `GET /history/{seq}` with `POST /history/{undo,redo,revert}`) gains the two
  fields. No v1 endpoint takes them as input, but undo, redo and revert can change them: they
  write the diff to the earlier state, which now includes `TripStyleSet`.
- Breaking? no (additive, defaulted).

## 2026-10-30 — `ask`, `options` and `handOff` outcomes, and `AskAnswer` (M56 part 5)
- **Changed** (`packages/contracts/src/assistant.ts`): `AskStreamMetadata` gains three outcomes,
  each held to the one-outcome rule: `ask` (`AssistantAsk`: a question, 2–6 `AskOption`s, `multi`,
  `allowNone`, and an optional `AskOther` of kind `place`, `number`, `date` or `tags`), `options`
  (`AssistantOptions`: a prompt and 1–6 `AssistantOptionCard`s, a `place` or a `day`, every field
  but the id filled by the server), and `handOff` (`AssistantHandOff`: `task`, `to` from
  `HandOffTo` — `new_trip`, `plan_page`, `upgrade`, `nowhere` — and a `plan_page`'s `command`,
  dropped unless `isAssistantCommandId` allows it).
- **New:** `AskAnswer` (`answeredAsk`, an optional `question`, `optionIds`, `other` or null) and
  `ASK_ANSWER_PART` (`"ask-answer"`): what the person picked, sent as a `data-ask-answer` part on
  their message. `question` is the words answered (the question, or the cards' prompt), since the
  asking turn often sends no text back as history; optional, so an answer stored without it reads.
- `AskOther`'s `number` refuses `min` above `max`, a range no answer fits.
- Why: ADR-084 §2. A turn that cannot do a task ends in a sentence and a button rather than prose
  alone, and a closed question's answer comes back as data, not text the model re-reads.
- Consumers updated: `apps/web` — `server/ai/handleAskRequest.ts` builds the outcomes and
  validates the data part on both ask doors and puts `question` into the model's text;
  `lib/apiClient.ts` reads them into events;
  `components/assistant/useAskThread.ts`, `Transcript.tsx` and `TurnWidget.tsx` draw them and
  send the answer; `server/ai/eval/grade.ts` grades them — in this same PR.
- Public API: no change. The ask stream is session-only and not in `openapi.json`.
- Breaking? no (new branches; a reader on the previous build drops a chunk it cannot parse).

## 2026-10-27 — `ConnectedApp` (M55 part 5)
- **New** (`packages/contracts/src/publicApi.ts`): `ConnectedApp`, one OAuth grant as Account →
  Connected apps lists it: `grantId`, `clientName`, `redirectHost`, `recognised`, `scopes`,
  `createdAt`, `lastUsedAt`, `expiresAt`, `revokedAt`, `revokedReason`; and
  `ConnectedAppRevokedReason` (`"owner" | "code-reuse" | "refresh-reuse"`), the values
  `oauth_grants.revoked_reason` already allows. No secret, no client id, and the redirect only as
  its host.
- Why: M55 D10, the list a person disconnects an app from.
- Consumers updated: `apps/web` (`app/api/account/connected-apps/route.ts` builds it;
  `components/account/ConnectedAppsSection.tsx` renders it) — in this same PR.
- Public API: no version change. Served only by the session-only `/api/account/connected-apps`
  (exposure `never`), not by `/api/v1` or `openapi.json`.
- Breaking? no (new schemas).

## 2026-10-27 — `ApiToken.revokedReason`, and the OAuth secret prefixes (M55 part 1)
- **Changed** (`packages/contracts/src/publicApi.ts`): `ApiToken` gains `revokedReason`,
  `ApiTokenRevokedReason` (`"owner" | "storage-changed"`) or `null`. `owner` is a revoke from the
  token list; `storage-changed` is migration 0069, which moved `api_tokens` from scrypt to a keyed
  HMAC and revoked every token minted before it (ADR-083 §2–§3). Null on a live token and on one
  revoked before reasons were recorded.
- **New:** `OAUTH_ACCESS_PREFIX` (`tco_`), `OAUTH_REFRESH_PREFIX` (`tcr_`), `OAUTH_CODE_PREFIX`
  (`tcc_`), for the OAuth server M55's later parts build. Nothing reads them yet.
- Why: the token list and the v1 401 can say a token was revoked by the storage change, and what
  to do (*"Revoked when token storage changed — mint a new one"*).
- Consumers updated: `apps/web` (`server/api-tokens` fills the field and records `owner` on
  revoke; `public-api/route.ts`'s `token-revoked` message; `TokensSection.tsx`'s line) — in this
  same PR.
- Public API: no version change. `ApiToken` is served only by the session-only
  `/api/account/tokens` (exposure `never`), not by `/api/v1` or `openapi.json`.
- Breaking? no for the wire (an added field). Every existing `tc_` token stops working when 0069
  runs, by decision (ADR-083 §3).

## 2026-10-26 — `/v1/playbooks/{playbookId}/cover` (public API 1.30.0)
- **New endpoints** (`apps/web/src/app/api/v1/playbooks/[playbookId]/cover/route.ts`):
  `GET`, `PUT`, `PATCH`, `DELETE` for a playbook's cover, behind `library:read`
  (GET) and `library:write` (writes), gated on playbook ownership — a Playbook
  has no members list, so there is no viewer/editor role to gate on. `PUT`
  takes the URL cover's fields (`url`, `alt?`, `credit?`, `position?`);
  `PATCH` moves `position` 0–100; `DELETE` clears. No contract schema changed:
  the endpoints reuse `TripCover`, `TripCoverResponse` and
  `SetCoverPositionBody` as they stand.
- Why: Mitchell, 2026-10-26 — an agent with a token can set its own
  playbook's cover from any URL, without Unsplash. This reverses M49 decision
  8's "playbook-day covers stay off the API" for URL covers only; the
  Unsplash search stays off the API.
- Consumers updated: `apps/web` (route, `savedDayCovers` URL/position
  writers, `exposure.ts`, regenerated `openapi.json`) — in this same PR
- Breaking? no — additive only

## 2026-10-25 — `/v1/trips/{tripId}/cover`, and the `cover-url-rejected` error code (M49 part 3; public API 1.29.0)
- **New** (`packages/contracts/src/publicApi.ts`): `ApiErrorCode` gains `cover-url-rejected`, a
  422 for a cover URL that failed the set-time check. `details.reason` is the guard's refusal
  reason (`not-https`, `private-address`, `not-an-image`, `too-large`, …) and nothing else: the
  address a host resolved to is never in the answer.
- **New endpoint**: `GET` (`trips:read`, viewer), `PUT { url, alt?, credit?, position? }`,
  `PATCH { position }` and `DELETE` (`trips:write`, editor) on `/v1/trips/{tripId}/cover`, each
  answering `TripCoverResponse`. `PUT` fetches the URL once through the guarded fetcher and saves
  nothing on a refusal. `PATCH` on a trip with no cover is a 404. Its body is the `"url"`
  variant of `TripCover`, without `proxySrc`, so no new schema.
- `route()` takes `PUT` (`HttpMethod`), the first `v1` endpoint to need it.
- `exposure.ts`: `trips/[tripId]/cover` is `public`; `trips/[tripId]/cover/search` is `never`
  (it would spend Caesura's Unsplash quota on another program's behalf).
- Why: M49 decision 8 and ADR-081 item 7, so a program can set a trip's cover from an image it
  found elsewhere.
- Consumers updated: `apps/web` (the route, `openapi.json`, `openapi.test.ts`'s method walk).
- Public API: `API_VERSION` 1.29.0 with its new `API_FINGERPRINT`.
- Breaking? no. Additive: one endpoint and one error code.

## 2026-10-25 — `TripCover` becomes a union on `source`, and every cover carries a `position` (M49 part 1; public API 1.28.0)
- **Changed** (`packages/contracts/src/cover.ts`): `TripCover` is a discriminated union on
  `source`. `"unsplash"` is today's picked photo, its fields unchanged; `"url"` is an image
  referenced by its address (`url`, `alt`, `credit: { name, url } | null`, and `proxySrc`, the
  signed same-origin path part 2 mints). Both carry `position`, the vertical framing 0–100,
  default 50. **New:** `CoverPosition`, `CoverCredit`, `SetCoverPositionBody`.
- Stored covers: migration 0068 adds `source`, `url`, `credit_name`, `credit_url` and
  `position` to `trip_covers` and `saved_day_covers`, and trades the Unsplash columns' `NOT NULL`
  for a check per source, so every existing cover reads as
  `source: "unsplash"`, `position: 50`. Picking a new Unsplash photo resets `position` to 50.
- `source` and `position` are now always present on a cover a route answers, and `source` is
  required on one parsed as a `TripCover`.
- Why: covers from anywhere (M49, ADR-081), set through the public API in a later part and
  framed on the band in another; the union lands first so those parts share one shape.
- Consumers updated: `apps/web` (`coverRows`, `tripCovers.setTripCoverPosition`, `CoverImage`,
  `CoverCredit`, `CoverPicker`, the MSW cover handler, `scripts/landing-day.json` and
  `landingFeatures.generated.json`, `openapi.json`), `@tc/factories` (`tripCoverFactory` builds
  the Unsplash variant).
- Public API: `DiscoverDay.cover` and `TripSummary.cover` gain `source` and `position`, and the
  `url` variant; `API_VERSION` 1.28.0 with its new `API_FINGERPRINT`.
- Breaking? no for a reader of today's covers, which all answer as `"unsplash"` with their
  fields unchanged. A caller that parses covers strictly must accept the two new fields and the
  `url` variant.

## 2026-10-25 — A command's money is capped at 100,000,000,000 minor units (public API 1.27.0)
- **Added** (`packages/contracts` `MAX_AMOUNT_MINOR`, `MoneyInput`): `MoneyInput` is `Money` with
  `amountMinor` at most `MAX_AMOUNT_MINOR`. `AddActivity.cost`, `UpdateActivity.cost` and
  `SetTripBudget.budget` take it, and so does `PATCH /v1/trips/{tripId}`'s `budget`
  (`maximum: 100000000000` in `openapi.json`).
- Why: zod 4's `.int()` refuses anything past `Number.MAX_SAFE_INTEGER`, where zod 3 did not
  (entry below), and a trip's derived totals are parsed with it. Two stops of 5e15 each made a
  `TripDetail` that no longer parsed, so every member of that trip got `malformed-trip`.
  Found reviewing PR 579.
- Consumers updated: `apps/web` (`MoneyInput` holds a typed amount at the cap instead of
  sending one the server refuses; the v1 trip route).
- Breaking? In principle — a command above the cap is now a 400 where it was accepted — but
  such a command made the trip unreadable, so nothing that worked stops working. `Money` itself,
  the shape of stored events, is unchanged: a stored amount above the cap still replays.

## 2026-10-25 — zod 3 → zod 4 (public API 1.26.1)
- **Changed** (every `packages/contracts` schema, by the library under it): zod is `^4.6.6` in
  `apps/web` and every package (Dependabot's PR 561 and PR 563, done by hand). What each schema
  accepts is unchanged, and where zod 4 would have changed it the zod 3 rule is kept:
  - every id that was `z.string().uuid()` is `z.string().guid()`. zod 4's `.uuid()` accepts only
    RFC 9562 UUIDs (a version digit 1-8 and a variant nibble 8-b); zod 3's accepted any
    8-4-4-4-12 hex string, and fixtures and stored rows carry ids like
    `11111111-1111-1111-1111-111111111111`. `.guid()` is zod 4's name for the zod 3 rule.
  - `PutReviewInput.seenPublishedAt`, `ReviewDayChanged.changedAt`, `AdminGrantInput.expiresAt`
    and the weather `Instant` use `isoDateTime()` (new, `isoDateTime.ts`), zod 3's datetime grammar: zod 4's
    `.datetime()` refuses `2026-10-25T10:00Z` (no seconds) and, with `offset`, `+0200` (no colon).
  - `UpdateUserPreferences` strips each field's `.default()` before `.partial()`. In zod 4 an
    absent optional key with a default is filled in, so `{ distanceUnit: "mi" }` would have
    parsed as a patch also setting `avatar`, `color` and `publicDisplayName` back to defaults.
- **Changed** (validation failures): an issue is zod 4's shape and wording. A public API 400's
  `error.details`, and the admin/account routes' `issues`, carry zod 4 issues: `invalid_type`
  has no `received`, `invalid_string` is `invalid_format`, `invalid_enum_value` is
  `invalid_value`, a `too_big`/`too_small` says `origin` where it said `type`, and a default
  message reads e.g. "Invalid input: expected string, received undefined" where it read
  "Required". Messages a schema writes itself are unchanged. The OpenAPI document does not
  describe `details`, so it did not move for this.
- **Public API 1.26.1** (patch): `openapi.json` is generated by zod 4's `z.toJSONSchema` (target
  `openapi-3.0`), and `zod-to-json-schema` is gone. `openapi.ts` puts back every place the new
  generator spoke differently (a format's regex, `int` bounds, `oneOf`, a dropped default,
  `additionalProperties`, `required` on an `unknown`, the empty tuple), so every route's schema
  reads as it did. Two differences remain, neither a change to the contract: the `PageNode`
  component inlines the subschemas it used to `$ref` by path inside itself, and the
  `rating` filter's enum lists `"3", "4", "any", "4.5"` (zod 4 keeps an enum as object keys,
  and integer-like keys sort first). The Discover filter still offers them in the old order
  (`RATING_FLOORS`).
- Assistant: every tool's schema as sent to the model is unchanged (`contextBudget.test.ts`
  passes on the old baseline). `modelFacingSchema` spells a discriminated union `anyOf` and drops
  a record's `propertyNames: { type: "string" }`, as zod 3's converter wrote them.
- Consumers updated: `@tc/contracts`, `@tc/pages`, `@tc/factories`, `@tc/fixtures`, `apps/web`
  (`openapi.ts`, `modelFacingSchema.ts`, `repairToolInput.ts` reads `too_big`'s `origin`,
  `valueKind.ts` and `containsStrictObject` read zod 4 defs).
- Breaking? no schema change. A caller parsing `error.details` of a 400 sees zod 4 issues.

## 2026-10-25 — `POST /v1/library` strips calendar-date anchors and says so (KI-2026-09-25-b; public API 1.26.0)
- **Changed** (`apps/web`, the v1 surface only; no `packages/contracts` schema changed): a day
  kept through `POST /v1/library` no longer stores a stop's `dateRange` anchor. Its answer is the
  saved day plus `warnings: [{ code: "date-anchor-removed", stopIndex, title, message }]`, the
  shape `POST /v1/playbooks` already answers with. Weekday, time-of-day and public-holiday anchors
  are kept. `GET /v1/library` and `GET /v1/library/{savedDayId}` are unchanged and carry no
  `warnings`.
- Why: it was the one keep path left that stored a calendar date in a dateless saved day, so the
  day raised an anchor conflict when applied to a trip in any other month (ADR-050 decision 8;
  the app's keep was fixed by KI-2026-09-24-c).
- Consumers updated: `apps/web` (`keepDays`, `LibraryKept`; `PlaybookWarning` and `warningsFor`
  moved to `server/public-api/library.ts` so both trees share them; `saveDay` now strips by
  default; `openapi.json`).
- Breaking? no — additive field on the create's answer. A caller that sent a `dateRange` anchor
  finds it absent on read, and is told so in `warnings`.

## 2026-10-25 — Nobody travelling prices a stop nobody picked at zero; every invite defaults to travelling (KI-2026-10-05-e)
- **Changed** (`packages/contracts/src/costs.ts`, behaviour only; no schema changed):
  `stopHeadcount(activity, 0)` for a stop nobody picked is **0**, was 1 (travellers spec D5's
  floor), so `stopTotal` is 0 for it, and every total built on them moves with it: day subtotals,
  the backlog subtotal, `tripCostTotal`, `budgetRemaining` and the over-budget conflict (the
  domain's `rollupCosts` and the server's read-time recost), the board, the `cost` family of
  notebook widgets, the share page and the assistant's reads (`read_day`'s per-stop `headcount`
  is now 0 there). A stop somebody is picked for keeps its price. `stopPeople`/`balances` did not
  change: they already charged nobody for such a stop, and now `Σ share = Σ stopTotal` holds
  for every trip, zero travellers included.
- **Changed** (`apps/web`, `createInvite`): an invite that does not say `travelling` is
  travelling, **whatever the role**, was travelling only for `editor`. The invite dialog's
  *Coming on the trip* starts on for every role, and changing the role no longer resets it.
  `CreateInviteInput.travelling` is still optional and still the server's to preset.
- Why: Mitchell, 2026-10-25. The board priced a stop nobody was travelling for at one person
  while "who owes what" charged nobody for it. Pricing it at zero makes the two agree, and on the
  condition that travelling is **opt-out**: everyone on a trip is travelling unless somebody
  unticks them, so a zero is never a surprise. The owner (no `trip_travellers` row), a member
  granted without an invite, existing members (D2) and guests already defaulted to travelling.
- Consumers updated: `apps/web` (`server/access/invites.ts`, `InviteDialog`, the People line
  and the share page's line now read "Nobody is marked as travelling, so a stop nobody is picked
  for costs nothing until someone is.", `read_trip`'s description, the invite preview's `previewContext`, which carried
  the trip's total on the floor and now picks its total's stop for a stand-in id).
  `@tc/domain` and `@tc/pages` call `stopTotal` unchanged.
- Public API: `openapi.json`, `API_VERSION` (1.24.0) and `API_FINGERPRINT` are unchanged, since
  no description or shape moved. `POST /v1/trips/{tripId}/invites` without `travelling` now
  invites a suggester or viewer as travelling, and a v1 trip nobody travels on totals 0 for its
  unpicked stops.
- Breaking? no schema change. Behaviour: a trip whose members are all marked not travelling
  shows smaller totals (unpicked stops at 0), and a v1 caller that relied on a suggester or
  viewer joining as not travelling must now send `travelling: false`.

## 2026-10-25 — A history entry says when Undo steps over it (KI-2026-09-24-h; public API 1.25.0)
- **Added** (`packages/contracts` `HistoryEntry.pageOnly`, optional, `true` or absent; public
  API: the field on `GET /v1/trips/{tripId}/history`'s entries): `true` exactly when the batch
  carries no trip events, which is the test `deriveUndoRedo` skips on, so `UndoLastChange`
  never takes it back. Absent on every batch that changes the trip.
- Why: an assistant card offers Undo only while its batch is the newest one Undo would take
  back, and it found that batch by skipping entries with a `pageId`. A page-only batch touching
  two or more notebooks (the first save on a trip whose legacy pages are backfilled) has no
  `pageId`, so it hid an Undo that still worked.
- Consumers updated: `@tc/domain` (`buildHistoryEntries` sets it), `apps/web` (`proposalUndoFor`
  skips `pageOnly` entries; `openapi.json`).
- Breaking? no — additive; history entries are derived from the event log on every read, so
  no stored row lacks it, and a consumer that ignores it reads exactly what it did.

## 2026-10-25 — A chat send carries a key, and is stored once (KI-2026-10-14-a)
- **Added** (`packages/contracts` `PostChatMessage.clientKey`, optional uuid): the send's own
  key, minted once per send and resent with any retry of it. `POST /api/trips/:tripId/chat`
  stores one message per (trip, poster, key) and answers a repeat 201 with the message already
  stored, as it now stands; a repeat moves no `chatRev` and starts no second `@assistant` turn.
  Migration `0067_chat_client_key` adds `trip_messages.client_key` and the partial unique index
  `trip_messages_client_key (trip_id, author_id, client_key) where client_key is not null`.
- Why: a chat POST that never answered held it, and every line queued behind it, at "Sending…"
  for the life of the page. A client timeout alone would have given back the text of a send the
  server had stored, and Send would have stored it twice. With the key, `postChatMessage` gives
  up after `CHAT_POST_TIMEOUT_MS` (15s) and a resend cannot double-store (after ADR-066).
- Consumers updated: `apps/web` (`useTripChat` mints a key per send and reuses it when the same
  words are sent again after coming back unsent; `postChatMessage` takes
  `AbortSignal.timeout`; `server/chat/messages.ts` `postMessage` answers `{ message, created }`;
  the chat route). The chat is not on the public API, and the assistant's and the app's own lines
  (`postAssistantReply`, `postSystemLine`) carry no key.
- Breaking? no — optional; a send without a key is stored exactly as before. Until migration
  0067 is dispatched to production, every `trip_messages` read and write names a column that
  does not exist there yet, so chat 500s in that window (change lines are best-effort and do not
  fail the trip edit).

## 2026-10-24 — Only a Today page's weather request carries today's point (KI-2026-10-24-k)
- **Changed** (`apps/web`, `GET /api/trips/[tripId]/weather` only; no `packages/contracts`
  schema changed): the extra point dated today off the trip's dates (entry below) is added only
  when the request says `?today=1`. Without it the route answers the trip's own days alone, and
  makes and charges no forecast call for today.
- Why: only `day.weather` on a page scoped to today reads that point, but every page holding a
  weather widget fetched it, and for a trip with no day in the forecast's horizon that was a MET
  call charged to the reader's `weather-daily` quota that nothing showed.
- Consumers updated: `apps/web` (`fetchTripWeather(tripId, { today })`, `tripKeys.weather(tripId,
  { today })` so the two answers are cached apart, `useExternalInputs`, `PageEditor` passing
  `context.dateScope === "today"`).
- Breaking? no — internal route; a client that sends no flag gets the trip's days, which every
  page but Today already read alone.

## 2026-10-24 — A day's `weatherPlace`, where its sun and weather are read (M52 part 11, PR 542's preview; public API 1.24.0)
- **Added** (`packages/contracts` `TripGlobalsDay.weatherPlace`, optional, `{ lat, lng, city,
  timeZone } | null`, default `null`; public API: the field on every response carrying
  `TripGlobals`): the earliest located stop of the day's first city, or the earliest located stop
  when none names a city, with the IANA zone there. `null` exactly when `place` is.
- Unchanged: `TripGlobalsDay.place` and `timeZone` (still the earliest located stop, the day's
  clock), and so the trip's phase, which day is today, now and next, and
  `GET /v1/trips/{tripId}/today`.
- Why: a stop with coordinates and no city (a flight out of the home airport) put a Today page's
  sunrise at home while its weather was at the day's first city. Moving `place` instead moved the
  clock, and made a trip under way the evening before it leaves. `placesOfDay`
  (`apps/web/src/server/tripGlobals.ts`) is the one rule for both widgets.
- Consumers updated: `apps/web` (`buildTripGlobals`, `weatherPointsOf`, `openapi.json`),
  `@tc/pages` (`day.sun` reads `weatherPlace`; `day.fromHome` keeps `place`).
- Breaking? no — additive; an older response parses with `weatherPlace: null`, and the sun then
  shows nothing for that day.

## 2026-10-24 — The weather route answers today off the trip's dates (M52 part 11)
- **Changed** (`apps/web`, `GET /api/trips/[tripId]/weather` only; no `packages/contracts`
  schema changed): when today is none of the trip's days, `TripWeather.points` carries one more
  `TripWeatherPoint`, dated today at the place of the trip day nearest today (`nearestTripDay`,
  `@tc/pages`), with `placeToday` equal to its `date`. `TripWeatherPoint`'s "one (day, city) of
  the trip" now has that one exception.
- Why: Mitchell, 2026-10-24: a notebook scoped to today shows today's weather before and after
  the trip too. `day.weather` reads that point only on a Today page off the trip's dates.
- Consumers updated: `@tc/pages` (`day.weather`); nothing else reads the route.
- Breaking? no — an older client finds no trip day on that date and shows no row for it.

## 2026-10-23 — The trip under way over the API (M52 part 10; public API 1.23.0)
- **Added** (`apps/web`, the v1 surface only; no `packages/contracts` schema changed):
  `GET /v1/trips?active=true`, the list narrowed to the trips whose `tripNow` phase is
  `underway`, and `GET /v1/trips/{tripId}/today` (`trips:read`, `viewer`), answering
  `{ date, timeZone, phase, dayId, stops, now, next }` with `stops` as `ActivityView` and an
  optional `?timeZone=` read and never stored. The `active` description says a short or empty
  page can still carry a `nextCursor`, since the scan stops after a fixed number of rows.
  `openapi.json` regenerated, `info.version` 1.22.0 → 1.23.0.
- Why: M52 decision 21. Both read `tripNow` through `turnNowOf` (ADR-080's server zone
  fallback), so the API names the same now and next as the *Now and next* widget.
  `TurnNow.local` gained the `timeZone` it reads the date in, so the endpoint reports it rather
  than working it out again.
- Consumers updated: none outside the endpoints; `apps/web`'s assistant reads `TurnNow` as before.
- Breaking? no — a new query parameter and a new endpoint.
## 2026-10-23 — A chat message carries the poster's zone to its `@assistant` turn (M52 part 5)
- **Added** (`packages/contracts/src/chat.ts`): `PostChatMessage.timeZone` (optional, 1 to 64
  characters), the poster's IANA zone as their device reads it.
- Why: an `@assistant` turn read a trip day without a zone of its own on UTC, so in a New York
  evening its "today" was tomorrow while Home's badge showed today (PR 534 review 2, finding 1).
  The turn now reads such a day on the poster's zone, as the Ask tab's turn does (ADR-080
  decision 1). The server reads it only on an `@assistant` message and never stores it; a zone
  it does not know is passed over (`turnNowOf`), so it never refuses the message.
- Consumers updated: `apps/web` (`chat/route.ts` hands it to `runChatAskTurn`; `useTripChat`
  sends it on every post).
- Breaking? no — optional, and an older client simply sends none.
## 2026-10-23 — A notebook page's `dateScope` (M52 part 4; public API 1.22.0)
- **Added** (`pages.ts`): `DateScope`, `"all" | "today" | { date }` (`date` a calendar
  `YYYY-MM-DD`), and an optional `dateScope` on `PageContext`, so on `Page`, `CreatePageInput`,
  `PageCreatedV1` and the v1 pages endpoints. **Absent means `"all"`**, rather than a schema
  default, so every stored page and every `PageCreated` reads back exactly as written.
  `openapi.json` regenerated, `info.version` 1.21.0 → 1.22.0.
- Why: M52 decision 10, ADR-080 §4. One resolver (`resolveDateScope` in `@tc/pages`) turns the
  page's scope into the scope `narrow` hands every widget that left its day and dates unbound;
  `"today"` is `tripNow`'s day, or *no day* (each widget's own empty state) off the trip's dates.
  `{ date }` is accepted and scopes nothing until a settings control exists. No edit path: the
  template sets it when instantiated (part 9).
- Consumers updated: `@tc/domain` (`pageStatesEqual` compares it), `@tc/pages` (`dateScope.ts`,
  `WidgetContext.now`, `NoDay`/`WidgetScope`, `narrow`, `renderMacro`, `resolveRepeat`),
  `apps/web` (the editor's clock through `MacroEditorContext`, `MacroView`, `RepeatNodeView`,
  the widget picker's *follows today*, and a saved template, which keeps the scope in
  `saved_notebooks.date_scope`, migration 0065), the public API document.
- Breaking? no, **minor**: an optional field on a request body and on responses.

## 2026-10-23 — A chat message has an author kind, and can ask the assistant (M52 part 3)
- **Added** (`packages/contracts/src/chat.ts`): `ChatMessageKind` (`member | assistant | system`).
  `ChatMessage` gains `kind` (`.default("member")`), and `requestedBy`, `replyTo` and
  `suggestionId` (each `string | null`, `.default(null)`), on both variants: an `assistant`
  message names the member whose `@assistant` it answers, that member's message, and the
  suggestion its turn stored, which is what the thread renders the asker's card from (part 6).
  `ChatMessage` also gains `asksAssistant` (`boolean`, `.default(false)`): a member's message
  that was an `@assistant`, so every member can see a reply is on its way until an `assistant`
  message names it in `replyTo`, and only while `createdAt` is within `ASK_MAX_DURATION_SECONDS`:
  a turn the platform killed, or whose reply could not be posted, is never answered. `PostChatMessage` gains `assistant: true` (optional), the
  `@assistant` target.
- **Added** (`packages/contracts/src/assistant.ts`): `STOPPED_EMPTY`, the sentence a turn stopped
  at its hard deadline with nothing said ends on. It moved here from `useAskThread.ts`, which the
  Ask tab still reads it from, so the chat's `@assistant` reply says the same.
  `ASK_MAX_DURATION_SECONDS` (300) moved here from `server/ai/askDeadline.ts`, which still derives
  its deadlines from it, so a client can bound `asksAssistant`'s pending state (part 6).
- **Added** (`packages/contracts/src/suggestion.ts`): `SuggestionChange.requestedBy` (optional,
  absent like `via` for a change any editor decides): the one member who may accept a change a
  chat `@assistant` stored (they or the trip's owner may dismiss it, ADR-067's amendment), so a client can offer Accept to them and *Waiting on* to
  everyone else instead of an Accept that answers 403.
- Why: M52 decisions 8 and 18, ADR-073's 2026-10-23 amendment. An `@assistant` message starts a
  turn on the poster's own plan, quota and ledger, and its reply is posted whole as an `assistant`
  message. A poster whose plan has no `ai.ask` is refused 402 `ai-not-entitled` before anything is
  posted. `system` is decision 17's change lines, which part 6 writes. Stored in migrations 0062
  (`trip_messages.kind` and `.requested_by`, `trip_suggestions.requested_by`), 0063
  (`trip_messages.reply_to` and `.suggestion_id`) and 0064 (`trip_messages.asks_assistant`).
- Consumers updated: `apps/web` (`server/chat/messages.ts` serves the five message fields and
  `server/suggestions/shared.ts` the change's `requestedBy`; `app/api/trips/[tripId]/chat/route.ts`
  takes `assistant`; `components/chat/useTripChat.ts`'s optimistic line and `mocks/handlers.ts`
  build a member's message with them; `components/assistant/useAskThread.ts` imports
  `STOPPED_EMPTY`). Neither the chat nor suggestions are on the public API, so
  `openapi.json` does not move.
- Breaking? no: every new field is defaulted or optional, so a body from a server before this
  parses as a member's message or an any-editor change, and `assistant` is optional.

## 2026-10-23 — A transit stop's `flightNumber` (M52 part 2; public API 1.21.0)
- **Added** (`activity.ts`): `FlightNumber` (trimmed, 1–20 characters, free text), and an optional
  `flightNumber` on `AddActivity`, nullable-optional on `UpdateActivity` (omitted = unchanged,
  null = cleared), defaulted `null` on `ActivitySnapshot` (so on `ActivityAddedV1` and
  `ActivityUpdatedV1`), `ActivityView` (`detail.ts`) and `SavedStop` (`saved.ts`). A third
  `KIND_DETAIL_FIELDS` entry, `flightNumber: "transit"`, so the command unions, the decider
  (`travel-leg-off-transit`), the saved-day write path and `clearDetailFieldsForKind` all ask the
  rule `mode` follows without being edited. `@tc/fixtures`' `BundleStop` gains it too.
  `openapi.json` regenerated, `info.version` 1.20.0 → 1.21.0.
- Why: M52 decision 5 as amended at scoping (Mitchell, 2026-10-23): flight number only, not M44's
  `booking` object. It is not secret, so it travels wherever the stop does: share links,
  published days, the API and export. The editor asks for it on a flight leg only, labelled
  *Flight number*, and the river block shows it ("Flight TP 1234 · Fly home").
- Consumers updated: `@tc/domain` (decide, evolve, `FIELD_EQUAL`, diff, hydrate, detail),
  `@tc/factories`, `@tc/fixtures` (bundle schema, export, import, playbooks), `apps/web` (the
  editor and its command builders, the river block, clone, saved days and their stops, the
  assistant's `read_day` readout, fenced, and its `UpdateActivity` description, the MSW handlers,
  the preview context). The v1 add and patch bodies take it from the contract schemas.
- Breaking? no, **minor**: an optional field on two request bodies and a nullable one on
  responses. Every event, `trip_details.doc` and `saved_days` row written before it reads as
  `null` (`packages/domain/test/m52-flight-number.test.ts` replays a pre-M52 log against its
  stored projection).

## 2026-10-21 — Discover previews carry up to twelve stops (M51 part 9; public API 1.20.0)
- **Widened** (`apps/web/src/lib/playbooks.ts`, not `packages/contracts`): `DiscoverDay.preview`
  is day one's first `DISCOVER_PREVIEW_STOPS` stops, now 12 (was 3). On the wire in
  `GET /v1/discover/playbooks`: `items[].preview` `maxItems` 3 → 12. `openapi.json` regenerated,
  `info.version` 1.19.0 → 1.20.0.
- Why: Mitchell, 2026-10-21, walking PR 510. Day cards on the landing sea and the Discover cards
  list stops until they run out of room, not just three, and he chose to raise the cap everywhere,
  the public API included, rather than for the app alone. Twelve is a payload bound, not a row
  count: every public library day today has 8 stops or fewer, and a 200-item page with every title
  at its 200-character limit stays near 0.5 MB.
- Consumers updated: `apps/web` (`server/discoverDay.ts` slices by the constant; the landing sea and
  features snapshots regenerated, so their cards carry day one's whole list). `DiscoverCard` off
  the sea (Discover, tag, city, country and profile; Mitchell's option b): a card in a grid row is
  as tall as the row, which its other parts and room for three one-line rows set; the stop list
  fills what is left and draws the whole rows that fit, so a card beside a taller neighbour shows
  more than three. A title keeps to one line there, so three always fit; a lone card on a phone
  shows three, as before. The landing sea's own layout is PR 510's, and its cards, the find
  moment's banner included, now show every row their cell holds.
- Breaking? no, **minor**: the shape and every field are unchanged, and a response may now hold
  more items than before, as a new enum value on a response may (`using-the-api.md`, *minor for
  anything additive*). A caller that assumed at most three rows, or that validates responses
  against a cached 1.19.0 document, should re-read the reference when `info.version` moves.
  The app's own wire has a skew window: a tab loaded before the deploy parses `/api/playbooks`
  with `.max(3)`, so its Discover search, filters and next page fail until it is reloaded. The
  same exposure the 1.10.0 `origin` entry accepted; no change in the new bundle reaches an old tab.

## 2026-10-20 — Who added a stop (M51 part 4; public API 1.19.0)
- **Added** (`packages/contracts/src/detail.ts`): `ActivityView.addedBy`, `string | null`,
  `.default(null)`, beside `bookedBy` and `participants`. The id of whoever added the stop, which
  the board draws as *"Sam added this"* (M51 decision 8a). On `TripDetail` and so in every
  response that carries one, `/v1` included: `openapi.json` regenerated, `info.version` 1.18.0 →
  1.19.0 (minor: additive).
- **Derived, not stored in any event.** It is the `actorId` of the `ActivityAdded` envelope,
  which every event has carried since day one (Invariant 6a), so no payload changes and every
  stop already in the log folds to its adder on its trip's next write. The domain folds it in
  `evolveTripEnvelope`, which `foldEnvelopes` (the live write) and `projectTripDetails` (the
  rebuild) both step through; `TripState.addedBy` holds it, and `tripStatesEqual` and the diff
  ignore it, since no event could reconcile it. `ActivitySnapshot` does not carry it
  (`ActivityViewCoversSnapshot` now excludes it by name).
- What it names: the actor of the add. The assistant and a public-API key act as their person,
  so their adds name that person. **An undo, redo or revert that re-adds a stop names whoever
  undid**. An accepted suggestion names the person who suggested it (`origin.authorId`), not the
  reviewer who accepted it and is the envelope's actor. A batch accept (`suggestions`) whose
  changes all come from one suggester names that suggester (`origin.authorIds[0]`); only a batch
  mixing suggesters names the reviewer, since its origin does not say which change made which stop
  (KI-2026-10-20-b). Removing a stop drops it.
- Old documents: a `trip_details.doc` written before this has no key and reads `null` until its
  trip's next write, which folds the whole stream (`commands.ts`) and so fills every stop from the
  log. Production has no operator rebuild (`rebuildProjections` has only test callers,
  KI-2026-09-05-j), so a trip nobody edits keeps reading `null`, and its stops draw no adder.
- Consumers updated: `packages/domain` (`evolve.ts`, `history.ts`, `detail.ts`, `hydrate.ts`,
  `state.ts`), `@tc/factories` (`activityFactory`, legacy fixtures), `@tc/fixtures` (the Japan
  demo's adders and two `bookedBy` picks), `apps/web` (`RiverBlock` draws it, named by the
  `PeopleProvider` that now wraps the Plan board, and on the landing by the snapshot's new
  `river.people`; `demoTrip.ts` folds each demo under its people: Japan's adders, a bundle's
  dealt round its roster, so no stop names the demo's own actor; the landing snapshots
  regenerated, every hand-built `ActivityView` in tests); `SharedTripView` (`toSharedView`, the
  public share read) nulls it, and with it each stop's `bookedBy` and `participants`, which
  leaked to link holders already: all three are actor ids, which the view exists not to serve
  (`share.ts`, beside `members`). `shares.int.test.ts` now shares a stop carrying all three.
- Breaking? no. Defaulted, so an older reader and every stored document still parse.

## 2026-10-19 — Dismissing the offer to publish a trip that is over (M50 part 7)
- **Added** (`packages/contracts/src/identity.ts`): `UserPreferences.dismissedPublishOffers`,
  `string[]` of trip uuids (at most `MAX_DISMISSED_PUBLISH_OFFERS`, 1000, also
  exported), `.optional()`. The trips whose *"Turn these days into a
  playbook?"* this person dismissed. A patch sends the whole list, oldest
  first; a full list drops its oldest. `UpdateUserPreferences` takes it as it
  takes every field.
- Why: M50 decision 7. A dismissal holds for that person and that trip on every
  device, so it is stored on the account (`users.dismissed_publish_offers`,
  migration `0061`) rather than in the browser.
- Consumers updated: `apps/web` (`server/users.ts` reads and writes it,
  `PreferencesProvider`'s `usePublishOfferDismissals`, `PublishTripOffer`).
- Breaking? no. Optional, so an older reader and every fixture written before it
  still parse and type-check; absent reads as none dismissed.

## 2026-10-18 — Home's budget lines come in the trips list
- **Added** (`packages/contracts/src/trip.ts`): `ListedTripSummary.spend`,
  `{ totalMinor, budgetMinor: nullable, currency } | null`, `.default(null)`.
  The figures a Home card's "{planned} planned of {budget}" line is made from:
  the trip's total recosted for its effective travellers, guests included
  (`overlayMembers` + `tripSpend`, the single trip read's own steps), its
  budget, and its currency. Null when the trip's stored document does not parse.
- Why: Home fetched `GET /api/trips/:id` for every grid card only to compute
  that line — an N+1 over HTTP, each a full access-guarded document load.
  `GET /api/trips` now computes it for every listed trip in a constant number
  of statements (one batched read of the stored details, one of the guests).
  Numbers, not the sentence, so the client formats it with `plannedOfBudgetLine`.
- Consumers updated: `apps/web` (`GET /api/trips`, `projections.ts`
  `getTripDetails`, `access/guests.ts` `listGuestsByTrip`, `access/overlay.ts`
  `listedSpend`, Home `page.tsx`, `lib/cost.ts` `plannedOfBudgetLine` now takes
  only `total` and `budget`). `TripSummary` and `/v1/trips` are unchanged.
- Breaking? no — additive, defaulted for version skew.

## 2026-10-17 — The admin Stripe test-mode switch (M47 part 3)
- **Added** (`packages/contracts/src/entitlement.ts`, beside `AdminGrantInput`):
  `AdminTestModeInput { enabled: boolean }`, the body of
  `PUT /api/admin/accounts/[accountId]/test-mode`, and
  `AdminTestMode { enabled, available }`, what that route and its `GET` answer.
  `available` says whether the deployment holds a test key pair; turning the
  switch on without one is refused 409 `test-mode-unavailable`.
- Why: ADR-076 §6. An admin turns Stripe test mode on for one account so a
  test card can walk a paid flow on production without counting as revenue.
  The switch is admin-only, so neither schema is in any payload the account
  itself reads.
- Consumers updated: `apps/web` (the route, `server/billing/testMode.ts`,
  `components/admin/AccountTestMode.tsx`, `AccountPage`, `app/admin/page.tsx`).
- Breaking? no. Both schemas are new.

## 2026-10-15 — Trip guests, part 2: guests count in cost + read path
- **Changed** (`packages/contracts/src/costs.ts`): `travellerIds(members, guests = [])`
  takes an optional guests list. A travelling guest emits its `guestId`, unless
  `linkedUserId` is set — then the guest IS that user and the linked id is
  emitted, deduped against the members. `stopHeadcount`, `stopPeople` and
  `balances` needed no change: they are string-based and already handle guest
  ids in `participants`.
- **Changed** (`packages/pages/src/macros/primitives/balances.ts`): `personNames`
  takes an optional guests list and resolves `guest_<uuid>` ids to the name on
  the guest record; a guest on the trip is never "Former member". New optional
  `WidgetContext.guests` carries the records to the notebook macros.
- Why: Mitchell's trip-guests feature — named travellers with no account
  ("Baby") count toward per-person cost and resolve by name everywhere members
  do. Server read path (`overlayMembers` + `trip-access`, `shares`, history
  routes, `commands`, `invitePreview`) recosts for members' and guests'
  travellers together via `listGuests`.
- Consumers updated: `apps/web` (overlay + seven call sites, `commands.ts`
  decider context), `packages/pages` (notebook `cost.balances` / `person.share`
  thread `ctx.guests` into `personNames`). UI `travellerIds` callers unchanged:
  the client cannot reach `listGuests` until part 3 wires the guest read.
- Breaking? no — both new parameters are optional; single-arg calls keep the
  old answer.

## 2026-10-15 — Trip guests bundled into `TripAccess` (Fix 1)
- **Added** (`packages/contracts/src/access.ts`): `TripAccess.guests`, a required `Guest[]`.
  Both internal `TripAccess` producers populate it via `listGuests`: `GET
  /api/trips/:tripId/access` (empty for the demo trip) and the member-write route
  (`members/[userId]/route.ts`'s `accessView`, which answers every PATCH/DELETE).
- Why: the People section was about to chase a second read (`GET
  /v1/trips/:id/guests`) after every access load — an N+1 on the trip's
  primary read. Bundling removes it.
- Consumers updated: `packages/factories` (`tripAccessFixture` gains `guests:
  []`), `apps/web/src/mocks/handlers.ts` (both access mocks serve `guests:
  []`), `packages/contracts/test/access.test.ts` (fixtures gain `guests:
  []`), and the hand-written MSW access mocks in `HistoryPanel.test.tsx`,
  `ResetToDefault.test.tsx`, `LinkCardBlock.test.tsx`, `people.test.tsx`,
  `NotebookScreen.test.tsx`, `PageAssistant.test.tsx`, and `PageScreen.test.tsx`,
  plus the hand-written `fetchTripAccess`/`setTravelling` mocks in
  `apiClient.test.ts`, `TripHeader.test.tsx`, `TripHeader.cover.test.tsx`,
  `context/TripProvider.test.tsx`, `context/TripProvider.lateWrite.test.tsx`,
  `context/context.test.tsx`, and `editor/ActivityEditorSheet.test.tsx`.
  The standalone `GET /v1/trips/:id/guests` is unchanged — public-API
  consumers keep their own read.
- Not in the public API: `TripAccess` is a BFF type, so `openapi.json`, `API_VERSION`
  and the public scopes are untouched.
- Breaking? no — the field is required but additive, and both real producers
  populate it.

## 2026-10-15 — Trip guests, part 1: server + API (public API 1.18.0)
- **Added** (`packages/contracts/src/access.ts`): `Guest` (`guestId`, `tripId`, `name`, `travelling`,
  `linkedUserId`, `createdBy`, `createdAt`), plus `CreateGuestInput`, `UpdateGuestInput`
  (at least one of `name`/`travelling`, else 400) and `LinkGuestInput`. New Access table
  `trip_guests` (migration `0053`), served by `server/access/guests.ts` and the public API:
  `GET`/`POST /v1/trips/:tripId/guests`, `PATCH`/`DELETE /v1/trips/:tripId/guests/:guestId`,
  `POST .../:guestId/link`, `POST .../:guestId/unlink`.
- Id shape: guest ids are `guest_<uuid>` strings — the prefix pins the guest
  namespace, keeping it disjoint from `users.id` (opaque text) wherever a guest
  id drops into person-keyed fields (`participants` picks, the cost overlay).
- Why: Mitchell's trip-guests feature — named travellers with no account ("Baby") who count toward
  per-person cost. Part 1 is the server + public API foundation; cost math (part 2), UI (part 3)
  and notebooks (part 4) follow on stacked branches.
- Consumers updated: `apps/web` — `server/db/schema.ts` (`tripGuests`), `server/accessPolicy.ts`
  (`mayManageGuests`, `mayLinkGuest`, `mayUnlinkGuest`), the six route files above,
  `openapi.json` regenerated. `exposure.ts` unchanged: its lines are keyed by internal
  (non-`v1`) route dirs, and guests ship as `v1`-only endpoints — there is no internal route
  to decide about. Scopes: guests read under `trips:read`, writes under `sharing:write`
  (guests are Access data — who is coming — not planning data, so `trips:write` stays out).
- Breaking? no — additive schemas and endpoints. `DELETE` answers 200 with the removed guest
  (the wrapper cannot carry a 204), matching the trip delete and the share/invite revokes.

## 2026-10-14 — `proposalFailed` on the /ask stream: a turn whose proposal could not be built keeps its answer
- **Added** (`assistant.ts`): a seventh `AskStreamShape` member, `{ proposalFailed: { message: string (non-empty) } }`,
  plus `ASK_PROPOSAL_FAILED_MESSAGE`, the fixed note it carries. A planning turn whose answer streamed but whose
  proposal threw during `buildProposal` (KI-2026-09-24-w) used to break the stream; its final chunk now carries the
  note where the proposal would have. The one-outcome rule covers it like the others.
- Why: Mitchell, 2026-10-14, the product call on KI-2026-09-24-w — keep the streamed answer and carry a note,
  not the error-chunk path. The throw's own text never reaches the client; the cause goes to the server's logs and
  the turn's `ai.ask.outcome` record, which gains a `buildFailed` outcome.
- Consumers updated: `apps/web` — `askAssistant` (`apiClient.ts`) maps it to a `proposal-failed` event, and
  `useAskThread` appends the note to the answer. No public API surface: the stream is internal, not `/api/v1`.
- Breaking? no — an older client drops the unrecognised chunk, as it would before. No public API version bump.

## 2026-10-14 — OpenAPI doc: page tree as a recursive `$ref` component (public API 1.17.0)
- **Changed** `apps/web/src/server/public-api/openapi.ts`: the generator now emits the recursive
  `PageNode` page tree once as `components.schemas.PageNode` and references it via `$ref` from every
  route carrying page content — instead of inlining it, which degraded nested nodes to `any` (with a
  "Recursive reference detected" warning). `$refStrategy` stays `"none"` for everything else:
  `"root"`/`"relative"` would `$ref` a repeated schema to its first-seen inline path, which breaks
  once the per-route output is embedded under `paths`; only the recursion is lifted, via the
  library's `override` hook. `openapi.json` regenerated (net ~1,900 fewer lines of duplicated trees).
- Why: accurate published doc — nested page content is now the real node union, and generated
  clients get typed models instead of `any`.
- Consumers updated: `openapi.json`; `openapi.test.ts` gains a `$ref`-hygiene test (every `$ref`
  names `components/schemas/*` and resolves; `PageNode` is self-referential; routes reference it).
  The `withoutRecursiveReferenceWarning` helper is removed — the warning is now structurally
  impossible. No `packages/contracts` change; server validation and accepted payloads are unchanged.
- Breaking? **no.**

## 2026-10-14 — `ActivityTag`: `sports` (public API 1.16.0)
- `ActivityTag` gains `sports`, appended after `wellness` so no stored stop moves.
- Why: Sports is an activity type the stop editor should offer.
- Consumers updated: web (tag picker, chip and chart colours, labels), domain `tagDescription`, fixtures expectations, `openapi.json`.

## 2026-10-14 — `ChatLink`: a message can name a notebook or a person (M46 walk)

- **Changed** in `packages/contracts/src/chat.ts`: `ChatLink` is now a discriminated union on
  `kind`: `day`, `stop` and the new `notebook` keep a uuid `id`; the new `person` carries a
  `users.id`, which is text, not a uuid.
- Why: Mitchell's walk, *"We should also be able to @ reference people, along with days and
  notebooks"*. The server refuses a notebook that is not on the trip, or a person who is not a
  member, with a 400.
- Consumers updated: `apps/web` (`server/chat/messages.ts` and the chat `POST` route,
  `server/db/schema.ts` with migration `0052`, which makes `trip_messages.link_id` text and widens
  the `link_kind` check, `components/chat/MessageChip.tsx`, `TargetPicker.tsx`, `ChatPanel.tsx`).
  Not on the public API; `openapi.json` is unchanged.
- **Changed** `ChatMessage.link` to drop a link this build cannot parse (`.catch(undefined)`), so
  the message reads as plain text instead of failing the page. Permanent: the next new kind is
  safe for readers from this build on.
- Breaking? **yes, for readers older than this change.** Their `ChatLink` knows only `day` and
  `stop`, so one `person` or `notebook` message fails their whole `ChatPage` parse: a tab opened
  before the deploy stops showing new messages until it is reloaded, as does any other open
  preview on the same database; a server rolled back past PR 446 answers 500 on that trip's chat.
  No code rollback past PR 446 once such a message exists: roll forward. A consumer that assumed
  `link.id` is a uuid without narrowing on `kind` is now wrong for a person.

## 2026-10-13 — `ReportTarget` and `AdminReportAction`: a trip's chat message can be reported (M46 part 5, D6)

- **Added** to `packages/contracts/src/report.ts`: a third `ReportTarget`,
  `{ kind: "trip_message", tripId, messageId }`, and two `AdminReportAction`s, `hide-message` and
  `restore-message`, which set and clear the message's `hidden_at`.
- Why: a member reports a message on a trip they can read, and an operator hides or restores it
  from the console's Reports. ADR-073 §4: the hide acts on the `trip_messages` row, never on
  anything evented, and moves the trip's `chatRev`.
- Consumers updated: `apps/web` (`server/reports.ts`, `server/db/schema.ts` and its migration,
  `lib/reports.ts`'s `AdminReportQueueItem.message`, `components/admin/ReportRow.tsx`,
  `components/chat/ChatMessage.tsx` through `ReportAction`, `mocks/handlers.ts`). Not on the
  public API; `openapi.json`, `API_VERSION` and `API_FINGERPRINT` are unchanged.
- Breaking? no for a reader of a day or review report. A consumer that read `target.savedDayId`
  without narrowing on `kind` no longer compiles, which is the point: a message target has none.

## 2026-10-13 — `TripEventsPage.online`: who has the trip open (M46 part 6, D7, ADR-073 §6)

- **Added** to `packages/contracts/src/envelope.ts`: an optional `online` on `TripEventsPage`, the
  user ids of the current members whose events poll was seen within the last 6 minutes, the
  caller included. Each poll is also the caller's heartbeat, written at most once per 5 minutes.
- **Added** `PRESENCE_WINDOW_MS` (6 minutes) beside it: the server's window, and how long a
  client keeps showing an answer once polling stops (a history preview, failing presence reads).
- Why: M46 decision 7, a dot on the avatars the trip already shows. It rides the existing poll,
  so there is no new route and no event.
- Consumers updated: `apps/web` (the events route, `server/presence/`, `broadcast.ts`,
  `TripProvider.tsx`, `PersonChip`, the header's traveller stack and Trip settings → People).
  Not on the public API: `openapi.json`, `API_VERSION` and `API_FINGERPRINT` are unchanged.
- Breaking? no. An optional field; absent for the demo, after a failed presence read and from
  older servers; a client keeps the last answer it had (nobody, before the first) until it is
  `PRESENCE_WINDOW_MS` old.

## 2026-10-13 — `ListedTripSummary`: Home's list carries each trip's unread chat count (M46 part 4, D5)

- **Added** to `packages/contracts/src/trip.ts`: `ListedTripSummary`, `TripSummary.extend({
  unreadChat })`, a non-negative integer defaulting to 0. It is what `GET /api/trips` serves and
  `fetchTrips` parses.
- Why: Home's cards and hero show 💬 with how many messages the reader has not read. Not on
  `TripSummary`, because `/v1/trips` serves that and chat has no public endpoint yet (*Features
  ship before their endpoints*).
- Consumers updated: `apps/web` (`server/chat/messages.ts` `unreadByTrip`, `app/api/trips/route.ts`,
  `lib/apiClient.ts` `fetchTrips`, `app/(app)/page.tsx`, `components/home/TripCard.tsx`,
  `components/home/NextTripHero.tsx`). `openapi.json`, `API_VERSION` and `API_FINGERPRINT` are
  unchanged.
- Breaking? no. A new schema; `TripSummary` is untouched, and the default reads an older server's
  list as nothing unread.

## 2026-10-13 — `chat.ts` and `TripEventsPage.chatRev`: a trip has a conversation (M46 part 1, ADR-073)

- **Added** `packages/contracts/src/chat.ts`: `ChatLink` (`{ kind: "day" | "stop", id }`),
  `ChatMessage` (a union on `removed`: a live message carries `body` and an optional `link`, a
  removed one carries neither), `PostChatMessage`, `EditChatMessage`, `MarkChatRead`,
  `ChatReadOnlyReason` (`collaborators-not-entitled`), `ChatPage` (`messages`, `hasEarlier`,
  `unread`, `canPost`, `readOnlyReason?`) and `CHAT_MESSAGE_MAX`. A message body is trimmed,
  1 to `CHAT_MESSAGE_MAX` characters, and holds no NUL (Postgres cannot store one in `text`).
- **Added** to `packages/contracts/src/envelope.ts`: an optional `chatRev` on `TripEventsPage`,
  served to every reader beside `accessRev` and moved by every chat write.
- Why: M46 decisions 1–6. Messages are their own store, never events; the link and the removed
  variant are in the contract now so parts 3 and 5 change no schema.
- Consumers updated: `apps/web` (`server/chat/`, the three `app/api/trips/[tripId]/chat` routes,
  the events route, `mocks/handlers.ts`). No client reads them yet (part 2). Not on the public
  API: each route has a `planned` line in `server/public-api/exposure.ts`; `openapi.json`,
  `API_VERSION` and `API_FINGERPRINT` are unchanged.
- Breaking? no. New schemas, and an optional field an older client ignores.

## 2026-10-13 — `AssistantProposal.target`: a proposal drafted on no trip's page names the trip it lands in (M45 part 5, D9)

- **Added** to `packages/contracts/src/assistant.ts`: an optional `target` on `AssistantProposal`,
  `{ kind: "trip", tripId, startingAt? }` or `{ kind: "new-trip", name }`. The playbook pages'
  assistant drafts one card, taking the playbook on screen into a trip the person named (merging
  onto the day they named, `startingAt`) or into a new trip named after it. Absent on every
  proposal drafted inside a trip, which lands in that trip as before.
- Why: a proposal carried no trip because it always landed in the trip the turn was asked on. A
  playbook page has no trip, so the card must say which, and the client approves it through the
  page's own *Add to trip* calls (`createTrip`, `insertSavedDay`), which need the id and the day.
- Consumers updated: `apps/web` (`server/assistant/tools/playbook.ts` writes it;
  `components/assistant/BeyondTripAssistant.tsx` reads it on Approve; `server/ai/eval/grade.ts`
  counts a card's playbook days). Not on the public API: `openapi.json`, `API_VERSION` and
  `API_FINGERPRINT` are unchanged.
- Breaking? no. Optional field; an older client ignores it, and the trip door never sends it.

## 2026-10-12 — `ASK_RETRACT_CHUNK` / `AskRetractData`: `/ask` takes back text written beside a tool call (M45 part 5, KI-2026-10-12-e)

- **Added** to `packages/contracts/src/assistant.ts`: `ASK_RETRACT_CHUNK` (`"data-retract"`) and
  `AskRetractData` (`{ ids: string[] }`). The server sends a transient chunk of that type, naming
  the text part ids a step wrote before going on to a tool call, and the client removes those
  parts from what it shows and stores (KI-2026-10-12-h records the flicker this costs).
- Why: the chunk crosses the wire and the UI may not import `@/server/*`, the reason
  `SIMULATED_HEADER` and `ASK_FAILED_MESSAGE` moved here. Before this it was spelled three times
  with hand casts, so a server that renamed `ids` would have left notes on screen with nothing
  failing to compile. The server types its payload with `satisfies AskRetractData`; the client
  and the eval read it with `AskRetractData.safeParse`.
- Consumers updated: `apps/web` (`server/ai/finalStepText.ts`, `lib/apiClient.ts`,
  `server/ai/eval/grade.ts`, and the tests that build or read the chunk). Not on the public API:
  `openapi.json`, `API_VERSION` and `API_FINGERPRINT` are unchanged.
- Breaking? no. New chunk; a tab open on an older build ignores an unknown `data-*` part, so it
  shows the note it would have shown before.

## 2026-10-12 — `AskStreamMetadata.paletteCommands`: the assistant names palette commands (M45 part 2, ADR-072)

- **Added** to `packages/contracts/src/assistant.ts`: `PaletteCommandRef` (`{ id, needsApproval, on? }`;
  `on` is the state a toggle was asked for, so a card can say when the page is already there),
  `isAssistantCommandId(id)`, `TRIP_VIEWS` / `TripView`, and an optional `paletteCommands` key on every
  branch of `AskStreamMetadata`, the silent `{}` branch included. It is not an outcome: `OUTCOME_KEYS`
  leaves it out, so the one-outcome rule is unchanged, and a turn may answer, propose or write and
  also take you somewhere.
- The parse **drops** any entry that is not a well-formed ref to an id the assistant may name
  (ADR-072 §3 and §6: `view:<View>`, `go:day:`, `go:stop:`, `go:notebook:`, `go:trip:<id>` and
  `go:trip:<id>:view:<View>`, `people`, `notebook-editing`; whole ids, never prefixes), so a URL in
  a reply never reaches the page. `notebook-editing` always parses as `needsApproval: true`, and an
  entry's `on` is kept when present.
- The empty branch was typed `Record<string, never>` by a transform; it is now
  `z.strictObject({ paletteCommands })`, whose inferred type still refuses a misspelled key at the
  producer (excess property, or weak type).
- Why: M45 D4 and D5. The server queues ids through the same predicate (`PaletteCommandBuffer`,
  `assistant/deps.ts`) and the client reads them through this parse (`askEventsFromFrame`).
- Consumers updated: `apps/web` (`server/assistant/deps.ts`, `tools/navigate.ts`,
  `server/ai/handleAskRequest.ts`, `lib/apiClient.ts`, `components/assistant/*`). Not on the public
  API: `openapi.json`, `API_VERSION` and `API_FINGERPRINT` are unchanged.
- Breaking? no for a client of this build. A tab open on an older build drops a chunk that carries
  only `paletteCommands` (its empty branch is strict), which costs that turn its navigation and
  nothing else.

## 2026-10-11 — `TripGlobals.description`: what kind of trip it is, for the *Trip description* widget (M42 part 4, ADR-070 §3)

- **Added** `TripGlobalsDescription` (`packages/contracts/src/globals.ts`): `{ text, counted, tags }`,
  where `tags` is a `TripGlobalsTag[]` of every category the description counted, the most
  activities first. `TripGlobals` gains `description: TripGlobalsDescription | null`, defaulted to
  `null`. Plain `.describe()`, so the field picker does not offer it.
- Why: M42 D11's *Trip description* notebook widget must say what the home card says.
  `buildTripGlobals` works it out with `describeByTags` (`@tc/domain`) over every activity, the
  backlog's too, and asks `describedTags` one stop at a time for the counts behind the shares.
  `@tc/pages` may not import the domain, so it reads the result here, as it reads `cities`.
- Consumers updated: `apps/web` (`server/tripGlobals.ts`; `components/access/previewContext.ts`
  sends `null`, the invite drawing no description widget); `packages/pages` (the new `tag.breakdown`,
  `tag.byDay` and `trip.description` widgets, and four presets: *Activities by tag*, *Hours by tag*,
  *Tags by day*, *Trip description*); test fixtures that build a `TripGlobals` by hand.
  `TripGlobals` is `GET /v1/trips/:id/globals`, so `openapi.json` is regenerated: `API_VERSION`
  1.14.0 → **1.15.0** (minor: an optional field) and a new `API_FINGERPRINT`.
- Breaking? no: the field is defaulted, so a payload from before it parses as "no description".

## 2026-10-11 — `ActivityTagDescribed`: the categories a description can name (M42 part 5, ADR-070 §3–§4)

- **Added** `ActivityTagDescribed` (`packages/contracts/src/activity.ts`): `ActivityTagCategory`
  less Lodging. These are the tags a description can name, so they are also the tags with a page
  (`/playbooks/tag/<tag>`) and the values of Discover's tag filter.
- Why: the set was spelled twice, as `DESCRIBED` in `@tc/domain` and as `DiscoverTag` in the app.
  The app's UI needs it too and may not import the domain (AGENTS.md's lint wall), so it lives in
  the contract both already read. It is one definition (ADR-068).
- Consumers updated: `packages/domain` (`DescribedTag` is this type, and `DESCRIBED` is its
  options); `apps/web` (`TagFilter`, `DiscoverDay.namedTags`, `SharedDayView.namedTags`,
  `tagPath`, the filter bar, `tagPage.ts`). Not on the public API: `DiscoverDay.namedTags` is
  omitted from `/v1/discover/playbooks`, so `openapi.json`, `API_VERSION` and `API_FINGERPRINT`
  are unchanged.
- Breaking? no: a new export only.

## 2026-10-11 — `TripSummary.description` and `TripPreview.description`: a trip says what kind of trip it is (M42 part 3, ADR-070 §3)

- **Added** `description: string | null`, defaulted to `null`, to `TripSummary`
  (`packages/contracts/src/trip.ts`) and to `TripPreview` (`packages/contracts/src/invitePreview.ts`,
  still `.strict()`). It is "Outdoorsy", "Beach & outdoors", "A bit of everything", or null when
  fewer than four activities carry a category (Lodging and Ticketed aside). `StoredTripSummary`
  omits it: the projection does not store it.
- Why: M42 D8 and D9. The words are worked out at read time by `describeByTags` (`@tc/domain`,
  new), from every activity on the trip, the backlog's as well as the days', and transit left out.
  Nothing stores the result, so a retag is seen on the next read.
- Consumers updated: `packages/domain` (`describeByTags`, `describedTags`, the copy table);
  `packages/factories` (`tripSummaryFactory`); `apps/web` (the two listing queries in
  `server/projections.ts`, `server/invitePreview.ts`, `TripCard`, `NextTripHero`,
  `InviteLandingScreen`). Not contracts but on the same wire: the app's `DiscoverDay` and the
  shared-day read (`SharedDayView`, `GET /api/saved-days/:id`) gain `description` and `tags`.
  `TripSummary` and `DiscoverDay` are in the public API's `GET /v1/trips` and
  `GET /v1/discover/playbooks`, so `openapi.json` is regenerated: `API_VERSION` 1.13.0 →
  **1.14.0** (minor: optional fields) and a new `API_FINGERPRINT`.
- Breaking? no: both fields are defaulted, so a payload from before them parses as "no description".

## 2026-10-11 — `Entitlement` gains `playbook.review`: leaving a review needs Plus or Premium (M42 part 8, ADR-071)

- **Added** `"playbook.review"` to `Entitlement` (`packages/contracts/src/entitlement.ts`), the
  fifth capability. It gates `PUT /api/saved-days/:id/reviews`, which now answers
  **402** `{ error, code: "review-not-entitled" }` to an account without it, the shape of
  `ai-not-entitled` and `collaborators-not-entitled`. Reading reviews and withdrawing your own stay
  open.
- Why: Mitchell, 2026-10-11 (M42 D3): reviews on Plus and Premium only, *"the cost keeps spammers
  out"*. Reviewing was free to every account before, so under ADR-071 the published versions that
  sell it gained it **in place**: `plus@v1`, `premium@v1`, `premium@v2` and the disabled
  `studio@v1`. `free@v1` did not. No holder or trial lost reviewing, and no new version, Stripe
  Price or data write was needed. `planVersions.noExtension.test.ts` lists each addition with
  ADR-071 and fails on any change to a published version it does not list.
- Consumers updated: `apps/web`: `server/entitlements/planVersions.ts` and its tests; the reviews
  route and `server/reviews.ts`; `lib/planCopy.ts` (`ENTITLEMENT_LABEL`, a `Record` over the enum);
  `/plans`' comparison gains a *Review playbooks* row; the shared day asks `useEntitled` (the
  assistant's plan read, generalised) and shows a free account *"Reviews are for Plus and
  Premium"* with a link to `/plans` where the form was. `packages/contracts/test/entitlement.test.ts`.
  Not on the public API: entitlements are not in `openapi.json` and the reviews route is `planned`
  in `exposure.ts`, so no `API_VERSION` or `API_FINGERPRINT` change.
- Breaking? yes, for a free account's review write only: it was 200 and is now 402. No migration;
  reviews already written by free accounts stay and still show.

## 2026-10-11 — `ActivityTag` has thirteen values: twelve categories and one modifier (M42 part 1, ADR-070)

- **Added** nine values to `ActivityTag` (`packages/contracts/src/activity.ts`), appended after the
  existing four: `drinks`, `nightlife`, `museum`, `sight`, `beach`, `shopping`, `show`, `tour`,
  `wellness`. No existing key was renamed, removed or reordered.
- **Added** `ActivityTagModifier` (`ticketed`) and `ActivityTagCategory` (the other twelve, in
  contract order), both derived from `ActivityTag` (`.extract` / `.exclude`), so every consumer
  reads one definition of which tag is which.
- Why: four tags, two of them on nearly every trip, could not say what a trip is like, and
  `ticketed` is a property of a stop rather than a kind of one (ADR-070). Appending keeps every
  stored stop's first tag, which spend charts file it under, where it was.
- **Behaviour change, no shape change: spend charts chart categories only.** *Spend by tag*'s
  slices and *Spend by day*'s stacks (`SpendSeriesKey`, now `ActivityTagCategory | "untagged"`)
  no longer have a Ticketed series. A stop tagged only `ticketed` is now charted as **Untagged**,
  and a stop tagged `ticketed` with a category is charted under that category. *Spend by day*
  filtered to Ticketed stacks those stops by category. The label of `meal` is now *Food*.
- Consumers updated: `packages/pages` (`TAG_LABEL`, `spendSeries.ts`, the spend-by-tag preset's
  text and keywords, `chartPayloads.ts`); `apps/web` (`lib/activityTags.ts`: chip classes and the
  editor's two picker groups; `spendColors.ts`; nine `tag-<key>` colour tokens in `globals.css`;
  the simulated model's topic words); `packages/fixtures` (the Japan fixture re-tagged so every
  tag is on a stop, and its expected counts). The assistant's tools and content bundles take the
  enum from the contract and needed no edit. The enum is in the public API's stop and filter
  schemas, so `openapi.json` is regenerated: `API_VERSION` 1.12.0 → **1.13.0** (minor: additive
  values) and a new `API_FINGERPRINT`.
- Breaking? no for stored data: every value that parsed still parses, events stay at version 1,
  and no row is rewritten. A public API client with an exhaustive switch over the tag values will
  now meet values it does not know; that is the additive change the minor bump announces.

## 2026-10-10 — `ActivityMoved.fromDayId` and `TripDetail.parkedFrom`: a parked stop knows which day it left (M41 D6)

- **Added** `fromDayId: uuid | null`, optional, to `ActivityMovedV1`'s payload
  (`packages/contracts/src/activity.ts`). The decider stamps it from state: the day the stop was on,
  or, for a stop already parked, the day it left before. It is never sent by a client, and
  `MoveActivity` is unchanged. Undo, redo and revert (`diff.ts`) write the target state's origin, so
  ⌘Z puts back *"From Day N"* with the stop. It is still version 1: absent on every stored
  envelope, and absent reads as `null`.
- **Added** `parkedFrom: Record<activityId, dayId>`, optional, to `TripDetail`
  (`packages/contracts/src/detail.ts`), and to `TripState` in the domain. Replay takes each move
  onto the rack as it says: a `fromDayId` sets the entry, and none clears it. A move onto a day, a
  removal, or a removed origin day drops it. A move written before this change names none, so the
  rack never names a wrong day. `tripStatesEqual` compares it, so the diff and the rebuild check see
  it. *(Corrected after part 3 merged, on review: undo's diff wrote `null` and dropped the origin,
  and equality did not compare it, so nothing noticed.)*
- Why: the rack said who parked a stop but not where it came from (candidate *"A parked stop
  remembers which day it came from"*, 2026-09-22). D6 chose to read the origin from the log rather
  than store a field on the activity, and the moves' own `fromDayId` is that read.
- Consumers updated: `packages/domain`: `decide.ts`, `evolve.ts`, `diff.ts`, `detail.ts`,
  `hydrate.ts` (an unparsed doc without the key hydrates to `{}`). `apps/web`: the rack's cards
  read *"From Day N"* (`TripBoardScreen.tsx`, `UnscheduledRack.tsx`). The public trip read carries
  the new field, so `openapi.json` is regenerated: `API_VERSION` 1.11.0 → **1.12.0** (minor:
  additive) and a new `API_FINGERPRINT`.
- Breaking? no. Both fields are optional; no migration and no event rewrite. A `trip_details.doc`
  written before this change has no `parkedFrom`, and reads as none until its trip next changes.

## 2026-10-10 — `AdminRevokeGrantInput`: the operator's revoke body is parsed, and a grant id is a uuid

- **Added** `AdminRevokeGrantInput` (`packages/contracts/src/entitlement.ts`): `{ grantId: uuid }`, the
  body of `DELETE /api/admin/grants`, beside the `AdminGrantInput` its `POST` already parsed.
- Why: the route checked the body by hand (`typeof grantId === "string"`), the one admin write not
  going through a contract schema (external audit, 2026-10-09). The hand check also let a non-uuid
  string reach `entitlement_grants.id`, a `uuid` column, where Postgres's cast failed and the route
  answered **500** instead of the caller's **400**. It now answers `400 invalid-grant-id` with the
  Zod `issues`, the same shape as the `POST`'s `invalid-grant`.
- Consumers updated: `apps/web` — `app/api/admin/grants/route.ts` parses with it;
  `server/entitlements/admin.int.test.ts` covers the non-uuid id. The console
  (`components/admin/AccountGrants.tsx`) already sends only ids it listed, and reads the status, not
  the body, so it is unchanged. Not on the public API (`exposure.ts`: `admin/grants` is `planned`),
  so no `openapi.json`, `API_VERSION` or `API_FINGERPRINT` change.
- Breaking? no — every id the console sends is a uuid; only a request that was already a 500 changes.

## 2026-10-10 — A pending stop is in no `time-overlap` conflict (design feedback #8)

- **No schema changed shape, and `openapi.json` did not either** — so no `API_VERSION` or
  `API_FINGERPRINT` change. **What changed is which `Conflict`s exist:** `detectConflicts`
  (`packages/domain/src/trip/conflicts.ts`) emits no `time-overlap` for a pair where either stop
  has `kind: "pending"`. `TripDetail.conflicts` — the stored projection, every read of it, the
  client's predicted detail, `GET /v1/trips/{tripId}` and the playbook-applications `warnings`
  derived from it — no longer carries one. Confirming the stop (`planned` or `transit`) brings the
  conflict back under the same id.
- **Dismissals:** marking a stop pending stops its overlap being detected, so a dismissal of that
  overlap lapses (`ConflictUndismissed`, KI-14) like any other; confirming the stop shows the
  conflict again, undismissed. `DismissConflict` on such an overlap while the stop is pending is
  refused `conflict-not-found`, because there is nothing to dismiss.
- **Stored projections:** `trip_details.doc` is rebuilt from the log by the new rule (rebuild
  equals stored, invariant 2). A doc projected before this change keeps its pending overlaps until
  the trip's next command re-projects it; nothing is migrated. Replay of the log is unaffected —
  no event changed, and `ConflictUndismissed` is only ever emitted by the decider.
- Why: Mitchell, 2026-10-10 — *"Pending events shouldn't be an overlap till they are no longer
  pending,"* first applied to the board only, then decided for the conflict list and counts too.
  ADR-055 amended.
- Consumers updated: `apps/web` — the board's own pending filter in `lenses/overlapData.ts`
  (`overlapsForDay`, `badgeableConflictSubjects`) is removed as redundant; the e2e walks that build
  an overlap from stops created in the editor (whose default kind is Pending) now pick Planned.
  Every other reader (conflicts chip and sheet, `ConflictBanner`, Home's hero count, the stop
  editor's list, the assistant's context and read tools, `@tc/pages`' `open` primitive, the public
  API) reads `TripDetail.conflicts` and needed no change.
- **Breaking?** No for any shape or stored data. **Yes for meaning:** a caller that read a
  `time-overlap` naming a pending stop no longer gets one.

## 2026-10-10 — `notApplied` on the /ask stream: a turn whose every write was refused says why

- **Added** (`assistant.ts`): a sixth `AskStreamShape` member, `{ notApplied: { skipped: string[] (≥ 1, each
  non-empty) } }`. A planning turn that called write tools and had every one refused when resolved
  against the trip has no proposal, and used to end on the model's own prose — which could say the
  changes were made. Its final chunk now carries the server's reasons instead (deduplicated). The
  one-outcome rule covers it like the others.
- Why: 2026-10-10, a preview trip deleted by *Reset to demo data* and left open: three turns, six
  writes each refused `trip-deleted`, nothing changed and nothing said. `/ask` now also refuses a
  deleted trip at admission (409 `trip-deleted`, not a contract type — a refusal code beside
  `demo-trip-unsupported`).
- Consumers updated: `apps/web` — `askAssistant` (`apiClient.ts`) maps it to a `not-applied` event, and
  `useAskThread` appends *"Nothing was changed: …"* to the answer.
- Breaking? no — an older client drops the unrecognised chunk, as it would before.

## 2026-10-09 — The assistant suggests: `suggested` on the /ask stream, `via` on suggestions and their origin (M40 part 3, ADR-067); Public API 1.11.0

- **Added** (`assistant.ts`): a fifth `AskStreamShape` member, `{ suggested: AssistantSuggested }`,
  with `AssistantSuggested { suggestionId, changeCount (≥ 1), snapshotId: uuid | null,
  snapshotName: string | null, snapshotSkipped?: string, skipped: string[] (default []) }`. `skipped`
  is the proposal's own — what the resolver could not match to the trip — carried across because it
  is in no stored change and the chat note is the only place it is said. A planning turn whose proposal has more
  than one command and no inserts is stored as ONE suggestion and its final chunk carries this
  instead of `proposal` (decision 4); one-command and insert turns keep `proposal` (decision 5). The
  one-outcome rule covers it: `{ proposal, suggested }` is refused. The empty branch stays strict.
- **Added** (`assistant.ts`): `AssistantProposal.notSuggested?: string` (non-empty). Set when a
  multi-change proposal could not be stored (a suggestion cap, more than 50 changes, a command no
  suggestion may hold such as `DismissConflict`, a change the dry run refused, a throw) and comes back
  as the ordinary card instead, saying which. Nothing is stored then, the snapshot included. Each
  planning turn's ending is logged as `ai.ask.outcome` (`card` / `suggested` /
  `notSuggested:<code>`), a log line and a metric, not a contract.
- **Added** (`history.ts`): `SuggestionVia = enum ["assistant"]`, and an optional `via` on the
  `Origin` members `suggestion` and `suggestions` — on `suggestions` only when every accepted change
  came via the assistant. History reads *"Suggested by Ana, via the assistant"*. Here rather than in
  `suggestion.ts` because `suggestion.ts` imports `trip.ts`, which imports `history.ts`.
- **Added** (`suggestion.ts`): optional `SuggestionChange.via`, repeated from the suggestion like
  `note`; absent for a person's own draft. Stored in `trip_suggestions.via` (migration 0046, nullable,
  no CHECK — no enum column in this schema has one).
- Why: ADR-067. A big assistant change is reviewed on the board (ghosts, the chip, *Accept all*),
  survives a reload, and is seen by every editor. Editors and the owner may now create suggestions
  (decision 1); an assistant suggestion is exempt from the 50-per-author cap but not the 200-per-trip
  cap (decision 3).
- Consumers updated: `server/ai/suggestProposal.ts` (new) and `handleAskRequest` (the stream's
  `finish` chunk is swapped one stage downstream, `suggestOnFinish`, because `messageMetadata` is
  synchronous); `server/suggestions/` (`create`, `shared`, `resolve`, `accept`); `apiClient`
  (`AskEvent` `suggested`); the board's ask handler (re-reads the suggestion list); `Transcript`,
  new `SuggestedNote`, `ProposalCard` (`notSuggested`); `SuggestionsChip` and `HistoryPanel`
  (`withVia`); `lib/suggestionOverlay` (`Ghost.via`); the eval grader (`reviewedChanges`) and replay
  lane; `openapi.json` regenerated, `API_VERSION` 1.10.0 → 1.11.0 (minor: `via` is an optional
  property on the v1 `Origin` schemas).
- Breaking? No. Additive only. An older client drops a `suggested` chunk as an unknown outcome, so
  it shows the turn's prose without a card; the suggestions are still on the board.

## 2026-10-09 — `TripSnapshot`: named snapshots of a trip (M40 part 2)

- **Added** (`snapshot.ts`): `TripSnapshot { id, tripId, seq, name, createdBy, createdAt }`,
  `TripSnapshotsResponse { snapshots }` (newest first), `CreateSnapshotInput { name }`,
  `RenameSnapshotInput { name }` and `SNAPSHOT_NAME_MAX` (80). A name is trimmed, then 1–80
  characters; `trip_snapshots`' CHECK (migration 0045) holds the same bound. Deleting takes no body,
  so it has no schema.
- Why: M40 D4 and D5. A snapshot labels a position in the trip's log so a person can get back to it
  without scrolling History. It is a CRUD row, **not an event**, and occupies no `seq`. Restoring
  one is the existing `RevertToState { toSeq: seq }`, so no command or event changed, and the
  restore route answers the command routes' `{ detail, history }`.
- Consumers updated: `server/snapshots/` (the module and its status table), the routes under
  `api/trips/[tripId]/snapshots/`, `server/public-api/exposure.ts` (three `planned` lines),
  `apiClient` (`fetchTripSnapshots`, `saveTripSnapshot`, `renameTripSnapshot`,
  `deleteTripSnapshot`, `restoreTripSnapshot`), `mocks/handlers.ts`, and the History panel's
  `SnapshotList`.
- Breaking? No. Additive only.

## 2026-10-09 — Accept all is one batch: `Origin` `suggestions`, `AcceptSuggestionChangesInput` (M40 part 1); Public API 1.10.0

- **Added:** an `Origin` member (`history.ts`), `{ kind: "suggestions", changes: { suggestionId,
  changeId }[], authorIds: string[] }`, each list at least one long. It marks several changes
  accepted as ONE batch (M40 D1): the changes in the order they were replayed, and every author
  once, so History can read *"Accepted 7 suggestions from Sam and Ana"* (D3). `suggestion` stays,
  for a single accept and every stored envelope.
- **Added:** `AcceptSuggestionChangesInput` (`suggestion.ts`), `{ changeIds: uuid[] }`, 1 to
  `SUGGESTION_ACCEPT_MAX` (200, the trip's own cap on open changes), each named once. The body of
  `POST /api/trips/:id/suggestions/changes/accept`, which answers `{ changes: SuggestionChange[] }`
  like the single-change route, or a refusal whose body now also carries `changeId`, the change it
  is about. All or nothing: a refusal accepted nothing.
- Why: M40 D1–D3. *Accept all* was a client loop of single accepts, so N changes were N History
  entries and N undos, and a refusal halfway kept what had landed.
- Consumers updated:
  - `packages/domain/src/trip/history.ts`: `suggestions` is `user` in the undo stack; its
    description is the count, *"Accepted N suggestions"* (names are the client's).
  - `apps/web/src/server/suggestions/accept.ts` (new) and the route; `SuggestionError.changeId`
    and `refused` carry the named change.
  - `apiClient.acceptSuggestionChanges`, `useTripSuggestions.acceptMany`, `SuggestionsChip` (one
    call, an "Accepting…" state), `HistoryPanel` (adds *"from Sam and Ana"* once the names land),
    the MSW handlers, and `e2e/suggester.spec.ts`.
  - The public API embeds event `origin`, so `openapi.json` was regenerated, `API_VERSION` moved
    1.9.0 → 1.10.0 (minor, additive, as `suggestion` was in 1.4.0) and `API_FINGERPRINT` is new.
    No `/v1` endpoint was added.
- Breaking? No. The union member is additive and every stored `origin` still parses. A client on
  an old bundle meets the unknown origin only after someone uses the new *Accept all*. That bundle
  parses history and command outcomes strictly, so on a trip with a `suggestions` batch a stale tab
  fails to parse those responses until it is reloaded. This is the same exposure `suggestion` had
  in 1.4.0.

## 2026-10-08 — `PreferencesResponse.defaultColor`: Account draws the colour trips derive (M38 part 4)

- **Added:** `PreferencesResponse` (`identity.ts`), `{ preferences: UserPreferences, defaultColor:
  PersonColor.nullable().default(null) }` — what `GET` and `PATCH /api/account/preferences`
  answer. `defaultColor` is `defaultPersonColor(userId)` for the session's user: the colour a trip
  gives someone whose `color` is `null`, before any clash on that trip shifts it.
- Why: with no colour stored, every trip drew the derived colour and Account (the header chip and
  the Profile preview) drew slate, because the UI may not import `@tc/domain` to derive it
  (invariant 6). #359 self-review.
- **Beside `preferences`, not inside `UserPreferences`**, for the reason `isAdmin` is: nobody chooses
  it, and `UpdateUserPreferences` is a partial of `UserPreferences`, so a field there would be one
  a PATCH could name. A patch naming only `defaultColor` is refused as empty (pinned in
  `identity.test.ts`). `isAdmin` stays outside this schema, as before.
- Consumers updated: `server/access/personaColors.ts` (`defaultColorFor`, the domain function of
  the id — not `users.ts`, which is Identity and may not import the planning domain,
  `identity-knows-no-trips`), the preferences route (both verbs), `apiClient` (`fetchPreferences` parses the schema and keeps
  `isAdmin` beside it; `updatePreferences` parses it and returns `preferences`, as before),
  `PreferencesProvider` (`defaultColor`, `useShownColor`), `AccountMenu` and `ProfileSection`
  (`color ?? defaultColor`). The swatch picker still checks only a stored choice.
- Breaking? No. `defaultColor` defaults to `null`, so an older server's `{ preferences }` parses;
  the chip then draws slate, as it did.

## 2026-10-07 — `colorShifted`: a member's `color` is the trip's, resolved on the server (M38 part 4)

- **Added:** `MemberPersona.colorShifted` (`trip.ts`), `z.boolean().default(false)`, so
  `TripMemberProfile` and `TripSummaryMember` both carry it; and `PreviewPerson.colorShifted`
  (`invitePreview.ts`), the same. True only when the person stored a colour and this trip shows a
  different one, because someone earlier in join order chose it first. It drives the "you're ochre
  on this trip" tooltip (design open question 4).
- **Changed (meaning, not type):** `MemberPersona.color` and `PreviewPerson.color` are now the
  colour to RENDER on that trip, not the stored choice: `resolveTripColors` over the trip's members
  in join order, owner first (D3). The server always fills it; a person who stored none gets
  `defaultPersonColor(userId)` inside the resolver (open question 3). The type stays
  `PersonColor.nullable()` (defaulting to null on `MemberPersona`) so a payload from before this
  parses. The stored choice is read, never written.
- **Removed:** the `Persona` type from `@tc/domain` (`trip/personas.ts`). Nothing imported it, and
  the UI may not import the domain (invariant 6). `resolveTripColors` and `defaultPersonColor` stay.
- Why: M38 D3. The UI cannot resolve a clash itself — invariant 6 keeps `@tc/domain` out of
  components, and the invite preview carries no user ids to resolve by — so the server resolves
  wherever a trip's members are sent with personas.
- Consumers updated:
  - `server/access/personaColors.ts` (new, pure): `withTripColors`, which runs the resolver over one
    trip's members and sets `color` and `colorShifted`. Its own module so `demoTrip.ts` can use it
    without reaching `db/client`.
  - `withProfiles` (`TripAccess`, the member routes, the invite preview) and `withListedMembers`
    (`GET /api/trips`, per trip) apply it. The invite preview copies `color` and `colorShifted`
    from `withProfiles`, which resolved them before the ids are dropped. The `/demo` roster is
    resolved the same way.
  - `@tc/factories`' `tripMemberProfileFactory` and `tripSummaryMemberFactory` default
    `colorShifted: false`; test literals typed as either carry it.
- Public API: unchanged. `GET /v1/trips` members carry no persona at all (entry below), and
  `openapi.json` is byte-identical to 1.9.0.
- Breaking? no. `colorShifted` is defaulted, and `color` keeps its type; a client that read
  `color` as the stored choice now reads the trip's colour, which is what it should render.

## 2026-10-07 — `TripSummaryMember`: Home's cards name their people (M38 part 4)

- **Added:** in `trip.ts`:
  - `MemberPersona`: `displayName`, `avatar` and `color`, each nullable and defaulting to null.
    `TripMemberProfile` (`access.ts`) now spreads it in place of its own three copies; its shape
    is unchanged.
  - `TripSummaryMember`: `TripMember` plus `name` (the sign-in name, nullable, default null) and
    `MemberPersona`. No `email`: a card is read by everyone on the trip.
- **Changed:** `TripSummary.members` is `z.array(TripSummaryMember)` (was `TripMember`).
  `StoredTripSummary` keeps `members: TripMember[]`, so the `trip_summaries` projection and
  `projectTripSummaries` are untouched.
- Why: M38 part 3 item 4. A card's initials came from the member's id handle, because the list
  carried no name. **Not a name in a planning read model:** `TripMember` stays planning's, and the
  persona is overlaid at the list's read boundary from `users`, the way the granted members and
  `travelling` already are (ADR-026, ADR-065). That is why it is a separate schema rather than a
  wider `TripMember`.
- Consumers updated:
  - `withListedMembers` (`server/access/members.ts`) is the app's trips-list member overlay:
    `withEffectiveMembers` (granted members and who is travelling, batched) plus one `users` read
    for every member on the page, run together. `GET /api/trips` calls it; the statement count is
    constant at 4 (was 3), per M37 D5. `GET /v1/trips` calls `withEffectiveMembers` alone (3
    statements, as before); the two routes' copies of the merge are gone.
  - `withProfiles` and the list share one `personaOf`, which re-validates the stored keys.
  - `TripCard` and `NextTripHero` needed no change: they already pass the member to
    `displayNameFor`, which now finds a name on it.
  - `@tc/factories` gains `tripSummaryMemberFactory`, and `tripSummaryFactory` uses it. Home's test
    literals build members with it.
- Public API: **unchanged — `/v1` does not name co-members** (Mitchell's decision 2026-10-07). A
  token is a third party's, and the trips list is the read that would tell it who else is on every
  trip at once. `GET /v1/trips` declares its own item schema, `TripSummary` with
  `members: TripMember[]` (`app/api/v1/trips/route.ts`), and its handler builds members with no
  persona rather than relying on a parse to strip one (the wrapper sends what the handler
  returned). The regenerated `openapi.json` is byte-identical to what 1.9.0 published, so
  `API_VERSION` stays 1.9.0 and `API_FINGERPRINT` stays `bf7a4438…2038`. (An earlier commit on
  this branch had bumped it to 1.10.0 with the names in; that never shipped.)
  `GET /v1/trips/:id/members` still returns `TripMember` only.
- Breaking? no. Every new field is defaulted, so a summary from before parses.

## 2026-10-07 — `TripPreview`: the trip as an invite's holder sees it before joining (M38 part 3)

- **Added:** `invitePreview.ts`, exported from the index: `TripPreview` and its parts
  `PreviewDay`, `PreviewStop`, `PreviewPlace` and `PreviewPerson`. Every object is `.strict()`.
  - `TripPreview`: `name`, `startDate`, `endDate`, `days` in trip order, `people` (min 1) and
    `total` (`Money`).
  - `PreviewDay`: `date`, `city` (by `cityFor`), `stops`.
  - `PreviewStop`: `title` and `location` (`PreviewPlace`, nullable). `PreviewPlace` is the part of
    `Location` the read-only map reads: `name`, and optional `city`, `lat`/`lng` and `precision`.
    A type assertion (`StopsTheMapCanDraw`) holds a `PreviewStop` assignable to
    `Pick<SavedStop, "title" | "location">`, so part 5 can hand it to `SharedDayMap`.
  - `PreviewPerson`: `name`, `avatar`, `color`, `travelling`. There is **no user id**, as there is
    none in `InviteLanding` (ADR-027). `people` is in join order, which is the order a colour
    clash is resolved in (D3).
- Why: M38 D4 and D6. An invitee sees the dates, the route, the map, who is going and the trip's
  total before accepting. Per-person amounts and per-stop costs stay hidden, and no schema here
  has a field that could carry one. The route's parse throws on a key it does not name.
- Consumers updated: new `GET /api/invites/:token/preview`
  (`app/api/invites/[token]/preview/route.ts`), composed by `server/invitePreview.ts`. `total` is
  `TripDetail.tripCostTotal` after `overlayMembers` (the board's recost for the effective
  travellers), so it includes the backlog, as the board's total does. `exposure.ts` lists the
  route as planned-undecided, beside its siblings. Nothing in the UI reads it yet (part 5).
- Public API: unchanged. Nothing is published under `/v1`.
- Breaking? no. These schemas are new.


## 2026-10-07 — personas: `AvatarKey`, `PersonColor`, and who a person is on a trip (M38 part 2)

- **Added:** in `identity.ts`:
  - `AvatarKey`: a closed enum of twelve glyph keys (M38 D1, no uploads).
  - `PersonColor`: a closed enum of eight palette keys (D3). These are token names, never hex.
  - `UserPreferences` gains `avatar` and `color`, each nullable and defaulting to null, and
    `publicDisplayName`, a boolean defaulting to false (D2). `UpdateUserPreferences` takes all
    three through its existing `partial()`.
- **Added:** `TripMemberProfile` (`access.ts`) gains `displayName`, `avatar` and `color`, each
  nullable and defaulting to null. They are the member's stored choices. A per-trip colour shift
  (D3) is applied at render time and is never part of this record.
- Why: M38. A trip surface can now name a person by the name they chose. `lib/displayName.ts`
  called this the "one-field follow-up". People can also be told apart by avatar and colour.
  The opt-in decides whether the public library may print the chosen name.
- Consumers updated:
  - **Migration `0044_personas`** adds `users.avatar`, `users.color` and
    `users.public_display_name` (not null, default false).
  - `server/users.ts` reads and writes the three columns and re-validates the keys on read.
    Toggling the opt-in clears the author cache, as a display-name change does.
  - `withProfiles` fills the new member fields.
  - `server/playbooks.ts` selects `display_name` only when `public_display_name` is set, in both
    `ownerNames` and `publicNamesOf`. A library page therefore shows the sign-in name's short form
    until its owner opts in.
  - `@tc/factories`' `tripMemberProfileFactory`, the demo roster and test literals now carry the
    defaults.
- Public API: unchanged. Neither schema is published under `/v1`, and the OpenAPI fingerprint
  test passes as it was.
- Breaking? **No.** Every new field is defaulted, so a body from before parses. Migration
  `0044` opts in everyone who already had a display name (Mitchell, 2026-10-08), so no public
  name changes at deploy. A display name chosen from now on starts private (D2). The referral
  link's preview card follows the same rule.

## 2026-10-07 — `TripSummary.ideaCount`: a trip with only ideas is not blank

- **Added:** `TripSummary.ideaCount`, `z.number().int().nonnegative().default(0)`, in `trip.ts`:
  how many activities are in the trip's backlog. `StoredTripSummary` omits it, as it omits
  `stopCount`: the projection does not store it.
- Why: PR #351 review (M37 D6). The trip header's *Add stop* puts its stop in the backlog, so a
  trip built only that way has zero stops and is still not a blank trip. "Unplanned" is now zero
  stops **and** zero ideas; a trip with ideas only reads "N ideas, none on a day yet" and keeps
  its cost line and status badge.
- Consumers updated: `LISTED_SUMMARY` (`server/projections.ts`) derives it in SQL from
  `trip_details.doc` with the same strict, silent jsonpath as `stopCount` (`strict $.backlog[*]`).
  `TripCard`, `NextTripHero` and `UnplannedTrip` read it. `@tc/factories`' `tripSummaryFactory`
  defaults it to 0.
- Public API: `GET /v1/trips` items gain `ideaCount`, in the same unreleased 1.7.0 → 1.8.0 bump as
  `cover` (below). 1.7.0 shipped on `main` without it — its review fix missed that merge — so it is
  documented here, not in the 1.7.0 entry. `API_FINGERPRINT` and `openapi.json` regenerated.
- Breaking? no. Defaulted, so a summary from before it parses as 0.

## 2026-10-06 — `DiscoverDay.cover` and the shared day's `cover`: a playbook day can have a cover photo

- **Added:** `DiscoverDay.cover: TripCover.nullable().default(null)` (`apps/web/src/lib/playbooks.ts`,
  the app-local card shape that `GET /v1/discover/playbooks` publishes). `GET /api/saved-days/:id`
  answers `cover` (a `TripCover`, or null) on its envelope beside `publishedAt`, and
  `SharedDayView` carries it. Not a field on `SavedDay`: `SavedDay` is the library's content and
  every owner read, and the cover is read beside the day the way `publishedAt` is.
- **Reused, not added:** `TripCover`, `CoverCandidate`, `CoverSearchResponse`, `SetCoverBody` and
  `TripCoverResponse` serve the saved day's cover routes as they are. Their docstrings in
  `cover.ts` now name both routes; no schema moved.
- Why: M37 part 5. A cover is Community CRUD in a side table, `saved_day_covers` (migration
  `0043`), set and cleared by the day's author only. A moderated, private or deleted day hides its
  cover with it: every read reaches the table only through a day it may already show.
- Consumers updated: `server/playbooks.ts` LEFT JOINs `saved_day_covers` into Discover's three
  reads (`discoverDays`, `discoverPage`, `publishedDaysPage`), so Discover, a city or country page
  and a profile carry the cover with no new statement. `sharedDayRead` and the cached
  `dayPageView` read it beside the day. `apiClient.fetchSavedDay` parses it, absent as null.
  New internal routes `GET`/`PUT`/`DELETE /api/saved-days/:id/cover` and
  `GET /api/saved-days/:id/cover/search` speak the existing cover schemas. Web test builders of
  `DiscoverDay` and `SharedDayView` carry `cover: null`.
- Public API: `GET /v1/discover/playbooks` items gain `cover`, published as **required and
  nullable** (null for a day with none): the server sends it on every card, so `discover.ts`
  overrides the app schema's default rather than documenting the field as optional (PR #354
  review). `API_VERSION` 1.8.0 → 1.9.0 (additive), `API_FINGERPRINT` and `openapi.json`
  regenerated. `CollectionDef`'s item schema accepts any input type, so an item with a defaulted
  field anywhere in it can be declared — still needed after the override, because `TripCover.alt`
  is itself defaulted. The cover routes are `planned` in `exposure.ts`, not published;
  `GET /v1/playbooks/{id}` (a `SavedDay`) is unchanged.
- Breaking? no. In the app, `cover` is defaulted, so a card from before it parses as null; on v1
  it is a new field.

## 2026-10-06 — `TripCover`, `CoverCandidate` and `TripSummary.cover`: a trip can have a cover photo

- **Added:** `cover.ts`, exported from the package root:
  - `CoverUrls` (`raw`, `regular`, `small`), `CoverCandidate` (one Unsplash search result: `id`,
    `urls`, `alt`, `photographerName`, `photographerUrl`, `photoPageUrl`, `downloadLocation`),
    `CoverSearchResponse` (`{ results }`) and `SetCoverBody`
    (`{ candidate }`);
  - `TripCover` (`unsplashId`, `urls`, `alt`, `photographerName`, `photographerUrl`,
    `photoPageUrl`) and `TripCoverResponse` (`{ cover }`, nullable);
  - `unsplashCreditHref(url)` and `UNSPLASH_HOME`: a credit link with
    `utm_source=caesura&utm_medium=referral`, falling back to Unsplash's home page for anything
    not https on `unsplash.com`. For the card, the hero, the picker and (part 5) the day page.
- **Added:** `TripSummary.cover: TripCover.nullable().default(null)`. `StoredTripSummary` omits it:
  the projection does not hold it.
- URLs are strings, not `.url()`: the offline fake serves same-origin paths. Which hosts are
  acceptable is checked by the server when a cover is set.
- Why: M37 D1–D3. A cover is trip metadata, not an event: a CRUD side table `trip_covers`
  (migration `0042`), hotlinked from Unsplash's CDN, with the credit stored beside it so no page
  view asks Unsplash anything.
- Consumers updated: `LISTED_SUMMARY` (`server/projections.ts`) LEFT JOINs `trip_covers` into the
  listing query, so `GET /api/trips` and `GET /v1/trips` carry it with no new statement. New
  internal routes `GET`/`PUT`/`DELETE /api/trips/:id/cover` and `GET /api/trips/:id/cover/search`
  speak the new schemas. `@tc/factories`' `tripSummaryFactory` defaults `cover: null`. No UI reads
  it yet (part 4).
- Public API: `GET /v1/trips` items gain `cover` (and `ideaCount`, above). `API_VERSION` 1.7.0 →
  1.8.0 (additive), `API_FINGERPRINT` and `openapi.json` regenerated. The cover routes are
  `planned` in `exposure.ts`, not published.
- Breaking? no. `cover` is defaulted, so a summary from before it parses as null.

## 2026-10-06 — `TripSummary.dayCount` and `stopCount`: the card knows the trip's length

- **Added:** `TripSummary.dayCount` and `TripSummary.stopCount`, each
  `z.number().int().nonnegative().default(0)`, in `trip.ts`. `StoredTripSummary` omits both, as it
  omits `endDate`: the projection does not store them.
- What a stop is: an activity placed on a day — the sum of `days[].activityIds`. The backlog is
  not counted. An idea parked there is not on the plan, and a trip with no days is not "3 stops".
- Why: M37 D5 and D6. Home's card says the trip's length, and a trip with no days and no stops
  gets a designed empty state. The card reads only what the list returns, so both are on the
  summary rather than fetched per card.
- Consumers updated: `LISTED_SUMMARY` (`server/projections.ts`) derives both in SQL from
  `trip_details.doc` alongside `endDate`, so `GET /api/trips` and `GET /v1/trips` carry them with
  no new query, column or migration. `TripCard` and `NextTripHero` read "dates · N days · M stops",
  and a trip with no stops on its plan gets the designed unplanned state (M37 D6).
  `@tc/factories` gains `tripSummaryFactory`. The web tests that hand-built a summary
  build it from that factory.
- Public API: `GET /v1/trips` items gain both fields. `API_VERSION` 1.6.0 → 1.7.0 (additive),
  `API_FINGERPRINT` and `openapi.json` regenerated.
- Breaking? no. Both are defaulted, so a summary from before them parses as 0 and 0.

## 2026-10-06 — `TripCommandUnit` and `CommandUnitKey`: a queued unit is applied once

- **Added:** `CommandUnitKey`, 1–64 characters of `[A-Za-z0-9_-]`, and `TripCommandUnit`,
  `{ key: CommandUnitKey, commands: BatchableCommand[] (≥1) }`, in `trip.ts` (ADR-066).
- Why: KI-5 residuals 1 and 2. The page's unload flush could not carry the unit already in flight,
  because the server could not tell a unit it had applied from a new one.
- Consumers updated: `POST /api/trips/:tripId/commands/batch` takes `{ units: TripCommandUnit[] }`
  as well as `{ commands }`. `POST /api/trips/:tripId/commands` reads an optional
  `Idempotency-Key` header, validated as `CommandUnitKey`. `apiClient` has `sendTripUnits`, and
  `sendTripCommand` takes `{ idempotencyKey }`. `TripProvider`'s sender, its `pagehide` flush and
  `queueDrain`'s `sendUnit` send every unit under its key. The MSW batch handler accepts `units`.
- Not in the public API: `openapi.json`, `API_VERSION` and `API_FINGERPRINT` are unchanged.
- Breaking? no. Both additions are optional, and a request without a key behaves as before.

## 2026-10-05 — `SharedTripView.travellerCount` may be 0

- **Changed:** `SharedTripView.travellerCount` is `.int().nonnegative()`, was `.int().min(1)`.
- Why: the owner can be not travelling (travellers spec D5), so `readShare` serves 0 once nobody
  is, and `GET /api/shares/:token` threw on its own `.parse` — a 500 for anyone holding the link.
- Consumers updated: `SharedTripScreen` shows W14's line ("Nobody is marked as travelling, so costs
  are priced for one person.") in place of "0 travellers". `fetchSharedTrip` parses the same schema.
- Not in the public API: `openapi.json`, `API_VERSION` (1.6.0) and `API_FINGERPRINT` are unchanged.
- Breaking? no. A wider range; every value that parsed before still parses.

## 2026-10-05 — `TripAccess.viewerId`: the access read says who is reading

- **Added:** `TripAccess.viewerId`, an optional non-empty string: the reader's own user id, as
  the server that authenticated the read knows it.
- Why: review of PR #335. The People section marked "You", and gave a member the menu on their
  own row (the only way to leave the trip), from `useSessionUser()`. Until that probe answered
  the row had no menu, and if the probe failed it never got one.
- Consumers updated: `GET /api/trips/:tripId/access` fills it when the reader is on the member
  list, so the demo visitor and an invite-link look get none. The `TripAccess` that
  `PATCH`/`DELETE …/members/:userId` answer with fills it with the writer. `PeopleSection` uses
  it for "You", falling back to the session. The MSW `makeTripHandlers` serves it (the owner by
  default, or `options.viewerId`).
- Also: `TripAccess.accessRev`'s doc now says what the People section does with it. The section
  orders reads by it, as the integer counter it is (W5), to refuse one older than it holds; the
  entry below said the section ignored it.
- Not in the public API: `TripAccess` is a BFF type, so `openapi.json`, `API_VERSION` and
  `API_FINGERPRINT` are unchanged.
- Breaking? no. The field is optional, and a client without it uses the session as before.

## 2026-10-05 — `TripAccess.accessRev`: the access read carries its own revision

- **Added:** `TripAccess.accessRev`, an optional opaque string. It is the same value the events
  poll reports as `TripEventsPage.accessRev`, read **before** the members and invites beside it,
  so it is never newer than they are.
- Why: KI-2026-10-05-g. `TripProvider` used the first poll's `accessRev` as its baseline, so an
  Access write between the page's load and that poll (an invite accepted inside the first 2s)
  was absorbed and never shown. The provider now seeds the baseline from the access read itself
  (travellers spec W22).
- Consumers updated: `GET /api/trips/:tripId/access` and the `TripAccess` that
  `PATCH`/`DELETE …/members/:userId` answer with fill it from `accessRevFor`. The demo trip
  serves none, and a failed rev read leaves it out. `TripProvider` adopts it on every access
  read it makes. `PeopleSection` ignores it.
- Not in the public API: `TripAccess` is a BFF type, so `openapi.json`, `API_VERSION` (1.6.0)
  and `API_FINGERPRINT` are unchanged.
- Breaking? no. The field is optional, and a client without it keeps the old first-poll
  baseline.

## 2026-10-05 — Who is travelling: `travelling` on members and invites, `travellerIds`; Public API 1.6.0

- **Added:** `TripMember.travelling`, an optional boolean. Absent means travelling (travellers spec
  D2). It is `.optional()`, not `.default(true)`: the domain folds members as `{ userId, role }`
  without parsing, so a parse-time default would make a stored projection differ from its
  rebuild (invariant 2). The one reader that decides what absent means is `travellerIds`.
  `TripMemberProfile.travelling` is the same field.
- **Added:** `TripInvite.travelling`, a boolean defaulted to `true` for a row or server from
  before it. `CreateInviteInput.travelling` is optional and **not** defaulted: absent means "preset
  from the role" (D3), which the server decides.
- **Added:** `SetTravellingInput { travelling }` and `ChangeRoleInput { role: InviteRole }`, both
  `.strict()`. They are the two bodies of the coming `PATCH …/members/:userId`. `ChangeRoleInput`
  can never name `owner` (D8, D9).
- **Added:** `TripEventsPage.accessRev`, an optional opaque string (D11), alongside
  `suggestionsRev`.
- **Changed (`costs.ts`):**
  - New `travellerIds(members)`: the members whose `travelling` is not `false`, in member order.
  - `stopHeadcount` and `stopTotal` keep their signatures. Their count argument is now documented
    as the **traveller** count, still floored at 1 (D5).
  - `stopPeople`'s second argument is the traveller ids: who "everyone" is when nobody is picked.
  - `balances(activities, memberIds, travellerIds)` gains a **required** third argument. Every
    member still gets a row and is never `former`, so a non-traveller can be Booked by (D7). An
    explicit pick of a non-traveller still charges them (D6).
- Why: a suggester who joined to advise doubled #314's per-person total. See
  `docs/specs/2026-10-05-travellers-and-people-panel-design.md` (task T1 of its plan).
- Consumers updated (to compile only; nothing counts travellers yet, so this is behaviour-neutral):
  - `packages/pages/src/macros/primitives/balances.ts`: both `balances` calls pass the member ids
    as the traveller ids. T5 switches them.
  - `apps/web/src/server/access/invites.ts`: `toDto` sets `travelling: true`. No column exists
    until T2, and a missing choice means travelling.
  - `apps/web/src/components/trip/TravelersPanel.test.tsx`: its `TripInvite` fixture gains the
    field.
  - Public API: `/v1` trip documents, members and invites now carry `travelling`, and the invite
    body accepts it. `openapi.json` was regenerated and `API_VERSION` moved to `1.6.0` (minor,
    additive) with a new `API_FINGERPRINT`. Until T2, the server ignores `travelling` on an invite
    body.
- Consumers wired (T3, no schema moved and `openapi.json` unchanged):
  - `PATCH /api/trips/:tripId/members/:userId` takes `SetTravellingInput | ChangeRoleInput` and
    answers with `TripAccess`, like the DELETE beside it. A body naming both fields is a 400.
  - The events poll fills `TripEventsPage.accessRev` for every reader except the demo trip.
  - `apiClient`: `setTravelling`, `changeMemberRole`, `removeMember`. `createTripInvite` already
    sent the whole `CreateInviteInput`, so `travelling` reaches the server unchanged.
  - Public v1 has no member mutations, so it gains no PATCH. Its members list and invite body
    already carried `travelling` from T1, and the server honours both since T2.
- **Changed (T5, prose only):** `COST_DOC` (`activity.ts`) says a stop nobody is picked for is
  priced for "every traveller on the trip", not "every member". `openapi.json` was regenerated
  and `API_FINGERPRINT` updated; `API_VERSION` stays `1.6.0`, the release this whole entry is.
  Every consumer of the cost rule now counts travellers: `lib/cost.ts`, the stop editor (*Who is
  in* lists travellers first, then "Not travelling"; Booked by lists every member), the
  calendar's city cards, the home "N travelers", every `@tc/pages` cost widget (`costOfStops`
  takes the member list and reads `travellerIds` itself), `cost.balances` and `person.share`
  (real traveller ids, replacing T1's member ids), and the assistant (`read_trip` reports
  `members` and `travellers`; `get_widget`'s `people` says who is travelling).
- Breaking? no for parsing: every new field is optional or defaulted, and every stored row still
  parses. `balances`'s new argument breaks a caller at compile time, on purpose. A default of
  "every member" would have silently kept the old split.
## 2026-10-05 — `NearbyStop` and `NearbyStopsResponse` (M34)

- **New file `nearbyStops.ts`:** `NearbyStop`, `NearbyStopsResponse` and `NEARBY_STOPS_MAX` (40).
  - `NearbyStop` is a stop from another person's published day, offered in the add-stop sheet:
    `title`, `location` (required), `kind` (the current `ActivityKind`, not
    `StoredActivityKind`, because the server has already read the row through `SavedStop`),
    `tags`, `lengthMinutes` (null with no time window), `savedDayId`, `savedDayName`,
    `playbookCount` (published days carrying the same stop) and `distanceKm` (null when not
    ranked by distance).
  - `NearbyStopsResponse` is `{ stops }`, at most `NEARBY_STOPS_MAX`.
- Why: M34 replaces the add-stop sheet's `add-stop-suggestions` placeholder with stops from the
  public library. Named "nearby stops" rather than "suggestions" because a suggestion is
  already ADR-064's pending change (M34 D14).
- Consumers updated: `apps/web` only — `server/nearbyStops.ts`, the new internal route
  `GET /api/trips/[tripId]/nearby-stops` (registered `PLANNED` in `exposure.ts`, so no `/v1`
  endpoint and no `openapi.json` change), `lib/apiClient.ts`'s `fetchNearbyStops` and
  `mocks/handlers.ts`' `makeNearbyStopsHandler`. The sheet reads it in M34 part 3.
- Breaking? no. A new file; nothing existing changed.

## 2026-10-03 — The `suggester` role, and suggestions as a contract (ADR-064); Public API 1.4.0, then 1.5.0

- **Added:** `suggester` to `TripRole` (now `viewer, suggester, editor, owner`, least-privileged
  first) and to `InviteRole` (now `viewer, suggester, editor`).
- **Added:** an `Origin` member, `{ kind: "suggestion", suggestionId, changeId, authorId }`. It
  marks an accepted suggestion: the envelope's actor is the reviewer, and the author survives
  only here.
- **Added:** `TripEventsPage.suggestionsRev`, an optional opaque string. It is the role-scoped
  revision of the suggestions this caller may see (spec W6).
- **New file `suggestion.ts`:** `SuggestionChangeStatus`, `SuggestionChange`,
  `TripSuggestionsResponse`, `CreateSuggestionInput` and `ResolveSuggestionChangeInput`.
  - `SuggestionChangeStatus` is `pending, accepted, dismissed, withdrawn, expired`. `expired`
    is a change left pending past the server's 90 days (`SUGGESTION_TTL_DAYS`; Mitchell,
    2026-10-03, spec W61). Nobody decided it.
  - `SuggestionChange.dependsOn` also names the earlier changes that target a day or stop this
    one removes (W59), not only those that created what it references.
  - `TripSuggestionsResponse.changes` holds pending changes only (W53).
  - `CreateSuggestionInput` allows 1..50 units of 1..50 `BatchableCommand`s each.
  - It refuses any `DismissConflict`, at that command's path (W3).
  - Its optional note is trimmed and capped at 500 characters with `review.ts`'s `boundedNote`,
    so a blank note parses to `null`.
- Why: Mitchell asked for a role that can propose changes for an editor to approve. See
  `docs/specs/2026-10-03-suggester-role-design.md` and ADR-064.
- Consumers updated:
  - `packages/domain/src/trip/history.ts`: `suggestion` is treated as `user` in the undo stack
    and in the history sentence (W11).
  - `apps/web/src/server/accessPolicy.ts`: `RANK` is now viewer 0, suggester 1, editor 2,
    owner 3, and it is exported.
  - `apps/web/src/server/access/members.ts`: its duplicate `RANK` is deleted, and it imports the
    one in `accessPolicy.ts` (W8).
  - `apps/web/src/server/email/templates.ts`: `tripInviteEmail`'s `role` is typed `InviteRole`,
    and a suggester's invite says they can suggest changes for the trip's planners to approve
    (W64).
  - The public API is affected because its trip documents embed `TripMember.role` and event
    `origin`. `openapi.json` was regenerated, `API_VERSION` moved to `1.4.0` (minor, additive)
    and `API_FINGERPRINT` is new. No `/v1` endpoint was added (spec §2.7).
  - `InviteRole` gaining `suggester` widens the `/v1` invite endpoints' `role` enum, so
    `openapi.json` was regenerated again and `API_VERSION` moved to `1.5.0` (minor, additive).
    `1.4.0` stays the version of the role and origin enums above.
  - No gate changed. `MINIMUM_ROLE` still requires `editor` for every batchable command, so a
    suggester cannot write.
- Breaking? no. The enum values and the union member are additive, and the new field is optional.
  Every stored `members` row, `origin` and invite still parses. A client running an old bundle
  meets an unknown role only when someone is invited as a suggester, and an unknown origin only
  after a suggestion is accepted. The invite route accepts `suggester` from `InviteRole`'s change
  on, and the Travelers picker offers it as "Can suggest". A suggester's board edits are held as a
  draft and sent through the suggestion routes, never as commands (spec §2.3).

## 2026-10-03 — Adding one default notebook: `AddDefaultPagesInput` (ADR-056, amended)

- **Added:** `AddDefaultPagesInput` (`packages/contracts/src/pages.ts`), `{ seedKey?: SeedKey }`:
  the body of `POST /api/trips/:tripId/pages/defaults`. Without `seedKey` the route adds every
  default notebook the trip lacks, as before. With one it adds that template's seed only.
- **Changed, not in `packages/contracts`:** `@tc/pages`' `LinkTarget` gains
  `{ kind: "seed", seedKey }`, and `link.internal` may now resolve to a `link-missing` block
  payload. Both are stored-page and render shapes owned by `@tc/pages`.
- Why: Mitchell, 2026-10-03. A link to a default notebook should find it when it is added
  later, and a card for a missing one should offer to add it.
- Consumers updated: `apps/web` (the route, `pagesClient.addMissingDefaultNotebooks`, the MSW
  handler, `MissingNotebookBlock`), `@tc/pages` (templates, `link.internal`, the picker's
  encoding) — in this same change.
- Breaking? no — the body was `{}` and still may be; a stored page with id links reads as it did.

## 2026-10-02 — The library names people "Dana R.": `DiscoverDay.ownerDisplayName`, and what the names mean (ADR-061 decision 4, amended)

- **Added (web-local wire shape, not `packages/contracts`):** `DiscoverDay.ownerDisplayName`
  (`apps/web/src/lib/playbooks.ts`), `z.string().min(1)`. It is the owner's public name, resolved
  by the server from `users`.
- **Changed meaning, no shape:** `PublicAuthor.displayName` (board, profile, the shared day's
  author strip), `Review.reviewerDisplayName` and `ReviewDayChanged.authorDisplayName`
  (`packages/contracts/src/review.ts`; the schema is untouched). Before, these held the
  `displayNameFor({ userId })` handle ("Traveler a1b2c3"). Now each holds `publicNameFor`'s answer:
  first name and last initial from the chosen display name, else the sign-in name, and never the
  email. An account with no usable name still gets the handle. A profile with nothing on it is
  still "A traveler".
- Why: Mitchell, 2026-10-02 — the public library should name people, safely. This reverses the
  handle-only rule recorded in `lib/displayName.ts` and ADR-061 decision 4.
- Consumers updated: `server/playbooks.ts` (`leaderboard`, `publicAuthor`, `discoverDays`,
  `discoverPage`, new `publicNamesOf`); `server/reviews.ts`; `server/og/playbooks.ts`;
  `DiscoverCard`, `LeaderboardScreen`, `SharedDayScreen` and the new-trip wizard's popular days
  (`pickPopularDays`), which now print the server's name instead of deriving one from the id.
  **`GET /v1/discover/playbooks` is unchanged:** its item schema omits `ownerDisplayName` and its
  handler drops it, so the public API names nobody. No `openapi.json` change.
- Breaking? no — the field is additive and the changed fields keep their shape. A tab running the
  previous bundle derived names itself and ignores the new field until it reloads.

## 2026-10-02 — `LeaderboardResponse.meUserId` is nullable (public playbooks, ADR-061)

- **Changed (web-local wire shape, not `packages/contracts`):** `LeaderboardResponse.meUserId` in
  `apps/web/src/lib/playbooks.ts` is `string | null`. `null` is a reader with no account, who has
  no row on the board; `GET /api/playbooks/board` now serves them (ADR-061).
- Why: spec 2026-10-02 (public playbooks) — the library's reads open to signed-out readers, so the
  board has a reader who is nobody.
- Consumers updated: `GET /api/playbooks/board` (sends `null` for an anonymous reader);
  `LeaderboardScreen`, which only compares each row's `userId` to it, so a `null` tints no row.
- Breaking? no for a reader that compares ids — no row's `userId` is ever `null`. A client that
  assumed a string and called a string method on it would break; there is none.

## 2026-10-02 — Who owes what: `balances` and `stopPeople` (M19 part 2, ADR-060 decision 6)

- **Added (functions, no schema):** `packages/contracts/src/costs.ts` — `stopPeople(activity,
  memberIds)` (who is in a stop: its participants, each once as `stopHeadcount` counts them, or every member when nobody is picked) and
  `balances(activities, memberIds)` → `{ perMember: { userId, share, paid, net, former }[], unpaid }`.
  Every person in a priced stop owes `cost` to its `bookedBy`, who is credited the stop's
  `stopTotal`; a stop with no `bookedBy` adds its total to `unpaid`. `net = paid − share`, and
  Σ net = −unpaid for every input (property-tested). An id that is no longer a member — a
  `bookedBy` or participant `ActivityView` keeps on purpose — is still counted, listed after the
  members with `former: true`, so the balances keep adding up.
- Why: M19 gate, part 2 — "Who owes what" and "What one person is in for" are both built on it.
- Consumers updated: `@tc/pages` (`cost.balances`, `person.share`). Nothing else changes.
- Breaking? no — additive.

## 2026-10-02 — A stop's `cost` is per person (M19 part 1, ADR-060); Public API 1.3.0

- **No schema changed shape.** `Money` is still `{ amountMinor, currency }` and every stored payload
  and `trip_details.doc` parses as before; no migration. **What changed is what `cost` means:** the
  price for ONE person. A stop's total is `cost × headcount`, where the headcount is the number of
  distinct ids in `participants`, or the trip's member count when `participants` is empty.
  `participants` stays an unconstrained `string[]` (a uniqueness refinement would refuse events
  already in the log); a repeated id counts once.
- **Added:** `packages/contracts/src/costs.ts` — `stopHeadcount`, `stopTotal` and `isCommittedCost`
  (a `pending` stop's cost is an estimate; `planned` and `transit` are committed). The one statement
  of the rule; the domain, the web and `@tc/pages` call it.
- **Added:** `COST_DOC`, the `.describe()` text on `cost` in `AddActivity`, `UpdateActivity`,
  `ActivitySnapshot` (via `described()`'s description argument; the picker label stays "Cost") and
  `ActivityView`. It is the OpenAPI description of every activity `cost` and of the assistant's
  derived planning tools. `openapi.json` regenerated; `API_VERSION` `1.3.0`, new `API_FINGERPRINT`.
  The document changed in descriptions only, which the rule calls a patch. It is a **minor** bump
  because what `cost` and the totals *mean* changed (Mitchell, on #289's review). No shape broke, so
  it is not a major one.
- **Changed (values, not shapes):** `TripDetail.days[].costSubtotal`, `unscheduledCostSubtotal`,
  `tripCostTotal` and `budgetRemaining` sum stop totals. The stored projection computes them for the
  log's own members (rebuild equals stored); every read that overlays the effective member list
  recomputes them for those members through the domain's `recostDetail` — trip GET, command
  responses, history-at-seq on `/api/trips`, the demo trip, and a share's `SharedTripView`. A member
  joining changes a trip's totals with no event. The same overlay recomputes the `over-budget`
  `Conflict` from the recosted total (its id, `over-budget:<tripId>`, does not change), so
  `conflicts` agrees with `budgetRemaining`.
- Why: Mitchell, 2026-10-02 — ADR-060's four answers ("always per person", "derive from kind").
- Consumers updated: `packages/domain` (`rollupCosts(state, memberCount)`, `recostDetail`),
  `packages/factories`, `packages/fixtures` (the Japan demo names its four travellers and picks who
  goes on six stops; the verifier recosts through `recostDetail` for those four, as `/demo` reads it,
  so `plannedTotalMinor` moves 908,500 → 3,119,500 and the budget 1,640,000 → 3,400,000), `@tc/pages` (`costOfStops(stops, memberCount)`; `cost` reads "… committed · …
  estimated" when a pending stop is in it), `apps/web` (`server/access/overlay.ts`, `lib/cost.ts`,
  Settings sheet, stop editor, calendar city cards, MSW mocks, assistant instructions),
  `docs/guidelines/using-the-api.md`.
- **Breaking?** No for any shape or stored data. **Yes for meaning:** on a trip with more than one
  member, every total that includes a stop nobody picked is now multiplied, and a reader that summed
  `cost` itself to reproduce a total gets a different number. A solo trip reads exactly as before.

## 2026-10-02 — public API discovery: `/llms.txt`, `/developers`, the reference, and two new links — outside `openapi.json`

- **Nothing in `packages/contracts` changed, and `openapi.json` did not either** — so no
  `API_VERSION` or `API_FINGERPRINT` change. `info.version` versions the OpenAPI document only
  (`docs/guidelines/using-the-api.md`, *`info.version` moves whenever the document does*); these
  are the discovery surfaces around it, logged here because a caller can read them.
- Added: `GET /api/v1` gains `docs: "/developers/reference"`, and its `auth` string now names the
  Premium plan and points at `/developers` (`apps/web/src/app/api/v1/route.ts`). The existing keys
  `name`, `version` and `openapi` are unchanged.
- Added: `GET /.well-known/api-catalog` gains a `service-doc` link (`/developers/reference`,
  `text/html`) beside its `service-desc` (`apps/web/src/app/.well-known/api-catalog/route.ts`).
- Added: `GET /llms.txt` — plain text, no token; scopes rendered from `SCOPE_CATALOGUE`
  (`apps/web/src/app/llms.txt/route.ts`).
- Added: two public pages — `/developers` (getting a token, the scope table) and
  `/developers/reference` (Scalar rendering `/api/v1/openapi`).
- Why: an agent handed only the host had to guess paths to learn what Caesura is and how a person
  gets a token; these answer it from the standard places.
- Consumers updated: `discovery.test.ts` follows every link to a route or page that exists;
  `m22-api-tokens.spec.ts` renders the reference under the CSP.
- Breaking? No — additive keys and links, and a changed human-readable `auth` string.

## 2026-10-02 — Public API 1.2.1: no tuple-form `items` in `openapi.json` — no schema change

- **Nothing in `packages/contracts` changed, and nothing on the wire did.** The generator
  (`apps/web/src/server/public-api/openapi.ts`, `withoutTupleItems`) now rewrites the tuple form
  zod-to-json-schema emits for a `z.tuple`, which OpenAPI 3.0 does not have. Six `items: []` — the
  always-empty `trips`/`playbooks`/`notebooks`/`activities` of `GET /v1/trips/{tripId}/export` and
  `GET /v1/playbooks/{playbookId}/export` — are now `items: {}` beside the `maxItems: 0` they
  already carried. `info.version` `1.2.1` (patch: the same responses, described validly), new
  `API_FINGERPRINT`.
- Why: the document was invalid OpenAPI 3.0. The Scalar reference at `/developers/reference`
  threw on it (`structuredClone` after a validation failure on both export paths), and a caller
  that validates the document before trusting it would refuse it.
- Consumers updated: `openapi.json` regenerated; `openapi.test.ts` fails on an array-valued `items`.
- Breaking? No.

## 2026-10-01 — widget registry: `day.weather` and `day.sun` gain a `view`, and `day.sun` becomes a block — no schema change

- **Nothing in `packages/contracts` changed shape.** A page stores a widget as a name and opaque
  `params`, and a widget's shape is derived from the registry, never stored — so every page written
  before this parses, and **no stored document is migrated**. Logged here because stored documents
  now carry the new key and render differently, per the 2026-09-24 entry's precedent.
- Added: `day.weather` and `day.sun` accept `view: "graphic" | "table"` (absent = graphic; only
  `"table"` is stored), declared as a `choice` input labelled "Show as". Every weather and sun
  widget already on a page therefore draws the graphic. Weather's `headings` now applies to the
  table view only.
- Changed: `day.sun`'s shape is `block`, not `repeat`. It resolves to a new `SunPayload`
  (`kind: "sun"`, `packages/pages/src/sunPayload.ts`), which joins the `BlockPayload` union: rows of
  sunrise, sunset and daylight length on one shared clock axis. The golden hour is drawn on the
  graphic and no longer written as text.
- Changed in payloads (`@tc/pages`, not contracts): `WeatherPayload` gains `view` and `axis`;
  `WeatherRow` gains `highValue`, `lowValue`, `rainValue`, `rainShare` and `source`
  (`"forecast" | "typical" | null`). `WeatherRow.now` is still on the payload and is shown in
  neither view.
- Changed (display strings): weather rain is always two decimals in the reader's units — `0.08″`,
  `2.10 mm` — with no " a day" suffix and no `<0.01`.
- Seed: *Before you go* carries `day.sun` under *Clocks* for trips created from now on
  (`templates.ts`, and `content/notebooks/built-in-notebooks.json` with it). Existing notebooks are
  not rewritten; no migration or backfill.
- Why: Mitchell, 2026-09-30 — `docs/specs/2026-09-30-sun-and-weather-widgets-design.md`.
- Consumers updated: `apps/web` — `BlockView` gains the `sun` case; `WeatherBlock` and the new
  `SunBlock` each choose a graphic or a table component from `payload.view`; the settings panel
  already draws a `choice`. `m14-notebook-widgets.spec.ts` follows the new markup.
- Breaking? No for stored data. Yes for anything reading the old text: a `day.sun` no longer
  renders as a sentence, and the weather table's columns are Day · City · High · Low · Rain · Source.

## 2026-09-30 — Public API 1.2.0: `places:read` and `GET /v1/geocode`, the tripless place search

- **Added:** `places:read` to `ApiScope` and `SCOPE_CATALOGUE` (`packages/contracts/src/publicApi.ts`)
  — the ninth scope, and the one read that spends money: its sentence says every search counts
  against the account's daily geocoding allowance and a budget every account shares, capped at 100
  a day per token. **Added:** `GET /v1/geocode?q=&countryCode=`, answering the existing
  `GeocodeCandidates` (up to five `Location`s) — the tripless twin of
  `GET /v1/trips/{tripId}/geocode`. `openapi.json` regenerated; `info.version` `1.2.0`, new
  `API_FINGERPRINT`.
- **Spend:** charged before the vendor, first against a new per-token daily policy
  (`placeSearchTokenQuota`, `PLACE_SEARCH_RATE_LIMIT_PER_TOKEN_DAILY`, default 100) and then against
  the existing `geocodeQuota` (per user 300, global 4000), so a token never spends past its owner's
  app allowance. An empty `q` answers `{ results: [] }` with no charge and no lookup. A token confined
  to named trips is refused (`trip-out-of-scope`), as on every tripless endpoint.
- **Behaviour, same release (no contract change):** a trip-scoped name lookup with no `countryCode`
  — v1 stop writes, `GET /v1/trips/{tripId}/geocode`, and the assistant's approval-path enrichment —
  now prefers the countries of the trip's already-located stops: searched inside them first
  (LocationIQ `countrycodes`) and, on a miss, retried unrestricted, so a trip's first stop in a new
  country still resolves. An explicit `countryCode` still wins and is never widened; a trip with
  nothing located is unrestricted.
- Why: Mitchell, 2026-09-30 (API feedback item 12, and the country-hint decision, option A).
- Consumers updated: `apps/web` (new `app/api/v1/geocode/route.ts`, `server/quota.ts`,
  `server/public-api/{locations,exposure,openapi}.ts` — `geocode` moves from `planned` to `public`),
  the token screen renders the new scope from the catalogue; `docs/guidelines/using-the-api.md`
  (Scopes table, trip-scoped tokens, the place-search section); `.env.example`.
- **Breaking?** No — additive (minor).

## 2026-09-30 — Public API 1.2.0: a `startingAt` merge places stops by start time

- **Changed (behaviour):** `POST /v1/trips/{tripId}/playbook-applications` with `placement: {
  mode: "startingAt" }` no longer appends a Playbook day's stops after the trip day's existing ones.
  Each timed incoming stop goes before the first stop on the day that starts strictly later (else at
  the end); untimed incoming stops go last, in Playbook order; existing stops never move. Days the
  application adds keep the Playbook's order. Supersedes the "appended, unsorted" line in the 1.1.0
  entry below.
- **How:** `insertCommands` (`apps/web/src/server/savedDays.ts`) still emits every `AddActivity` in
  `stops[]` order, then `placeByTime` emits `MoveActivity` commands for the incoming stops that need
  placing — the existing command vocabulary. **No command, event type or payload changed**; the
  batch is still one history entry and one undo. `insertCommands`' `onto` parameter is now
  `OntoDay[]` (day id plus its stops' start times) rather than day ids.
- The app's own insert (`/api/trips/{tripId}/saved-days/{savedDayId}`) never merges — it passes no
  `startingAt` — so it appends as before; any future merging caller gets the ordering through the
  same function.
- The operation's OpenAPI `description` says so; `API_FINGERPRINT` updated (version stays `1.2.0`).
- Why: Mitchell, 2026-09-30 — merged stops land in time order.
- Consumers updated: `apps/web` (`savedDays.ts`, the playbook-applications route, `openapi.ts`,
  `openapi.json`, `playbooks.int.test.ts`); `docs/guidelines/using-the-api.md`.
- **Breaking?** No schema change. A caller relying on the old append order on a merged day sees a
  different order; `activityIds[i]` is still the Playbook's `stops[i]`.

## 2026-09-30 — Public API 1.2.0: Playbook records carry `playbookId`

- **Added:** every Playbook record `/v1/playbooks` answers — `GET /v1/playbooks/{playbookId}`, the
  `GET /v1/playbooks` items, and the `playbook` in the `POST /v1/playbooks`, `PATCH
  /v1/playbooks/{playbookId}` and `POST /v1/playbooks/import` answers — carries `playbookId`,
  always equal to `savedDayId`. Declared as `Playbook` (`SavedDay.extend({ playbookId })`) in
  `apps/web/src/server/public-api/playbooks.ts`, with `asPlaybook` the one mapping.
  `PLAYBOOK_SHAPE_DOC` says so on every Playbook operation.
- **Not changed:** `SavedDay` in `packages/contracts`, the stored `saved_days` row, the app's
  internal routes, and `/v1/library` (frozen; `LibraryDay` does not gain the alias). The alias is
  a v1 response-boundary view only.
- `API_VERSION` `1.2.0` (was `1.1.0`), `API_FINGERPRINT` updated, `openapi.json` regenerated.
- Why: an external consumer read `/v1/playbooks/{playbookId}` and looked for `playbookId` in the
  answer. Mitchell, 2026-09-30: add the alias, keep `savedDayId`.
- Consumers updated: `apps/web` (`playbooks.ts`, `library.ts`'s `savedDayCollection` gains an
  optional `view`, `/v1/playbooks` route, `openapi.ts`, `openapi.json`, `playbooks.int.test.ts`);
  `docs/guidelines/using-the-api.md` (Playbooks section).
- **Breaking?** No. Additive: a new always-present response field; nothing removed or renamed.

## 2026-09-30 — Public API `info.version` 1.1.0, enforced by fingerprint; field, scope and Playbook docs

- **Changed:** `openapi.json`'s `info.version` is `1.1.0` (was `1.0.0`), now `API_VERSION` in
  `apps/web/src/server/public-api/openapi.ts`, beside `API_FINGERPRINT` (sha256 of the generated
  document without `info.version`, keys sorted). `openapi.test.ts` fails when the two disagree and
  prints the new fingerprint. Policy: patch = description-only, minor = additive, major = breaking.
- **Described** (`.describe()`, so they reach the reference): `AddActivity` / `UpdateActivity`
  `kind` (the three kinds; no `travel` kind — travel is `transit` plus `mode`; `idea`/`hold`/`booked`
  refused on write), `mode`, `endLocation` (transit only, a 400 otherwise; on `PATCH`, changing
  `kind` off `transit` clears them via `clearDetailFieldsForKind`), `pendingReason` (pending only),
  and `Location.precision` (requires coordinates).
- **Scope text** (`SCOPE_CATALOGUE`, `publicApi.ts`): `library:read`/`library:write` name
  Playbooks (a view over saved days, ADR-050); `sharing:write` no longer claims to remove members —
  no v1 endpoint does.
- **Playbook operations** gain an OpenAPI `description` (new optional `description` on `route()`
  declarations): the record's id key is `savedDayId`; writes take `days[].stops[]`, reads return
  flat `stops[]` with `dayIndex` (ADR-048/050); a `startingAt` merge appends a Playbook day's stops
  after the trip day's existing ones, in Playbook order, unsorted.
- Why: an external API consumer's feedback. `1.0.0` had survived M24 (`mode`/`endLocation`,
  additive) and M28 (kinds `idea`/`hold`/`booked` retired, which broke writers still sending them)
  without a bump, so nothing told a consumer the contract had moved. `1.1.0` catches up; from here
  the test keeps the version honest.
- Consumers updated: `apps/web` (`openapi.ts`, `openapi.test.ts`, `route.ts`, the playbook routes,
  regenerated `openapi.json`); `docs/guidelines/using-the-api.md` (versioning policy, Scopes table,
  Playbooks section).
- **Breaking?** No. Descriptions and prose only; parsing is unchanged.

## 2026-09-28 — `DateListRef` and `DatesRef`: a `dates` filter can hold separate days (PR #269 preview)

- **Added:** `DateListRef` (a non-empty list of `YYYY-MM-DD` calendar dates, earliest first,
  each once) and `DatesRef` (`DateRangeRef | DateListRef`) in `packages/contracts/src/pages.ts`.
  **Changed:** `FILTER_VALUE_SCHEMAS.dates` is `DatesRef` (was `DateRangeRef`), so every
  primitive declaring `dates` accepts `dates: ["2027-06-02", "2027-06-05"]` as well as
  `dates: { from, through }`. `DateRangeRef` itself is unchanged.
- Why: Mitchell, PR #269 preview, on the notebook widget's days control: *"get rid of the 'First
  click start, second click end, select all elements between' this should be either drag and
  select, or click one offs"*. With one range stored, a click could only replace the selection;
  asked whether the filter should become a list so Day 2 and Day 5 could be picked together, he
  answered *"Yes go ahead"*. ADR-039 amendment 2026-09-28.
- **A run is still written as a range.** `DaysFilter` writes a list only when the days picked
  are not one unbroken run of the trip's days, so a single day or a dragged run is stored exactly
  as before. The list is refused, not tidied, when out of order or repeated — one spelling per
  set, for the reason a reversed range is refused.
- Consumers updated: `@tc/pages` — `narrow` tests days through the new `datesInclude` (the one
  place a day is matched against `dates`), `datesLabel` is the one wording of a binding ("Jun 1 –
  Jun 4", "Jun 2, Jun 5", "5 days"), `cost.breakdown`'s title uses it, and the `dates` widget
  names each day of a list instead of printing a span. `apps/web` — `DaysFilter` (a click toggles
  one day, a drag replaces with a run, Shift-click adds a run, the button reads `datesLabel`
  instead of raw ISO dates), `day-grid.tsx`'s header, and the assistant's `FILTER_VALUE_FORMS`
  names both spellings. `insertWidget`, `writeCheck` and the property sweep take the union
  through the params schemas with no edit of their own.
- **Breaking?** No for readers: every stored `dates` is a range and parses and resolves as
  before; no document version, no `PAGE_DOC_MIGRATIONS` step (the 2026-09-24 `headings` / `view`
  precedent). A build older than this one reading a page that stores a list renders that one
  widget in `renderMacro`'s `bad-params` state (the page still opens) — the deploy-overlap
  window only, since nothing outside this repo writes these documents.

## 2026-09-27 — `LinkPreviewMeta`: the text beside a per-link preview card

- **Added:** `LinkPreviewMeta` (`{ title, description }`, `.strict()`), in
  `packages/contracts/src/linkPreview.ts`. It is what `GET /api/og/invite/:token/meta` and
  `GET /api/og/referral/:code/meta` answer.
- Why: `/invite/<token>` and `/signup?code=` set og:title and og:description from these
  routes. A page cannot import `@/server`, so it fetches them (spec 2026-09-27 §2.2). The
  schema is strict because these routes are public and the card may only carry first names:
  a field nobody declared fails the parse instead of reaching a stranger.
- Consumers updated: `apps/web`. Both meta routes build their body through
  `LinkPreviewMeta.parse`, and `lib/linkPreview.ts` reads it with `safeParse`, falling back
  to the page's own metadata on a failed parse.
- **Breaking?** No. New schema, new routes, no existing shape changed.

## 2026-09-27 — `SeedKey`, `Page.seedKey`, `CreatePage.seedKey`, `PageCreatedV1.payload.seedKey`, `seedKeyOf`: a default notebook is known by a permanent key, not its title (KI-2026-09-27-e)

- **Added:** `SeedKey` (a default template's key: `overview`, `before-you-go`,
  `bookings-and-confirmations`, `money`); `seedKey?: SeedKey` on `Page`, and so on
  `PageSummary` and `PageListEntry` (present only on a page that came with the trip);
  `seedKey?: SeedKey` on the `CreatePage` command (only the `system` owner may write one,
  `decidePageCommand` refuses anyone else as `seed-key-reserved`); `seedKey?: SeedKey | null`
  on `PageCreatedV1`'s payload (`null` = not a seed; **absent = written before the field
  existed**); `seedKeyOf(payload)`, which reads the key an event names, or, for an old event,
  the one its `system` owner and seeded title (or `kind: "overview"`) imply, from a table
  frozen at the titles seeded on 2026-09-27.
- Why: Mitchell, 2026-09-27: *"You should be allowed to rename a default notebook, or delete
  one."* A seed was recognised by its title, so renaming "Money" to "Budget" made it an
  ordinary notebook: no Reset, and "Add missing" planted a second "Money". Recognition now
  goes by the key, which no edit moves, and titles are free — two notebooks may share one.
  The key is in the log, not only in a column, so a projection rebuild reproduces it
  (Invariant 1); `seedKeyOf` is how an old log gives the keys migration 0032 backfilled.
- **Gone:** the `page-title-taken` refusal (409) on a notebook rename. Nothing can produce it
  once the title index is gone (`pages_system_seed_unique` → `pages_seed_key_unique`). A
  collision on the key index is the lazy seeder racing "Add missing", answered as
  `concurrency-conflict`.
- Consumers updated: `@tc/domain` (`PageState.seedKey`, `evolvePages` grants a derived key
  once and passes a deleted holder's key to the oldest page implying it, `diffPageStates` writes the key on a re-create, `decidePageCommand`), `@tc/pages`
  (`seedTemplateOf` and everything built on it read `seedKey`; `SeededPage` carries it),
  `apps/web` (`pages` projection and `seed_key` column, lazy seeding, the genesis backfill,
  "Add missing", both page PATCH routes and `defaultNotebookResponses` lose
  `page-title-taken`, `ResetToDefault`/`NotebookScreen` via `@tc/pages`, the MSW handlers,
  `openapi.json` regenerated for the pages endpoints' new optional field).
- **Breaking?** No for clients: additive and optional, and a list from a server deployed
  before it parses. **Migration 0032** adds and backfills the column; production needs the
  `migrate-production` dispatch after merge.

## 2026-09-27 — `ResetPageInput`, `ResetPageResult`, `RestorePageInput`: reset a seeded notebook, and undo it

- **Added:** `ResetPageInput` (`expectedUpdatedAt?`), `ResetPageResult` (`page`,
  `restoreSeq: number | null`) and `RestorePageInput` (`toSeq`, `expectedUpdatedAt?`), the
  bodies of three new internal routes: `POST /api/trips/:id/pages/defaults` (add the
  default notebooks the trip is missing; answers the `GET` list's shape),
  `POST …/pages/:pageId/reset` and `POST …/pages/:pageId/restore`. Owner only (Mitchell,
  2026-09-27: *"Only trip owner"*).
- **Unchanged on purpose:** `PageCommand` and `PageEvent`. A reset and a restore are
  `EditPage` → `PageEdited`; adding missing seeds is `CreatePage` → `PageCreated` with
  `system` as the owner, the parameter `decidePageCommand` already takes. No new event type,
  so nothing in history, projection or replay learns anything new (ADR-036 amendment
  2026-09-27).
- Why: a trip is seeded once, lazily, so a trip made before M30 never gets the itinerary
  Overview or the later seeds, and an edited seed had no way back to its template.
- Consumers updated: `apps/web` (`pagesClient`'s three writers, `ResetToDefault`,
  `PageScreen`'s Undo, `NotebookScreen`'s list action, the MSW pages handlers). Not in
  `/api/v1` — a feature does not owe the public API an endpoint (`using-the-api.md`).
- **Breaking?** No. Additive; no migration.

## 2026-09-27 — `TripWeatherPoint.placeToday`: the weather block's "Today" is the place's date (KI-2026-09-27-c)

- **Added:** `placeToday?: IsoDate` on `TripWeatherPoint` — the calendar date at the point's
  place when the route answered, read in the zone its days were cut in.
- Why: Mitchell, 2026-09-27: *"Location that a trip should be in in that day, not the readers
  current location"*. The resolver chose "Today" from the reader's browser date; only the
  server knows the place's zone (ADR-052, amended 2026-09-27).
- Consumers updated: `apps/web` (`buildTripWeather` sets it; the weather route's integration
  test expects it), `@tc/pages` (`day.weather` compares each point with its own `placeToday`).
- **Breaking?** No. Additive and optional: a client reading an answer without it falls back to
  the reader's date, as before.

## 2026-09-26 — `DroppedInsert` and `pageInserts.dropped`: a page turn says what it did not land (ADR-058)

- **Added:** `DroppedInsert` (`{ name, reason }`) and `dropped?: DroppedInsert[]` on
  `AskStreamMetadata`'s `pageInserts` branch.
- Why: a page turn's inserts are judged per node now, not all-or-nothing, so a turn can land
  some nodes and not others. The ones it did not land must reach the user, because the model's
  own reply may claim them (`KI-2026-09-26-r`).
- **Wire, not schema:** the same envelope may now arrive on a `message-metadata` stream part
  as well as on `finish`. That covers a turn stopped at its deadline (`KI-2026-09-26-s`).
  `askEventFromFrame` reads both.
- Consumers updated: `apps/web` (`handleAskRequest`/`pageTools` produce it; `apiClient`
  carries it on the `page-inserts` event; `PageScreen` writes it into the chat).
- **Breaking?** No. Additive and optional. A client from before this ignores the key and the
  `message-metadata` part, as it ignores every unknown part.

## 2026-09-26 — `NotebookPreview` and `PageListEntry`: the notebook list says what each notebook says (M30)

- **Added:** `NotebookPreview` (`firstLine: string | null`, `widgetCount`) and
  `PageListEntry = PageSummary + preview?: NotebookPreview`. The app's own
  `GET /api/trips/:id/pages` answers `PageListEntry` rows (`listPageEntries`); the preview
  is computed from the stored document by `@tc/pages`' `notebookPreviewOf`.
- **Unchanged on purpose:** `PageSummary`, and so `GET /v1/trips/:id/pages` — that route
  validates items but returns them as handed, so a field on `PageSummary` would have
  leaked into the public API unasked.
- Why: a link card and the Notebook index describe a notebook in its own words without
  the list carrying documents (ADR-056, `docs/milestones/M30-notebooks-and-links.md`).
- Consumers updated: `apps/web` (`pagesClient.fetchPages` parses `PageListEntry`; the
  notebooks slot in `useExternalInputs`; `NotebookScreen`'s rows; `LinkTargetPicker`; the
  MSW pages handler adds the preview as the route does).
- **Breaking?** No. Additive, and `preview` is optional so a client reads a list from a
  server deployed before it. No migration; no page-document version change (the link
  widgets and `day.detail`'s `view` are new params in `@tc/pages`, not AST changes).

## 2026-09-26 — `pendingReason` on a pending stop (ADR-055, M29 part 1)

- **Added:** `PendingReason` (`book | maybe`) and `pendingReason: PendingReason | null` on
  `ActivitySnapshot` (so `ActivityAddedV1`/`ActivityUpdatedV1`), `ActivityView`,
  `SavedStop` and `@tc/fixtures`' `BundleStop` — `.default(null)` on every stored shape.
  Optional on `AddActivity`, nullable-optional on `UpdateActivity`.
- **Changed:** M24's `travelLegFieldsOffTransit` / `TravelLegField` are replaced by one
  table-driven rule: `KIND_DETAIL_FIELDS` (`mode`, `endLocation` → `transit`;
  `pendingReason` → `pending`), `KindDetailField`, `kindDetailFieldsOffKind` and
  `kindDetailFieldMessage`. Asked by the same three places (the `TripCommand` /
  `BatchableCommand` refinement, the decider, `SavedDaySequence`). The decider refuses a
  reason left on a non-pending stop as `pending-reason-off-pending`; the leg's
  `travel-leg-off-transit` is unchanged. The saved-day refusal text now ends
  `(kind "transit")` like the command one.
- **Added:** `clearDetailFieldsForKind(patch)` — an `UpdateActivity` patch that states a
  new `kind` gets `null` for every kind-detail field that kind cannot carry and the patch
  did not name. Used by the caller edges only, never the decider: the assistant's
  pre-parse adapter (`writeTools.ts`) and `PATCH /v1/trips/{tripId}/activities/{activityId}`.
  Without it, `{ kind: "planned" }` on any stop created as *To book* was refused
  `pending-reason-off-pending` (and, since M24, the same for a leg off transit).
- Why: Mitchell, 2026-09-26 — *"Add pending reason. It should be nearly identical as how
  travel has a type, and easily extendible."* SPEC §36.9's *To book* / *Maybe*.
- Consumers updated: `@tc/domain` (decide, evolve, diff, equality, hydrate, detail);
  `@tc/factories`; `@tc/fixtures` (bundle schema, import/export, Japan fixture reasons and
  `seed:verify` counts, saved and starter days); `apps/web` (editor, card badge, MSW
  handlers, saved-stop copy, trip clone, saved-day insert, assistant `read_day` and the
  kindless-add default, regenerated OpenAPI); hand-built stops in tests.
- **Breaking?** No for stored data (every shape defaults it). For an importer of the
  removed `travelLegFieldsOffTransit` export, yes — none outside this repo.

## 2026-09-25 — three activity kinds: `planned`, `pending`, `transit` (M28)

- **Changed:** `ActivityKind` is `planned | pending | transit` (was
  `booked | hold | idea | transit | planned`). It is the write vocabulary:
  `AddActivity.kind`, `UpdateActivity.kind` and `KindRef` refuse a retired kind.
- **Added:** `RETIRED_ACTIVITY_KINDS` (`idea → pending`, `hold → pending`,
  `booked → planned`), `readActivityKind`, and `StoredActivityKind` — the enum behind a
  `z.preprocess` that translates a retired kind on the way in. Used by
  `ActivitySnapshot` (so `ActivityAddedV1`/`ActivityUpdatedV1` payloads and replay),
  `ActivityView`, `SavedStop`, and `@tc/fixtures`' `BundleStop`.
- **Added:** page-document v3 → v4 step: a widget's `params.kind` that names a retired
  kind is rewritten to its replacement. `CURRENT_PAGE_DOC_VERSION` is 5.
- **Removed:** `TripGlobals.bookedCount`, with a `FIELD_CHANGES` removal of
  `trip.bookedCount` (`since: 5`), so a page that printed it shows a placeholder.
- **Changed:** `unwrapSchema` / `annotationOf` see through a `z.preprocess` wrapper (and
  only that), so the manifest publishes `stop.kind` with the three values.
- Why: Mitchell, 2026-09-25 — the five kinds were more UI than the distinctions were worth
  (ADR-054, `docs/milestones/M28-three-kinds.md`).
- Consumers updated: `@tc/domain` tests; `@tc/pages` (labels, `needsBooking` is now
  `pending`, presets and templates, the `stop.rows` empty sentence);
  `@tc/fixtures` (Japan fixture and its kind overrides, the drift test reading the
  export through `readActivityKind`, starter days, bundle schema); `content/**` rewritten
  to the three; `apps/web` (badges, the kind picker, the create-mode and assistant default
  `pending`, trip globals, the simulated model, the regenerated OpenAPI document).
- **Breaking?** For writers, yes: a command or API body sending `idea`, `hold` or `booked`
  is now a 400. For stored data, no: every stored shape still reads, with the retired kind
  translated. No database migration.

## 2026-09-25 — `mode` and `endLocation` on a transit stop (M24 links 1 and 2)

- **Added:** `ActivityMode` (`walk | bus | train | flight | ferry | car | bike`, ADR-053),
  and two fields on `ActivitySnapshot` — so on `ActivityAddedV1`/`ActivityUpdatedV1` —
  `ActivityView` and `SavedStop`: `mode: ActivityMode | null` and
  `endLocation: Location | null`, both `.default(null)`. Optional on `AddActivity`,
  nullable-optional on `UpdateActivity`. `location` keeps meaning the leg's origin.
- **Added:** `travelLegFieldsOffTransit`, the one rule: both fields are legal only when
  `kind === "transit"`. `TripCommand` and `BatchableCommand` now carry a `.superRefine`
  that refuses a command stating the contradiction, which makes both `ZodEffects` —
  read their members through `.innerType().options`. `decideTripCommand` refuses an
  update whose result would hold one (`travel-leg-off-transit`), and never clears them
  itself. `SavedDaySequence` — the saved-day WRITE path only — refuses one too, so a
  Playbook cannot store a stop no apply could write. Event payloads and read models
  (`ActivityView`, `SavedStop`) are deliberately not refined.
- **Added:** `GEOCODE_OUTCOME_END_HEADER` (`Geocode-Outcome-End`), sent by the v1 stop
  writes only when the body carried an `endLocation`. `Geocode-Outcome` is unchanged.
- Why: M24 — a stop knew that it was travel, not by what or to where
  (`docs/milestones/M24-travel-legs.md`). Mitchell settled the vocabulary and the header
  on 2026-09-25.
- Consumers updated: `@tc/domain` (evolve, decide, diff, equality, hydrate, detail);
  `@tc/fixtures` (`BundleStop`, the importer and exporter, playbook conversion, the Japan
  fixture now carrying nine modes and five destinations); `@tc/factories`; `apps/web`
  (MSW handlers, saved-stop copy, the activity editor, v1 activity routes and the
  regenerated OpenAPI document, trip duplicate/clone and saved-day insert — both rebuild
  `AddActivity` field by field, invisible to the compiler — the assistant's enrichment,
  precision-stripping, `withDefaultKind` (a leg defaults to `transit`) and `read_day`
  (fenced like `location`), every `.options` reader); tests that hand-build a stop.
- Breaking? No for data: every stored payload and document parses with both fields
  `null`. Yes, at compile time only, for code reading `TripCommand.options` or
  `BatchableCommand.options` (all in-repo readers moved).

## 2026-09-25 — `SavedDayModeration` (KI-2026-09-23-i)

- **Added:** `SavedDayModeration = { moderatedAt: string; moderationNote:
  string | null }`, `moderationNote` `.default(null)`. **`SavedDay` is
  unchanged.**
- Why: KI-2026-09-23-i — an author whose day an operator hid (`hide-day`)
  opened it to find it exactly as before, and the operator's note was shown
  only in the admin queue. `GET /api/saved-days/:id` now carries
  `moderation: SavedDayModeration | null` on its envelope beside `publishedAt`,
  **non-null only when `isAuthor`**; `SharedDayScreen` shows the author a
  warning banner with the note. Not a field on `SavedDay`, because `SavedDay`
  is every reader's copy (`/v1/playbooks`, `/v1/library`, the shared-day read)
  and the note is addressed to the author alone.
- **No column, no migration** — `saved_days.moderated_at` and
  `moderation_note` already existed (M12 link 6); `savedDays.moderationOf`
  reads them.
- Consumers updated: `apps/web` — the shared-day route, `apiClient.fetchSavedDay`,
  `SharedDayScreen`. `openapi.json` unchanged (the public API does not carry it).
- Breaking? no — additive, and the client reads an absent `moderation` as
  `null` ("not hidden").

## 2026-09-25 — `TripSummary.endDate` (KI-2026-09-24-e)

- **Changed:** `TripSummary` gains `endDate: string (YYYY-MM-DD) | null`,
  `.default(null)` — the trip's last calendar day, null when undated or when a
  dated trip has no days. Shape-only regex, as on `startDate`.
  **Added:** `StoredTripSummary = Omit<TripSummary, "endDate">`, the type of a
  `trip_summaries` row and of `projectTripSummaries`' output. No event or
  command changed.
- Why: KI-2026-09-24-e — with only a start date, Home ranked a trip that
  started yesterday and runs another week as *past*, behind every undated
  trip, so it never took the hero while it was happening. `lib/homeTripOrder.ts`
  now ranks "today falls inside the trip" first.
- **No column, no migration.** `endDate` is not stored on `trip_summaries`:
  `listTripSummariesVisibleTo` and `listTripSummariesPage` LEFT JOIN
  `trip_details` and read `doc -> 'days' -> -1 ->> 'date'`, the date the trip's
  own document already gives its last day (`tripDetailFromState`). Both tables
  are written in the same transaction by the command path and by
  `rebuildProjections`, so the golden rebuild test is unaffected.
- Consumers updated: `packages/domain` (`projectTripSummaries` returns
  `StoredTripSummary[]`); `apps/web` — the two list queries, `homeTripOrder`,
  and the `TripSummary` test fixtures (`endDate: null`). `openapi.json`
  regenerated: `GET /v1/trips` items gain `endDate`; nothing else moved.
- Breaking? no — additive. A payload without the key parses to `null`, which
  orders exactly as before. No deploy step.

## 2026-09-25 — a notebook page's title is capped on write (`PAGE_TITLE_MAX`)

- **Added:** `PAGE_TITLE_MAX = 200` (the same 200 `Activity.title` has).
- **Changed:** `CreatePageInput.title` and `UpdatePageInput.title` are
  `.max(PAGE_TITLE_MAX)`. **Only those two** — `Page`, `PageSummary`, the
  `CreatePage`/`EditPage` commands and the `PageCreated`/`PageEdited` events keep
  an unbounded title, because they are also how a stored page is read and
  replayed, and a title stored before the cap must keep loading.
  `packages/contracts/test/pages.test.ts` round-trips a title at the cap and
  asserts that all four read-side shapes still take one over it.
- Why: KI-2026-09-05-f item 1 (F-A02; the 2026-08-28 review's L5) — a page's
  title and document were unbounded on the write path. The document is bounded
  in the web app rather than here: every page write's body is capped at
  `MAX_PAGE_BODY_BYTES` (512 KiB, `apps/web/src/server/pages.ts`) before it is
  parsed — a 413 on the session routes, the public API's named-limit 400 on
  `/api/v1`.
- Consumers updated: `apps/web` — both notebook routes and both `/api/v1` page
  routes (`readBody` gained a `maxBytes` option and now hosts `readCapped`,
  moved out of `server/public-api/route.ts`); `openapi.json` regenerated (the two
  page bodies gain `maxLength: 200`). `@tc/pages` templates and the content
  bundle's notebooks are all far inside both limits (longest title 19
  characters, largest document 2,738 bytes); the route test that saves every
  one of them still passes.
- Breaking? For a client sending a title over 200 characters or a page body
  over 512 KiB, yes — it is now refused rather than stored. No stored data is
  touched and no read path changed.

## 2026-09-25 — `UserPreferences.timeFormat`: a 12-hour / 24-hour clock setting

- **Added:** `TimeFormat` (`"12h" | "24h"`) and `UserPreferences.timeFormat`, shaped
  like `distanceUnit`: required on read, no null, no unset state; optional on
  `UpdateUserPreferences` like every other key. Stored as
  `users.time_format text NOT NULL DEFAULT '12h'` (migration `0031_user_time_format`),
  so every existing account reads `"12h"` and sees what it saw before.
- Why: Mitchell, on the PR #221 preview: *"All times should be in AM/PM not military
  time (though maybe a good idea to have that as a setting to toggle on)."* 12-hour is
  the default; 24-hour is the setting, on Account → Profile beside Distance.
- Consumers updated: `@tc/pages` — `toClockLabel` / `toClockRange` take a required
  `format` (no default, so the typechecker names every call site) and `readerClock(user)`
  gives a widget its reader's clock; the `hours`, `day.detail`, `stop.rows` and `day.sun`
  widgets print in it. `apps/web` — `useTimeFormat()` on `PreferencesProvider`, read by
  every component that prints a clock time (board, calendar, rack, stop sheet, saved-day
  and keep-day dialogs, playbook day, discover card, weather "updated"); the public
  shared-trip page states `"12h"` (no provider, no account). The `/ask` assistant is
  told the asker's clock in one instruction line (`clockTimesLine`); tool input and
  output stay 24-hour `HH:mm`.
- **Stored times do not change:** every `TimeWindow` is still zero-padded 24-hour
  `HH:mm`, and `<input type="time">` values never go through the formatter.
- `/api/v1` does not expose account preferences, so the public API and its OpenAPI
  document are unchanged.
- Breaking? no.

## 2026-09-24 — short picker labels for the trip globals, and a `day` value kind (#221 preview)

- **Changed:** `described(kind, label, schema, description?)` takes an optional fourth
  argument, the `.describe()` text. It defaults to `label`, so every existing call is
  unchanged; a field whose picker name and API text differ passes both.
- **Changed (labels only):** the attribute manifest's labels for `TripGlobalsDay`
  (`index` "Trip day", `date` "Date", `cities` "Cities", `activityCount` "Number of
  stops", `costSubtotal` "Cost", `timeZone` "Time zone"), `TripGlobalsCity` (`name`
  "City", `dayIndexes` "Trip days", `activityCount` "Number of stops") and
  `TripGlobalsTag` (`tag` "Tag", `activityCount` "Number of stops"). Each keeps its old
  sentence as its `.describe()` text, so **the public API's OpenAPI document does not
  change** (`openapi.test.ts`).
- **Added:** `"day"` to `VALUE_KINDS`, now the kind of `TripGlobalsDay.index` and
  `TripGlobalsCity.dayIndexes` (was `"count"`). The stored numbers still count from 0;
  `@tc/pages` prints a `day` as "Day 1", and many as "Day 1, Day 2" in trip order,
  never a sum.
- Why: Mitchell, on the #221 preview, on a sentence's detail buttons: *"Dont need 'Day
  Number, Counting from 0', make names more intuitive 'Trip Day' for instance"* and
  *"Lines are too long"*. The labels are the picker's and the buttons' text, and the
  API descriptions were serving as both. As a `count`, "Trip day" would have printed
  "0" on the first day, and a field widget over every day summed the indexes.
- Consumers updated: `@tc/pages` `kinds.ts` (the `day` formatter, ghost "Day N");
  `apps/web` `RepeatSettings.tsx` (the buttons read the new labels); tests in
  `manifest.test.ts`, `globals.test.ts`, `kinds.test.ts`, `sentence.test.ts`,
  `WidgetSettings.test.tsx` and `m14-notebook-widgets.spec.ts`.
- Breaking? No. No field, path or stored value changed; `PUBLISHED_FIELD_PATHS` is
  untouched. A caller comparing manifest labels or kinds reads the new ones.

## 2026-09-24 — `expectedUpdatedAt` on a page edit: the stale-save guard (M14, CodeRabbit on PR #222)

- **Added:** optional `expectedUpdatedAt` on `EditPage` (`pageEvents.ts`) and on
  `UpdatePageInput` (`pages.ts`, the BFF PATCH body), typed `PageRevision`: a
  string that must parse as a time, echoed verbatim from `Page.updatedAt`
  (Postgres timestamp text, not ISO, hence no `.datetime()`). Also added
  `PAGE_CHANGED_CODE` (`"page-changed"`), the refusal code, which the server
  emits and the editor branches on.
- Why: the notebook editor sends one ordinary commit at a time, but its
  `pagehide` keepalive cannot wait and can overtake one in flight. If the older
  one reached the server last it won, and `appendToStream`'s `expectedSeq`
  could not stop it, because each request reads the head current when it
  arrives. Present, the field makes `executePageCommand` refuse an edit whose
  page has moved since (`page-changed`, HTTP 409 from the BFF route), appending
  nothing. A no-op edit is still answered as a success before the revision is
  looked at. The field never reaches an event; the domain decision ignores it.
- Consumers updated: `apps/web` `server/pageCommands.ts` (the check), the BFF
  PATCH route (forwards it, maps `page-changed` to 409 with `code`),
  `lib/pagesClient.ts` (carries `code` on a refusal), `PageScreen` /
  `useEditSession` (send it; a keepalive overtaking an in-flight commit sends
  none), `mocks/handlers.ts` (honours it). `/api/v1` PATCH parses
  `UpdatePageInput.omit({ expectedUpdatedAt })`, so its body and the OpenAPI
  document are unchanged and a v1 caller keeps last-write-wins.
- Breaking? no. Additive and optional: absent means today's behaviour for every
  existing caller (the assistant's page tools, `/api/v1`, seeds).

## 2026-09-24 — `TripGlobalsDay.place.city`: the place names its own stop's city (#223 review)

- **Added:** `TripGlobalsDay.place` gains `city: string | null`, defaulted to
  `null`. It is the city of the SAME stop whose coordinates are `place`.
- Why: `day.sun` and `day.fromHome` labelled a day by `cities[0]`, while its
  coordinates came from the first *located* stop. An earlier stop with a city
  and no coordinates (Kyoto at 07:00, then located Tokyo at 10:00) put Kyoto's
  name on Tokyo's sunrise. Found by CodeRabbit on #223.
- Consumers updated: `apps/web` `tripGlobals.ts` (`placeOfDay` carries the
  stop's city) and `openapi.json` regenerated; `@tc/pages` `time.ts`
  (`locatedDay` reads `place.city`; `day.fromHome` still falls back to the
  zone's city when the stop has none); test fixtures in `registry.test.ts`
  and `MacroView.test.tsx`.
- Breaking? No. Additive, with a default, so a response or a cached globals
  from before the field parses with `city: null` (`globals.test.ts`).

## 2026-09-24 — two stored widget params, and the `toggle` / `choice` widget inputs (#221 preview) — no schema change

- **Nothing in `packages/contracts` changed shape.** A page stores a widget as a name
  and opaque `params`; what changed is which params two `@tc/pages` primitives accept,
  so every page written before this parses and renders exactly as it did. Logged here
  because stored documents now carry the new keys, per the `PageRepeatNode` entry's
  precedent.
- Added: `day.weather` accepts `headings: boolean` (absent = shown; only `false` is
  stored) and `cost.chart` accepts `view: "bars" | "burndown"` (absent = bars; only
  `"burndown"` is stored). Both are declared as `WidgetInput`s of two new types in
  `registry-types.ts`: `toggle` (`default: boolean`) and `choice` (`options`,
  `default`). Neither can be unbound (`NeverUnbound`).
- Added to payloads (`@tc/pages`, not contracts): `WeatherPayload.headings`;
  `SpendByDayBar.tick` (the ordinal, "3rd") and `.parts`; `SpendByDayPayload.view` and
  `.burnDown`. `ordinal` is exported from `@tc/pages`.
- Weather's display strings follow `UserPreferences.distanceUnit` (°F and inches for
  `mi`); the field itself is unchanged (ADR-052's 2026-09-24 amendment).
- Why: Mitchell's #221 preview comments — column headings as a toggle, a burn-down
  option on the spend chart, units from the account.
- Consumers updated: `apps/web` — `widgetBind.tsx` renders a checkbox for `toggle` and
  a select for `choice`, and keeps both out of the "Pointed at" summary;
  `WeatherBlock`, `SpendByDayBlock`, `SpendByDayChart`. The assistant's catalogue reads
  `view`'s enum off the schema (`nonFilterParams`) with no edit.
- Breaking? no — both params are optional, and absent is the behaviour before.

## 2026-09-24 — A repeat's sentence is a `template` param; page documents go to v3 (PR #221 preview)

- **Added:** `sentenceTemplate.ts` — `SentenceTemplate` (one line, at most
  `SENTENCE_TEMPLATE_MAX` = 500 characters), `parseSentenceTemplate` /
  `serializeSentenceTemplate` / `escapeSentenceText` over `SentencePart`
  (`{ text } | { field }`), and `REPEAT_SCOPES` / `REPEAT_SCOPE_ORDER` /
  `repeatScopeOf`, which name each collection's rows primitive and where its
  fields sit in the attribute manifest. Grammar: `{key}` is a field token,
  `{{` and `}}` are literal braces, anything else is literal text; parsing
  never fails.
- **Changed:** `PageRepeatNode`'s sentence moves from `content` (inline text
  and widgets) to `attrs.params.template`. The Zod shape is unchanged —
  `content` stays in the schema because a v2 row is parsed before it is
  migrated — so `openapi.json` does not move. A new base migration, v2 → v3,
  writes each stored template as the closest sentence: text as text (braces
  escaped, marks dropped), a line break as a space, an unfiltered widget that
  read the line's item as its token (`city{}` over cities → `{name}`,
  `dates{}` over days → `{date}`, `field{field: "stop.title"}` over stops →
  `{title}`, …), and any other widget as its label. `v2WidgetToken` is exported
  so `@tc/pages` can check every token it writes is one its resolver knows.
  `CURRENT_PAGE_DOC_VERSION` is 3; the first `FIELD_CHANGES` batch now takes
  `since: 4`, and a field rename or removal also rewrites the tokens in every
  stored sentence.
- Why: Mitchell, on the PR #221 preview — one "A sentence for each…" widget
  with a day / stop / city input, a template string with a placeholder for the
  item's value, set in the sidebar, and Editing showing the resolved lines.
- Consumers updated: `@tc/pages` (`repeat.ts` validates `template`,
  `sentence.ts` resolves it, one `sentence` preset replaces three,
  `findWidgetError` refuses a repeat still carrying content); `apps/web` (the
  repeat node is a leaf atom, `RepeatNodeView` prints the lines in both modes,
  `RepeatSettings` edits it, `inspectStoredPageDoc` refuses a v3+ repeat with
  content); `content/notebooks/built-in-notebooks.json` re-stamped `v: 3` (it
  holds no repeat). The assistant's page tools and the factories emit no
  repeats, and neither did before.
- Breaking? For stored documents, no: every v2 repeat migrates on read. Only
  the preview database holds any — repeats never reached `main`.

## 2026-09-24 — `TripGlobals.homeTimeZone` is not told to a `trips:read`-only token (#223 review)

- **Changed (description only):** `TripGlobals.homeTimeZone` now says it is
  `null` for an API token without `account:read` or restricted to specific
  trips. The shape is unchanged: still `string | null`, default `null`.
- Why: the field is the token OWNER's zone, derived from their home airport —
  a fact about the caller that not even `GET /v1/account` publishes. A
  `trips:read` token exposed it on `GET /v1/trips/{tripId}/globals`. It now
  takes the credential that could read the account: `account:read`, and not
  confined to named trips (the wrapper refuses those on `/v1/account`).
  Session callers (`/api/trips/[tripId]/globals`, the app itself) are
  unaffected.
- Consumers updated: `apps/web` — the v1 globals route gates the preference
  read; `openapi.json` regenerated (`pnpm --filter web openapi:generate`);
  `surface.int.test.ts` covers `trips:read`, `trips:read + account:read`, and a
  trip-scoped token holding both.
- Breaking? For an API client that read `homeTimeZone` with a `trips:read`
  token: it now reads `null`, a value the field could already take. No schema
  change.

## 2026-09-24 — `PageRepeatNode` gets its first writer (M14 T13) — no schema change

- **Nothing in `packages/contracts` changed shape.** `PageRepeatNode` has been in
  the AST since ADR-038; the editor now writes it (the authored repeat, ADR-035
  decision 4). The comment in `pageDoc.ts` records the convention: `attrs.name`
  is the rows widget whose selection the repeat iterates (`day.rows`,
  `stop.rows`, `city.rows`), `params` are that widget's filters, and `content`
  is the row template. `@tc/pages`' `insertRepeat` enforces it, as the registry
  does for `macro` params.
- **Consumers:** `@tc/pages` (`repeat.ts`, `ItemScope` widened to day / city /
  stop, `narrow(…, item)`, `findWidgetError` judges repeat attrs);
  `apps/web` (`RepeatNodeExtension`, which puts `repeat` in the editor's schema,
  so `inspectStoredPageDoc` stops refusing a document that holds one).
- **Breaking?** No. A stored repeat that `insertRepeat` refuses (a name that is
  not a rows widget, a filter its widget does not take, `columns`) is now
  refused on write, as a bad widget already was (KI-2026-09-24-d item 3). No
  build ever wrote one.

## 2026-09-24 — field renames and removals convert stored documents (M14 T08)

- **Added:** `FieldChange` (`{ kind: "rename"; from; to; since }` or
  `{ kind: "remove"; path; label; since }`) and `FIELD_CHANGES`, the table of
  every manifest field ever renamed or removed. **Empty**: none has been.
  `pageDocMigrations(changes)` builds the migration chain from a table;
  `PAGE_DOC_MIGRATIONS` is `pageDocMigrations(FIELD_CHANGES)`.
- **What a step does.** For a document older than an entry's `since`, every
  widget whose `field` param names a renamed path is pointed at the new one,
  and every widget naming a removed path becomes the plain text
  `(<label> — no longer available)`. A block widget becomes a paragraph holding
  that text; a `repeat` keeps its row template after it. In `stop.rows`'s
  `columns` list a renamed path is renamed and a removed one drops out of the
  list; the table keeps its other columns.
- **Versioning rule.** Each distinct `since` is one document version, so a
  batch of entries bumps `CURRENT_PAGE_DOC_VERSION` once. A new batch takes
  `CURRENT_PAGE_DOC_VERSION + 1`, and `pageDocMigrations` throws on a gap. A
  merged batch is closed.
- **Changed:** `migratePageDoc(doc, migrations?)` takes an optional chain,
  defaulting to `PAGE_DOC_MIGRATIONS`, so tests can convert with a test-only
  table. The v1 → v2 step now uses the same widget walker. Its output is
  unchanged: the v1 → v2 golden test passes as before.
- **Guard (tests):** `test/fixtures/publishedFieldPaths.ts` records every field
  path ever published (23 today). `manifest.test.ts` fails when a recorded path
  leaves the manifest without an entry, when a live path is missing from the
  record, when a rename ends on a field that is not live, and when a removed
  field is still published.
- Why: M14 field widget, Mitchell's answer 1 (convert documents, so a stored
  page never names a field the manifest lacks) and four more calls, item 4 (a
  removed field's widget becomes a placeholder naming it). A saved template
  (link 10) snapshots a document version and is read through the same
  `migratePageDoc`, so it converts the same way. A test pins that path.
- Consumers updated: none needed. Every caller of `migratePageDoc` (`apps/web`
  `storedPageDoc.ts`, `pageTools.ts`, `server/pages.ts`, `apiClient.ts`, and
  `@tc/pages` `instantiateTemplate` for saved notebooks) passes
  one argument and gets the real chain. `CURRENT_PAGE_DOC_VERSION` is still 2.
- Breaking? no. The table is empty, so no stored document changes and no
  version moves.

## 2026-09-24 — `TripWeather`, and the `unavailable` widget state (M14 T23, ADR-052)

- **Added:** `packages/contracts/src/weather.ts` — `TripWeather { points }`,
  `TripWeatherPoint { date, city, forecast, typical }`, `ForecastDay`,
  `ForecastHour`, `TypicalMonth`, `WeatherSource`, and the route envelope
  `TripWeatherResponse { weather }` for `GET /api/trips/[tripId]/weather`.
  Normalized shapes only; each value carries its `source` id (the block maps it
  to credit text, decision 5) and a forecast carries the source's own `asOf`
  (decision 7). `forecast` / `typical` are a value or `{ unavailable }`.
- **Added (`@tc/pages`, not a contracts schema, recorded here because ADR-052
  names it an Invariant 5 change):** `MacroResult` gains
  `{ status: "unavailable"; reason: "pending" | "source" }` and `RenderOutcome`
  passes it through; `WidgetContext.external?: { weather: Slot<TripWeather> }`;
  `MacroDef.needs?: ExternalNeed[]`; `readSlot`, `externalNeedsOf`, `NO_EXTERNAL`.
- **Shapes the ADR left open, decided here:** `ForecastDay`'s fields (high, low,
  rainfall, MET `symbol_code`, and the hours for the "today" mode) and
  `TypicalMonth`'s (high, low, rainfall per day, averaging period). T24's
  adapters are the first producers; if they need a field these lack, that is a
  further entry, not a silent widening.
- **`WidgetContext.external` is optional** where ADR-052 writes it required:
  absent means every slot pending, so every context built before it — the
  server's `resolveMacro`, the assistant, every test — keeps compiling and
  keeps its meaning.
- Why: ADR-052 (external data enters a widget as a server-fetched input); T23
  is the plumbing, T24 the ports, cache, route and widget.
- Consumers updated: `apps/web` — `fetchTripWeather`, `tripKeys.weather`,
  `useExternalInputs` (fetches only when the page holds a widget declaring
  `needs: ["weather"]`; none does yet), `PageEditor` → `MacroEditorContext` →
  `MacroNodeView` → `MacroView` (a muted "loading weather" / "weather
  unavailable" chip; no ghost, no action), and an MSW handler parsed through
  `TripWeatherResponse`. The route itself is T24; until it exists the client
  reads its 404 as `failed`.
- Breaking? no — every addition is new or optional, and no registered widget
  can return `unavailable`.

## 2026-09-24 — `SavedNotebook`: a notebook kept as a template (M14 T15, link 10)

- **Added** `savedNotebook.ts`: `SavedNotebookVisibility` (`"private"` only),
  `SavedNotebookProvenance` (`sourceTripId`, `sourceTripName`, `sourcePageId`,
  `savedAt`), `SavedNotebookSummary` (no document), `SavedNotebook` (summary +
  `content: PageContent`), `CreateSavedNotebookInput` (`tripId`, `pageId`,
  optional trimmed `title`), and the envelopes `SavedNotebookListResponse` and
  `SavedNotebookResponse`.
- Why: M14 link 10, *"saving notebook templates for future trips"*. The shape
  reuses ADR-029 (personal, CRUD, not event-sourced, private) and ADR-040 (a
  snapshot with provenance). `docVersion` records the `PageDoc.v` the snapshot
  was taken at (ADR-038), because instantiating migrates it forward first.
  Visibility has one member because publishing is not built: a contract that
  accepted `"public"` would describe a state no endpoint produces.
  `CreateSavedNotebookInput` carries no document on purpose. The server
  snapshots what the page's stored projection holds, so a template is always a
  document the trip's log contains.
- Consumers updated: `apps/web` (the `saved_notebooks` table and
  `server/savedNotebooks.ts`, routes under `/api/saved-notebooks` and
  `/api/trips/:tripId/saved-notebooks/:id`, `lib/savedNotebooksClient.ts`,
  `NotebookScreen`'s gallery, `PageScreen`'s *Save as template*, and
  `makeSavedNotebookHandlers` in `mocks/handlers.ts`). Nothing else reads these
  schemas.
- Breaking? no. Additive: new schemas only, no existing one changed.

## 2026-09-24 — `MacroKind` removed (M14 T03, KI-2026-09-05-i item 2)

- **Removed:** `MacroKind` (`z.enum(["inline", "block"])`) and its type from
  `pages.ts`. `WidgetShape` replaced it for widget definitions (ADR-037
  decision 1), and nothing in the repo imported it afterwards. Its only
  reference was the comment beside `WidgetShape`.
- Why: dead vocabulary reads as a seam (review finding F-B06), and the next
  contributor has to work out that it decides nothing.
- Consumers updated: none needed; no package or app imported it. Stored page
  documents never held it (a node stores a widget name and params).
- Breaking? no.

## 2026-09-24 — `TripGlobals` gains each day's place and time zone, and the reader's home zone (M14 T20)

- **Added — `TripGlobalsDay.place`** (`{ lat, lng } | null`, default `null`):
  where the day is, for the sun and the clock — its first stop with
  coordinates in TIME order, untimed stops after timed ones in stored order
  (`citiesOfDay`'s walk, so the day's place and its first city come from one
  ordering). Unannotated: not offered by the field picker.
- **Added — `TripGlobalsDay.timeZone`** (IANA name `| null`, default `null`):
  the zone at `place`, `null` exactly when `place` is. Annotated
  `described("text", "The day's time zone")`, so the picker offers it.
- **Added — `TripGlobals.homeTimeZone`** (IANA name `| null`, default `null`):
  the REQUESTING account's zone, from its home airport. The one field here
  about the reader rather than the trip — two members get two answers. `null`
  with no home airport, an airport not in the table, or nobody signed in.
  Unannotated: the account's facts are the `account` root.
- **Why:** M14 link 11's "Sunrise and sunset" (`day.sun`) and "Time
  difference from home" (`day.fromHome`). M14's *Decided 2026-09-24* default:
  zones are computed on the server and the browser gets a name, so no
  boundary dataset ships to a client; the widgets do their arithmetic with
  `Intl`.
- **Datasets and licences** (named here, as that default asks):
  - Coordinates → zone at runtime: `@photostructure/tz-lookup` 11.7.0,
    CC0-1.0; its data is derived from timezone-boundary-builder, ODbL-1.0.
    73 kB (29 kB gzipped), server-only. Lossy near borders; geo-tz (MIT,
    exact) was measured at ~71 MB installed and rejected for a serverless
    function.
  - Airport → zone: `apps/web/src/server/airportTimeZones.generated.ts`
    (9,054 IATA codes in 386 zones, 38 kB / 22 kB gzipped), generated by
    `apps/web/scripts/generate-airport-timezones.mjs` from OurAirports'
    `airports.csv` (public domain) with geo-tz 8.1.9 over
    timezone-boundary-builder (ODbL-1.0); the table is offered under ODbL-1.0.
    geo-tz is run offline and is not a dependency: tz-lookup disagreed with it
    on the UTC offset for 166 of the 9,054 airports. Attribution in `NOTICE.md`.
- **Consumers updated:** `apps/web/src/server/tripGlobals.ts` (builds all
  three; now takes the reader's `homeAirport`), both globals routes
  (`/api/trips/:id/globals` reads the session's preferences,
  `/v1/trips/:id/globals` the token owner's), `openapi.json` regenerated,
  `@tc/pages` (`day.sun`, `day.fromHome`, two presets), and the hand-written
  `TripGlobals` literals in `packages/pages` and `MacroView.test.tsx`. The
  Japan demo trip exercises it: every day is located, so every day carries
  `Asia/Tokyo` (`tripGlobals.test.ts`).
- **Breaking?** No — additive, nullable, with defaults, so a response from
  before the change still parses (`packages/contracts/test/globals.test.ts`).

## 2026-09-24 — a `stop` manifest root, `described()` as the only opt-in, and one field vocabulary (M14 T06)

- **Added — stop fields are pickable.** `ActivitySnapshot` annotates `title`
  (text), `location` (location), `notes` (text), `kind` (enum), `tags` (enum,
  list) and `cost` (money). `bookedBy` and `participants` hold user ids and stay
  unannotated; `anchors` and `timeWindow` have no value kind that prints them.
  `MANIFEST_ROOTS` gains `stop: [ActivitySnapshot]` and `account`, and is now
  exported (a test checks each published field against its schema).
  `MANIFEST_OBJECTS` / `ManifestObject` name the three objects.
- **Changed — the opt-in gate.** The manifest publishes a field only if
  `described()` (or the new `describedCollection()` for a collection) annotated
  it, and reads the label from that annotation. `.describe()` alone no longer
  publishes anything. Why: `.describe()` is also the public API's OpenAPI text,
  so API wording could become a picker label, and a field described only for
  the API was published. `valueKind.ts` gains `annotationOf()` and
  `describedCollection()`; `valueKindOf()` is unchanged for callers.
  `TripGlobals.days/cities/tags` use `describedCollection`, with the same labels.
- **Changed:** `AttributeField.valueKind` and the `value` entry's `valueKind`
  are **required** (the gate is the kind). Both gain optional `values`, the
  allowed values, present exactly when the kind is `enum`. `AttributeEntry.object`
  and `AttributeRef.object` widen from `"trip"` to `ManifestObject`.
- **Removed:** `AttributeRef.key` and its refinement. It duplicated the `city`
  filter and would go stale in a template (M14 field-widget review, gap 4).
- **Changed — one vocabulary:** `AttributeFieldRef` is `z.enum(ATTRIBUTE_FIELD_PATHS)`,
  the paths of two facts roots in `manifest.ts` (`trip`: name, budgetRemaining,
  countdown; `account`: name, homeAirport). Each borrows `TripDetail`'s or
  `UserPreferences`' own field schema. The five values and their order are
  unchanged.
- **Added:** `HIDDEN_STOP_FIELDS`, a typed exclusion list (`keyof
  ActivitySnapshot`), empty. `buildAttributeManifest(hiddenStopFields?)` takes
  it as an optional argument that can only remove fields.
- Why: M14 field widget, build step 2 (review and Mitchell's answers,
  2026-09-24).
- Consumers updated: none needed outside `packages/contracts`. Nothing outside
  contracts tests reads the manifest, `AttributeEntry`, `AttributeField` or
  `AttributeRef`. `@tc/pages`' `attribute` primitive reads `AttributeFieldRef`,
  whose inferred type and options are identical. OpenAPI (`apps/web/src/app/api/v1/openapi.json`)
  is unchanged: `ActivitySnapshot` is on no public route, and `described()`
  and `describedCollection()` still call `.describe(label)`, so `TripGlobals`'
  documented descriptions are byte-identical. No fixture change: no schema
  gained a data field.
- Breaking? no for stored data. `AttributeRef` is stored nowhere, and the
  `AttributeFieldRef` values stored in pages did not change, so no
  `PAGE_DOC_MIGRATIONS` step. Code-level, the `AttributeRef.key` removal and
  the required `valueKind` break only contracts' own tests, which are updated.

## 2026-09-24 — value kinds `enum` and `location`, a `list` flag, and three mislabelled globals (M14 T05)

- **Added:** `VALUE_KINDS` gains `enum` (a closed vocabulary — activity kind,
  tag, M24's transit `mode`) and `location` (a `Location`, printed as a place).
  `AttributeField` and `AttributeEntry`'s `value` branch gain an optional
  `list: true`.
- **List representation — a flag beside the kind, derived from the schema.**
  `list` is present exactly when the annotated field unwraps to a `ZodArray`,
  and `valueKind` then names the element. Not one list-kind per scalar kind
  (`textList`, `countList`, …), which would double a set whose whole value is
  being small and closed, and give every future formatter table two entries
  per kind. Not a declared flag on `described()` either (`{ kind, list }`):
  that is a second fact the author can get wrong against the schema right next
  to it — exactly how `cities` came to be labelled a scalar. `described()` and
  its WeakMap are unchanged.
- **Fixed labels (`TripGlobals`):** `TripGlobalsTag.tag` is `enum`, not `text`.
  `TripGlobalsDay.cities` (`text`) and `TripGlobalsCity.dayIndexes` (`count`)
  keep their kinds, which now name the element, and the manifest reports both
  with `list: true` — before, a formatter picked by kind would have printed an
  array as one string or one number. `TripGlobals.days` / `.cities` / `.tags`
  lose their `"text"` kind for a bare `.describe()`: a collection is walked,
  never printed, and the manifest had been dropping that kind silently.
- **Changed:** `buildAttributeManifest()` publishes a described top-level array
  of scalars as a `value` with `list: true`; it used to skip one. No root has
  such a field today.
- Why: M14's field-widget review (2026-09-24, gap 3) — the widget will expose
  activity fields the old five kinds could not describe.
- Consumers updated: none needed. Nothing outside `packages/contracts` reads
  `ValueKind`, `valueKindOf` or the manifest yet (the per-kind formatter table
  in `@tc/pages` is the next build step and will be exhaustive over this set).
  No fixture change: `TripGlobals`' parsed shape is identical, so no data field
  was added.
- Breaking? no — both schema changes are additive and optional, and
  `TripGlobals` parses exactly what it did.

## 2026-09-24 — `ASK_FAILED_MESSAGE`: `/ask` stops sending provider text (wire)

- Added: `ASK_FAILED_MESSAGE` in `packages/contracts/src/assistant.ts`,
  *"The assistant couldn't answer just now. Try again in a moment."*
- Changed: `POST /api/trips/:tripId/ask`'s model-failure text. The 503 body
  (the agent could not start) was `{ error: "model call failed: <provider
  message>", simulated }` and is now `{ error: ASK_FAILED_MESSAGE, simulated }`;
  the stream's `error` chunk (the turn failed mid-answer) carried the bare
  provider message as `errorText` and now carries `ASK_FAILED_MESSAGE`. Status
  codes, body shape and the client's `ask-stream-error` code are unchanged. The
  model-selection 503 (`model selection failed: <message>`) now sends
  `ASK_FAILED_MESSAGE` too; its detail stays on the refusal's `ai.grant` line
  (`reason`). The 400s (specific and actionable) are untouched
- Why: users should not see raw provider text (2026-09-24). The rail printed
  it verbatim. The real cause is still recorded, with the error, on the turn's
  `ai.ask` record (`cause`) by `recorder.abandon("error", err)`
- Here rather than in `@/server/ai`: it crosses the wire and the UI may not
  import `@/server/*` — the reason `SIMULATED_HEADER` moved here in P6. One
  definition, imported by the server and by the client tests
- Consumers updated: `apps/web` — `server/ai/handleAskRequest.ts` (both
  paths), `app/api/trips/[tripId]/ask/route.int.test.ts` (the failed-turn test
  now asserts the placeholder and the ABSENCE of the provider's text, plus a
  new 503 case), `components/assistant/AssistantRail.test.tsx`,
  `components/board/TripBoardScreen.test.tsx`, `lib/apiClient.test.ts` (their
  hand-written failure strings replaced by the constant)
- Breaking? no — the client passes the text through and branches on status and
  `code`, neither of which moved. Anything parsing the provider's words out of
  the old message loses them, which is the point
- Added, same day: `ASK_INTERNAL_ERROR_MESSAGE`, *"The assistant hit a problem
  on our side, and it has been logged."* The stream's `error` chunk and the
  agent-could-not-start catch now send `ASK_FAILED_MESSAGE` only for a
  model-side failure (the AI SDK's provider, gateway, retry and network error
  types, listed at `isModelSideFailure` in `handleAskRequest.ts`), and this
  sentence for anything our own code threw, because "try again" is false of a
  bug. That catch answers **500** rather than 503 for our own failure. The
  model-selection 503 is unchanged. Consumers: `route.int.test.ts`, where
  `failingModel` now throws an `APICallError` (what a provider throws) and two
  cases cover our own throw. Breaking? no. The body shape is unchanged, and the
  client passes any non-200 `error` through

## 2026-09-24 — `TripSummary.startDate` (KI-034)

- **Changed:** `TripSummary` gains `startDate: string (YYYY-MM-DD) | null`,
  `.default(null)`. Shape-only regex, as on `TripStartDateSetV1`, since the
  value is copied from that event. No event or command changed.
- Why: KI-034 — Home's "Next trip" was `visibleTrips[0]` of a list query with
  no `ORDER BY`, so the hero was whichever row the heap returned first, and
  trip cards printed "Created {date}" because the summary had no real date.
- Consumers updated: `packages/domain` (`projectTripSummaries` folds
  `TripStartDateSet`); `apps/web` — `trip_summaries.start_date` (migration
  `0028_trip_summary_start_date`, nullable `text`, backfilled from
  `trip_details.doc->>'startDate'`), `applyTripEvents` writes it,
  `listTripSummariesVisibleTo` now orders `created_at DESC, trip_id DESC`
  (the same order as `listTripSummariesPage`), Home picks its hero with the new
  `lib/homeTripOrder.ts`, and `TripCard` / `NextTripHero` print the date.
  Test fixtures building a `TripSummary` add `startDate: null`.
  `openapi.json` regenerated: `GET /v1/trips` items gain `startDate`; nothing
  else moved.
- Breaking? no — additive. A payload without the key parses to `null`.
  **Deploy note:** the code reads and writes `start_date`, so migration `0028`
  must be applied before (or with) the deploy that ships this; dispatch
  `migrate-production` as usual (`docs/guidelines/environments-and-deploys.md`).

## 2026-09-24 — `SetTripDates` / `SetTripStartDate` refuse a date that is not on the calendar (KI-92)

- **Changed:** `SetTripStartDate.startDate` and `SetTripDates.startDate` /
  `.endDate` now use a `TripDateInput` (`YYYY-MM-DD` **and** a real day), so
  `2026-02-30`, `2027-02-29`, `2026-13-45` fail at the parse instead of reaching
  the domain's date math. **`TripStartDateSetV1` is deliberately unchanged** —
  a stored event is history and must replay even if it predates `decide.ts`'s
  `invalid-dates` refusal (PR #84); a test pins that.
- Why: KI-92 — shape is not calendar validity; the command pipeline was closed
  in PR #84, the contract was not, so any path around `decide.ts` could still
  reach a `RangeError`.
- Consumers updated: none needed. The UI's `<input type="date">` cannot emit an
  impossible date, and `decide.ts` already refused one; a crafted request now
  gets the parse error (4xx) at the boundary. `openapi.json` is unchanged (the
  generator's drift test passes).
- Breaking? no — every value it now refuses was already refused one layer in.
- **Also exported (same day, from review): `isCalendarDate`**, the one calendar
  check — the command schemas, `pages.ts`'s date filters (which had their own
  `Date.UTC` copy) and the domain's `decide.ts` (which now re-exports it) all
  use it. It parses the ISO string rather than calling `Date.UTC(y, m, d)`,
  which read years 0–99 as 1900–1999: a page date filter on `0050-01-01` was
  refused at the boundary while the domain accepted it. Not breaking for any
  date a person can enter.

## 2026-09-24 — A Playbook as a file, Discover over `v1`, keyed create (ADR-050 Pass C)

- **No `packages/contracts` schema changed.** A `v1` surface change plus an
  additive change to the content-bundle FORMAT (a fixture format, not a
  contract — `schema.ts`'s header says why). `openapi.json` regenerated;
  `/v1/library`'s entries are byte-identical, and `/v1/playbooks` moved only by
  the `Idempotency-Key` / `Idempotent-Replayed` headers on its `POST`.
- **New endpoints:** `GET /v1/playbooks/{playbookId}/export` (`library:read`,
  answers a `PlaybookExportBundle` raw, 409 for a stop the format cannot say),
  `POST /v1/playbooks/import` (`library:write`, body `PlaybookImportBundle`,
  answers `{ playbook, warnings, sourceVersion }` where a warning is
  `date-anchor-removed` | `visibility-reset`; idempotent), and
  `GET /v1/discover/playbooks` (`library:read`, a collection of the app's
  `DiscoverDay` cards; `?city`, `?country`, `?length`, `?rating`, `?sort`).
- **`POST /v1/playbooks`** takes `Idempotency-Key`.
- **`@tc/fixtures`**: `BundlePlaybook` gains optional `version` (int >= 1);
  new `PlaybookImportBundle`, `PlaybookExportBundle`, `playbookToBundle`,
  `toBundleDays`; `toSavedSequence` is now exported; `toBundleStop`'s parameter
  widens from `ActivityView` to `StopFields` (the eight fields it reads).
- **Server internals:** `storeSavedDay` takes an optional `authorKind`; new
  `discoverPage` (keyset) beside `discoverDays`, which is unchanged in
  behaviour (its select now shares `matchedCount` / `discoverColumns`).
- Why: ADR-050's remaining proposal items — a Playbook leaves and re-enters as
  a file, and everyone's published Playbooks are listable over `v1`.
- Consumers updated: `apps/web` (three new route files,
  `server/public-api/{playbooks,discover}.ts`, `server/playbooks.ts`,
  `server/savedDays.ts`); `packages/fixtures` (`schema.ts`, `fromTrip.ts`, new
  `fromPlaybook.ts`, `index.ts`). No bundle under `content/` changes.
- Breaking? No. Every change is additive.

## 2026-09-24 — Applying a Playbook: version pin, `expectedTripSeq`, `startingAt`, `Idempotency-Key`, warnings (ADR-050 Pass B, ADR-051)

- **No `packages/contracts` schema changed.** A `v1` surface change;
  `openapi.json` regenerated, and only
  `/v1/trips/{tripId}/playbook-applications` moved — `/v1/library`'s entries are
  byte-identical.
- **`POST /v1/trips/{tripId}/playbook-applications`** body gains `version?`
  (int >= 1), `placement?` (`{ mode: "append" }` default, or `{ mode:
  "startingAt", dayId }`) and `expectedTripSeq?` (int >= 0). The answer gains
  `playbookVersion`, `createdDayIds` and `warnings` (`conflict` |
  `weekday-mismatch`); `dayIds` now means "the day each Playbook day landed on"
  (identical to before on an append). A stale `version` or `expectedTripSeq` is
  409 `conflict` with `details.currentVersion` / `details.currentSeq`; an
  unknown `startingAt` day is 400. It declares the `Idempotency-Key` request
  header and the `Idempotent-Replayed` response header.
- **`route()`** gains `idempotent` (POST only), backed by the new table
  `api_idempotency_keys` — **migration `0027_api_idempotency_keys`**.
- **Server internals** (not contracts): `executeTripCommandBatch` takes an
  optional `{ expectedSeq }`; `CommandResult`'s error may carry `currentSeq`;
  `insertCommands` takes the days to merge onto (default `[]`, i.e. append);
  `insertSavedDay`'s fourth argument is now an options object (`now`, `version`,
  `startingAt`, `expectedSeq`) — no caller passed the old positional `now`;
  `InsertedIds` gains `createdDayIds`.
- Why: ADR-050's deferred Phase 2 — a safe retry, a concurrency precondition,
  and applying onto days a trip already has.
- Consumers updated: `apps/web` only — the route, `server/{commands,savedDays}.ts`,
  `server/public-api/{route,openapi,idempotency,applications}.ts`,
  `server/db/schema.ts`. The app's internal saved-day route and the assistant's
  insert pass nothing new and are unchanged.
- Breaking? No. Every new request field is optional and every new answer field
  is additive.

## 2026-09-24 — `SavedDay.version` and `SavedDay.summary`; Playbook composition and edits over `v1` (ADR-050, Pass A)

- **`SavedDay`** (`packages/contracts/src/saved.ts`) gains two fields, both
  defaulted so stored and old bytes still parse (the rule `SavedStop` states):
  - `version: int >= 1, default 1` — the content revision. Moves by exactly one
    on a change to `name`, `summary` or the days; never on a visibility flip.
  - `summary: string <= 500 | null, default null` — one authored paragraph.
- **Migration `0026_saved_day_version_and_summary`**: `saved_days.version integer
  NOT NULL DEFAULT 1`, `saved_days.summary text` — metadata-only, no backfill.
- **`v1` surface** (`openapi.json` regenerated; only the two `/v1/playbooks`
  paths moved — `/v1/library`'s entries are byte-identical):
  - `POST /v1/playbooks` body is now exactly one of `{ name, summary?, source:
    { tripId, days: [{ dayId, activityIds? }] } }` or `{ name, summary?,
    sourceName?, days: [{ stops: StopInput[] }] }` (`StopInput` =
    `SavedStop.omit({ dayIndex })`); rendered as `anyOf` of two strict objects,
    which the generator cannot emit as `oneOf`. Answers `{ playbook, warnings }`.
    **Breaking against Phase 1's body** (`CreateSavedDayInput`), which was never
    merged.
  - `PATCH /v1/playbooks/{playbookId}` takes `{ name?, summary?, visibility?,
    days?, expectedVersion? }` and answers `{ playbook, warnings }`; a stale
    version is 409 `conflict` with `details: { currentVersion }`.
  - `GET /v1/playbooks/{playbookId}` reads anyone's published Playbook;
    `GET /v1/playbooks` takes `?visibility=`.
  - The error envelope's `details` can now come from a handler
    (`PublicApiError`'s fourth argument), not only from the wrapper's zod issues.
- Why: composing a Playbook from part of a trip or inline, and editing one
  without a lost update, were ADR-050's deferred Phase 2.
- Consumers updated: `apps/web` — `savedDays.ts` (`toDto`, `newSavedDayRow`,
  `saveDay` split into `captureDays` + `storeSavedDay`, new
  `updatePlaybookContent` and `withoutDateAnchors`), `lib/savedStops.ts`
  (optional per-day activity filter; the app never passes it), the content
  importer (dev route and `import-content-production.ts` store a bundle's
  `summary`), `/api/dev/saved-days`, `server/public-api/{library,playbooks,
  commands,route}.ts`, two component tests' `SavedDay` literals.
  `/v1/library` declares over `LibraryDay` (`SavedDay.omit({ version, summary })`)
  so its answers are unchanged. `packages/fixtures` — `JapanSavedDay.summary`,
  three demo days carry one, `verify.ts`/`expectations.ts` count them;
  `resolvePlaybook` carries a bundle's summary.
- Breaking? no for `SavedDay` (additive, defaulted). The UI reads neither field
  yet.

## 2026-09-23 — `/v1/playbooks` and applying a Playbook over `v1` (ADR-050)

- **No `packages/contracts` schema changed.** This is a `v1` surface change:
  `apps/web/src/app/api/v1/openapi.json` gains three paths and loses nothing.
  - `GET`/`POST /v1/playbooks` and `GET`/`PATCH`/`DELETE
    /v1/playbooks/{playbookId}` — the same `saved_days` rows `/v1/library`
    serves, answering `SavedDay`. The `POST` body **is** `CreateSavedDayInput`
    (`dayIds`, ordered, 1–366), not a copy of it.
  - `POST /v1/trips/{tripId}/playbook-applications` — body `{ playbookId }`,
    answers a route-local `{ tripId, playbookId, dayIds, activityIds,
    historySeq }`: the minted ids in the Playbook's day order and `stops[]`
    order, and the `toSeq` of the one history entry the apply wrote.
- Why: `v1` could keep one day at a time and apply nothing. M23 had built both
  halves server-side (`saveDay` over `dayIds`, `insertSavedDay`); this publishes
  them without a new object type (ADR-048) and without touching `/v1/library`.
- Consumers updated: `apps/web` only — the three route files, the new shared
  `server/public-api/library.ts` (which `/v1/library`'s two route files now
  declare through), `insertSavedDay` (returns `minted` on success; the internal
  route's response is unchanged), `openapi.json` (regenerated), and
  `docs/guidelines/using-the-api.md`. No MSW handler — the frontend does not
  call these.
- Breaking? no. `/v1/library`'s `openapi.json` entries are byte-identical, and
  its handlers moved rather than changed.

## 2026-09-23 — `UndoLastChange` may name the batch it undoes (M27 D17)

- Added optional **`undoesBatchId: uuid`** to `UndoLastChange`
  (`packages/contracts/src/history.ts`). When present and it is not the batch
  the undo would take, `decideHistoryCommand` refuses with the new domain
  rejection code **`undo-target-changed`** and appends nothing;
  `POST /api/trips/:id/commands` answers it **409**. Rejection codes are free
  strings in the domain, not a contract schema, so no schema was added for it.
- Why: an assistant card's Undo checked "still the trip's last change?" only
  against the client's history, which can be a poll interval old, then sent a
  plain undo — so a collaborator's write landing first was the change undone.
  The precondition moves the check to where the decision is made.
- Consumers updated: `packages/domain` (`decideHistoryCommand`), `apps/web`
  (the commands route's status map; `TripBoardScreen`'s card Undo sends the
  applied batch; `TripProvider.dispatch` refetches on `undo-target-changed`
  rather than raising a banner, so the card derives "Changed since"). The
  header/keyboard Undo, the public API's `POST …/history/undo`, the MSW mock
  and every other `{ type, tripId }` caller are unchanged.
- Breaking? no — the field is optional and absent means exactly what it did.

## 2026-09-23 — the invite landing replaces the invite preview (M27 link 6)

- Added **`InviteLanding`** to `packages/contracts/src/access.ts`, a
  discriminated union on `state`: `valid` (inviter name, recipient email,
  sent-at, role, the trip's name/start/day/city/stop counts, a per-day
  `InviteLandingDay[]`, per-leg `InviteLandingLeg[]`, crew first names),
  `member` (trip id and name, `signedIn: true` only), `revoked`, and
  `unavailable` (the server's sentence). Every member is `.strict()`.
- **Removed `InvitePreview`.** Its one route, `GET /api/invites/:token`, now
  answers `{ landing: InviteLanding }` and no longer requires a session.
- Why: SPEC §35.6 draws the screen an invite link opens for somebody with no
  account — who asked, what the trip is, who is on it — and the preview could
  not be read signed out. The refusals stay as thin as the #71 review §7 made
  them, and `.strict()` is what holds them there: a field spread into
  `revoked` is a parse error at the route, not a leak (M27 D10). No user id
  crosses (ADR-027): the crew is first names, and the name chain stops before
  its email fallback. No `expired` state and no invite note — invites have
  neither (M27 D9, D11).
- Consumers updated: `apps/web` — the route, `server/inviteLanding.ts` (new;
  composed outside Access, which does not know what a trip contains),
  `apiClient.fetchInviteLanding` (replaces `fetchInvitePreview`), the new
  `InviteLandingScreen` (replaces `InviteAcceptScreen`), and their tests.
- Breaking? yes, for the BFF only — `InvitePreview` and `fetchInvitePreview`
  are gone, and the route's body key moved from `invite` to `landing`. No
  public-API (`/api/v1`) surface and no stored data involved.

## 2026-09-23 — report and moderation response shapes (M12 link 6)

- Added web-local `apps/web/src/lib/reports.ts` (not `packages/contracts`,
  for the reason `lib/playbooks.ts` gives): **`CreateReportResponse`**
  `{ report }`, **`AdminReportQueueItem`** `{ report, day | null, review |
  null, reportsOnTarget }`, **`AdminReportsResponse`** `{ reports }` and
  **`AdminReportActionResponse`** `{ report }`. Each wraps `ContentReport`
  rather than restating it.
- Why: the bodies of `POST /api/reports`, `GET /api/admin/reports` and
  `POST /api/admin/reports/:reportId`. A queue row carries the day's name and
  owner and the review's text because an operator deciding from a reason code
  alone is deciding blind.
- Consumers updated: `apps/web` — `server/reports.ts`, the three routes, and
  `mocks/handlers.ts` (`makeReportHandlers`). No `apiClient` function or screen
  reads them yet; the UI is a later step.
- `SavedDay` gains **no** `moderatedAt` field in this change: the owner's read
  is unchanged in shape, and whether the author's copy shows the operator's
  note is a UI decision left open.
- Breaking? no — new shapes only.

## 2026-09-23 — reviews, reports and place search: M12's contracts

- Added `packages/contracts/src/review.ts`: **`ReviewStars`** (int 1-5),
  **`ReviewNote`** (trimmed, at most **`REVIEW_NOTE_MAX`** = 140 code points,
  empty → `null`), **`PutReviewInput`** `{ stars, note, seenPublishedAt? }`,
  **`ReviewDayChanged`** (the 409 body), **`Review`**, **`ReviewSummary`**
  `{ average, count, histogram: {1..5} }`, **`SavedDayReviewsResponse`**
  `{ summary, reviews, mine }`, and the shared **`boundedNote(max)`**.
- Added `packages/contracts/src/report.ts`: **`ReportReason`**,
  **`ReportStatus`**, **`ReportTarget`** (discriminated on `kind`:
  `saved_day { savedDayId }` | `review { savedDayId, reviewerId }`),
  **`ReportTargetKind`**, **`CreateReportInput`** (note ≤ `REPORT_NOTE_MAX` =
  500), **`ContentReport`**, **`AdminReportAction`** (discriminated on
  `action`: `hide-day { note? }` | `hide-review` | `dismiss` | `restore-day` |
  `restore-review`).
- Widened the web-local shapes in `apps/web/src/lib/playbooks.ts` (not
  `packages/contracts`, for the reason that file gives): **`DiscoverSort`**
  gains `highest-rated` and `most-reviewed`; new **`RatingFloor`** `any | 3 | 4
  | 4.5` with `RATING_FLOOR_MIN` / `RATING_FLOOR_LABELS`; **`DiscoverDay`**
  gains `rating` and `reviewCount`; **`PublicAuthor`** gains `reviewsReceived`
  and `averageRating`. `apps/web/src/lib/cities.ts` gains **`PlaceMatch`**
  (discriminated on `kind`: `city` | `country { countryCode, name }`) and
  `PlaceSearchResponse`, beside `CityMatch` and on its precedent.
- Why: M12 links 1-7. A review attaches to the whole `saved_days` row (M12
  D1); the note cap is refused at the contract rather than truncated in the UI
  (a gate box), and is counted in code points because the column's
  `char_length` CHECK is. `seenPublishedAt` is the conflict state (D4): absent
  means "do not check", which is distinct from `null`. A review target has no
  id of its own, so it is named by the reviews table's key.
- Consumers updated: `apps/web` — schema + migration `0025_reviews_and_moderation`
  (`saved_days.rating`, `review_count`, `countries`, `moderated_at`,
  `moderation_note`; tables `saved_day_reviews`, `content_reports`),
  `server/playbooks.ts` (the new columns on Discover cards, both new sorts, and
  the author totals), `server/savedDays.ts` (`newSavedDayRow`), and the
  playbook screen test fixtures. No endpoint reads or writes a review or a
  report yet; those land with M12's later units.
- Breaking? no — every change is additive. `?sort=highest-rated` used to fall
  back to `most-added` and now sorts by rating, which is what the route's
  comment promised a link written against §15 would eventually get.

## 2026-09-22 — notebook pages become commands and events

- Added `packages/contracts/src/pageEvents.ts`: commands **`CreatePage`**,
  **`EditPage`**, **`DeletePage`** (union `PageCommand`) and events
  **`PageCreatedV1`**, **`PageEditedV1`**, **`PageDeletedV1`** (union
  `PageEvent`), plus the `isPageEventType` guard.
- Added to `HistoryEntry` (`packages/contracts/src/history.ts`) an optional
  **`pageId`**, so a history row can name the notebook it is about.
- Why: a notebook save wrote the `pages` table directly, so it moved no
  `headSeq`, appeared in no history and could not be undone or reverted to —
  reported by Mitchell on 2026-09-22 as a notebook edited on one device never
  reaching another. Page events now share the trip's stream.
- **`PageEvent` is NOT part of `TripEvent`, and that is the load-bearing
  decision.** One stream, two aggregates: `hydrate.ts` is the documented
  inverse of the projection under a round-trip property test, which makes
  `TripDetail` a strict superset of `TripState` — so a `pages` field on one is
  a `pages` field on the other, stored whole in `trip_details.doc` and
  refetched on every 2s poll. Each fold skips the other aggregate's events **by
  name**, so an envelope belonging to neither still throws.
- **`EditPage` has no `context` field**, deliberately: the Overview marker
  (`PageContext.kind`) is then structurally unwritable by an edit, so no
  command can promote an ordinary page into the undeletable one.
- Consumers updated: `@tc/domain` (`pageState.ts`, `history.ts`, `detail.ts`,
  `project.ts`), `apps/web` (page commands, BFF + v1 routes, importer, history
  panel, Overview lens) — in this same PR
- Breaking? no — no stored event payload changes, and `TripEvent.parse` still
  accepts every previously stored event. Pages that predate this have a ROW and
  no genesis event; they are backfilled lazily on first command rather than by
  a migration, and `HistoryEntry.pageId` is not in `required`.

## 2026-09-22 — a stop knows who booked it and who is going (M13 link 5)

- Added to `ActivitySnapshot` (`packages/contracts/src/activity.ts`):
  **`bookedBy: string | null`** (default `null`) and **`participants: string[]`**
  (default `[]`). Both flow automatically into `ActivityAddedV1` /
  `ActivityUpdatedV1` (which `.extend()` the snapshot) and into
  `ActivityState` (which is `z.infer<typeof ActivitySnapshot>`).
- Added to `ActivityView` (`packages/contracts/src/detail.ts`) **by hand** — the
  read model is deliberately not derived, and the `ActivityViewCoversSnapshot`
  guard forced the key. Its validators are deliberately looser than the
  snapshot's: a `bookedBy` naming somebody who has since left the trip must
  still READ, because membership changing under a stored document is an
  ordinary outcome.
- Added to `AddActivity` and `UpdateActivity` as optional inputs. On update,
  **omitted = unchanged and `bookedBy: null` CLEARS** — hence
  `=== undefined` rather than `??` in the decider, or "nobody booked this after
  all" would be read as "unchanged". `participants` is replaced wholesale
  rather than merged.
- **Two relations, not one**, and that is the load-bearing decision:
  Mitchell, 2026-09-03 (recorded in `M19-cost-model.md` link 3) — *"we need
  activities to have owners (and i think participants that are going to that
  activity)"*. Who BOOKED a stop is not who is GOING to it, and M19's cost
  splits need the participants. A single `assignee` would have satisfied
  `add-stop-who`'s wording and been wrong for every split built on it.
  Named `bookedBy` rather than `owner` because `owner` is already a `TripRole`
  and the `saved_days.owner_id` column.
- **`SavedStop` deliberately does NOT carry either field**, and
  `packages/contracts/test/saved.test.ts` now asserts the omission by name. A
  saved day is publishable — `visibility` flips to `"public"` — so copying
  attribution in would publish the originating trip's member ids to strangers,
  and it would be meaningless on the other end besides.
- **No migration.** Activities live in jsonb (`events.payload`,
  `trip_details.doc`), so there is no DDL to run; the contract defaults are
  what let a document written before this field existed read back at all. That
  is asserted, not assumed — `route.int.test.ts` strips both keys from a stored
  projection and reads the trip back.
- Why: M13 link 5. `add-stop-who` and `rack-provenance` had sat in
  `preview-registry.ts` since M11b blocked on exactly this absence; both
  entries are now gone, and M19 link 3 and M14's two cut person widgets are
  unblocked.
- Consumers updated: `packages/domain` (`decide`, `evolve`, `diff`, `detail`,
  `hydrate`, `equality`'s `FIELD_EQUAL`), `packages/factories`, `apps/web`
  (the editor's two new controls, the rack's provenance line, the MSW mock),
  and `apps/web/src/app/api/v1/openapi.json` (regenerated — `ActivityView` is a
  public v1 response shape).
- Breaking? **no** — both fields are defaulted on every schema that parses
  stored data, so every existing payload and document still parses.

## 2026-09-22 — a trip's log is pollable: `TripEventsPage` (M13 link 2, ADR-049)

- Added: `TripEventsPage` (`packages/contracts/src/envelope.ts`) — the response
  of `GET /api/trips/:tripId/events?after=<seq>`: `headSeq` (non-negative int),
  `events` (an array of the existing `EventEnvelope`), and `resync` (bool).
- **`EventEnvelope` is unchanged, and that is a decision rather than an
  omission.** ADR-049 Decision 1 rejects `events.global_seq` as the
  subscription cursor, so it stays off the wire: a `bigserial` takes its value
  at `INSERT` and becomes visible at `COMMIT`, so a reader polling
  `global_seq > cursor` can advance past an event that commits late and never
  be served it again. The cursor is per-stream `seq`, which `EventEnvelope`
  already carries and which cannot do that, because writing `seq` N+1 requires
  having read N committed rows in that stream.
- `resync: true` means the caller is further behind than one poll will carry
  (`MAX_EVENTS_PER_POLL`, 200) and should refetch the trip instead of
  collecting the gap; `events` is empty whenever it is set, so the two are
  alternatives rather than a partial answer plus a warning.
- Why: M13 link 2 — "the second person's edits do not arrive". Before this
  there was no shape for "what happened on this trip since `seq` N", and
  `ADR-046` had already recorded the consequence: with no realtime,
  refetch-on-mount was the only way anyone saw a co-traveller's edit.
- Consumers updated: `apps/web` only — `src/server/eventStore.ts`
  (`readStreamHeadSeq`, `readStreamAfter`), `src/server/broadcast.ts`, and the
  route `src/app/api/trips/[tripId]/events/route.ts`, which parses the response
  through this schema at the boundary. **No client consumer yet**: wiring
  received events into `TripProvider` waits on M13 link 3's re-prediction
  reducer, because ADR-049 forbids broadcast having its own merge path.
- Breaking? **no** — a pure addition. No existing schema changed, no migration,
  and no new index (the poll's range scan uses `events_stream_seq` as it
  stands).

## 2026-09-21 — the activity field set is declared once (KI-2026-09-05-o)

- Added: `ActivitySnapshot` (`packages/contracts/src/activity.ts`) — an exported
  `z.object` holding the eight fields an activity carries in state and on the
  wire (`title`, `timeWindow`, `location`, `notes`, `anchors`, `kind`, `tags`,
  `cost`), with the exact validators, nullability and `.default()`s the private
  `ActivityPayloadFields` object carried before it, **in the same key order**.
- **Removed: `ActivityPayloadFields`** — it was module-private and is replaced
  by `ActivitySnapshot.shape`, which `ActivityAddedV1` and `ActivityUpdatedV1`
  now `.extend()`. No consumer could reference it. Two historical entries below
  (2026-08-28 and 2026-09-05) name it; they are left verbatim as the record of
  what was true when they were written.
- **Changed: `ActivityState` (`packages/domain/src/trip/state.ts`) is now
  `z.infer<typeof ActivitySnapshot>`** instead of a hand-written mirror. Proven
  identical to the type it replaces with a `[A] extends [B] ? …` type-identity
  check (which distinguishes `k?: T` from `k: T | undefined`), including that
  `.default()` resolves to non-optional on the output type: `kind` is an
  `ActivityKind` and never null, `tags` an array and never null, `cost` is
  `Money | null`.
- Why: the field set was hand-enumerated in ~21 non-test files and **nothing
  went red when one was missed**. That class had already shipped three times,
  each as a silently dropped field — KI-1 (day order), KI-54 (`city` and
  `countryCode` invisible to equality, so a city-only edit was rejected as a
  no-op) and M18's editor sheet dropping `kind`/`tags`. The compile error now
  lands at `equality.ts`'s `FIELD_EQUAL` (a `Record<keyof ActivityState, …>`
  replacing the boolean chain) and at every derived site. **Verified by adding a
  ninth field and reading the errors**: `contracts/src/detail.ts`,
  `domain/src/trip/{decide,diff,equality,evolve,hydrate}.ts`, plus `factories`,
  `mocks/handlers.ts`, `ActivityEditorSheet.tsx` and ~27 test files.
- **NOT changed: `ActivityView` (`packages/contracts/src/detail.ts`).** Deriving
  it was built, measured and backed out — Mitchell's call, 2026-09-21. The
  snapshot carries write-path bounds (`title` 1..200, `notes` ≤2000) that the
  read model does not, and `getTripDetail` parses `trip_details.doc` straight
  off jsonb, so a stored value violating one would not fail a write, it would
  500 the board on read — the #71 shape (a required `kind` taking out every
  untouched pre-M18 trip), one field later. Measured, the derivation moved
  `ActivityView`'s parse behaviour in five ways: `cost` and `anchors` absent
  became permissive, and `title` empty, `title` >200 and `notes` >2000 became
  failures. The read model stays permissive; `ActivityViewCoversSnapshot`, a
  key-parity type assertion in `detail.ts`, keeps the compile-forcing without
  the behaviour change. It is weaker in one stated way — it forces the key to
  exist, not that its type matches.
- **NOT changed: `SavedStop` (`packages/contracts/src/saved.ts`).** Deliberate.
  It looks like the same eight fields but its header states a different rule
  (every field added from 2026-09-19 carries `.default()`) and its `kind`/`tags`
  are required, not defaulted; deriving it would change how already-saved
  `saved_days.stops` jsonb parses. Verified byte-identical parse behaviour after
  the change, including `kind` absent still failing.
- Consumers updated: `packages/domain` (`state.ts`, `equality.ts`),
  `packages/contracts` (`activity.ts`, `detail.ts`, two test comments naming the
  removed identifier). Nothing else needed an edit — the other sites were
  already typed against the derived shape.
- **Breaking? no, and wire identity was measured rather than argued.** A
  fingerprint harness parsed the same inputs against `ActivityAddedV1`,
  `ActivityUpdatedV1`, `ActivityView` and `SavedStop` before and after: zero
  diff on all four. No event payload, `trip_details.doc` or `saved_days.stops`
  changes shape, key order or parse behaviour. `apps/web/src/app/api/v1/openapi.json`
  regenerates byte-identical, so the public API spec does not move. No migration.

## 2026-09-19 — a Playbook is a sequence of days (M23, ADR-048)

- Added: `SavedStop.dayIndex` — `z.number().int().nonnegative().default(0)`
  (`packages/contracts/src/saved.ts`). Which day of the sequence a stop is on,
  0-based, and a **relative offset inside the Playbook, never an absolute trip
  day**: a three-day Playbook stores `{0, 1, 2}` whether it is appended to a
  five-day trip (becoming its days 6-8) or used to start a new one (days 1-3).
- Added: `SavedStop`'s header rule — **every field added to it from now on
  carries `.default()`**. `dayIndex` is the first adopter. `KI-20260905-l` asked
  for this; that entry is narrowed, not closed, because the `{ v, stops }`
  wrapper it also proposes is still absent.
- Added: `SavedDaySequence` — `SavedStop.array()` plus a monotonic
  non-decreasing `dayIndex` refinement. **Used by the write path only.** The two
  read boundaries share the plain `SavedStop.array()`, deliberately: a
  refinement on the shared array would drop rows whose stops are each valid, at
  read time, out of a person's library.
- Added: `SavedDay.dayCount` — `z.number().int().min(1).default(1)`. Stored
  rather than derived from `max(dayIndex) + 1`; ADR-048 decision 2 has the three
  reasons, the shortest being that Discover's new length filter has to be a SQL
  predicate and only a column can be one.
- **Changed: `CreateSavedDayInput.dayId` → `dayIds`**, an ordered
  `z.array(z.string().uuid()).min(1).max(366)`. The days need not be adjacent in
  the source trip and are renumbered from zero. 366 reuses the bound
  `POST /v1/trips/import` already applies to a trip's days.
- Why: M23 — the library held exactly one unit, a day, and nothing a person
  travels is one day. A saved day generalises into a saved SEQUENCE in the same
  row rather than gaining a sibling object type, so M12 can key reviews to a row
  that is already final.
- Consumers updated: `@tc/domain` (`citiesOfSequence` — the per-day fold, because
  `citiesOfStops` sorts timed stops across everything it is handed and would
  interleave a sequence's days), `@tc/fixtures` (`BundlePlaybook` gains `days`,
  `toSavedSequence`, `playbookStops`; the two seed sets), `apps/web` (the
  `day_count` migration and column, `parseSavedDayColumns` at both read sites,
  `stopsForDays`, `insertCommands` over N days, the Keep-day picker, the
  Discover card and its length filter, `openapi.json`) — same PR.
- **Breaking? For stored rows, no.** `dayIndex` is defaulted, so every
  `saved_days.stops` value written before today parses unchanged, with every
  stop on day one, through both read boundaries — asserted over rows in the
  pre-migration shape rather than by inspecting a library
  (`savedDays.sequence.int.test.ts`). `day_count` lands `NOT NULL DEFAULT 1`,
  which is metadata-only and needs no backfill.
- **Breaking? For TypeScript callers, yes, and deliberately so.**
  `z.infer<typeof SavedStop>` makes a `.default()` field REQUIRED on the output
  type, so every literal construction of a `SavedStop` must now supply
  `dayIndex`. That is a compile-time prompt, not a runtime break, and it is the
  half of this change that makes the additive half safe.
- **Breaking? For `v1`, no — and the non-change is deliberate.**
  `POST /v1/library` declares its own `SaveDayBody` and keeps `dayId`, singular.
  It is a published contract with a generated `openapi.json`, M23's scope says
  nothing about the public API, and widening it would either break callers or
  leave two shapes for one question. It calls the sequence path with a
  one-element list. `openapi.json` changes only by ADDING `dayIndex` and
  `dayCount` to the `SavedDay` response shape, which no reader breaks on.

## 2026-09-18 — `Location.address`, and the geocode vocabulary of `v1`

- Added: `PostalAddress` and optional `Location.address`
  (`packages/contracts/src/activity.ts`). Structured on the CLDR /
  libaddressinput model — `countryCode`, `lines[]` in local order,
  `dependentLocality`, `locality`, `administrativeArea`, `postalCode` (string) —
  because addresses differ too much across countries for one string or a
  `street`+`houseNumber` split. Caller-authored only; never assembled from
  vendor output.
- Added: refine — `Location.countryCode`, when present, must equal
  `address.countryCode`.
- Added: `GeocodeOutcome`, `GEOCODE_OUTCOME_HEADER`, `GeocodeCandidates`
  (`packages/contracts/src/publicApi.ts`).
- Why: an AI building trips over `v1` had no way to get a stop onto the map
  without already knowing its coordinates.
- Consumers updated: `packages/domain` (`activityStatesEqual` compares
  `address`), `apps/web` (v1 stop routes, new geocode route, `openapi.json`).
- Breaking? no — every addition is optional; a stored document without
  `address` parses unchanged (location-address.test.ts). The new refine can
  only reject a document that has `address`, and none exists yet.

## 2026-09-16 — `conflict`, and `PageSummary` gains `createdAt`

- Added: `ApiErrorCode` gains **`conflict`** (409)
  (`packages/contracts/src/publicApi.ts`). `executeTripCommand` answers
  `concurrency-conflict` when an append loses the optimistic-concurrency race,
  and every other route in the app has mapped that to 409 since M1 — `v1` mapped
  it to 400 and the enum had no word for it, so the one refusal a caller should
  retry unchanged was reported as the one thing they must change.
- Added: `PageSummary` gains **`createdAt`** (`packages/contracts/src/pages.ts`).
  `listPages` orders `(created_at asc, id asc)`, so a summary carrying only
  `updatedAt` left `GET /v1/trips/:id/pages` paging on a field the rows are not
  sorted by — no comparison over the summary as it stood could be made correct.
- Why: both surfaced in CodeRabbit's second pass on M22, and both are defects in
  what `v1` publishes rather than tidying.
- Consumers updated: `apps/web` (`toSummary`, the two `v1` route declarations,
  `openapi.json`).
- Breaking? no — both are additive. A client switching on `ApiErrorCode` that
  does not know `conflict` still reads the status; `PageSummary` gains a field
  and loses none.

## 2026-09-16 — the public API's vocabulary, and `api.tokens`

- Added: `ApiScope` and `API_SCOPES` — the eight scopes an API token may hold
  (`packages/contracts/src/publicApi.ts`)
- Added: `SCOPE_CATALOGUE` — an exhaustive, frozen `Record<ApiScope,
  ApiScopeDescription>` giving each scope a title and the sentence a person reads
  when deciding whether to grant it
- Added: `ApiErrorCode` and `ApiError` — the one error envelope every `v1` route
  returns, `{ error: { code, message, details? } }`
- Added: `ApiToken`, `ApiTokenCreated`, `ApiTokenCreateInput`, and the four
  format constants (`API_TOKEN_PREFIX`, `API_TOKEN_PREFIX_LENGTH`,
  `API_TOKEN_MAX_LIFETIME_DAYS`, `API_TOKEN_DEFAULT_LIFETIME_DAYS`)
- Added: **`Entitlement` gains `api.tokens`** — a fourth member
  (`packages/contracts/src/entitlement.ts`)
- Why: M22 Phase 0. The design is
  `docs/specs/2026-09-16-public-rest-api-and-scoped-tokens-design.md`; the scope
  and gate are `docs/milestones/M22-public-api-and-tokens.md`. The vocabulary
  lands before anything reads it because every later phase depends on these
  words, and a word changed after its second consumer exists is a migration
  rather than an edit
- **`api.tokens` gates two acts, not one**: minting a token
  (`accountCan(userId, "api.tokens")`, 402 if not) and *using* one (the owner's
  entitlements resolved per request, same 402). The second half is what makes a
  downgrade bite before a token refreshes — a token lives for months, so an
  entitlement cached on its row would be that defect with a longer fuse. It is
  granted by `premium` and no other plan, recorded as a named plan and never as a
  height
- **There is no route registry here and there must never be one.** A route is
  public if and only if its file is under `apps/web/src/app/api/v1/**`
  (Decision 1). The Next.js file router already decides the URL; a constant
  listing the same routes is the drift invariant 5 exists to stop, and
  `publicApi.test.ts` fails if one appears
- **`SCOPE_CATALOGUE` is copy in a contracts package, deliberately.** Its
  exhaustiveness is the mechanism: a ninth scope **fails to compile** until
  somebody writes the sentence — verified by adding one, which errors `TS2741` at
  the catalogue. The alternative is eight sentences drafted in a hurry by whoever
  builds the form, and two copies of them that disagree within a release.
  `AdminGrantInput`'s refusal message is the precedent for user-facing text here
- **`ApiToken` carries no secret and no entitlement, in any spelling.** The
  secret is returned once by `ApiTokenCreated` and stored as `sha256`, which
  breaks with `TripShare`'s plaintext token on a stated reason that does not
  transfer: nothing re-shows an API token. Tests assert both absences by parsing
  an object that contains them and checking they are stripped
- **`ApiToken.scopes` has no `.min(1)` while `ApiTokenCreateInput.scopes` does**,
  and the asymmetry is intentional: minting a scopeless token is refused, listing
  one is not. A row that somehow has no scopes is the one its owner most needs to
  find in order to revoke it, and a read schema that refused to parse it would
  hide exactly that row
- Consumers updated: `packages/contracts` only — `entitlement.test.ts`'s
  vocabulary assertion now names four capabilities. **Nothing else needed a
  change**, verified rather than assumed: no `Record<Entitlement, …>` exists
  anywhere, so the fourth member breaks no exhaustiveness, and every UI check is
  an `includes(…)` against a list
- Breaking? **No.** Everything here is additive. `Entitlement` gaining a member
  widens a union, which no existing consumer narrows over; the new schemas have
  no existing callers by design — Phase 0 lands the words, and Phases 1 to 4
  supply the readers

## 2026-09-15 — `losesOnLapse`, and `sessionId` on a started checkout

- Added: `PlanBillingView.losesOnLapse` — the entitlements an account would stop
  conferring if its subscription stopped (`apps/web/src/server/entitlements/
  accountPlan.ts`, mirrored in `apps/web/src/lib/accountPlan.ts`)
- Added: `CheckoutStart.sessionId` and `kind: "checkout"`'s `sessionId` on
  `POST /api/billing/change` — the Checkout Session's own id
  (`apps/web/src/server/billing/{checkout,planChange}.ts`)
- Why, for `losesOnLapse`: the account sheet's past-due and lapsed banners each
  name what a lapse costs other people, and **neither set already on the wire
  can answer that**. The effective entitlements include what grants supply, so
  reading them names losses that never happen; the held plan's own list is blind
  to grants, so it names a loss that does not occur for any account whose grant
  covers the same thing — on this deployment, most of them, since every account
  predating M20's migration carries a founder grant. Both are false in one of
  the two worlds. The value is the difference of two unions, computed once by
  `entitlementsLostIfSubscriptionStops`
- **A list rather than the one boolean the sheet needs today**, so the next
  sentence that has to name a loss needs no second wire change
- Why, for `sessionId`: the plans route decides "did this checkout reconcile" by
  comparing against a baseline, and its only other source was the first read
  AFTER returning from Stripe — which loses a race to a fast webhook and leaves
  a completed purchase sitting on the pending screen. The id lets the browser
  key a baseline captured BEFORE the redirect to the session it describes. It is
  not a secret and it proves nothing on its own; only the webhook does
- Consumers updated: `apps/web` (account sheet, plans route, and the fixtures in
  `PlanSection.test.tsx` / `PlansScreen.test.tsx`, which the wire-shape
  type-identity checks required)
- Breaking? **No** for `sessionId` — an added optional field on a response.
  **Yes, narrowly,** for `losesOnLapse`: it is required on `PlanBillingView`, so
  any other construction of that type fails to build until it supplies one. That
  is the intended behaviour of the wire-shape checks and it caught both fixtures
  in this PR rather than letting them drift

## 2026-09-14 — `SubscriptionStatus`, and what still confers

- Added: `SubscriptionStatus` — the eight statuses a Stripe subscription can
  hold, spelled as Stripe spells them
  (`packages/contracts/src/entitlement.ts`)
- Added: `CONFERRING_STATUSES` — the three under which a subscription is still
  handing its account the plan it pinned (`trialing`, `active`, `past_due`)
- Why: M21 link 1. The subscription row stores what Stripe told us, and the
  vocabulary for that has to cross a boundary — the webhook writes it, the
  account sheet renders it, and the Entitlements resolver reads whether it still
  confers
- **A transcription, not a model.** M21 link 2's division of authority is that
  the plan version is the source of truth for what is granted and Stripe is the
  source of truth for what is charged. Translating a status at the write
  boundary is how two sources of truth start to disagree: a status we had no
  word for would have to be mapped onto one we did, and the first such mapping
  is silent. A status Stripe adds later fails *parsing* instead, loudly, at the
  one place equipped to say so
- **`past_due` confers**, and that is the milestone's grace window rather than
  an oversight: a declined card keeps its entitlements for three days from the
  decline (M21 link 6). The window — not the status — is what ends that, so this
  list answers only the first half of the question and
  `server/billing/standing.ts` answers the second
- **No member of this enum is an entitlement**, and no gate reads one. What an
  account may do is still `can(ent, capability)` over the resolver's answer.
  M21 adds no entitlement and no gate
- **Presentation is a different vocabulary and is not here.** The account sheet
  reads `Active` / `Free week` / `Payment failed` / `Lapsed` — four words over
  eight statuses plus a window — and that mapping is a rendering decision
- Consumers updated: `apps/web` (`server/db/schema.ts`, the whole
  `server/billing/**` module)
- Breaking? no — additive

## 2026-09-13 — `AdminGrantInput`, and a fourth `PlanId`

- Added: `AdminGrantInput` — `{ userId, planId, expiresAt: string|null, reason }`
  (`packages/contracts/src/entitlement.ts`), the operator console's one write
- Changed: `PlanId` gains **`studio`**. Its version entry ships `enabled: false`
- Why: M20 links 7 and 8. `studio` is the milestone's **fourth-plan proof** — a
  plan granting `trip.collaborators` **without** `ai.command`, so it is
  incomparable with `plus` and no rank can place it. The gate box asks for a
  plan that can be *added*, not one that could be, and adding it cost this one
  member plus one entry in the committed plan file: **no gate, resolver or
  authorisation path changed.** `planVersions.fourthPlan.test.ts` proves that
  by sweeping the whole app for a *comparison* against a plan id
- **The honest limit, written down rather than left to be found as a
  contradiction:** `studio` IS a subset of `premium`, because `premium` holds
  the entire three-word vocabulary. That is a fact about there being three
  capability strings, not about the plans, and it stops being true the moment a
  fourth capability exists that `premium` does not grant. The incomparability
  with `plus` never depended on it
- **`AdminGrantInput` carries no version field**, deliberately: a grant pins the
  version live when it is issued, resolved server-side. An operator typing a
  version number is an operator who can type one that does not exist, and the
  failure would be a silent entitlement hole rather than a 400. `expiresAt` is
  nullable rather than optional — "forever" is a decision, and an omitted field
  would let one be made by accident. `reason` is required: a comp nobody can
  explain six months later is a billing dispute with no evidence
- **No price field.** M20 never learns what a plan costs
- Consumers updated, same PR: `app/api/admin/grants/route.ts` (the only write on
  the operator surface — it refuses a disabled plan, so `studio` is published,
  typed and resolvable while being unreceivable),
  `components/admin/GrantForm.tsx`, `server/entitlements/planVersions.ts`
- Breaking? no — `AdminGrantInput` is new, and widening a `z.enum` accepts
  strictly more. Nothing that parsed before stops parsing

## 2026-09-13 — `TripAccess.collaboratorsEntitled`: is this trip collaborative

- Added: `collaboratorsEntitled: z.boolean()` on `TripAccess`
  (`packages/contracts/src/access.ts`). Nothing else changed shape
- Why: M20 link 6. Inviting anyone requires the trip **owner's**
  `trip.collaborators`, and the Travelers panel has to know before it renders a
  control — the design handoff (§17.3) does not disable the *Invite someone*
  button for an unentitled owner, it does not render it at all and puts a
  named-tier block in its place
- **The OWNER's entitlement, not the reader's**, and the asymmetry is the
  design: the owner is the billing subject, so an editor reading this learns
  whether the trip they are on is collaborative, not whether their own account
  could pay for one
- **Advisory, exactly like `myRole`.** `POST /api/trips/:tripId/invites`
  refuses with **402** and `code: "collaborators-not-entitled"` whatever a
  client does with this field
- **Entitlements never learns what a trip is** (ADR-045 rule 5). This is the
  boolean Access & Membership reads out of that module and puts on its own DTO;
  `trip.collaborators` is an opaque capability string on the other side of that
  call, and `moduleBoundary.test.ts` enforces the direction
- Consumers updated, same PR: `app/api/trips/[tripId]/access/route.ts`
  (computes it from the owner; the demo trip is entitled by construction,
  because its travellers are invented people and that path must touch no
  database), `components/trip/TravelersPanel.tsx` (the named-tier block and the
  lapse banner)
- Breaking? no — a new required field on a response DTO, produced by the one
  route that builds it. No stored payload and no request shape moved

## 2026-09-13 — `ai-not-entitled` answers 402, not 403 (BREAKING, wire)

- Changed: `POST /api/trips/:tripId/ask` answers **402 Payment Required** with
  `code: "ai-not-entitled"` where it answered **403 Forbidden**. The body's
  shape and the `code` string are unchanged
- Changed: the refusal's `error` text. It was *"AI is not available for this
  account."*; it is now one exported constant, `AI_NOT_ENTITLED_REASON`
  (`apps/web/src/server/ai/modelSelection.ts`), which **names the tier**:
  *"The assistant is part of Plus. This account is on a plan that does not
  include it."*
- Added: `AI_NOT_ENTITLED_STATUS` beside `AI_NOT_ENTITLED_CODE`, on both sides
  of the UI/server wall (`server/ai/modelSelection.ts` and `lib/apiClient.ts`),
  pinned equal by the existing cross-wall parity test
- Why: M20 link 4. `modelSelection.ts` recorded the old choice in as many
  words — *"403, not 402: 402 asserts a payment relationship that does not
  exist yet"* — and M20 creates one. The two statuses differ by exactly what
  matters at this surface: a 403 says the account did something it may not, a
  402 says it does not have a thing it could have. The second is actionable
- **Breaking? YES, and this is the one wire break M20 makes.** The `code` is
  unchanged, so a client branching on it — which is what this repo's own
  client does, and what the code exists for — is unaffected. Anything branching
  on the status alone moves with it. There is no compatibility window: the
  status and the meaning changed together, and serving 403 to "old" clients
  would mean serving the wrong answer to all of them
- Consumers updated, same PR: `lib/apiClient.ts` (the constant and its error
  table), `components/board/TripBoardScreen.tsx` (stops rewriting the refusal
  as *"The assistant is switched off for this account"* — a permission error
  where the server now sends a tier — and passes `askUpgrade` from the CODE,
  never from the prose), `components/assistant/useAskThread.ts` (carries
  `askErrorCode` beside `askError`, because a surface cannot tell an actionable
  refusal from a failure by reading prose), `components/assistant/AssistantRail.tsx`
  (renders this one refusal as a `role="status"` upgrade block rather than a
  `role="alert"` red line)
- **No price, anywhere on this path.** M20 never learns what a plan costs. The
  refusal names `Plus` and stops; the rail says plans live in account settings
  and offers no control, because M20 ships no billing surface for one to open —
  M21 link 5 fills the `onOpenAccount` seam. A test asserts the rendered
  refusal carries no currency, amount or period

## 2026-09-13 — the entitlement vocabulary: what an account may do

- Added: `Entitlement` (`ai.ask` | `ai.command` | `trip.collaborators`),
  `PlanId` (`free` | `plus` | `premium`), `PlanVersionRef`
  (`"<planId>@v<n>"`, regex built from `PlanId.options`), `GrantSource`
  (`trial` | `referral` | `admin` | `founder`), plus the `ENTITLEMENTS` and
  `PLAN_IDS` iteration constants — all in
  `packages/contracts/src/entitlement.ts`, re-exported from the index
- Why: M20 link 1 — the first commercial vocabulary in the product. ADR-045
  rule 6 splits the Entitlements module in two: **contracts owns the words,
  the committed plan file owns the offers.** A capability no code checks is
  meaningless, and a check for a capability that does not exist must fail to
  compile — which is why the strings are an enum here rather than data in the
  plan file
- **`PlanId` is an identity, not a rank.** There is no ordering export beside
  it and none inside the file; `z.enum` preserves declaration order in
  `.options`, and that order is an artifact of how the constant is written,
  never authority. `accessPolicy.ts`'s `RANK` is the right shape for roles
  inside one trip and the wrong shape here — a comparison operator near a plan
  forces every later tier to be a superset of an earlier one, permanently
  (ADR-045 rule 4). `test/entitlement.test.ts` sweeps the file's own source
- **This package says the words and never what a plan contains.** No `PLANS`
  constant, no ceilings, and **no price of any kind** — M20 publishes versions
  that are free by construction and M21 link 2 adds `priceMinor`, `currency`
  and `stripePriceId` to the plan file's entries. A price string in a M20 diff
  means the split failed, and a test asserts its absence here
- **No trip type is imported and no planning capability is named.** ADR-045
  rule 5: Entitlements answers `can(account, "trip.collaborators")` and the
  *caller* knows that capability is about invites. There is deliberately no
  `trip.plan` string, because trip planning is free for every account and a
  capability that exists is one somebody will eventually check
- Consumers updated: `apps/web` —
  `src/server/entitlements/planVersions.ts` (the committed plan-version file,
  typed against `Entitlement`), `src/server/entitlements/capability.ts`
  (`can()`), and `src/server/assistant/entitlements.ts`, whose `AiCapability`
  becomes `Extract<Entitlement, "ai.ask" | "ai.command">` rather than two
  hand-written strings — exactly what that file's comment said would happen
  when link 1 landed — so the kernel's subset is provably a subset
- Breaking? no — every name is new. Nothing parsed differently, no stored
  payload changed shape, and no wire response moved. *(M20 Phase 3's 403→402
  on `/ask` and `/ai` **is** a breaking wire change and gets its own entry
  when it lands.)*

## 2026-09-13 — `PageContext.kind`: which page this is, stored
- Added: `kind: z.literal("overview").optional()` on `PageContext`
  (`packages/contracts/src/pages.ts`). Nothing else changed shape
- Why: SPEC §25 — *"every trip is created with one notebook page it cannot
  delete"*. Something has to say WHICH page that is, and it cannot be the title
  (a reader may rename it) or the position (sorting decides that). It is in
  `context` rather than as a column because `pages.context` is already `jsonb`
  and this is a fact about the page's identity, which is what that field holds
- **Not a scope.** A page is trip-bound and about nothing in particular (§18);
  `kind` says which page it is, not what it is about
- **This entry is late, and that is the finding rather than the fix.** The field
  landed with the §25 work and Invariant 5 says contracts change by protocol,
  not by drift — CodeRabbit flagged the missing entry on PR 170. Recorded here
  with the behaviour it turned out to need, which is worth more than a
  same-day stub would have been
- **Optional, so every page written before it parses unchanged**, and its
  absence is the ordinary case: `isOverviewPage` is `context.kind ===
  OVERVIEW_KIND`, false for every page that has no `kind` at all
- **It is IMMUTABLE once stored, and that is enforced rather than assumed.**
  `updatePage` carries the stored `kind` across a PATCH and discards the
  caller's, and `deletePage` refuses in its own `WHERE` clause rather than in a
  read-then-delete pair. Before both, a PATCH carrying `{ tripId }` — which is
  exactly what the one route that PATCHes a page sends — stripped the marker,
  and the next DELETE removed the page every trip is supposed to keep. Three
  integration tests pin it, including one that marks a row through raw SQL to
  prove the refusal is the database's
- Consumers updated: `packages/pages` (`OVERVIEW_KIND`, `isOverviewPage`,
  `overviewPage`'s `buildContext`), `apps/web` (`server/pages.ts`,
  `OverviewLens`, the pages routes)
- Breaking? no

## 2026-09-13 — `trip.countdown` joins the `attribute` allow-list
- Added: `"trip.countdown"` to `AttributeFieldRef`
  (`packages/contracts/src/pages.ts`). Nothing else changed shape
- Why: the Overview a brand-new trip opens on is otherwise a page of empty
  states. Every other widget reads the trip against itself; this one reads it
  against **today** — "in 34 days", "starts tomorrow", "day 3 of 14", "ended
  last week" — and it is the one line on a new trip's Overview that is about to
  be true. It is an `attribute` field rather than a thirteenth primitive for
  ADR-039 decision 6's reason: it reads one fact about one thing and there is no
  set to narrow, so `LEGAL_FILTERS.trip` being empty is the right answer for it
- **Additive to a live database, and it does not migrate anything.** A preset is
  data, not a stored identifier (ADR-039 decision 4): a document stores
  `attribute` and `{ field: "trip.countdown" }`, and no page written before this
  can contain the new value. Widening a `z.enum` accepts strictly more, so every
  stored `attribute` node parses exactly as it did
- Consumers updated: `packages/pages` (`attribute`'s `read()` and its
  `NOTHING_TO_SHOW` map, the `trip.countdown` preset, `WidgetContext.today`),
  `apps/web` (`MacroView` passes the reader's date, `lib/today.ts` reads it).
  The registry's own tests enumerate the enum — `registry.test.ts`'s
  "names each primitive's non-filter params" and `attribute.test.ts`'s
  "accepts every field on the list" both failed on the new member, which is what
  those tests are for
- Breaking? no

## 2026-09-12 — `Location.precision`: what a coordinate DESCRIBES, so the map can stop overclaiming
- Added: `LocationPrecision = z.enum(["venue", "area", "city"])`, exported, and
  `precision: LocationPrecision.optional()` on `Location`
  (`packages/contracts/src/activity.ts`). Nothing else changed shape. Because it
  sits on `Location`, it reaches `AddActivity`/`UpdateActivity` and both activity
  event payloads for free — unlike `placeRef` below, this one IS meant to be
  stored forever
- Why: a user asked the assistant to add locations to a day of Jeonju stops on
  prod (2026-09-12) and the approval answered 400 "This change would have no
  effect." LocationIQ carries none of those venues — KI-2026-08-30-f records that
  OSM's coverage of small independent venues is structurally thin, so this is the
  common case rather than the rare one. The fix is for enrichment to fall back to
  a city-level coordinate, and the moment it does, a city centroid and a real
  venue fix become byte-identical in storage. The map cannot draw an honest pin
  for something it cannot distinguish, so the distinction has to be stored
- **The three words are not new, and that is the point.** `scripts/geocode-content.py`
  already tiers its answers `venue`/`area`/`city` and refuses to write the third
  (`docs/guidelines/content-bundles.md:314-325`, "City pins are withheld because
  putting every stop of a day on one point draws a map that says something false
  about the day"). Reusing that vocabulary makes the offline pipeline's tiering
  and the runtime's the same concept rather than two that drift. It also records
  what changed about the old objection: the map now groups coincident city-level
  stops into one pin, which is the half that was missing when city pins were
  withheld
- **Granularity, not quality — and absent means UNKNOWN.** A city centroid is a
  precise coordinate for a city, not an imprecise one for a venue; naming the
  granularity keeps it a fact rather than a verdict. There is deliberately **no
  `.default()`**: every location already in the database predates this field —
  the hand-authored Japan fixtures, everything a user typed, every coordinate the
  assistant has written — and defaulting them to `venue` would claim a precision
  nobody established, which is the laundering of a guess into a stored fact that
  KI-15 is about. `packages/contracts/test/location-precision.test.ts` pins the
  enum, the absence, the command/event round-trip, and a pre-`precision`
  `trip_details.doc` still parsing (the `area`/KI-35 tripwire, repeated — M18
  shipped a required field into this shape and 500'd every pre-M18 board)
- **Deliberately NOT a fourth tier for the assistant's own unverified guess.**
  When no vendor can corroborate a venue, enrichment keeps the model's own
  coordinates, and those reach the map indistinguishable from a vendor-verified
  venue — arguably the least trustworthy pin on it, since a city centroid is at
  least a real place. Enrichment therefore leaves `precision` ABSENT for them
  rather than claiming `venue`. Naming that tier is a product decision about what
  the map should claim, not a shape this change can settle
- Consumers updated: `packages/domain/src/trip/equality.ts`
  (`activityStatesEqual` — a field missing there makes changes to it a silent
  no-op, which is KI-54 and is exactly the bug class that produced this work);
  `apps/web/src/server/ai/geocodeEnrichment.ts` (writes it);
  `apps/web/src/server/assistant/tools/read.ts` (the assistant's view of a
  location, so it can say a stop is only placed at city level instead of implying
  it pinned it); `apps/web/src/components/lenses/` (MapLens, mapRailData,
  MapLegend — the grouped disc and its legend key)
- **The enum is exported as a named schema, and `area` is currently unreachable
  at runtime.** `GeocodeResult` carries no granularity of its own, so
  `enrichCommandLocations` can only write `venue` or `city`; the middle tier
  exists so the runtime enum can represent what `geocode-content.py` already
  produces offline, which is the whole point of sharing one vocabulary. Anything
  rendering these must still treat `area` as possible. Exported because the first
  consumer (`read.ts`) was otherwise reduced to
  `Location.innerType().shape.precision.unwrap()` — a reach through `Location`'s
  `.refine()` that breaks the moment the refinement moves
- Breaking? **no.** Optional, no default, additive against a live database;
  pre-change projections parse unchanged, and every consumer treats absence as
  "unknown" rather than as a tier

## 2026-09-12 — `placeRef` on `AddActivity`/`UpdateActivity`: the grounding citation (M9 link 1, KI-81/KI-15)
- Added: `placeRef: z.number().int().nonnegative().optional()` on `AddActivity`
  and `UpdateActivity` (`packages/contracts/src/activity.ts`). Nothing else
  changed shape
- Why: M9's grounding. A proposed stop's `location` is currently whatever the
  model wrote, and blind enrichment then geocodes that text — which is how a
  Niagara Falls dinner moved to Shropshire (KI-15). The field is the citation
  half of the fix: the model cites candidate N of what the server's place search
  returned this turn, and the server resolves the ref into the vendor's name and
  coordinates. The tool that produces the candidates and the resolution that
  consumes the ref are the next PR; this is the shape they both agree on, landed
  first so neither is written against a type that does not exist yet
- **Optional, and that is the design, not a migration convenience.** A location
  a *user* typed arrives as free text with no ref, and `enrichCommandLocations`
  still geocodes it best-effort. Grounding replaces the model's guess, never the
  user's words — which is what closes KI-15's remaining half rather than
  deleting the fallback
- **Transport only: deliberately NOT added to `ActivityPayloadFields`**, so it
  reaches neither `ActivityAddedV1` nor `ActivityUpdatedV1`. An index into a
  per-turn server-side cache means nothing once the turn is over; what is worth
  storing forever is the resolved place. `packages/contracts/test/m9-place-ref.test.ts`
  asserts the payload shapes stay free of it, because "we resolve it before the
  domain sees it" is a claim a later PR could quietly stop honouring
- Consumers checked, and this is the part invariant 5 is actually about — every
  place that enumerates activity-command fields BY HAND was inspected:
  - **Derived, so they carry it for free and are tested to:** the planning tools
    (`assistant/tools/planning.ts`, one tool per `BatchableCommand` member with
    the id fields subtracted — `planning.test.ts` now pins that the subtraction
    never reaches `placeRef`), `batchResolver.ts` (copies every non-ref arg, then
    parses), `parseApprovedCommands` (`ai/writeTools.ts`, re-parses through
    `BatchableCommand` — `writeTools.test.ts` now pins that the approval door
    carries a ref through), `AssistantProposal.commands`
    (`contracts/src/assistant.ts`) and the client that posts it back
  - **Hand-enumerating and correctly unchanged:** `decideTripCommand` and
    `evolveTrip` (`@tc/domain`) enumerate the fields that get STORED, which
    `placeRef` is not; `describeProposedChange`/`summarizeBatch` switch over
    command TYPES and word `title`, not the field set; `src/mocks/handlers.ts`
    mirrors the domain's projection and would drift from the real server if it
    started keeping a ref
- `@tc/fixtures` exercises it in `src/japan/placeRef.test.ts`: the canonical
  Japan commands now parse through `TripCommand` (nothing in that package ever
  did, so a tightened activity command could have broken `db:seed` at runtime
  with the package green), a ref rides them without being rejected, and no
  fixture row carries one — there is no search turn behind a hand-written row.
  `pnpm seed:verify` green, report unchanged
- Breaking? No. The field is optional on both commands, absent from every event,
  and no stored payload changes

## 2026-09-11 — the `/ask` stream envelope: `AskStreamMetadata`, and the proposal it carries (KI-22, M9 Phase 0 P6)
- Added: `packages/contracts/src/assistant.ts` — `AskStreamMetadata`, the union
  of the four shapes the `/ask` stream's final chunk may carry as the AI SDK's
  `messageMetadata` (`{ proposal }` · `{ pageInserts: { content } }` ·
  `{ composeError }` · `{}`), plus the payload schemas it is built from:
  `AssistantProposal`, `ProposedChange` and `ProposedInsert`. Also `SIMULATED_HEADER`
- Why: KI-22. The envelope was an object literal in `handleAskRequest.ts` and a
  set of `typeof` guards in `apiClient.ts` — a cross-boundary type living in
  neither `packages/contracts` nor this file, which is invariant 5's drift case
  exactly. `AssistantProposal` was worse than unschematized: it was hand-written
  TWICE, once per side, and the copies had already diverged — `ProposedChange.type`
  was `BatchableCommand["type"]` on the server and `string` on the client, which
  is how a test fixture asserting `type: "activity.move"`, a name no command has
  ever had, sat in the suite unnoticed. It fails to compile now
- Named `AskStreamMetadata` after the SDK field it IS, not `AskEnvelope`:
  `envelope.ts` already exports `EventEnvelope` for the event log's envelope, and
  two envelopes in one package is a collision the reader pays for. In a new file
  rather than in `pages.ts` or `trip.ts` because it belongs to neither module —
  it composes both (`BatchableCommand`, `PageDoc`)
- `ProposedChange.type` is derived from `BatchableCommand.options`, not a
  hand-written `z.enum`, so a thirteenth command joins it for free
- **`simulated` is deliberately not a member of the union, and the decision is
  half of what KI-22 asked for.** It is a response header
  (`x-tc-ai-simulated`), set before a byte of the stream so a turn that fails
  mid-answer is still badged; stream metadata rides the FINAL chunk, which that
  failure path never sends, so folding it in would reintroduce the bug the header
  exists to prevent. What it needed was one owner rather than a schema — it had
  two, and `apiClient.ts` carried a comment explaining that it could not import
  the server's copy. The NAME moves here; the transport does not change
- Consumers updated: `apps/web` — `server/ai/handleAskRequest.ts` (the
  `messageMetadata` callback and `pageInsertsMetadata` are typed
  `AskStreamMetadata`, so a misspelled key is a compile error; the local
  `SIMULATED_HEADER` is gone), `server/ai/writeTools.ts` (the local
  `AssistantProposal`/`ProposedChange` interfaces are gone), `lib/apiClient.ts`
  (parses through `AskStreamMetadata`; `proposalFrom`, the local
  `ProposedInserts` schema, the duplicate types and the re-declared header
  literal are gone, and `pageInsertsFrom` is reduced to the migrate-on-read step
  a schema cannot do), `components/assistant/ProposalCard.tsx` and three test
  files that imported the type from `@/lib/apiClient`
- **Nothing on the wire changed**, which is the point: the bytes the server
  writes and the bytes the client reads are identical, and the `/ask`,
  `/ask/apply` and telemetry integration suites plus the milestone e2e ran
  unedited to prove it
- Read path, and the one behaviour that DID change: the client now rejects a
  payload it used to repair. `changes` and `skipped` were read with a
  `flatMap`/`filter` that dropped a malformed entry and kept the rest, so a
  proposal could reach the card describing fewer changes than Approve would
  commit — the same desync the all-or-nothing rule on `inserts` was written to
  prevent, pointed the other way. A malformed entry anywhere now fails the whole
  parse and no card is rendered. No server this repo has ever shipped can produce
  such a payload
- Forward compatibility is deliberate and asymmetric: the three payload branches
  strip an unknown key, so a key a newer deployment adds beside a valid
  `proposal` costs an older client nothing; the empty branch is `strictObject`,
  because a permissive `z.object({})` matches any object and would swallow every
  malformed payload as "nothing"
- **Review follow-through on #163 — two holes the schema alone had left, both
  unreachable from our own server and both fixed for the same reason: a contract
  that holds only while the producer is correct is not doing KI-22's job.**
  - The empty branch's inferred type is `Record<string, never>`, not the `{}`
    zod infers. `{}` is assignable FROM every object, so a single `{}` member
    made the whole union accept any object and a producer's
    `{ proposalTypo: proposal }` compiled. The client's parse still rejected it;
    what failed was the producer-side safety that is half of why this moved
    here. Runtime is unchanged — the branch still parses `{}` and still rejects
    `{ anything: 1 }` — and a `@ts-expect-error` test now holds the guarantee
  - A chunk carrying more than one RECOGNISED outcome key is rejected. A union
    returns the FIRST matching branch, so `{ proposal, composeError }` parsed as
    the proposal and silently discarded the server's refusal, and
    `{ proposal: <invalid>, composeError }` fell through to the refusal — a
    valid sibling key hiding a broken one. An unrecognised key beside a single
    outcome is still stripped: this narrows ambiguity between known shapes and
    is deliberately not `.strict()`
- Breaking? **no.** No wire field added, renamed or removed, and no stored data
  is involved — the envelope exists only for the lifetime of one streamed turn

## 2026-09-06 — `SavedDay.authorKind`: a playbook says who wrote it
- Added: `SavedDayAuthorKind` (`"human"` · `"ai"`) and `SavedDay.authorKind`,
  defaulted to `"human"`, in `packages/contracts/src/saved.ts`
- Why: Mitchell, 2026-09-06 — *"we will need to indicate in the database when
  its a human playbook or a AI seed data"*. The content importer
  (`travel-collab/content-bundle/v1`, ADR-041) seeds a library of generated
  playbook days beside days people kept out of their own trips, and the two have
  to be distinguishable from a row, not from a commit message
- Named `authorKind`, not `origin`: `Origin` in `history.ts` already means the
  provenance of a batch of EVENTS (user / undo / redo / revert) and
  `events.origin` is a real column carrying it. It is also not an id — `ownerId`
  is who owns the day, this is what sort of author wrote it
- Consumers updated: `apps/web` (`saved_days.author_kind` + migration
  `0017_saved_day_author_kind`, `newSavedDayRow`, `fromRow`, `toDiscoverDay`,
  the local `DiscoverDay` response shape, and `AuthorKindBadge` on the Discover
  card and the shared-day screen), `@tc/fixtures` (the bundle schema's
  `bundle.origin`, and `resolvePlaybook`)
- Read path: an unparseable stored value falls back to `"human"` and LOGS,
  rather than dropping the row the way an unparseable `stops` or `visibility`
  does. That asymmetry is deliberate and is argued in `fromRow`: those two
  decide what a reader may see, this decides a label — and only `"ai"` is ever
  rendered, so a value we cannot read asserts nothing about the author, which is
  the truth
- Breaking? **no.** The column is `NOT NULL DEFAULT 'human'`, so the migration
  lands on existing rows with no backfill; the contract field is `.default()`,
  so a producer that omits it still parses. Every route except the importer
  writes `"human"` by not saying anything

## 2026-09-04 — `PageDoc` v2: the seventeen widget names become twelve primitives
- Added: `AttributeFieldRef` in `packages/contracts/src/pages.ts` — the closed
  list of fields `attribute` may read (`trip.name`, `trip.budgetRemaining`,
  `account.name`, `account.homeAirport`). Named `…Ref` rather than
  `AttributeField` because `manifest.ts` already exports that for a describable
  field of a collection, which is a different thing
- Added: `WIDGET_NAME_MIGRATION` and the v1 → v2 step in
  `PAGE_DOC_MIGRATIONS` (`packages/contracts/src/pageDoc.ts`).
  `CURRENT_PAGE_DOC_VERSION` is **2**, derived from the chain as it always was
- Why: ADR-039 decision 9, *"one migration, once"*. Four of the seventeen names
  were the same widget written twice, and a preset is data that is never stored
  — so this is the whole cost of the vocabulary change to stored documents, and
  it is one function. `PAGE_DOC_MIGRATIONS` was built empty for exactly this
- Note: the node SHAPE is unchanged, which is what lets the step be
  `(PageDoc) => PageDoc`. It rewrites `attrs.name` and the KEYS of
  `attrs.params` (`dayRef` → `day`), both of which the current schema already
  accepts. The file's warning that a real migration would need a per-version
  schema is still owed by the first change that alters the vocabulary of nodes
- Note: a name this build does not recognise is left ALONE, not dropped —
  decision 3's carry-don't-drop applied to a name rather than a node type
- Consumers updated: `@tc/pages` (the twelve primitives, the preset table, and
  `insertPreset`; the seventeen named defs are deleted), `apps/web` (the picker,
  the slash menu, drag-and-drop, the chrome row, the assistant's tool surface,
  and `apiClient`, which now migrates an inserts payload before it reaches the
  editor)
- Fixtures: `packages/contracts/test/fixtures/pageDocV2.ts` is the v2 golden,
  hand-written beside the now-FROZEN v1 one. The round-trip tests moved to it;
  the v1 golden is what the migration is tested against
- Breaking? **no for readers, yes for writers.** Every stored v1 row migrates on
  read and is written back at v2. Nothing outside this repo writes these
  documents. A build older than this one reading a v2 row would refuse it
  (`migratePageDoc` rejects a future version) and open the page read-only with
  an explanation, which is ADR-038 decision 4 working as designed

## 2026-09-04 — the filter vocabulary: six dimensions and their value shapes
- Added: `FilterDimension` (`day` · `city` · `tag` · `kind` · `person` · `dates`),
  `CityRef`, `KindRef`, `PersonRef`, `DateRangeRef` and `FILTER_VALUE_SCHEMAS` in
  `packages/contracts/src/pages.ts`. Together with the existing `DayRef` and
  `TagRef` they are the closed vocabulary a widget's selection can be narrowed
  along (ADR-039 decision 1)
- Why: they are here for exactly the reason `DayRef` and `TagRef` are — these
  values are PERSISTED in `MacroNode.attrs.params`, and the editor, the AI
  compose path and the resolvers all read them. `FILTER_VALUE_SCHEMAS` is the one
  map `@tc/pages` builds each primitive's params schema from, so "the declared
  filters and the params schema agree" is true by construction rather than by six
  files remembering
- Note: **an absent dimension means every member, not "unset"** (ADR-039 decision
  2). `TagRef` already worked this way; this generalises it. `DateRangeRef`
  refuses a reversed range rather than swapping the endpoints — quietly
  reinterpreting a mistake is how a widget shows a confident wrong answer — and a
  single date is `from === through`, so the control has one shape rather than two
- Note: `PersonRef` is **vocabulary, not a capability** (ADR-039 decision 7).
  `TripMember` has no display name and no stop carries a person, so a widget
  handed one renders the "needs a field" state. It is declared now so the shape is
  settled; the capability lights up with M13 `add-stop-who` / M19 link 3
- Consumers updated: `@tc/pages` (the legality matrix, `filterParams`, and the
  eleven primitives), `apps/web` (`MacroView`'s `person` branch now says "needs a
  person field" rather than "no one set", which invited a choice no control can
  offer)
- Breaking? no — every schema is new, and nothing stored today carries one

## 2026-09-04 — `TagRef`, and `valueKindOf` through a wrapper
- Added: `TagRef` in `packages/contracts/src/pages.ts` — the value shape of a
  `tags` input inside one widget's params, alongside `DayRef`. It is
  `ActivityTag`; absent means "every stop", which is a real binding and not an
  unset one
- Why: it was declared locally inside `stop.line`, in `@tc/pages`. ADR-037
  decision 9 puts these shapes in `packages/contracts` precisely because "the
  editor, the AI path and the resolvers all read them", and this one is
  PERSISTED in every document carrying that widget — three readers of a stored
  value with no single definition between them. Found by Copilot on PR 139
- Note: this is narrower than decision 9's own row, which reads
  `"all" | ActivityTag[]`. SPEC §18 (later) asks for one tag or none, and no
  control in the design expresses a set. Recorded in the ADR as Mitchell's call;
  widening is one line here plus a control
- Changed: `valueKindOf` now walks a schema's wrappers, so a kind attached by
  `described()` survives a later `.nullable()` / `.optional()`. It read only the
  outer object, so an ordinary nullable field was published with a label and no
  kind — "listed but not printable". `unwrapSchema` is shared with the
  manifest's label lookup, which already unwrapped
- Consumers updated: `@tc/pages` (`stop.line`), `apps/web` (the bind controls
  read the shared schema)
- Breaking? no — `TagRef` is the shape `stop.line` already wrote, given a name
  and a home; the `valueKindOf` change only widens what it can find

## 2026-09-04 — the widget contract completed: `WidgetShape`, value kinds, an optional trip
- Added: `WidgetShape` (`single` | `block` | `repeat`), superseding `MacroKind`
  for widget definitions — `MacroKind` could say inline or block and had nowhere
  to put a repeater (link 6). `MacroKind` stays for the older callers
- Added: `ValueKind` (`money` | `date` | `count` | `text` | `duration`) and
  `described(kind, label, schema)`, which annotates a readable field with both
  facts in one line. `TripGlobals`' fields all go through it
- Changed: `AttributeEntry` is a Zod discriminated union with `AttributeField`,
  so the type is inferred rather than hand-written (invariant 5) and the
  manifest's own output is parseable — a malformed entry is now a test failure
- Changed: `AttributeRef` refuses a `key` with no `collection`
- Why: all four came out of Copilot's review of PR 134. The value kind is what
  ADR-037 open question 4 means by "how to serialize them"; without it
  `costSubtotal` was indistinguishable from `activityCount`, so the manifest
  could name a field and still not say how to print it
- Consumers updated: `@tc/pages` (`MacroDef` gains `title`, `shape`, `preview`
  and an `item?: ItemScope` argument; `WidgetContext.trip` becomes optional and
  every resolver answers `unbound("trip")` without one), `apps/web`
  (`MacroView` renders that state) — in this same PR
- Breaking? **no** on the wire. `TripGlobals`' shape is unchanged — `described()`
  is `.describe()` plus a WeakMap entry, so the schema it returns parses
  identically. The widget-definition changes are internal to `@tc/pages`

## 2026-09-03 — the attribute manifest, and `AttributeRef` (ADR-037 open question 4)
- Added: `buildAttributeManifest()`, `AttributeEntry`, `AttributeRef`
- Why: the settled answer to *"a developer adding a new global attribute gets it
  for free"* — a widget whose control is a searchable select over a GENERATED
  list of readable paths, with a structured stored param and no user-facing
  syntax. `{{trip.cities[Tokyo].activities.length}}` was dropped because a
  freeform string has no declared inputs (so no control, no preview, no
  `needs a field` badge) and cannot express a lookup that MISSES, which
  decision 6's "not set up" requires
- Built by inverting the **Zod** schema, not the TypeScript type, per that
  decision's own refinement: in this repo the type is the derived artifact
  (invariant 5), so inverting it would need the compiler API plus a codegen
  artifact to recover what Zod already holds at runtime. Walking
  `ZodObject.shape` needs no build step and lives in `packages/contracts`, which
  depends on nothing
- **Exposure is opt-in twice over**, which is the half that is a safety property
  rather than a feature: only schemas named in `MANIFEST_ROOTS` are walked
  (`TripGlobals` and nothing else — there is no "walk everything" entry point,
  so `TripDetail`'s `dismissedConflictIds`, `forkedFrom` and internal uuids
  cannot be published by accident), and within a root only fields carrying
  `.describe()` are listed. Anything added later is EXCLUDED by default
- `AttributeRef` is `.strict()`: an extra key is a parse error rather than
  something dropped on the next save, and a string expression does not parse at
  all
- Consumers updated: none yet — the `trip.attribute` widget that reads this
  needs an `attribute` input type and a control to render it, which arrives with
  the insert surface (item G). The manifest's contract is fully asserted by
  `packages/contracts/test/manifest.test.ts` in the meantime
- Breaking? **no.** Additive: new exports only

## 2026-09-03 — `TripGlobals`: the trip's addressable collections (ADR-037 open question 4)
- Added: `TripGlobals` (`days`, `cities`, `tags`, `bookedCount`) with
  `TripGlobalsDay`, `TripGlobalsCity`, `TripGlobalsTag`
- Why: ADR-037 open question 4's settled answer needs `trip.cities` to BE a
  collection. It is not stored — cities are derived per-activity by
  `citiesOfDay` in `@tc/domain`, and AGENTS.md's module map makes
  `apps/web/src/server/**` the only code that may import domain. So the
  projection is computed server-side, described here, and delivered to the
  client, exactly as `TripDetail` already is. Mitchell chose this shape over
  letting `@tc/pages` import `@tc/domain` (2026-09-03), which would have put
  domain code in the browser bundle through a side door that three files in
  `apps/web/src/lib` deliberately avoid
- Every field carries `.describe()`, which is not documentation: item E's
  attribute manifest is built by inverting this schema, per ADR-037 open
  question 4's settled refinement (invert the Zod schema, not the TS type,
  because in this repo the type is the derived artifact)
- `people` is deliberately absent, not empty: nothing links an activity to a
  person, and an empty array would read as "this trip has nobody on it" rather
  than "this build cannot answer that". It arrives with M13 `add-stop-who` /
  M19 link 3
- Consumers updated: `apps/web` (`server/tripGlobals.ts`, a new
  `GET /api/trips/:tripId/globals` behind the same viewer guard as the detail
  route, `fetchTripGlobals`, and `WidgetContext.globals` through
  `PageScreen` → `PageEditor` → `MacroView`) — in this same PR
- Breaking? **no.** Additive: a new schema and a new route. No existing response
  shape changed, and `fetchTripDetail` is untouched on purpose so the board, the
  lenses and the map do not pay for a projection only the Notebook reads
## 2026-09-03 — the page write path becomes `PageDoc`; the read path stays permissive (ADR-038 decision 4)
- Changed: `CreatePageInput.content` and `UpdatePageInput.content` are `PageDoc`,
  not `PageContent` — a document this build cannot parse is refused at the API
  boundary, and comes back out carrying its `v` (decision 2, "written on every
  save")
- Unchanged, deliberately: `Page.content` and `PageSummary` stay `PageContent`.
  A strict read schema would make `fetchPage` throw on exactly the row decision
  4 needs to show the reader a read-only explanation for. Read what is there,
  write only what we understand — the asymmetry is the design, and ADR-038
  decision 4 now says so
- Added: `newPageDoc(content?)` — builds a document at
  `CURRENT_PAGE_DOC_VERSION`, so no producer hard-codes `v: 1`
- Added: `collectPageDocNodeTypes(doc)` — every node type in a document, at any
  depth, with an unknown node reported by the type it WRAPS. This is the half of
  decision 4's guard contracts can answer without importing TipTap; the editor
  half is `PAGE_EDITOR_NODE_TYPES` in `apps/web`
- Moved: `MacroNode` from `pages.ts` to `pageDoc.ts`. Same export from
  `@tc/contracts`, no consumer change — `pages.ts` needs `PageDoc` now, and Zod
  schemas built at module load do not survive a circular import
- Why: ADR-038 decision 4. Its stated round-trip criterion was measured not to
  detect either form of the loss it exists to prevent (a `repeat` node and a
  newer build's node both round-trip byte-identically and both make TipTap
  discard the whole document) — see the ADR's 2026-09-03 amendment
- Consumers updated: `@tc/pages` (templates typed against the AST), `apps/web`
  (`PageScreen` guard + read-only page, `PageEditor`, `pageTools`, `apiClient`,
  `ComposePanel`, `NotebookScreen`, `NotebooksMenu`) — in this same PR
- Breaking? **yes, on writes only.** A `POST`/`PATCH` whose `content` is not a
  parseable `PageDoc` now 400s where it previously stored anything doc-shaped.
  No stored row changes and no migration is needed: reads stay permissive, `v`
  defaults to 1 for the rows that have none, and a row is rewritten at the
  current version on its next ordinary save

## 2026-09-03 — `PageDoc` widens to the real v1 vocabulary (ADR-038 amendment)

- Added to the node union: **`PageBlockquoteNode`, `PageBulletListNode`,
  `PageOrderedListNode`, `PageListItemNode`, `PageCodeBlockNode`,
  `PageHorizontalRuleNode`** at block position and **`PageHardBreakNode`** at inline
  position, plus `PageCodeTextNode` (a code block's text carries no marks) and
  `PageListContentNode`. `PageHeadingNode` now accepts **levels 1-6**, not 1-3
- The union is now **recursive** — `bulletList → listItem → paragraph`, and a blockquote
  holds blocks — so `PageNode` carries an explicit `z.ZodType` annotation and the four
  recursive shapes are hand-written interfaces. `serializePageNode` recurses with it
- Why: `PageEditor` loads full `StarterKit`, so every one of these is reachable **today**.
  They were classifying as `unknown`, and under ADR-038 decision 4 a document that does
  not round-trip opens **read-only** — so any existing notebook containing a bulleted list
  would have become uneditable the moment the editor integration landed. Mitchell chose
  widening the AST over narrowing `server/ai/pageTools.ts` (2026-09-03)
- Every shape here is **measured**, not read off the ADR: an editor built with
  `PageEditor`'s own `[StarterKit, MacroNodeExtension]` was fed one of each node and its
  `getJSON()`/`schema.nodes` read back. That is where `orderedList`'s second attr (`type`,
  not just `start`), `codeBlock`'s `language: null`, and the *absence* of an `attrs` key on
  `horizontalRule`/`hardBreak` come from. The previous entry's "levels 1-3 per the ADR" is
  what this reverses
- The v1 golden fixture grew to match. A golden that omits half the version it is the
  golden *for* is not a guard; it freezes when a v2 fixture sits beside it, not before
- Consumers updated: none — nothing imports `PageDoc` yet, which is exactly why this was
  worth doing now and not after the editor integration
- Breaking? **no.** Strictly widening: every document that parsed before still parses,
  and documents that previously became walls of unknown nodes now parse as themselves

## 2026-09-03 — `PageDoc`: the notebook document becomes a versioned AST (ADR-038 step 1)

- Added: `PageDoc` (`{ v, type: "doc", content: PageNode[] }`) and its node union —
  `PageParagraphNode`, `PageHeadingNode`, `PageWidgetNode`, `PageRepeatNode`,
  `PageUnknownNode`, plus `PageInlineNode`/`PageTextNode`/`PageMark` — in a new
  `src/pageDoc.ts`. With them: `PAGE_DOC_MIGRATIONS` (an ordered, currently EMPTY
  chain of pure `(doc) => doc` steps), `CURRENT_PAGE_DOC_VERSION` derived from its
  length, `migratePageDoc`, `parsePageDoc`, `serializePageNode`, `serializePageDoc`
- **`PageContent` is untouched and still in use.** `PageDoc` lands *alongside* it;
  swapping the call sites belongs with the editor work (ADR-038 decision 4) and would
  break the app if done here
- Why: `PageContent`'s `z.array(z.unknown())` cannot say whether a stored page is
  valid or what format it was written in. ADR-038 asked for the empirical answer first,
  and it is now measured rather than asserted — see
  `apps/web/src/components/pages/editor/PageEditor.test.tsx`, "PageEditor given a node
  type the schema does not know". TipTap does not throw and does not drop the one node:
  it catches ProseMirror's `RangeError: Unknown node type`, warns, and mounts an EMPTY
  document, which `PageScreen` then autosaves over the original 800 ms later. The blast
  radius is the whole page
- Two places this build deviates from ADR-038 as written, both deliberate and both
  pinned by tests: the widget node's stored discriminator stays **`"macro"`** (the ADR
  writes `"widget"`; renaming it would reclassify every existing widget as an unknown
  node, so it is a v2 migration, not a rename), and `heading` is **levels 1-3** per the
  ADR even though `server/ai/pageTools.ts` accepts 1-6 today
- Consumers updated: none — the schema is additive and nothing imports it yet.
  `packages/contracts` gains `fast-check` as a devDependency for the round-trip property
- Breaking? **no.** No stored data changes, no migration, no call site moves

## 2026-09-03 — `PageContext` loses `dayRef`: a page has no scope (M14 link 2, ADR-035)

- Changed: `PageContext` is now `{ tripId }`. The optional `dayRef` is **removed**
- Kept, deliberately: **`DayRef` itself**, which is no longer a page property but *is*
  now the value shape of a day binding inside a widget's `params` — still a
  cross-boundary type, so it stays in contracts rather than moving into `@tc/pages`
- Why: SPEC §18 (2026-09-02) replaced §7's page-scope model with ADR-035's — *a page is
  not "about" anything; a widget is a function of its own declared inputs*. The case the
  old model could not express is the one that motivates the new one: **two widgets on one
  page reading two different days**. A page-level `dayRef` makes that impossible by
  construction
- **This un-ships part of PR #126 on purpose.** #126 shipped the Trip-wide / Day 6 badge
  on the notebook index on 2026-09-03, built against §7 a day after §18 replaced it. A
  conformance change, not a regression — `docs/STATUS.md` and `M14-rich-layer.md` both
  say so in advance
- Also here, because invariant 5 requires every consumer updated in the same PR and
  leaving them broken is not "updated": **`cost.day` and `itinerary.day` now take their
  day from their own `params`** rather than from the page context. That is ADR-035
  decision 3 ("a binding lives on the widget instance, in the node's `params`") arriving
  one link early. Without it these two widgets could not resolve a day at all between
  this PR and link 4 — a dead widget on `main` across two merges. `inputs: WidgetInput[]`
  and the UI that reads it are **not** here; they are links 3 and 4
- Consumers updated: `packages/pages` (`macros/inline.ts`, `macros/block.ts`,
  `templates.ts`), `apps/web` (`lib/pageScope.ts` — `scopeLabel` deleted,
  `components/pages/DayBindingControl.tsx` — deleted, `PageScreen`, `NotebookScreen`,
  `NotebooksMenu`, `server/ai/context.ts` — `resolveBoundDay` deleted,
  `server/ai/handleAskRequest.ts`), plus the e2e spec and every test that built a
  day-bound `PageContext`
- Breaking? **yes for TypeScript, no for stored data and no migration.** `pages.context`
  is a `jsonb` column (`server/db/schema.ts:103`) and `PageContext` is a plain, non-strict
  Zod object, so a row still carrying `dayRef` parses and the key is stripped on read.
  Nothing backfills; nothing needs to

## 2026-09-03 — the notebook list route answers with `viewerId` (M14, follow-up)

- Added: `GET /api/trips/:tripId/pages` now returns `{ pages, viewerId }`, and
  `fetchPages` resolves a `NotebookList` (`{ pages, viewerId }`) instead of a
  bare array
- **Not a `packages/contracts` change** — the route's response envelope was
  never a contract schema; `PageSummary` itself is untouched. Recorded here
  anyway because it changes a shape two consumers read, and because the entry
  below is what made `actorId` available in the first place
- Why: `actorId` proves a *person* wrote a notebook, not that the **reader**
  did, so the index's provenance line labelled every collaborator's notebook
  "Yours" on a shared trip. The route already resolves the reader from its own
  `guard(tripId, "viewer")`, so the truthful answer costs no extra request —
  which is also why `KI-20260903` (filed on the premise that this needed a
  `users` join) is resolved rather than carried
- `viewerId` is `null` when absent, and `provenanceLabel` then stays
  author-neutral rather than guessing
- **`listPages` now projects a real `PageSummary`.** Its declared return type
  said so already while it returned full `Page` rows, so every notebook's
  unbounded `content` crossed the wire and was stripped client-side after
  download — on a list the Notebooks menu re-reads on every open
- Consumers updated: the list route, `lib/pagesClient.ts`, `lib/pageScope.ts`,
  `NotebookScreen`, `NotebooksMenu`, `mocks/handlers.ts`
- Breaking? **no** for the wire (additive field); **yes** for `fetchPages`'
  TypeScript signature, and both call sites are updated here

## 2026-09-03 — `PageSummary` carries `actorId`, and `SYSTEM_ACTOR_ID` moves into contracts (M14, navigation-and-index half)

- Added: `actorId` to `PageSummary`'s `Page.pick({...})`, and a new exported
  `SYSTEM_ACTOR_ID = "system"` in `packages/contracts/src/pages.ts`
- Why: SPEC §7's Notebook index draws a provenance line — "Comes with your trip"
  for a notebook the lazy template seeder wrote, "Yours" for one a person wrote
  — and the only fact that separates the two is whether the row's `actorId` is
  the seeder's sentinel. The list had no way to know
- **Nothing new goes over the wire.** `listPages` already returns `toPage(row)`,
  a full `Page`, on every call (`apps/web/src/server/pages.ts`); `PageSummary`'s
  `.pick` was stripping `actorId` off at parse time in `pagesClient`. This
  widens what the client is allowed to keep, not what the server sends
- **`content` deliberately stays off `PageSummary`.** It is the one field that
  makes a list response unbounded, and nothing in a list renders it. The
  pre-existing test asserting a summary carries no `content`
  (`pagesClient.test.ts:23`) still holds
- **Why `SYSTEM_ACTOR_ID` is a contract and not a server constant:** it was
  `const SYSTEM_ACTOR_ID` inside `apps/web/src/server/pages.ts`, private to the
  module that writes it. The UI now READS it — the provenance line is "is this
  row's `actorId` that sentinel?" — so a value compared on both sides of the
  server/UI wall is exactly what `packages/contracts` is for (AGENTS.md
  invariant 5). The server now imports it rather than declaring its own
- **It is still load-bearing for a migration.** Migration 0005's
  `pages_system_seed_unique` partial unique index is scoped to
  `WHERE actor_id = 'system'`, so changing the string means changing that index.
  The comment saying so moved with the constant rather than being left behind in
  the file that no longer defines it
- Consumers updated: `packages/contracts`, `apps/web` (`server/pages.ts`,
  `lib/pageScope.ts`, `components/pages/NotebookScreen.tsx`)
- Breaking? **no** — additive on a read DTO. An older client parsing a newer
  response ignores the extra key; the field was already present in the JSON

## 2026-09-02 — `UserPreferences`, the Identity module's first cross-boundary DTO (M17 PR1)

- Added: `packages/contracts/src/identity.ts` with `DistanceUnit`
  (`z.enum(["km", "mi"])`), `UserPreferences` and `UpdateUserPreferences`, all
  types inferred. Exported from the package index
- Why it is a contract and not an `apps/web` type: preferences cross the
  server/UI wall — written by `PATCH /api/account/preferences`, read by the
  settings Sheet and by every surface that renders a distance — which is
  exactly what `packages/contracts` is for (AGENTS.md invariant 5)
- Why it is NOT event-sourced: ADR-003 scopes the log to planning, and a
  preference is not trip state. Putting "switch to miles" in the event log
  would make it an entry in some trip's undo stack. These are ordinary CRUD
  columns on `users` (ADR-025), the same shape as the Access module's tables
- **`displayName` is a new column, not `users.name`.** `upsertUser`'s
  `onConflictDoUpdate` rewrites `name` from the OAuth provider on every
  sign-in, so one column cannot hold both the provider's value and a
  user-chosen one — a name typed into settings would be silently clobbered at
  the next Google sign-in. The resolution order becomes
  `displayName ?? name ?? email ?? handle`, filling the seam `displayNameFor`
  (`apps/web/src/lib/displayName.ts`) already reserved for M17
- **Absent and `null` mean different things** on `UpdateUserPreferences`:
  absent leaves a field alone, `null` clears it. That is why `UserPreferences`
  declares its fields nullable rather than optional — a schema of optional
  fields cannot express "clear this". `distanceUnit` has no `null` because the
  storage layer defaults it and it has no unset state
- **The empty patch is refused, not treated as a no-op.** A `PATCH` carrying
  nothing is far likelier to be a client bug — a field name that silently
  failed to match — than a deliberate request to change nothing, and a 200
  would hide it. **"Empty" is measured by values, not keys** (fixed on #111
  after review): a key whose value is `undefined` is still a key, so
  `Object.keys(...).length` accepted `{ displayName: undefined }` — a patch
  asking for nothing, passing the check written to refuse patches asking for
  nothing. `null` still counts as a real instruction, since clearing a field is
  the distinction this schema exists to preserve
- **`homeAirport` is validated, never coerced.** Three uppercase letters or
  `null`; this package holds no transforms by convention, so trimming and
  upcasing a typed `sfo` belongs to the accepting route, before the parse. It
  is deliberately not resolved against any airport dataset: the timezone it
  would eventually feed is out of M17's gate by Mitchell's decision
  (2026-09-01), because the app has no timezone infrastructure at all
- Consumers updated: none yet, and that is the point — this PR is schema plus
  changelog so it is reviewable on its own, per AGENTS.md's rule that a
  contract change is its own reviewed step before dependent work continues.
  The migration, the Identity module functions, the route, `kmLabel` and the
  settings Sheet all land in M17 PR2
- Tests: `packages/contracts/test/identity.test.ts` — presence of every field,
  the null-vs-absent distinction, the empty-patch refusal, and that a
  lowercase code is rejected rather than upcased (which fails loudly if
  someone later adds the transform this package does not have)
- Breaking? **no** — purely additive; nothing imports it yet

## 2026-08-30 — `SavedDay` gains `cities`, `visibility` and `adds` (M11b PR1)

- Added: `cities: z.array(z.string().min(1))`, `visibility: SavedDayVisibility`
  and `adds: z.number().int().nonnegative()` on `SavedDay`
  (`packages/contracts/src/saved.ts`), plus a new
  `SavedDayVisibility = z.enum(["private", "public"])` with the type inferred.
  All three are REQUIRED — a saved day always has all three, and `[]` / `0` are
  the "nothing yet" values rather than an absent field a reader has to interpret
- Why `cities` is stored and not derived per query: `saved_days.stops` is jsonb
  precisely because a saved day is a value that is never queried into
  (ADR-029), and M11b link 5's Discover matches a day on **any** city it
  contains, on every keystroke. Deriving it per read would query into the value
  the ADR says is not queried into, so it is a SNAPSHOT taken at save time, on
  exactly the terms `sourceTripName` already is (ADR-028)
- **One derivation, shared.** `packages/domain/src/trip/cities.ts` already held
  `citiesOfDay(detail, dayIndex)` with the decisions made and tested — time
  order not stored order, `location.city` only with no name/area fallback,
  duplicates collapsed to the first occurrence, `[]` when nothing is located.
  Its core is now `citiesOfStops(stops)`, and `citiesOfDay` folds it. A second
  rule over `SavedStop[]` is what would let a public profile's cities disagree
  with Discover's, which is one of M11b's own exit-gate boxes; the agreement is
  asserted directly in `packages/domain/test/cities.test.ts`
- `visibility` is an enum rather than an `isPublic` boolean: M12 quarantines
  moderation, and a day withdrawn by a moderator is neither the author's
  `private` nor `public`, so a third member is already foreseeable — adding one
  is a contract change with an exhaustiveness typecheck behind it, where
  widening a boolean is a column rewrite. It also matches how this repo already
  spells a small closed state set (`trip_invites.status`, `TripStatus`).
  ADR-029's "anyone with the link" reversal is explicitly NOT a member here —
  that returns as a bearer token on its own table (ADR-027's shape)
- `adds` is denormalised from a new `saved_day_adds` ledger keyed on
  (saved day, trip). The ledger is not a contract type: nothing about it
  crosses the UI/server boundary in this milestone, so it lives only in
  `apps/web/src/server/db/schema.ts`. The rule it exists for, verbatim from the
  design: *an add only counts once per trip, and only after the trip has dates;
  copying your own day into your own trip does not count.* Its composite
  primary key makes the first clause true by construction — proved against the
  database, not the type, in `apps/web/src/server/savedDayAdds.int.test.ts`
- Consumers updated, all in this change: `apps/web/src/server/savedDays.ts`
  produces all three (`citiesOfStops` at save time,
  `SavedDayVisibility.enum.private`, `adds: 0`) and `toDto` returns them;
  `apps/web/src/server/db/schema.ts` gains the columns and the ledger table;
  `apps/web/src/components/trip/SavedDaysDialog.test.tsx`'s typed `SavedDay`
  literal gains the three fields. `packages/fixtures` gains the demo library
  (`JAPAN_SAVED_DAYS`, five days across two owners) so the new fields are
  exercised by the fixture, per the Definition of Done
- Contract tests: `packages/contracts/test/saved.test.ts` — round-trip, the
  absent-field cases for all three, a blank city, non-string cities, a
  visibility outside the enum and a casing variant of one, and a fractional and
  a negative `adds`
- Breaking? **Yes, for producers.** Anything constructing a `SavedDay` must now
  supply all three. Migration `apps/web/drizzle/0012_nervous_tomas.sql` adds
  `cities text[] NOT NULL DEFAULT '{}'`, `visibility text NOT NULL DEFAULT
  'private'`, `adds integer NOT NULL DEFAULT 0`, a GIN index on `cities`, and
  the `saved_day_adds` table — every column defaulted, so it applies to
  existing rows without a rewrite. Rows saved before it carry `cities = '{}'`
  until `pnpm --filter web db:backfill-cities` derives them from the stored
  `stops`; the backfill is a script rather than SQL in the migration so it runs
  the one `citiesOfStops` rather than a second copy of the rule in SQL

## 2026-08-30 — `AdmissionRefusal`: the invite gate's refusal codes become a closed set

- Added: `AdmissionRefusal` in a new `packages/contracts/src/admission.ts`,
  re-exported from `src/index.ts` — `z.enum(["MISSING_INVITE_CODE",
  "INVALID_INVITE_CODE", "SPENT_INVITE_CODE"])` plus the inferred type
- Why: M11a's gate decides the refusal in `server/admission.ts`, `recordSignIn`
  returns it as `/signin?error=<code>`, and the sign-in screen reads it back off
  the query param — so the value makes a round trip through a URL the browser
  controls and is untrusted by the time anything renders from it. It has to
  travel that way at all because Auth.js collapses every falsy `signIn` return
  into a single `AccessDenied` (`@auth/core@0.41.3`
  `lib/actions/callback/index.js:393-409`), and a returned **string** is the
  only channel that can carry three distinct reasons. Mitchell's call,
  2026-08-30: *"make sure every error type is a hard coded case static string
  that is typed ... so any random string cant pass"*
- The enum buys two things a bare string could not. `errorMessage()` in
  `apps/web/src/components/front/authCopy.ts` `safeParse`s the param instead of
  indexing a map, so an arbitrary `?error=` value cannot reach the copy at all;
  and the copy map is declared `Record<AdmissionRefusal, string>`, so adding a
  fourth refusal without writing copy for it is a typecheck failure rather than
  a production screen silently showing the generic fallback. Invariant 5 puts a
  cross-boundary type here, inferred once, never hand-written on both sides
- Supersedes the prose spelling in `docs/plans/2026-08-30-M11a-M11b.md`, which
  named these `InviteRequired` / `InviteInvalid` / `InviteSpent`. Mapping, in
  that order: `MISSING_INVITE_CODE`, `INVALID_INVITE_CODE`,
  `SPENT_INVITE_CODE`. No PascalCase spelling was ever released — the plan is
  write-once scaffolding and both sides were built against the new names
- Auth.js's own error codes (`AccessDenied`, `Configuration`, `Verification`,
  `OAuthAccountNotLinked`) travel on the same `?error=` param and are
  deliberately NOT in this enum: they are Auth.js's set, not ours to enumerate,
  and they keep their PascalCase spelling in `ERROR_MESSAGES` and their
  existing `Object.hasOwn` guard. The two sets stay distinguishable at a glance
- Consumers updated, both in the same milestone: `apps/web/src/server/admission.ts`
  produces it (`refusalRedirect`) and `recordSignIn` returns the path;
  `components/front/authCopy.ts` consumes it (`ADMISSION_MESSAGES` plus the
  parse in `errorMessage`). Neither side spells a member as a string literal —
  both go through `AdmissionRefusal.enum`
- Contract test: `packages/contracts/test/admission.test.ts` — the member list
  and order, the three valid codes, and a refusal set covering casing variants,
  a trailing space, regex bait, the prototype-pollution keys, an Auth.js code,
  and non-strings
- Breaking? no. Nothing existed to break: a new type with no prior wire format,
  no schema edited, no event, command or DTO changed shape. No migration

## 2026-08-28 — compose the duplicated `ActivityAdded`/`ActivityUpdated` payload block

- Changed (source only): the eight-field block
  (`title, timeWindow, location, notes, anchors, kind, tags, cost`) that
  `ActivityAddedV1.payload` and `ActivityUpdatedV1.payload` each spelled out
  verbatim now lives once as `ActivityPayloadFields` in
  `packages/contracts/src/activity.ts`; both payloads `.extend()` it after
  their own id fields
- Why: the project review's §6.2. Two verbatim copies meant a `.default()`
  could land on one payload and be missed on the other — which corrupts replay
  for *updated* activities only, and would stay invisible until someone
  replayed an old event log. That failure mode is now unrepresentable, and
  `packages/contracts/test/activity-payload-parity.test.ts` enforces the field
  sets and the materialised defaults still agree
- **Wire shape unchanged — byte-identical, not merely compatible.** `.extend()`
  is applied *after* the id fields, so the object's key order (and therefore
  the serialised payload) is exactly what it was; the `.default()`s, the
  nullability, every `min`/`max` and the strip behaviour are the same schema
  objects, moved. Demonstrated rather than asserted: a throwaway probe parsed
  both payloads' full case matrix — every `.default()` exercised, explicit
  nulls, extra-key strip, and each invalid-input class — through the old
  verbatim schemas and the composed ones and compared `JSON.stringify` of the
  result (pinning key order, not just values) plus exact `z.input`/`z.output`
  type identity. All matched; deleting one `.default()` from the old copy made
  both the runtime and the type check fail, so the probe was not vacuous
- Consumers updated: none needed, and that is the point — no consumer can
  observe this. `@tc/domain` and `apps/web` are unchanged; their suites were
  run as the check
- Not the §6.1 descriptor refactor. That one changes the domain and ten call
  sites and is its own reviewed PR (AGENTS.md: a contract change is its own
  step); this is the piece the review marks safe without it
- Breaking? no — no schema semantics changed. No migration, no event rewrite

## 2026-08-28 — KI-35: `Location.area`
- Added: `area: z.string().min(1).max(200).optional()` on `Location`
  (`packages/contracts/src/activity.ts`) — the sub-settlement locality
  (neighbourhood/suburb/quarter/city district), one level finer than `city`
  and read from the same structured geocoder address breakdown
- Why: KI-35 — nothing carried an area, so `shortPlace()` and `cityFor()` fell
  back to the first comma-delimited segment of `name` when there was no city,
  and that segment is the *venue*: a coffee shop rendered where a neighbourhood
  should be, and a day inside one city rendered "Tokyo → Tokyo → Tokyo"
- Display-only. Nothing groups, colours or buckets by it —
  `calendarCityCards.ts` still groups strictly on `location.city`
- Consumers updated (same change): `@tc/domain` `equality.ts` (it is the ONE
  module that compares `Location` field by field; without it `diffTripStates`
  treats an area-only edit as a no-op and revert/undo silently keeps the old
  value), the shared property generator
  (`packages/domain/test/support/tripGenerator.ts`) so the field is actually
  in the generated input space, and in `apps/web`: `geocoding/geocoder.ts` +
  `geocoding/locationiq.ts` (`suburb ?? neighbourhood ?? quarter ??
  city_district`, the `city` read untouched), `ai/geocodeEnrichment.ts`,
  `LocationInput.tsx`, the MSW handlers, `lib/place.ts`, `DayChips.tsx`,
  `japanTripImporter.ts` and `scripts/db-seed.ts`.
  `diff.ts`/`hydrate.ts`/`detail.ts` pass `location` through whole and needed
  no change
- Breaking? no — `.optional()`, exactly like `city`. A `trip_details.doc` or a
  stored event written before this change parses unchanged; there is no
  migration and no event rewrite. Asserted directly, not just claimed:
  `packages/contracts/test/ki35-location-area.test.ts` parses a complete
  pre-`area` projection document. M18 added *required* fields to this same
  raw-jsonb-then-parse shape and 500'd every untouched board (fix `8abbaa3`) —
  that test is the tripwire
- **Amended when this landed on the M11 branch (`#71`):** `cityFor()`
  (`DayChips.tsx`) does NOT fall back to `name`. This entry was written off a
  `main` that predated Mitchell's instruction on the #71 preview — "Never fall
  back to name, if you have absolutely no city, then make a new bucket with no
  city in title" — and shipped `city ?? area ?? name`. The merge resolved it to
  `city ?? area`, null otherwise. `area` does not violate that rule (a locality
  is a place); a venue name does, and was how a restaurant came to label a day

## 2026-08-27 — `ActivityView.kind` and `.tags` read a pre-M18 document

- Changed: `ActivityView.kind` is now `ActivityKind.default("planned")` and
  `ActivityView.tags` is `z.array(ActivityTag).default([])`, where M18 (#63)
  made both required. `hydrate()` gained the matching `?? "planned"` / `?? []`
- Why: this was a live 500, found by Mitchell walking the #71 preview.
  `getTripDetail` returns `trip_details.doc` as RAW jsonb — no parse — and the
  read route then runs `TripDetail.parse` on it. A document written before M18
  carries neither key, and a projection row is only rewritten when its trip
  next changes, so `GET /api/trips/:id` threw `ZodError: kind Required` for
  every trip nobody had touched since M18. `main` has this too; it is not
  specific to M11 and it is not a missing migration
- Not a widening of the contract: `AddActivity.kind` is already optional and
  documented "omitted = planned", `ActivityAddedV1` and `ActivityUpdatedV1`
  already carry `.default("planned")` / `.default([])`, and `state.ts` calls
  "planned" the zero value that is never null. The read model was the only
  place that did not apply the zero values the rest of the stack agrees on
- Chosen over rebuilding the projections: a rebuild is an ops step that fixes
  today's rows and nothing about the next stale one, and it would have to be
  run against every environment. A default is additive and needs no migration
- Consumers updated: `packages/contracts`, `packages/domain` (`hydrate.ts`)
- Breaking? no — additive. An activity that DOES store a kind or tags keeps
  them, pinned by a test

## 2026-08-27 — M11 link 6: saved days

- Added: `packages/contracts/src/saved.ts`, exported from the package index —
  `SavedStop`, `SavedDay`, `CreateSavedDayInput`
- Why: M11's fourth user story, "select parts of my trip and save them for
  reuse". A saved day is a personal, reusable fragment — it belongs to a
  person, not to a trip — so it is CRUD in its own module, not planning state
  (ADR-029)
- `SavedStop` is `ActivityView` minus `activityId`, and a contract test pins
  exactly that against `ActivityView.shape` so the two cannot drift. The id is
  dropped on purpose: it would tie the fragment to the activity it came from,
  and inserting one saved day into two trips would put one id in two streams —
  the KI-1 hazard, and the same reason `cloneTrip` remaps ids
- `CreateSavedDayInput` is `{ name, tripId, dayId }` and deliberately NOT
  `{ name, stops }`: letting a client post plan content would make this an
  unvalidated write path into a person's library, and the server has to read
  the trip to authorize the save anyway
- **`TripDetail`, `TripSummary`, `TripMember`, `TripRole` and every planning
  command are unchanged.** Like links 3 and 4 this adds a module rather than
  touching the planning contracts, so the hand-enumeration trap
  (`equality.ts`, `diff.ts`, `hydrate.ts`, `detail.ts`, `tripGenerator.ts`)
  had nothing to catch
- Consumers updated: `apps/web` only — `server/savedDays.ts` (new),
  `lib/savedStops.ts` (new, shared with the UI because the lint wall forbids
  UI importing `@/server/*` and two copies of "what is included" would be two
  chances to disagree), the `saved-days` routes, `lib/apiClient.ts`,
  `KeepDayFlag`, `KeepDayDialog`, `SavedDaysDialog` (new),
  `AddSavedDayButton`, `EndOfTrip`, `TimelineLens`, `TripProvider`
  (exposes `tripId`), `preview-registry.ts`.
  `@tc/domain`, `@tc/factories`, `@tc/pages` and `@tc/predict` needed no change
- Migration: `apps/web/drizzle/0009_numerous_red_skull.sql` — creates
  `saved_days`. Additive; nothing existing is altered
- Breaking? no — every schema here is new, and no existing schema changed

## 2026-08-27 — M11 link 5: the trip lineage pointer

- Added: `TripLineage` (`{ tripId, atSeq, name }`) in
  `packages/contracts/src/trip.ts`
- Changed: `CreateTrip.forkedFrom`, `TripCreatedV1.payload.forkedFrom` and
  `TripDetail.forkedFrom`, all `TripLineage.nullable().default(null)`
- Why: M11's third user story is cloning a trip someone shared with you, and
  "with lineage" is the milestone's headline. M8 shipped Duplicate deliberately
  lineage-free (its decision 4) and this is where that comes due (ADR-028)
- **This one is a real planning-contract change**, unlike links 3 and 4 — so
  the hand-enumeration trap was live, and every site was walked:
  `state.ts` (the field), `evolve.ts` (carried from the genesis event),
  `detail.ts` and `hydrate.ts` (both directions of the state↔document
  round trip), `equality.ts` (a new `lineageEqual`), and
  `test/support/tripGenerator.ts`. `diff.ts` needed no change and has none —
  lineage is genesis-only, no command changes it, and there is nothing to
  diff; that is stated in `decide.ts`'s comment rather than left implied
- **The generator half of the trap, specifically:** `historyFrom` now takes
  `forkedFrom` as a parameter instead of hardcoding null. No raw op can
  produce lineage, so a generator that always passed null would let every
  property built on it pass while never once seeing a forked trip.
  `diff.property.test.ts`'s round-trip property generates one and asserts
  replay carries it through; `hydrate.property.test.ts`'s arbitrary generates
  one directly, for the same reason it generates non-owner members
- `.default(null)`, NOT `.optional()`: every `TripCreated` row already in
  `events` and every `trip_details.doc` already in Postgres omits the key, and
  a default makes them all parse to one shape — explicit null — rather than
  two. `hydrate()` additionally coalesces `?? null`, because it is called on a
  raw `trip_details.doc` that never goes through `TripDetail.parse`.
  `packages/contracts/test/trip.test.ts` asserts all three defaults against
  payloads written the old way
- Deliberately NOT on `TripSummary`: the home grid's card says nothing about
  provenance, and adding it there would mean a `trip_summaries` column and a
  migration for a line of text the trip's own settings sheet already carries
- Consumers updated: `@tc/domain` (the six sites above), `@tc/factories`
  (`trip.ts`, `legacy.ts`, `conflicts.test.ts`), `@tc/pages` (three fixtures),
  `apps/web` (`server/cloneTrip.ts` — renamed from `duplicateTrip.ts` —
  `server/history.ts`'s `getTripHead`, `server/access/shares.ts`'s
  `readShareForClone`, the new `api/shares/[token]/clone` route,
  `lib/apiClient.ts`, `SharedTripScreen`, `SettingsSheet`, `TripHeader`)
- Migration: **none.** The field rides in an existing jsonb payload and an
  existing jsonb projection document
- Breaking? no — every change is a nullable field with a default

## 2026-08-27 — M11 link 4: pinned share links

- Added: `packages/contracts/src/share.ts`, exported from the package index —
  `TripShare` (the sharer's view, including the token to re-copy) and
  `SharedTripView` (what a stranger holding the link is served)
- Why: M11's second user story is a link pinned to the history point it was
  created at, so the share has to carry a `seq` and the read has to replay to
  it. `trip_details` is the trip as it is NOW, so serving that projection
  would make every link track the live trip (ADR-027)
- **`SharedTripView` is an explicit field list, not a `TripDetail` derivative.**
  A public read is the one place a field leaks to people the trip's owner never
  chose, so a new `TripDetail` field must be opted IN rather than arriving by
  spread. It drops `members` (actor ids are real people — `travellerCount`
  replaces them), `conflicts`/`dismissedConflictIds` (planning advice for
  whoever is editing) and `status` (a deleted trip's link is refused outright).
  `packages/contracts/test/share.test.ts` asserts all four absences, asserts
  that supplying them strips them, and pins every remaining field name against
  `TripDetail.shape` so the two cannot drift into meaning different things
- **`TripDetail`, `TripSummary`, `TripMember` and `TripRole` are again
  unchanged**, so the hand-enumeration trap (`equality.ts`, `diff.ts`,
  `hydrate.ts`, `detail.ts`, `tripGenerator.ts`) had nothing to catch here
  either
- Consumers updated: `apps/web` only — `server/access/shares.ts` (new),
  `server/history.ts` (`getTripDetailAtWithHead`, so the pinned read answers
  "what did it look like" and "has it moved on" from one stream read),
  the `shares` routes, the public `api/shares/[token]` and
  `api/shares/featured` routes, `lib/apiClient.ts`,
  `components/trip/ShareButton.tsx` (was an inert Preview shell),
  `components/access/SharedTripScreen.tsx` (new),
  `app/(front)/s/[token]/page.tsx` (new), `LandingScreen`, `TripHeader`,
  `app/(app)/page.tsx`, `preview-registry.ts`.
  `@tc/domain`, `@tc/factories`, `@tc/pages` and `@tc/predict` needed no change
- Migration: `apps/web/drizzle/0008_glamorous_giant_girl.sql` — creates
  `trip_shares`. Additive; nothing existing is altered
- Breaking? no — every schema here is new, and no existing schema changed

## 2026-08-27 — M11 link 3: the Access & Membership contract

- Added: `packages/contracts/src/access.ts`, exported from the package index —
  `InviteRole` (`viewer|editor`), `InviteStatus` (`pending|accepted|revoked`),
  `TripInvite`, `CreateInviteInput`, `TripMemberProfile`, `TripAccess`,
  `InvitePreview`
- Why: link 3 creates non-owner members, and none of what that needs — an
  invite, its status, who accepted it, a member's display name — belongs on
  `TripDetail`. The Access & Membership module owns invites/roles/revocation
  (AGENTS.md module map) and Identity owns names; putting either on a planning
  read model would be the ADR-003 boundary smell in the other direction
- `InviteRole` is deliberately NOT `TripRole`: an invite hands out
  participation, never ownership. Transferring a trip is a different operation
  (the owner is the only role that can delete one) and no milestone has asked
  for it
- **`TripDetail`, `TripSummary`, `TripMember` and `TripRole` are unchanged.**
  That is the point of the split: the planning contracts did not move, so the
  hand-enumeration trap (`equality.ts`, `diff.ts`, `hydrate.ts`, `detail.ts`
  and `tripGenerator.ts` each enumerating fields by hand) had nothing to catch
  this time. `members` is passed through whole on every one of those paths and
  no new field was added to it
- Consumers updated: `apps/web` only — `server/access/*` (new module),
  `server/accessPolicy.ts` (`memberRole`/`hasAtLeast` added; `canExecute` now
  delegates to `hasAtLeast` so one ranking serves both), `server/commands.ts`
  (authorizes against the effective member list), `server/pages-guard.ts`
  (required minimum-role parameter), `server/ai/handleAiRequest.ts` (`editor`),
  the trip read/list/history routes, `lib/apiClient.ts`, `mocks/handlers.ts`,
  `components/trip/TravelersPanel.tsx` (new), `components/access/
  InviteAcceptScreen.tsx` (new), `SettingsSheet`, `TripHeader`, `TripProvider`,
  `NewTripWizard`, `middleware.ts`, `preview-registry.ts`.
  `@tc/domain`, `@tc/factories`, `@tc/pages` and `@tc/predict` needed no change
- Migration: `apps/web/drizzle/0007_silly_quasimodo.sql` — creates
  `trip_invites` and `trip_memberships`. Additive; nothing existing is altered
- Breaking? no — every schema here is new, and no existing schema changed

## 2026-08-27 — M11: TripMember roles
- Added: `TripRole` (`viewer|editor|owner`, ordered least- to most-privileged)
- Changed: `TripMember.role` from `z.literal("owner")` to `TripRole`
- Why: M11 link 2 — `AccessPolicy` could only ask "is this actor a member?",
  so an invited person (link 3) would land with the owner's powers, including
  `DeleteTrip`. Roles have to exist and be enforced *before* anything creates a
  non-owner member, not alongside it
- Values: three, matching the milestone table. `viewer` and `editor` are the
  two distinctions the five M11 user stories actually need — "invite someone
  and have them modify it" and "share a read-only version". A fourth
  (`commenter`) was considered and dropped: nothing in the planning domain
  models a comment, so it would be a role with no command to distinguish it
- Where the role is interpreted: `apps/web/src/server/accessPolicy.ts` only.
  The planning domain still never reads a role (AGENTS.md invariant 6c) — the
  domain carries `members` and the server decides. The policy is a `Record<
  Exclude<TripCommand["type"], "CreateTrip">, TripRole>`, so a new command
  cannot compile until someone decides who may run it; `DeleteTrip`/
  `RestoreTrip` are owner-only, every other command is editor-or-above, and no
  command is viewer-reachable
- Consumers updated: `apps/web` (`accessPolicy.ts` — `soleMemberPolicy` renamed
  `memberRolePolicy` because it no longer describes what it does; `commands.ts`,
  where the batch path now authorizes EVERY sub-command rather than just the
  first, since minimums are per-command; `api/dev/reset-demo-data`, now scoped
  to trips you *own*; `preview-registry`, `SettingsSheet`, `NewTripWizard`,
  whose comments each asserted the literal). `@tc/domain` needed no production
  change — `equality.ts` already compared `role`, and `detail.ts`/`hydrate.ts`
  pass `members` through whole rather than field-by-field, so the M18 PR 1
  hand-enumeration trap did NOT recur here. It is now tested rather than
  assumed: `equality.test.ts` asserts two states differing only by role are
  unequal, and `hydrate.property.test.ts` generates mixed-role member lists
  with a measured witness floor
- Not generated by `packages/domain/test/support/tripGenerator.ts`: that
  generator builds states by replaying commands, and no command adds a member
  or changes a role, so a non-owner member is unreachable there by
  construction. Non-owner roles are therefore asserted directly instead
- Breaking? no — `z.enum` widening accepts every `role: "owner"` already
  persisted in the `trip_summaries` / `trip_details` `members` jsonb. No
  migration, no event payload carries a role, and the projection rebuild is
  unaffected

## 2026-08-27 — M18: activity kind & tags
- Added: `ActivityKind` (`booked|hold|idea|transit|planned`) and `ActivityTag`
  (`meal|lodging|ticketed|outdoors`) enums
- Added: `kind`/`tags` on `AddActivity` and `UpdateActivity` (both `.optional()`,
  neither nullable — a kind is cleared by setting `planned`, tags by `[]`;
  `tags` replaces the whole array, matching `anchors`)
- Added: `kind: ActivityKind.default("planned")` and
  `tags: z.array(ActivityTag).default([])` on the `ActivityAddedV1` and
  `ActivityUpdatedV1` payloads — still **version 1**, no V2 event
- Added: `ActivityView.kind`, `.tags` (both required — the projection always
  produces them, so no consumer has to ask what absence means)
- Why: M18 — a stop had no kind, so the Calendar's travel-day split, `N to book`,
  the home hero's "not booked" tile and `act.badge` were all blocked, and the
  seed encoded the kind as `(transit)` prose inside a note a user can edit (KI-47)
- Note: the design handoff lists SIX tags; `considering` and `travel` are
  deliberately omitted because `ActivityKind` already carries `idea` and
  `transit`. Two fields that can disagree about one fact is a bug generator — a
  stop tagged `considering` while its kind says `booked` would render dashed
  under a "Booked" badge with its cost outside the committed total, and no
  surface would own the contradiction. Mitchell's call, 2026-08-27
- Consumers updated: `@tc/domain` (state/evolve/decide/equality/diff/hydrate/
  detail), `@tc/pages`, `@tc/factories`, `apps/web` (MSW handlers,
  duplicateTrip, japanTripImporter, db-seed, test fixtures) — same PR.
  `equality.ts` mattered most: without it `okUnlessNoOp` rejects a kind-only
  `UpdateActivity` as a no-op. The shared property generator
  (`packages/domain/test/support/tripGenerator.ts`) gained both fields too, or
  `diff.property.test.ts` would keep passing while never generating either
- Breaking? no — event payload additions default (`kind` → `"planned"`,
  `tags` → `[]`), so `TripEvent.parse` accepts all previously stored events
  unchanged. **There is no migration and no event rewrite.** DTO additions are
  new required fields produced only by the updated projection

## 2026-07-28 — M8: trip lifecycle
- Added commands: `SetTripName`, `SetTripDates`, `DeleteTrip`, `RestoreTrip`
- Added events: `TripNameSetV1`, `TripDeletedV1`, `TripRestoredV1`
- Added: `TripStatus` enum; `status` on `TripSummary` and `TripDetail`
- `SetTripName`/`SetTripDates` joined `BatchableCommand` (AI-reachable);
  `DeleteTrip`/`RestoreTrip` deliberately did NOT — destructive and
  stream-level operations stay out of the derived tool surface
- `SetTripDates` carries `newDayIds` because the domain may not mint UUIDs
  (Invariant 4); it supersedes `SetTripStartDate`, which is left in place —
  deprecation plan deferred (see known-issues KI-15)
- Why: M8 — a trip could not be renamed or deleted by anyone
- Consumers updated: `packages/domain`, `apps/web` (routes, projections, AI
  tools, UI)
- Breaking? no — additive

## 2026-07-20 — M7: add page & macro contracts
- Added: `Page`, `PageContext`, `DayRef`, `MacroNode`, `PageContent`, `MacroKind`,
  `PageSummary`, `CreatePageInput`, `UpdatePageInput`
- Why: M7 Solo delight — dynamic macro pages, CRUD operations, Yjs collaboration support
- Consumers updated: `@tc/pages`, `apps/web` pages routes + UI
- Breaking? no — additive

## 2026-07-19 — M6 command endpoints return authoritative state
- Changed: `POST /api/trips/:id/commands` success response now includes
  `{ detail: TripDetail, history: TripHistory }` (was `{ ok, tripId }`)
- Added: `POST /api/trips/:id/commands/batch` with body `{ commands: BatchableCommand[] }`,
  same response shape
- Why: M6 optimistic updates reconcile from the response instead of refetching
- Consumers updated: apps/web apiClient + TripProvider
- Breaking? no — response fields added; new endpoint is additive

## 2026-07-19 — M6 atomic changes + optimistic updates
- Added: `BatchableCommand` (discriminated union — TripCommand minus CreateTrip
  and the history commands) for the batch endpoint
- Why: M6 — submit a series of commands as one atomic batch (one history entry)
- Consumers updated: packages/domain (predict), apps/web (batch route, apiClient)
- Breaking? no — additive

## 2026-07-10 — M4 money & lenses schemas
- Added: `Money` (integer minor units + ISO-4217 currency)
- Added: `cost` on `AddActivity` (optional) / `UpdateActivity` (nullable, optional)
  and on `ActivityAddedV1`/`ActivityUpdatedV1` payloads (`Money.nullable().default(null)`)
- Added: commands `SetTripCurrency`, `SetTripBudget`; events `TripCurrencySetV1`,
  `TripBudgetSetV1` (joined `TripCommand`/`TripEvent`)
- Added: `ActivityView.cost`; `TripDetail.currency`, `.budget`, `.tripCostTotal`,
  `.unscheduledCostSubtotal`, `.budgetRemaining`, `days[].costSubtotal`
- Why: M4 — costs on activities, derived cost rollups, trip currency & budget,
  over-budget conflict (ADR-008, ADR-009)
- Consumers updated: `@tc/domain` (state/evolve/equality/diff/decide/costs/
  conflicts/detail), `apps/web` (projection wiring, mocks, money editors, lenses)
  — same PR
- Breaking? no — event payload additions default (`cost` → null), so
  `TripEvent.parse` accepts all previously stored events unchanged; DTO additions
  are new required fields produced only by the updated projection

## 2026-07-09 — M3 place & time schemas
- Added: `Weekday`, `Anchor` (union: dayOfWeek | dateRange | timeOfDay | publicHoliday)
- Added: `anchors` on `AddActivity`/`UpdateActivity` (optional) and on
  `ActivityAddedV1`/`ActivityUpdatedV1` payloads (`z.array(Anchor).default([])`)
- Added: `Location.countryCode` (optional, ISO-3166 alpha-2)
- Added: `ActivityView.anchors`; `TripDetail.days[].date` (nullable derived date)
- Why: M3 — date-anchored activities, derived day dates, geocoded locations
- Consumers updated: `@tc/domain` (state/evolve/decide/diff/equality/conflicts/
  detail), `apps/web` (projection wiring, mocks, lens UI) — same PR
- Breaking? no — event payload additions default, so `TripEvent.parse` accepts
  all previously stored events unchanged; DTO additions are new required fields
  produced only by the updated projection

## 2026-07-08 — M2 history & time travel schemas
- Added: `Origin`; `EventEnvelope` gains required `batchId` + `origin`
- Added: commands `UndoLastChange`, `RedoChange`, `RevertToState`,
  `DismissConflict` (joined `TripCommand`)
- Added: events `ConflictDismissedV1`, `ConflictUndismissedV1` (joined `TripEvent`)
- Added: DTOs `HistoryEntry`, `TripHistory`; `TripDetail` gains `dismissedConflictIds`
- Why: M2 — undo/redo/revert via compensating events (ADR-005), history UI,
  persistent conflict dismissal
- Consumers updated: `@tc/domain`, `apps/web` (pipeline, event store + column
  migration with backfill, routes, UI) — in this same PR
- Breaking? yes, envelope only — stored events need the Task 5 backfill
  migration (batch_id = own uuid, origin = user); event payloads unchanged,
  `TripEvent.parse` accepts all previously stored events

## 2026-07-08 — M1 planning-core schemas
- Added: commands `AddDay`, `RemoveDay`, `SetTripStartDate`, `AddActivity`,
  `UpdateActivity`, `MoveActivity`, `RemoveActivity`; command union `TripCommand`
- Added: events `DayAddedV1`, `DayRemovedV1`, `TripStartDateSetV1`,
  `ActivityAddedV1`, `ActivityUpdatedV1`, `ActivityMovedV1`, `ActivityRemovedV1`;
  `TripEvent` grew from a single schema into a discriminated union
- Added: value objects `TimeWindow`, `Location`; DTOs `ActivityView`, `TripDetail`
- Why: M1 planning core — days, backlog, activities, board moves, conflicts read model
- Consumers updated: `@tc/domain` (decide/evolve/projections), `apps/web` (pipeline, routes, UI) — in this same PR
- Breaking? no — `TripEvent.parse` accepts all previously stored events unchanged

## 2026-07-08 — backfill: M0 initial schemas (created 2026-07-07)
- Added (in M0): `CreateTrip`, `TripCreatedV1`, `TripEvent`, `TripMember`,
  `TripSummary`, `EventEnvelope`, `Conflict`
- Why: recorded retroactively — M0 created the package without a changelog entry
- Consumers: `@tc/domain`, `apps/web`
- Breaking? no
