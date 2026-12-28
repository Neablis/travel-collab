# Using the API

The public REST API is everything under `/api/v1/**`. This page is for two
audiences: somebody writing a program against it, and somebody in this repo
adding an endpoint to it.

The surface is M22's. The design and the reasoning behind each decision are in
`docs/specs/2026-09-16-public-rest-api-and-scoped-tokens-design.md`; the scope
and the exit gate are in `docs/milestones/M22-public-api-and-tokens.md`.

**One section is not M22's**: *Taking a trip out, and putting one back* is
**M25** (`docs/milestones/M25-a-trip-is-a-file.md`), and its two endpoints were
built to measure M22's own claim that adding endpoint N+1 costs a declaration
and nothing else.

## For a caller

### Get a token

Account → Security → **API tokens** → *New token*. Pick what it may do, pick how
long it lives, copy the secret. Getting an account first (signup is open) is
walked through, publicly, at `/developers`.

**The secret is shown once.** Nothing stores it — the database keeps a keyed
digest, not the value — so there is no screen anywhere that can show it to you
again. If you lose it, revoke it and mint another.

**Reading is free; writing is Premium** (decision 10, 2026-12-12). A `free` or
`plus` account mints a token with the five read scopes (`trips:read`,
`notebook:read`, `library:read`, `account:read`, `current:read`). Every write
scope, and `places:read` (each lookup spends the shared geocoding budget), is
Premium: minting or consenting to one without Premium is a 402 naming the
scopes, and using one after a lapse is a 402 `not-entitled` with
`error.details.premiumScope` and `error.details.upgradeUrl`. The classification
is `SCOPE_REQUIRES_PREMIUM` in `packages/contracts/src/publicApi.ts`. A lapse
disables Premium scopes without revoking the credential, so reading carries on
and re-subscribing restores writing with no new token or consent.

### Call something

```
curl https://<host>/api/v1/trips \
  -H "Authorization: Bearer tc_..."
```

```json
{ "items": [ { "tripId": "...", "name": "Kyoto", "status": "active", ... } ],
  "nextCursor": "2026-09-16T10:00:00.000Z|3f1a5b6c-..." }
```

### The reference

`GET /api/v1/openapi` serves an OpenAPI 3.0 document describing every endpoint,
its scope, its required role, its request body and its response shape. It needs
no token.

**It is generated from the route declarations themselves**, so it cannot
describe an endpoint that does not exist or miss one that does.

**`info.version` moves whenever the document does.** It is semver over the
published contract: a **patch** bump for prose only (a summary, a field
description, the scope text), **minor** for anything additive (an endpoint, an
optional field, a new enum value on a response), **major** for anything that
breaks a caller (a field or value removed, renamed or newly required). Compare it
between fetches to know whether to re-read the reference; the changes themselves
are in `docs/contracts/CHANGELOG.md`. It is enforced, not remembered:
`openapi.ts` records a fingerprint (sha256 of the document without
`info.version`, keys sorted) beside `API_VERSION`, and `openapi.test.ts` fails —
printing the new fingerprint — when the generated document no longer matches it.
Bump the version, paste the fingerprint, add the changelog line, in one diff.

### Discovery

A caller who knows only the host can find the reference without guessing:

- **`GET /llms.txt`** — the front page for a model (llmstxt.org): what Caesura
  is, who it is for, every link below as an absolute URL on the requesting
  host, how a person gets a token, and the scopes. Plain text, no token. The
  scopes are rendered from `SCOPE_CATALOGUE`, not retyped.
- **`GET /.well-known/api-catalog`** — the standard shape (RFC 9727): an
  `application/linkset+json` linkset whose `service-desc` is the OpenAPI
  document and whose `service-doc` is `/developers/reference`. No token.
- **`GET /api/v1`** — a small JSON index: the API's name, where the OpenAPI
  document is (`openapi`), where the reference page is (`docs`), and how to
  authenticate. No token.
- **`/developers`** — a public page with the onboarding path a person (or the
  agent they are setting up) follows: create the account, mint a token (reading
  free, writing Premium), discover and call. Same scope table, same no-drift rule.
- **`/developers/reference`** — the OpenAPI document rendered by Scalar
  (`@scalar/api-reference-react`), bundled rather than loaded from a CDN, with
  its fonts, telemetry, hosted AI chat, MCP and hosted-client buttons turned off
  so it runs under our CSP unchanged. Its request runner calls this origin.

`discovery.test.ts` follows every link in all of these to a route or page that
exists. There is no `/.well-known/agent.json` or similar.

**The OpenAPI document has no `servers` entry; its paths are `/v1/...` and are
served under `/api`.** The reference page passes `servers: [{ url: "/api" }]`
to Scalar so its snippets and runner resolve; `llms.txt` and `/developers` say
it in words. Adding `servers` to the document itself would be a contract change
(`API_FINGERPRINT`, a version bump, a changelog line) and has not been made.

**Bots cannot reach the non-`/api` discovery paths until the edge firewall
exempts them.** (On Coolify and the VPS this is whatever bot protection sits in front of it, e.g. the CDN's WAF; Vercel's firewall no longer applies.) The firewall challenges automated traffic on every path outside
`/api/*`, and that rule is dashboard configuration, not code in this repo. What
Mitchell adds (CDN/WAF → a bypass rule per path):

| Path | Exemption | Why |
|---|---|---|
| `/.well-known/api-catalog` | **required** | The standard entry point; a crawler that gets a challenge page finds nothing |
| `/.well-known/mcp.json`, `/.well-known/mcp` | **required** | The MCP server card (M66 D4) and its redirect; challenged, an agent handed only the host never learns there is a connector |
| `/.well-known/poppy.json` | **required** | Poppy spec 3: a Personal Agent reads it before anything else; challenged, it finds nothing (M60) |
| `/llms.txt` | **required** | Read by agents before anything else |
| `/developers`, `/developers/reference` | **recommended** | An agent following `service-doc` or `llms.txt` reads these too. `/developers/reference` is a client-rendered page, so a crawler gets the header and must fetch `/api/v1/openapi` for the content; `/developers` is static HTML and fully readable |
| `/`, `/welcome`, `/playbooks/**` | **required for search** | The landing and the public library. Until exempt, only crawlers the edge verifies can read them (SEO pass, spec 2026-10-02) |
| `/robots.txt`, `/sitemap.xml` | **required for search** | A crawler that is challenged on these cannot learn what to crawl |
| `/.well-known/oauth-protected-resource*` | **required** | RFC 9728, fixed under `/.well-known/`. Claude and a Personal Agent read it first to find who issues tokens for `/api/mcp`; challenged, it cannot connect at all (M55 D9) |
| `/.well-known/oauth-authorization-server*` | **required** | RFC 8414, the authorization server's endpoints. The same: no connector without it (M55 D9) |

Until then a browser can read them and a crawler gets a challenge page.
`/api/v1` and `/api/v1/openapi` need nothing, since they are under `/api/*`;
nor do `/api/mcp` and `/api/oauth/*`. `/oauth/authorize` is the consent page a
person opens in their own browser, so the challenge does not stand in its way.

### Connecting Claude (MCP and OAuth)

Caesura is an MCP server at **`https://caesura.today/api/mcp`** (ADR-083, M55).
In Claude, add it as a custom connector with that URL. Any MCP client that does
OAuth 2.1 with PKCE connects the same way. Reading through the connector is
free; its Premium scopes need the same `api.tokens` entitlement as a token's,
read on every request. A client that asks for no scope is offered all eleven
(the legacy default, unchanged); the consent page ticks the reads the plan may
grant, and a free account's Premium boxes cannot be ticked, so the grant it
issues is read-only. After upgrading, the person allows the app again to add
writing.

**There is no token to copy.** The client discovers everything from the server:

1. A call to `/api/mcp` without a credential answers 401 with
   `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/api/mcp"`.
2. That document (RFC 9728) names the resource, `<origin>/api/mcp`, and the
   issuer; `/.well-known/oauth-authorization-server` (RFC 8414) names the
   endpoints: `/oauth/authorize`, `/api/oauth/token`, `/api/oauth/register`,
   `/api/oauth/revoke`.
3. **Registration.** A client whose `client_id` is an `https` URL to its own
   metadata document (CIMD) needs none, and that is the first way in. Otherwise
   `POST /api/oauth/register` (RFC 7591) takes any `https` redirect, or a
   loopback `http://localhost`, `127.0.0.1` or `[::1]` one on any port. No
   fragments, no wildcards; redirects match exactly. Every client is public: no
   secret, and PKCE with `S256` only.
4. **Consent.** The person signs in and sees the client's name as its own,
   unverified claim, unless the redirect is Claude's own callback, with the host
   the code goes to shown large. Each scope is a checkbox in `SCOPE_CATALOGUE`'s
   words, in two sections: Read, every box ticked, and Write, every box
   unticked, each with its own Select all and Clear all. Every redirect back
   carries `state` and `iss`.
5. **Tokens.** The code (`tcc_`, one minute, single use) is exchanged at
   `/api/oauth/token` with its verifier and `resource=<origin>/api/mcp` (RFC
   8707) for an access token (`tco_`, one hour) and a refresh token (`tcr_`).
   A refresh token rotates on every use and lives 90 days from its last use, at
   most a year from consent. A code or a rotated refresh token presented twice
   cuts off the whole grant, and the person consents again.

**A `tco_` token works only at `/api/mcp`.** Its audience is the MCP endpoint;
on `/api/v1` it is a 401. Each tool calls a v1 route's own declared handler, so
a tool can do exactly what a token holding the same scopes can, through the same
checks and errors (D2); a scope that was not granted answers v1's
`insufficient-scope` as a tool error.

**Disconnecting.** Account → Security → **Connected apps** lists every app a
person connected: its name, where its codes go, its scopes, when it was made and
last used. *Disconnect* revokes the grant, its refresh token and every access
token issued from it, on their next request. Like the token list, it is
session-only (`exposure.ts` holds `listGrants` and `revokeGrant` off the public
side). A client can also revoke its own refresh token at `/api/oauth/revoke`
(RFC 7009), which ends the grant the same way.

### Personal agents (Poppy)

A Personal Agent (Personal Agent Protocol draft 0.4, ADR-089) reads
`/.well-known/poppy.json`, signs a person in with plain OAuth, and then calls
the same `/api/v1` and `/api/mcp` as any client, adding a `Poppy-Session` header
(a JWT it signs, which names its `client_id` and a Session). The header answers
who the agent is, never what it may do: the access token and its scopes still
decide that. Three things are Poppy's own:

- **Errors.** A header that fails is HTTP 400 `{"error": "invalid_session"}`,
  an ended Session `session_ended`, a `Poppy-Version` other than `0.4`
  `version_unsupported`. They sit outside v1's `{ error: { code, message } }`
  envelope because an agent reads them by that shape, and are 400 not 401 so an
  OAuth library keeps a token that was fine. A blocked `client_id` is
  `invalid_session`.
- **Signed out.** A request with the header and no token may read the two
  public library reads (`GET /api/v1/discover/playbooks` and
  `GET /api/v1/cities`) and nothing else; any other v1 route challenges as
  it always did. Neither asks for a scope from a token either: both answer
  with published data only, so a grant that unticks `trips:read` and
  `library:read` still reads them (gap 9, Mitchell 2026-12-12).
- **Tasks and feedback.** `GET /api/poppy/tasks` (listed as `tasks.endpoint`)
  returns `excluded_tasks`, each a short phrase with an `alternative` where there is one, and
  `feedback.endpoint`. It takes no token and is the same for every Session, so
  it is cacheable (`public, max-age=300`); a header that is sent is still
  verified. `POST /api/poppy/feedback` takes `{ task, description }`, `task` 1 to
  200 and `description` 1 to 2000 characters (counted as characters, not bytes), answers
  `202` with no body, and is `invalid_request` (400) otherwise, an oversize body
  included. It needs a verified header and no scope, so an agent nobody has allowed
  may report, and it opens or continues the Session as every other route does: an
  ended Session is `session_ended`, and a report-only agent shows in the console's
  *Agents* tab, where the operator can block it. It is limited to 20 reports an hour
  per `client_id`, 30 per caller IP and 500 in all (charged before the Session opens, so
  only a report inside the share records an agent; a 429 with `Retry-After`, in the
  `rate-limited` envelope the Session gate answers in, `{ error: { code, message } }`, or a 503 `service-unavailable` with `Retry-After` when the counter is down; `AGENT_FEEDBACK_RATE_LIMIT_*` in
  `.env.example`). `GET /api/poppy/tasks` records no Session row for an agent nobody has
  allowed. Reports are kept for 90 days, at
  most 2000 of them.

**Report text is the agent's, and untrusted.** It is stored as it arrived and
shown in the console's *Agents* tab as plain text: no markdown, no markup, and
never given to a model. Anything that reads it keeps it so; each is listed with the
agent's verified domain, since its name is its own claim, and a blocked agent's are
left out. The excluded tasks
are the list in `server/poppy/tasks.ts`, kept beside `exposure.ts`'s `never`
rows: a task that stands on one cites it, and `tasks.test.ts` fails if the row
stops being `never`. The operator blocks an agent from the same tab.

### Scopes

A token holds a set of scopes and nothing is implied by anything else —
**`trips:write` does not include `trips:read`**. Ask for both if you need both.

| Scope | What a token holding it may do |
|---|---|
| `trips:read` | See your trips, their days and stops, costs, history, and existing share links |
| `trips:write` | Create, change and delete trips, days and stops; undo, redo and revert |
| `notebook:read` / `notebook:write` | Read / write the Notebook pages on a trip |
| `library:read` / `library:write` | Read / write your saved-days library **and your Playbooks** — a Playbook is a view over saved days (ADR-050), so the same two scopes cover `/v1/library` and `/v1/playbooks/**` — including publishing to Discover. The public reads, `/v1/discover/playbooks` and `/v1/cities`, ask for no scope |
| `sharing:write` | Invites (create, revoke) and share links (create, revoke). No v1 endpoint removes a member |
| `account:read` | Who you are and what plan you hold |
| `places:read` | Search real places by name outside any trip (`GET /v1/geocode`). **The one read that spends money**: every search counts against your daily geocoding allowance and a budget shared by every account, and one token may make at most 100 a day |
| `current:read` | See the trips under way now or starting within three days, with their days and stops, costs, history and share links, and the Notebook pages on those trips — plus your saved-days library, Playbooks and account. A current trip is one whose phase is `underway` or `soon` |
| `current:write` | Change the days and stops of the trips under way now or starting within three days; undo, redo and revert. No trip creation, no sharing, no Notebook or library writes |

**Inviting someone is `sharing:write`, not `trips:write`**, even though an invite
is a write against a trip. Letting another person into your trip is a materially
different power from adding a day, and a token minted to sync an itinerary
should not be able to hand a stranger editor rights.

### Trip-scoped tokens

A token is either account-wide or confined to named trips.

- **Account-wide** follows your membership live: trips you create later are
  included, and trips you leave are not.
- **Confined** reaches exactly the trips it names — and only while you still
  hold the role the endpoint needs. Remove yourself from a trip and every token
  you hold loses it on the next request.

**A confined token is refused on any request that is not about one trip**
(`POST /v1/trips`, `GET /v1/account`, `GET /v1/library`, an inline
`POST /v1/playbooks`, `GET /v1/geocode`). Creating a new trip from a credential restricted to two
existing ones is a widening.

**A write that names its trip in the body is about that trip.**
`POST /v1/library` and a `POST /v1/playbooks` with `source` may be sent by a
confined token for a trip it names, and are refused (`trip-out-of-scope`) for
any other.

### Two gates, always in this order

1. Does this **token** permit this operation? (scope, and the trip set)
2. Do **you** have the role this endpoint needs on this trip?

So **a token can never do more than you can**. There is no token state to
reconcile when a membership changes, because the second gate is the same query
the app has always run.

### Errors

One envelope, always:

```json
{ "error": { "code": "insufficient-scope", "message": "...", "details": { "required": "trips:read" } } }
```

| Status | Codes | What to do |
|---|---|---|
| 400 | `invalid-request` | Your request. `details` names the field |
| 401 | `unauthenticated`, `token-expired`, `token-revoked` | **Read the code.** Expired means mint a new one; revoked means somebody cut this token off |
| 402 | `not-entitled` | This scope is Premium and the account does not hold it. `details.premiumScope` names it, `details.upgradeUrl` the plans page. Reading still works; do not reconnect |
| 403 | `insufficient-scope`, `trip-out-of-scope`, `forbidden` | The first two are the token's limits; the last is yours |
| 404 | `not-found` | No such thing, or not yours |
| 409 | `conflict` | Somebody else changed this trip first. **Re-read and retry** — this is the one refusal worth sending again unchanged |
| 422 | `cover-url-rejected` | The cover URL failed its check. `details.reason` says which; nothing was saved |
| 429 | `rate-limited` | Honour `Retry-After`. `/api/poppy/*` answers in the same envelope |
| 5xx | `server-error`, `service-unavailable` | Ours. Retry `service-unavailable` |

401s carry `WWW-Authenticate: Bearer`. 429s carry `Retry-After`.

### Expiry

**Every token expires — 365 days at most, 90 days by default. There is no
"never".** A request for a longer lifetime is refused rather than quietly
shortened.

The token list shows time remaining, and an expired token answers differently
from a revoked one so your logs can tell a schedule from a decision.

**To rotate a token: create its replacement, then revoke the old one.** There is
no rotate-in-place call. Both halves are single actions, so rotation is two
clicks or two calls.

**A lapsed plan disables a token's Premium scopes rather than revoking the
token.** Its read scopes keep working; re-subscribe and the Premium scopes
work again, untouched.

### Pagination

Every collection takes `?limit=` (1 to 200, default 50) and `?cursor=`. A
response carries `items` and `nextCursor`; `nextCursor: null` is the end.

**The cursor is opaque — do not parse it.** A limit outside the range is refused
rather than clamped, so you cannot silently page forever against a number the
server quietly changed.

### Creating a trip

`POST /v1/trips` takes a `name` and, optionally, dates:

```json
{ "name": "Lisbon", "startDate": "2027-05-01", "endDate": "2027-05-03" }
```

- **`name` alone** creates an undated trip with no days, as it always has.
- **`startDate` alone** dates the trip and adds no days.
- **`startDate` and `endDate`** date the trip and give it one day per date —
  three days above. There is no `endDate` field on the trip you get back; the
  last day's `date` is the end.
- **`endDate` without `startDate`** is refused: `400`, *"An end date needs a
  start date."*

These mean exactly what they mean on `PATCH /v1/trips/{tripId}`, with the same
refusals (a date not on the calendar, an end before the start), and a refused
date creates **no trip at all**. Unlike `PATCH`, they cannot be `null` — a trip
being created has no dates to clear.

A trip and its dates are written in one transaction. If anything fails, even a
server fault that has nothing to do with your request, you get the error and no
trip exists at all. `POST /v1/trips/import` works the same way for a trip and
everything the file puts in it.

### Putting a stop on the map

A stop's `location` can carry coordinates, a postal address, or just a name.
The map draws coordinates only, so on `POST`/`PATCH …/activities` the server
fills them in when you leave them out, in this order:

1. **`lat` + `lng`** — used as sent, with no search. Send both or neither.
   The stop's `countryCode` is then the country at those coordinates, whatever
   you sent and whatever else is on the trip: a pin in Ithaca is in the United
   States. The server checks it against bundled country borders, which costs
   nothing, so a pin sent with its right country, or with none, spends no
   lookup. Only when your country and the borders disagree, or the pin is far
   out at sea, does the server ask the geocoder (one lookup from your
   allowance) and store its answer; if that lookup can't run (allowance spent,
   vendor down), the borders' answer is kept, or yours when they have none.
   A location with an `address` keeps the address's country instead.
2. **`address`** — geocoded as a structured address.
3. **`name`** — geocoded as free text, preferring places near the trip's other stops
   and in a country: `countryCode`, if you set it, restricts the lookup to that
   country. Otherwise the countries the trip's already-located stops are in (all
   of them, if it spans several) are **preferred**: the lookup searches inside
   them first and, only if that finds nothing, searches everywhere. A trip with
   nothing located yet is not restricted at all. Sending `countryCode` is still
   the surest way to place a name that exists in several countries.

   **The answer is checked before it is stored.** Its own name has to be the
   place you named (a different venue in the right town is refused), and it has
   to sit in the area of the trip's other stops, unless you sent a `countryCode`
   none of them is in: that is how the first stop in a new country still
   resolves by name. **Naming the stop's `city` loosens the area check:** an
   answer outside the trip's area is taken when it is in that city, so a Boston
   stop on a New York trip resolves by name when it says `"city": "Boston"`.
   (On a `PATCH`, the stop's own current pin does not count as one of the
   trip's stops.) A refused answer is never stored. If the location names a
   `city` and a `countryCode`, the stop is pinned at that city's centre
   instead, with `"precision": "city"` (one more lookup from your allowance);
   otherwise it is saved without coordinates. A city name several places share
   ("Springfield") is taken as you named it: send an `address` with its
   `administrativeArea` to say which one. A stop placed this way counts as one
   of the trip's stops afterwards, so it widens the area later lookups are
   checked against. A city is matched by its exact name, so "Saint Louis" does
   not loosen the check for an answer in "St. Louis".

   How names are compared: each comma-separated part of the stop's name is
   tried as the venue, so "Kegon Falls, Nikkō", "Rome, Trevi Fountain" and
   "Dinner, Ria's Wines" all find their venue. A part that is only the
   answer's town is never taken for the venue. Every word of the part has to
   appear in the answer's own name ("Ria's Wines" does not match "Ria's Wine
   Bar"); words like *bar*, *cafe* or *museum* are not required. A part that
   starts like a street address ("123 Main St") is not compared at all, and an
   `address` lookup is not checked this way.

If the lookup finds nothing, or its answer is refused, the stop is **still
created**, without coordinates or at its city. Every write whose body had a
`location` answers with a `Geocode-Outcome` header: `provided`, `address`, `name`,
`city` (the answer was refused and the stop is pinned at its city), `rejected`
(the answer was refused and the stop has no coordinates), `no-match`,
`quota-exhausted` or `unavailable`. To place a refused stop exactly, send `lat`
and `lng`, or pick a candidate from `GET /v1/trips/{tripId}/geocode` and send it
back as the `location`. Lookups count against your account's daily geocoding
allowance.

**A location can say its coordinates were not confirmed.** `"verified": false`
on a location you read means no geocoder corroborated those coordinates: today,
a guess the assistant kept because its lookup could not place the stop. The app
draws it as a hollow pin. Absent means nothing is claimed either way, which is
what every pin you set yourself carries. There is no `true`. You may send
`"verified": false` on a stop write to mark your own coordinates as a guess;
it needs `lat` and `lng`, and any later write that replaces the location
clears it.

**On these two stop writes, a location's keys are checked.** A key a location
(or its `address`) does not know is a 400 that names it: `latitude`, `lon` or `zip` is refused, never
dropped. Dropping one used to mean the server geocoded the name over the
coordinates you thought you had sent. Other writes that carry stops, such as
trip import and saving a day to the library, still ignore an unknown key.

```json
{
  "title": "Dinner",
  "location": {
    "name": "Zum Roten Ochsen",
    "address": {
      "countryCode": "DE",
      "lines": ["Hauptstraße 217"],
      "locality": "Heidelberg",
      "postalCode": "69117"
    }
  }
}
```

**Addresses are structured, not one string.** `lines` is the street-level
part in the country's own order (`["221B Baker Street"]`, `["Hauptstraße 5"]`,
`["1-2-3 Nishi-Azabu"]`); `countryCode` (ISO alpha-2) is required; `locality`,
`dependentLocality`, `administrativeArea` and `postalCode` (a string) are
optional. The address is stored exactly as you send it — we never assemble one
from a geocoder's answer, because those come back as components with no
per-country ordering. Geocoding only ever *adds* coordinates to what you wrote.

If you send `countryCode` on the location as well, it must match the address's.
Two country fields that can disagree is a bug generator, so the write is
refused rather than one of them silently winning.

**A travel leg has two places.** A stop with `"kind": "transit"` may also carry
a `mode` (`walk`, `bus`, `train`, `flight`, `ferry`, `car` or `bike`) and an
`endLocation` — where the leg arrives; `location` stays where it leaves from.
Either field on any other kind is refused with a `400`. A `PATCH` that changes
the kind away from `transit` clears both unless it names them: `{ "kind":
"planned" }` alone lands and leaves `mode` and `endLocation` null, while
`{ "kind": "planned", "mode": "train" }` is still a `400`. An `endLocation` is
resolved exactly like `location`, and answered in its own header,
**`Geocode-Outcome-End`**, with the same values — sent only when the body had
an `endLocation`, so `Geocode-Outcome` always means the outcome for
`location`. Each place looked up counts against the allowance.

```json
{
  "title": "Shinkansen to Kyoto",
  "kind": "transit",
  "mode": "train",
  "location": { "name": "Odawara Station", "lat": 35.2547, "lng": 139.1546 },
  "endLocation": { "name": "Kyoto Station" }
}
```

That write answers `Geocode-Outcome: provided` and `Geocode-Outcome-End: name`.

**A pending stop can say why.** A stop with `"kind": "pending"` may carry a
`pendingReason`: `book` (it still has to be booked) or `maybe` (it may not
happen at all). On any other kind it is refused with a `400`, and a `PATCH`
that moves a stop off `pending` clears it unless the body names it — the same
rule as a travel leg (ADR-055, "Callers").
Omitted means no reason given, which is what every stop written before the
field existed reads as.

**A travel leg can carry a flight number.** A stop with `"kind": "transit"`
may carry a `flightNumber` of 1 to 20 characters, such as `"TP 1234"`. The
board card and the edit form show it only on a leg whose `mode` is `flight`; the
stop's read-only view shows it on any leg, labelled by mode (`Train ICE 578`),
or `Number ICE 578` when the leg has no mode. On any other kind it is refused
with a `400`, and a `PATCH` that moves a stop off `transit` clears it unless the
body names it, the same rule as the rest of the leg. A stop written before the
field existed reads as `null`.

**To check a place before writing it**, `GET /v1/trips/{tripId}/geocode?q=…`
(optionally `&countryCode=JP`) returns up to five candidates — without
`countryCode`, preferring the trip's countries by the same rule as above. Each is a complete
`location`: send one back as-is and the write costs no second lookup. Needs
`trips:write` — a lookup spends the operator's geocoding allowance, so a
`trips:read` token cannot make one (the tripless search below has its own
scope and a per-token ceiling for the same reason). A spent allowance answers `429` with
`Retry-After`; a geocoder that is down answers `503`.

### Searching for a place outside a trip

`GET /v1/geocode?q=…` (optionally `&countryCode=JP`) is the same search as the
trip one above, without the trip: up to five candidates, each a complete
`location` you can send back on a stop unchanged. There is no trip, so nothing
biases it — send `countryCode` if you know the country.

- **Scope `places:read`**, and an account-wide token: a token confined to named
  trips is refused (`trip-out-of-scope`) like on every other tripless endpoint.
  Such a token has `GET /v1/trips/{tripId}/geocode` for its own trips.
- **Two daily ceilings, both charged before the lookup.** This token's own
  place-search day — **100 searches per token** — and then your account's
  geocoding allowance, the same one the app's own place search and the trip
  search above draw on, inside a daily budget every account shares. So a token
  can never spend more than you could in the app, and one runaway token cannot
  spend all of yours. Either one spent answers `429` with `Retry-After`; the
  message says which. A geocoder that is down answers `503`.
- **An empty `q` (or only spaces) answers `{"results": []}` and costs nothing.**
  A missing `q` is a `400`.

The per-token number is `PLACE_SEARCH_RATE_LIMIT_PER_TOKEN_DAILY` on the
server (default 100); the account's is `GEOCODE_RATE_LIMIT_PER_USER_DAILY`
(default 300).

### The trip under way: `?active=true` and `/today`

M52 decision 21. Both answer from `tripNow` (ADR-080), the one function the
*Now and next* widget, Home's badge and the assistant read, so they agree.

- **`GET /v1/trips?active=true`** lists only the trips under way: today, on the
  trip's own clock, falls within its dates. A day's clock is the zone where its
  stops are placed, else the first such zone on the trip, else UTC. An
  undated trip is never under way. A page may be short, or empty, and still
  carry a `nextCursor`: the scan stops after a fixed number of rows. Keep paging
  until `nextCursor` is null. `active=false` or no parameter is the whole list.
- **`GET /v1/trips/{tripId}/today`** (`trips:read`, `viewer`) answers
  `{ date, timeZone, phase, dayId, stops, now, next }`: today's date and the zone
  it is read in, the phase (`planning`, `soon`, `underway`, `ended`), today's day
  and its stops in the day's order, in the shape a stop has in `GET
  /v1/trips/{tripId}`, and the ids of the stop under way and the next one to
  begin. Off the trip's days it is a 200 with the phase, `dayId: null`, no stops
  and no `now` or `next`. `?timeZone=` (IANA) is your zone, used for a day with
  no place yet; it is read for that answer and never stored, and a name that is
  not a zone is a 400.

### A trip's cover

`/v1/trips/{tripId}/cover` (M49, ADR-081): `GET` (`trips:read`, `viewer`) answers
`{ cover }`, `null` for none. `PUT { url, alt?, credit?: { name, url? }, position? }`,
`PATCH { position }` and `DELETE` need `trips:write` and an editor.

- **`PUT` sets a cover from an image URL, and checks it first.** `https` only; the host must
  resolve to public addresses on every hop, at most 3 redirects; the answer must be a raster
  image (no SVG) under 10 MB. A URL that fails is a **422 `cover-url-rejected`** with
  `details.reason`, and nothing is saved.
- **The URL is kept, not the image.** A browser loads it through this host's own
  `/api/cover-image` (the cover's `proxySrc`), never from the image's host.
- **`position`** is where the photo is framed vertically, 0 (top) to 100 (bottom), default 50.
  `PATCH` moves it on any cover, and is a 404 when the trip has none.
- **There is no cover search on the API.** It would spend Caesura's Unsplash quota for another
  program; find the image elsewhere and `PUT` its URL.

### A playbook's cover

`/v1/playbooks/{playbookId}/cover` (Mitchell, 2026-10-26): the trip cover's shape, under playbook
ownership instead of trip roles. `GET` (`library:read`) answers `{ cover }`, `null` for none, for
your own playbook or anybody's published one; somebody else's private playbook is the same 404 as
one that does not exist. `PUT { url, alt?, credit?: { name, url? }, position? }`, `PATCH { position }`
and `DELETE` need `library:write` and the playbook's author — a Playbook has no members list, so
there is no viewer/editor to gate on.

- **`PUT` sets a cover from an image URL, and checks it first**, under the same guard as a trip's
  cover: `https` only, public addresses on every hop, at most 3 redirects, a raster image (no SVG)
  under 10 MB. A URL that fails is a **422 `cover-url-rejected`** with `details.reason`, and nothing
  is saved.
- **The URL is kept, not the image**, and a browser loads it through this host's own
  `/api/cover-image` (the cover's `proxySrc`), never from the image's host.
- **`position`** is where the photo is framed vertically, 0 (top) to 100 (bottom), default 50.
  `PATCH` moves it on any cover — including an Unsplash one picked in the app — and is a 404 when
  the playbook has none. Setting a cover on a published playbook is allowed: a cover is decoration,
  not content under review.
- **There is no cover search on the API**, for the same quota reason as a trip's cover.

### Taking a trip out, and putting one back

Two endpoints, added by **M25**. Both speak `travel-collab/content-bundle/v1` —
the format `content/` is authored in — rather than a third vocabulary, so a file
you download is a file you can hand-edit and re-upload, and the schema behind it
already has a CI test over every checked-in example.

```bash
curl -H "Authorization: Bearer $TC_TOKEN" \
  https://…/api/v1/trips/$TRIP/export > kyoto.json

curl -X POST -H "Authorization: Bearer $TC_TOKEN" \
  -H "content-type: application/json" \
  --data-binary @kyoto.json https://…/api/v1/trips/import
```

| | Scope | Role | Notes |
|---|---|---|---|
| `GET /v1/trips/{tripId}/export` | `trips:read` | `viewer` | The response body **is** the file. A viewer may export, because a viewer may already clone (ADR-028 decision 3). |
| `POST /v1/trips/import` | `trips:write` | — | Creates a trip, so a **trip-scoped token is refused**, exactly as `POST /v1/trips` refuses one. Answers the created `TripDetail`. |

**Six things worth knowing before you write against them:**

1. **An export carries days and activities. Nothing else.** No budget, no
   currency, no members, invites or share links, no notebook pages, no lineage
   or trip status. A stop's own `cost` **is** carried — it is a field of an
   activity, and `Money` names its own currency. It is the price for **one
   person** (ADR-060), so an imported trip totals it for its own members, not
   the exporting trip's. So is the backlog. This is a
   scope line taken deliberately (Mitchell, 2026-09-18), not a gap; one thing it
   buys is that **an export cannot carry a membership list out of the system**.
2. **An export is a snapshot, not a backup and not the event log.** A
   re-imported trip starts a fresh stream — no undo, no redo, no history.
3. **An import MINTS ids.** The same file uploaded twice gives you **two**
   trips. There is no upsert and no way to address an existing trip with a
   file, deliberately.
4. **Ownership comes from your credential, never from the file.** Anything a
   bundle says about who owns what is discarded.
5. **One trip per file.** Zero or two is a 400 saying which. `playbooks`,
   `notebooks` and the loose `activities` wishlist are read past rather than
   refused, so a file carrying them still imports its trip.
6. **Ceilings, refused and never truncated**: 2,000,000 bytes, 1,000 stops and
   366 days, each named in its own 400.

**Dates.** A dated trip exports its real `startDate` and re-imports onto it —
**including one in the past**, which is the intended answer rather than a
defect: this is a copy of *your* trip, not a re-usable shape, so a stale export
imports as a stale trip. A trip with no dates exports with **neither** anchor
and imports as dateless, its days addressed by position. Export never emits
`startsInDays`; that form is how authored library content keeps itself upcoming.

**Validation is the schema's, not the content linter's.** `lint.ts` states rules
for library content headed for Discover, and three of them are errors an
ordinary trip trips routinely — an empty trip, stops out of clock order after
you reorder a board, a backlog item carrying a time window. None of those stops
an upload. A file that does not parse imports **nothing**; there is no partial
import.

**Export is free, in the app and through the API.** Downloading a trip from
the app needs no plan, and `GET /v1/trips/{tripId}/export` is a
`trips:read` read, so a free account's token can call it too. Writing
through the API is the Premium part.

### Playbooks: keeping days, and applying them to a trip

A Playbook is one or more days kept from a trip, in an order you choose. It is
the same thing as a saved day in your library — `/v1/playbooks` and
`/v1/library` list the **same items** — but `/v1/playbooks` speaks in several
days, where `/v1/library` keeps its published singular `dayId` (ADR-050). Only
`/v1/playbooks` shows a Playbook's `version` and `summary`.

**Two shapes, on purpose** (ADR-048, ADR-050). Because a Playbook *is* a saved
day, the record you read back is the saved-day record:

- **Its id key is `savedDayId`, and `playbookId` is the same value.** That value
  is the `playbookId` in every `/v1/playbooks/{playbookId}` path, and since API
  `1.2.0` every Playbook record `/v1/playbooks` answers — `GET`, the list, and
  the `playbook` in a create, edit or import answer — also carries it as
  `playbookId`. Either key works; `savedDayId` is not going away. `/v1/library`
  is frozen and does not carry the alias.
- **Writes are grouped, reads are flat.** `POST` (inline) and `PATCH` take
  `days[].stops[]`; every read — `GET`, the list, and the `playbook` in a write's
  answer — returns one ordered `stops[]` with a 0-based `dayIndex` on each stop,
  plus `dayCount` (which counts empty rest days). Group by `dayIndex` to get the
  days back.

| | Scope | Role | Notes |
|---|---|---|---|
| `GET /v1/playbooks` | `library:read` | — | Yours, newest first, paged like every collection. `?visibility=private\|public` filters |
| `POST /v1/playbooks` | `library:write` | `viewer` on the source trip, checked by hand (from-a-trip only) | One of the two bodies below. Answers `{ playbook, warnings }`, 201. Takes `Idempotency-Key` |
| `GET /v1/playbooks/{playbookId}` | `library:read` | — | Yours, or anyone's published one; otherwise 404 |
| `PATCH /v1/playbooks/{playbookId}` | `library:write` | — | Edit or publish — see below. Answers `{ playbook, warnings }` |
| `DELETE /v1/playbooks/{playbookId}` | `library:write` | — | A published Playbook must be unpublished first (409) |
| `POST /v1/trips/{tripId}/playbook-applications` | `trips:write` | `editor` on the destination | `{ playbookId, version?, placement?, expectedTripSeq? }`. Answers 201. Takes `Idempotency-Key` |
| `GET /v1/playbooks/{playbookId}/export` | `library:read` | — | The Playbook as a file — see below. Readable on `GET`'s terms |
| `POST /v1/playbooks/import` | `library:write` | — | A file with one playbook becomes a new Playbook of yours. Answers `{ playbook, warnings, sourceVersion }`, 201. Takes `Idempotency-Key` |
| `GET /v1/discover/playbooks` | none (public read) | — | Everyone's published Playbooks, as Discover's cards — see below |
| `GET /v1/cities` | none (public read) | — | City names in the published library by prefix (`?q=`), with how many published days touch each |

**Creating takes exactly one of two bodies.** Both refuse unknown fields, so a
body carrying both `source` and `days` matches neither and is a 400. (The
generated reference shows them as `anyOf`; the generator has no `oneOf`.)

```json
{ "name": "Kyoto, two mornings", "summary": "…",
  "source": { "tripId": "…", "days": [
    { "dayId": "…" },
    { "dayId": "…", "activityIds": ["…", "…"] } ] } }
```

- **From a trip.** `days` is an ordered set, not a range: keep days 5, 1 and 3
  and you get a three-day Playbook whose day 0 is your day 5. Omit `activityIds`
  to keep the whole day; send it to keep only those activities — **in the
  trip's order, not the order you listed them**. `[]` keeps the day, empty. An
  activity that is not on the day you named it with is a 400 naming it. The
  same day twice is refused, and so is a selection with no stops at all; an
  empty day among others is kept as a rest day.

```json
{ "name": "Rest in the middle", "sourceName": "My notes",
  "days": [ { "stops": [ { "title": "Arrive", "timeWindow": null, "location": null,
      "notes": null, "anchors": [], "kind": "planned", "tags": [], "cost": null } ] },
    { "stops": [] },
    { "stops": [ … ] } ] }
```

- **Inline.** Each stop is a `SavedStop` without `dayIndex` — its day is the one
  you wrote it in. The Playbook is `days.length` days long; empty days are rest
  days, but it needs at least one stop. No trip is read, so none is credited:
  `sourceTripId` is a freshly minted id that names no trip, and
  `sourceTripName` is your `sourceName`, or the Playbook's `name`.
- **Limits:** 1–366 days and at most 500 stops, either way — a 400 past either.
- **Calendar dates do not travel.** A Playbook has no dates, so a stop's
  `dateRange` anchor is removed on the way in, in both modes, and reported:

```json
{ "playbook": { … }, "warnings": [ { "code": "date-anchor-removed", "stopIndex": 3,
    "title": "Flea market", "message": "…" } ] }
```

  Weekday, time-of-day and public-holiday anchors are kept. Every keep does
  this: the app's own keep, and since API `1.26.0` `POST /v1/library`, whose
  answer is the saved day with the same `warnings` array beside its fields
  (`GET` reads the day back without it). ADR-050 decision 8.

**Editing is versioned.** Every Playbook carries `version`, starting at 1.
`PATCH` takes any of `{ name, summary, visibility, days, expectedVersion }`:

- Changing `name`, `summary` (`null` clears it) or `days` **needs
  `expectedVersion`** — the `version` you read. If it is no longer current the
  answer is **409 `conflict`** with `details: { currentVersion }` and nothing is
  written: read the Playbook again and resend. A success moves `version` by
  exactly one, however many of the three you changed.
- `days` takes the inline shape above and replaces every day and stop; cities,
  countries and the day count are recomputed from it. **Only while the Playbook
  is private** — reviews rate the published content, so a published Playbook's
  days are a 409 ("Unpublish it before editing its days"). Its name and summary
  can change while published.
- `visibility` alone needs no version and does not bump it. Sent with a content
  change, it happens in the same write, and the "private" check is against the
  stored state — so `{ days, visibility: "public", expectedVersion }` on a
  private Playbook edits and publishes in one step.

**Applying** puts every day of the Playbook into the trip, empty days included,
with every stop on the day it belongs to:

```json
{ "playbookId": "…", "version": 3,
  "placement": { "mode": "startingAt", "dayId": "…" },
  "expectedTripSeq": 41 }
```

Only `playbookId` is required. The answer:

```json
{ "tripId": "…", "playbookId": "…", "playbookVersion": 3,
  "dayIds": ["…", "…"], "createdDayIds": ["…"], "activityIds": ["…", "…", "…"],
  "historySeq": 42, "warnings": [] }
```

- **Placement.** `{ "mode": "append" }`, the default, adds every Playbook day at
  the end of the trip. `{ "mode": "startingAt", "dayId" }` **merges**: Playbook
  day 0 goes onto `dayId`, day 1 onto the trip's next day, and so on; only the
  days that run past the end of the trip are added, at the end. Nothing is ever
  inserted *between* two days — the trip's own days never move. **On a merged
  day the Playbook's stops are placed by start time** (since `1.2.0`): each
  timed one goes just before the first stop on the day that starts later — or
  at the end if none does — and untimed ones go last, in the Playbook's order.
  The trip's existing stops never move, so a day holding 09:00 and 15:00 that
  takes 12:00, 18:00 and an untimed stop reads 09:00, 12:00, 15:00, 18:00,
  untimed. A day the application *adds* keeps the Playbook's order. An unknown
  `dayId` is a 400. If the trip's days change between your request and the
  write, the answer is a 409 rather than a stop on the wrong day.
- **`dayIds[i]`** is the trip day the Playbook's day `i` landed on — new on an
  append, existing (then new) on a merge. **`createdDayIds`** is only the days
  this application added. **`activityIds[i]`** is the Playbook's `stops[i]`.
- **`version`** applies only if the Playbook is still at that version; otherwise
  **409 `conflict`** with `details: { currentVersion }`, and nothing is written.
  `playbookVersion` says which version was applied either way.
- **`expectedTripSeq`** applies only if the trip still stands at that revision —
  the `historySeq` of your last write, or the newest history entry's `toSeq`.
  Otherwise **409 `conflict`** with `details: { currentSeq }`, and nothing is
  written. It is checked inside the write's own transaction, not before it.
- **Atomic.** All of it lands or none of it does.
- **One undo.** The whole application is one history entry, and `historySeq` is
  that entry's revision — while it is the trip's last change, one
  `POST …/history/undo` takes all of it back, merged stops included.
- **Fresh ids, every time.** The same Playbook applied twice gives you two sets
  of stops (and, on an append, two sets of days) — unless you send the same
  `Idempotency-Key`, below.
- **`warnings` never stop anything.** `{ "code": "conflict", "conflictId",
  "activityIds", "message" }` for each conflict the application introduced that
  involves a new stop — two stops whose times overlap, say. `{ "code":
  "weekday-mismatch", "activityId", "message" }` for a stop anchored to certain
  weekdays that landed on a dated day that is none of them. Every stop is
  applied regardless.
- **Nothing of the source trip comes across** — not its dates, not its ids. A
  stop carries its title, time window, place (coordinates exactly as stored —
  applying never geocodes), notes, anchors, kind, tags and cost.
- **Somebody else's Playbook** applies if they published it, and is a 404 if
  they did not — the same answer as one that does not exist.

**Not yet:** applying some of a Playbook's days, or inserting between a trip's
existing days (`startingAt` merges onto them instead).

**A Playbook as a file.** `GET /v1/playbooks/{playbookId}/export` answers a
`content-bundle/v1` document — the trip export's format — carrying exactly one
entry in `playbooks` and nothing else. The Playbook is written in the `days`
form, every day in order with rest days as `{ "stops": [] }`, so `dayCount`
survives; each stop carries every field it has; `summary`, `visibility`,
`version` and `origin` (who wrote the words) come too. **Left out on purpose:**
who has added it to which trip, its reviews and rating, and the source trip's
id — the source is named (`sourceTrip.name`) and never pointed at. `ownerId` is
written because every reader can already see it. A Playbook written inline with
a stop title over 200 characters (or empty) or notes over 2,000 cannot be said in
the format, and is a **409** naming the stop rather than a file with it cut.

`POST /v1/playbooks/import` takes that file back — or any bundle with **exactly
one playbook and no trips** (otherwise a 400 naming the count). The file is
content, never authority:

- **You own the result**, whatever its `ownerId` says.
- **It starts private.** A file that said `public` adds a
  `{ "code": "visibility-reset" }` warning; publish with a `PATCH`.
- **It starts at `version` 1.** The file's `version` is echoed as
  `sourceVersion` and not stored.
- **Ids are minted**, the source trip id included; the adds ledger is ignored.
  The same file imported twice is two Playbooks.
- Stops pass the same checks and the same date-anchor stripping as
  `POST /v1/playbooks` (with its `date-anchor-removed` warning), and the same
  bounds: 366 days, 500 stops, 2,000,000 bytes.

Export → import reproduces the name, summary, every day and every stop field.

**Discover.** `GET /v1/discover/playbooks` lists **published** Playbooks from
everyone — yours included, your private ones never — as the same cards the app's
Discover page draws: derived facts, day one's first twelve stops, rating and
review count, `ownerId`. Open one with `GET /v1/playbooks/{playbookId}`.

| Query | Meaning |
|---|---|
| `city` | One city, spelled as stored (`GET /v1/cities`) |
| `country` | One ISO alpha-2 code. With `city`, a Playbook touching either matches |
| `length` | `one`, `two-three`, `four-six`, `seven-plus` |
| `rating` | Minimum average: `3`, `4`, `4.5`; any floor drops unrated Playbooks |
| `sort` | `most-added` (default, unchanged), `highest-rated`, `most-reviewed`, `newest`, `top` (the app's own Discover order). Places matched rank first, as in the app |

Paged like every collection (`limit` 1–200, `nextCursor`). The cursor is the
last card's id, and the next page is what ranks after that Playbook **now** — so
while nothing moves you see each Playbook once, and a Playbook whose adds or
rating change between your requests can move across the page boundary. `newest`
is the sort that holds still. The app's budget filter is not offered: it is
worked out from each Playbook's stops after the query, and cannot page.

### Retrying safely: `Idempotency-Key`

An endpoint that takes it says so in the reference (the `Idempotency-Key` header
parameter); today that is `POST /v1/trips/{tripId}/playbook-applications`,
`POST /v1/playbooks`, `POST /v1/playbooks/import` and
`PATCH /v1/trips/{tripId}/guests/{guestId}`. Send
any string of 1–255 characters, fresh per operation — a UUID is the obvious
choice — and reuse it only to retry that same operation.

| You send the key again… | You get |
|---|---|
| with the same request, after the first finished | The first answer — same status, same body — with `Idempotent-Replayed: true`. Nothing runs again |
| with the same request, while the first is still running | **409 `conflict`** with `Retry-After`. Wait and retry |
| with a different method, path or body | **400 `invalid-request`**, "Idempotency-Key reused with a different request" |
| more than 24 hours after it was first used | A fresh run: the key has expired |

- Keys are **per account**: all your tokens share them, and nobody else's key can
  replay your answer.
- "The same body" means the same JSON value — key order does not matter.
- **An answer is kept once the request has run**: every 2xx and 4xx, and a 5xx
  that came after the work was done. A 409 for a stale `version` or
  `expectedTripSeq` replays as that 409 — send a new key with the corrected
  request.
- **Two answers are not kept**, so retrying after one with the same key runs the
  request again: a 5xx from a request that did not finish, and the 409 an
  apply without `expectedTripSeq` gets when another write landed at the same
  moment (sending the same body again can succeed).
- A request refused before it runs — bad JSON, a missing scope, no access to the
  trip — spends no key.

### What is not here, and will not be

- **The assistant.** A token cannot spend model budget.
- **Admin.** That surface is not in `v1` and no scope names it.
- **Billing.** Checkout and the portal move money and are session-only forever.
- **Managing tokens.** Minting and revoking are session-only — a token that
  could mint tokens could widen itself and outlive its own revocation.
- **Referrals.** They grant plan time, and scripted they could be gamed.
- **Notebook reset, restore and add-missing-defaults, and weather.** In-app
  only (Mitchell, 2026-09-30).
- The full list, with reasons, is the `never` lines of
  `apps/web/src/server/public-api/exposure.ts`; CI holds the API to it.
- **`/api/*` without `v1`.** Those routes serve this app's own frontend. They
  are cookie-only, they are not versioned, and they change shape without notice.

## Features ship before their endpoints

**Decided by Mitchell, 2026-09-24.** Building a feature does not include building
its REST endpoint. Until then, a feature that shipped in the app often grew a
`/v1` route in the same PR by habit (M14's globals did), which made every
feature pay for API work nobody had asked for yet.

The rule now:

1. **A feature documents itself; it does not publish itself.** Its milestone doc,
   ADR or guideline says what it is and which internal route serves it
   (`apps/web/src/app/api/**`, outside `v1/`). No new `/api/v1/**` route, no new
   scope and no OpenAPI entry, unless the task is API work.
2. **Every internal route has one line in
   `apps/web/src/server/public-api/exposure.ts`** (Mitchell, 2026-09-30):
   `public` (naming the `v1/` routes that serve it), `planned` (wanted, with a
   note on what it waits for) or `never` (with why, and the server code a `v1`
   route must not import). A feature that adds an internal route pays that one
   line, not an endpoint; `planned` is the right answer when nobody has decided.
   **The `planned` lines are the gap list** an API pass reads, picks from, and
   turns into endpoints the way the next section describes.
   `exposure.test.ts` fails CI on an internal route with no line, a line for a
   route that is gone, a `public` line naming a `v1/` route that does not exist,
   and — the point of it — anything on the public side (`v1/` routes and the
   `server/public-api/` helpers) that sits at a `never` route's path or imports
   what a `never` line says it reaches. It cannot see the same logic rewritten
   from scratch inside `v1/`; the `why` on each line is for the reviewer who
   can. Moving a line from `never` to anything else is a decision for Mitchell,
   not an edit to get CI green.
3. **An endpoint that already exists stays correct.** If a contract it returns
   grows a field, the field reaches the public response and `openapi.json` is
   regenerated in the same PR: the surface we have must not drift, even while
   the surface we don't have waits.

**New scopes, when an API pass needs them.** Add the scope to the catalogue. We
do **not** re-scope existing tokens or build a "regenerate with new scopes"
flow: a token's scopes are fixed when it is minted, and someone who wants a new
scope revokes the old token and creates a new one. The token screen should say
so where a scope is chosen.

## For somebody adding an endpoint

### The whole of it

A route is public **if and only if its file is under
`apps/web/src/app/api/v1/**`**. There is no registry file and there must never
be one — the Next.js file router already decides the URL and cannot drift from
itself.

```ts
// apps/web/src/app/api/v1/trips/[tripId]/members/route.ts
export const { GET } = route({
  GET: {
    summary: "List the people on a trip and their roles",
    scope: "trips:read",
    trip: "path",
    role: "viewer",
    collection: { item: TripMember, cursorOf: (m) => m.userId },
    handle: ({ trip, page }) => trip!.members.slice(0, page.limit),
  },
});
```

That is the entire cost. **`summary` is required by the type**: one plain line
saying what the call does for the caller, published as the operation's title in
the reference. `openapi.test.ts` fails if the generator ever falls back to
restating the path. The wrapper does credential resolution, the scope check,
the trip confinement, the role gate, request parsing, response validation, the
error envelope, status codes, `WWW-Authenticate`, rate limiting, `last_used_at`
and pagination — once, for every endpoint that will ever exist.

**`conformance.test.ts` fails CI on a raw `export async function GET` under
`v1/`**, and on a declaration that names a trip without a role. That is what
makes "the directory is the registry" true rather than intended.

**A `POST` that creates something, or a `PATCH` whose late repeat could undo a newer change, can add `idempotent: true`** and get the
whole `Idempotency-Key` contract above — reservation, replay, mismatch, in
flight, an unfinished or `retryable` answer not kept, 24-hour expiry — plus its header in the reference
(ADR-051). `{ onReplay }` instead of `true` lets an endpoint that logs its
outcomes log a replay too; `playbook-applications` is the worked example.
A refusal that the same request sent again might not get — a race lost at the
append, with no precondition from the caller — is thrown as
`new PublicApiError(409, message, code, details, { retryable: true })`, so the key is given back.

### What a new endpoint still costs

Three things, stated so nobody is surprised:

1. **A write costs one command mapping.** `POST /v1/trips/:id/days` has to
   *become* an `AddDay`. That translation is semantic and no wrapper can derive
   it. `server/public-api/commands.ts` removes everything around it —
   `runCommand`, `runBatch`, and the refusal mapping — so what is left is the
   sentence that says which command this endpoint is.
2. **An endpoint the frontend itself adopts costs an MSW handler.**
   `src/mocks/handlers.ts` is hand-written per route. Endpoints only external
   callers use cost nothing there.
3. **Regenerate the reference**: `pnpm --filter web openapi:generate`. Forgetting
   fails `openapi.test.ts`, which is the same walk, so it cannot go stale
   silently.

### Rules that are not negotiable

- **Never put a scope on an admin or AI surface.** The exclusions are Mitchell's,
  fixed at placement.
- **Never cache an entitlement on a token row.** Entitlements resolve per request
  from the database — a downgrade must bite before a token refreshes, and a
  token lives for months.
- **Never sweep `api_tokens`.** Expiry and revocation resolve on read. An expired
  token is refused, not deleted, because the row is how its owner learns what
  happened. `apiTokens.retention.test.ts` fails if a deletion appears.
- **A confined token must be refused on tripless endpoints.** The wrapper does
  this. An endpoint that reaches a trip from its *body* rather than its path
  declares `trip: { body: (body) => tripId | null }` instead of `trip: "path"`,
  and gets the same two gates and `ctx.trip`; `null` means the request is
  tripless and a confined token is refused. Never gate a body trip by hand in
  the handler — a confined token does not reach it (KI-2026-09-24-a).
  `POST /v1/playbooks` is the worked example.

### Deployment

**`API_TOKEN_PEPPER` must be set wherever the app runs.** Tokens are stored as
`HMAC-SHA256(pepper, secret)`, so a stolen database cannot verify one. Unset,
minting and verifying both throw rather than falling back — an empty pepper
would still produce a stable digest, and tokens would keep working while the
property the key exists for silently did not hold.

Generate with `openssl rand -base64 32`. **It must be at least 32 bytes**; a
shorter one is refused (`ApiTokenPepperTooShortError`), because a short pepper
can be guessed. It is not `AUTH_SECRET`: rotating sessions and rotating API
credentials are different emergencies.

**Rotating it** without logging every integration out: set
`API_TOKEN_PEPPER_PREVIOUS` to the old value and `API_TOKEN_PEPPER` to the new
one. New tokens are minted under the new key, and a token minted under the old
one keeps verifying, because a lookup tries the current key's digest and then the
previous key's. Drop `API_TOKEN_PEPPER_PREVIOUS` once those tokens have been
re-minted or have expired (365 days at most). `api_tokens.key_version` records
which key made each row, so a row whose version differs from a freshly minted
token's is still on the old key. For a **key compromise**, replace the pepper and
leave `API_TOKEN_PEPPER_PREVIOUS` unset: every token dies at once, which is the
right blast radius.
