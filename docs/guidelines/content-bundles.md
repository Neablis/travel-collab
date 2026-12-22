# Content bundles — authoring and importing content as JSON

> You have a trip itinerary, a set of good days, or a notebook layout, and you
> want it in the product without writing TypeScript.

`travel-collab/content-bundle/v1` is one JSON file that can carry **trips**,
**playbook days**, **notebook templates** and **loose activities**. `pnpm --filter web content:import`
reads a directory of them and writes them through the real command API and the
real CRUD paths — never a direct projection write.

- **Schema:** `packages/fixtures/src/bundle/schema.ts` (`parseBundle`)
- **Converters:** `toCommands.ts`, `toPlaybooks.ts`, `toNotebooks.ts` — pure
- **Importer:** `apps/web/scripts/import-content.ts`
- **Content:** `content/trips/`, `content/playbooks/`, `content/notebooks/`
- **Content rules:** `packages/fixtures/src/bundle/lint.ts`, enforced in CI by
  `content.test.ts` and printed by `pnpm content:verify`
- **Decision record:** ADR-041

**Since M25 the format also has a WRITER, and a second door.** `tripToBundle`
(`packages/fixtures/src/bundle/fromTrip.ts`) turns a `TripDetail` back into a
bundle, and `GET /api/v1/trips/{tripId}/export` / `POST /api/v1/trips/import`
let a person take a trip out of the product and put one back. Three things about
that door matter to anybody authoring content here:

- **It is a different door from this one and stays different.** The user upload
  **mints** ids, where `content:import` **derives** them from keys so a re-import
  updates the rows it wrote before. Authored library content wants the second;
  an upload must have the first, or one person's file could land on top of
  another person's trip.
- **The content rules do not run on an upload.** `lint.ts` states rules for
  library content headed for Discover, and three of them are errors an ordinary
  trip trips by ordinary use. Running them on uploads would reject real trips on
  day one (M25, question 3). They still run here, on everything in `content/`.
- **A bundle trip may now give NEITHER date anchor**, which means it is dateless
  and its days are addressed by position. The refine relaxed from *exactly one*
  to *at most one*; every bundle under `content/` gives `startsInDays` and is
  unaffected. See *A trip* below.

## Why a format at all

Three surfaces already seed content and each did it differently: `db-seed.ts`
wrote trips as TypeScript literals, `@tc/fixtures` holds the Japan trip as typed
rows, and the starter library is a third file with a fourth shape. Adding a
Thailand beach day meant writing code, which means a reviewer reads a diff of
object literals to decide whether a day is any good. A bundle is content in a
form a person can read and a schema can refuse.

It also has to scale past what a hand-written file can carry. `starterDays.ts`'
own header records the ceiling it hit: six days cannot fill Discover's four
season buckets **and** its four budget bands, so three of the four bands had no
occupant anywhere in the seed — *"a control over data that does not exist is a
control that does nothing"*, on a shipped filter. Eighty-eight days can, and
`content.test.ts` asserts they still do.

## The envelope

```json
{
  "$schema": "travel-collab/content-bundle/v1",
  "bundle": {
    "id": "thailand-beaches",
    "name": "Thailand: island and beach days",
    "description": "Day-shaped playbooks from the Andaman and Gulf coasts.",
    "origin": "ai",
    "sources": ["https://…", "https://…"],
    "generatedAt": "2026-09-06"
  },
  "trips": [],
  "playbooks": [],
  "notebooks": [],
  "activities": []
}
```

`bundle.id` namespaces every id derived from the file, so two bundles can use
the same `key` without colliding. `bundle.origin` is `"human"` or `"ai"` and is
inherited by every playbook that does not override it — it becomes
`saved_days.author_kind`, which is how the database says whether a day was kept
by a person or generated. Nothing in the UI shows it (ADR-041 decision 5,
amended 2026-10-03).

**Ids are derived from keys, never authored.** `bundleId(namespace, key)` hashes
the slug to a uuid, so re-importing the same file updates the same rows instead
of creating a second library. A content author writes `"key":
"krabi-railay-sunset"` and never sees a uuid.

## A stop

The one shape shared by trips and playbooks. It is `AddActivity` minus the ids
the importer mints, using the contract's own schemas — so a bundle cannot
describe a stop the command API would refuse.

```json
{
  "title": "Longtail to Railay from Ao Nang",
  "timeWindow": { "start": "08:30", "end": "09:05" },
  "location": { "name": "Ao Nang Beach pier", "city": "Krabi", "area": "Ao Nang" },
  "kind": "transit",
  "tags": [],
  "notes": "Boats leave when eight people show up, not on a timetable.",
  "cost": { "amountMinor": 350, "currency": "USD" }
}
```

| Field | Rules |
|---|---|
| `title` | required, ≤ 200 chars |
| `timeWindow` | `HH:MM` 24h, `end` strictly after `start`. Omit for a backlog item or an untimed stop |
| `location` | `name` required; `city` is what Discover matches on, so **give every stop a city**. `area` is the neighbourhood. `lat`/`lng` come as a pair or not at all — and if you are not certain of a coordinate, omit it: a wrong pin is worse than no pin, and the checked-in bundles carry none for exactly that reason |
| `kind` | `planned` (default), `pending`, `transit` — a file written before M28 may still say `booked`, `hold` or `idea`, which import as `planned`, `pending` and `pending` (ADR-054) |
| `tags` | any of the keys of `ActivityTag` (`packages/contracts/src/activity.ts`, ADR-070): `meal`, `lodging`, `ticketed`, `outdoors`, `drinks`, `nightlife`, `museum`, `sight`, `beach`, `shopping`, `show`, `tour`, `wellness`. `ticketed` is a modifier that goes beside a category, not instead of one |
| `notes` | ≤ 2000 chars |
| `cost` | `{ "amountMinor": 1250, "currency": "USD" }` — **minor units, integer** (ADR-008). $12.50 is `1250` |

## A trip

```json
{
  "key": "thailand-andaman",
  "name": "Thailand: Bangkok → Krabi → Koh Lanta",
  "summary": "Ten days, two coasts, one long boat.",
  "currency": "USD",
  "budget": { "amountMinor": 420000, "currency": "USD" },
  "startsInDays": 24,
  "days": [{ "label": "Arrival and Ari at night", "stops": [] }],
  "backlog": []
}
```

`startsInDays` is days from *today*, and it is the form to use for anything you
author here: a demo trip with a fixed start date is an expired trip three months
later and the homepage hero has nothing upcoming to show. `startDate` exists for
content genuinely about a fixed date.

**Give at most one of the two, and giving NEITHER is legal** — it means the trip
is **dateless** and its days are addressed by position, day 1 and day 2, rather
than by calendar date. `days[]` carries no date field of any kind, so dropping
the anchor leaves a structure that is already complete; it is what a playbook has
been since ADR-041. *(This relaxed from "exactly one" in M25: a trip with no
dates set is an ordinary shipped state, and a format that could not express one
could not export one. All four bundles under `content/` give `startsInDays` and
were unaffected.)*

`days[].label` is for the human reading the file — Trip Planning has no day
title, so nothing stores it. It is still required in practice: a 14-day
itinerary written as an unlabelled array of arrays cannot be reviewed.

## A playbook day

A playbook is a **saved day**: a reusable fragment with no dates, which somebody
can take into their own trip.

```json
{
  "key": "railay-limestone-and-sunset",
  "name": "Railay: limestone, lagoon, and the sunset boat back",
  "ownerId": "dev-carlos",
  "visibility": "public",
  "origin": "ai",
  "keptOn": "2026-02-14T09:00:00.000Z",
  "sourceTrip": { "name": "Thailand, the long way round" },
  "addedBy": [{ "addedBy": "dev-priya" }],
  "stops": []
}
```

- **`ownerId`** is a `users.id`. Dev-login mints `dev-<username>`, so the seeded
  library's owners are `dev-alice`, `dev-carlos`, `dev-priya`, `dev-maeve`, …
  Do not make one person the author of everything: "Everyone" being a superset
  of "Yours" only means something when the two differ.
- **`visibility`** defaults to `private`, as it does everywhere else. A day only
  reaches Discover when it is `public`.
- **`keptOn`** becomes `created_at` / `published_at`. Discover's season filter
  buckets from exactly this timestamp, so **spread a set across all four
  seasons** or three quarters of that control returns nothing. It must be in the
  **past** — a future timestamp sorts a seeded day above every real one.
- **`sourceTrip`** is a snapshot of a name, never a row (ADR-028). The trip it
  names is deliberately not in the database.
- **`addedBy`** is the adds ledger. `adds` is this list's length and is never a
  separate number. A day's own owner must not appear here — copying your own day
  into your own trip does not count.
- **`cities` is derived, never authored.** `citiesOfStops` reads
  `stops[].location.city`, which is the reason every stop needs one.
- **`version`** (optional) is what `GET /v1/playbooks/{id}/export` writes: the
  Playbook's content revision when the file was made. Nothing reads it on the
  way in — the content importer ignores it, and `POST /v1/playbooks/import`
  starts a new Playbook at version 1 and echoes the file's back as
  `sourceVersion` (ADR-050, Pass C).

**A Playbook export is one of these, alone in a bundle** (`PlaybookExportBundle`
in `fromPlaybook.ts`): always the `days` form with rest days as
`{ "stops": [] }`, no `addedBy`, no `keptOn`, and `sourceTrip` by name only.
`POST /v1/playbooks/import` takes that file, or any bundle with exactly one
playbook and no trips, and makes a new private Playbook owned by the caller —
fresh ids, not the derived ids the content importer uses. It is the user door;
this guide's importer stays the authoring one.

### What makes a day worth cloning

The bar the starter library set, and the one to hold to:

- **Priced honestly.** `savedDayFacts` totals the priced stops and Discover
  filters on it: a day with nothing priced shows "—" and is invisible to that
  control. Bands are `<$200`, `$200–500`, `$500–1000`, `>$1000` — and a library
  where every day lands in the bottom band leaves three quarters of that filter
  with nothing to show, which is the same "a control over data that does not
  exist" problem. **So a set needs some genuinely expensive days**, priced at
  what they honestly cost, not padded to fill a band.
- **Placed.** Every stop carries a city.
- **Timed, and in order.** Chronological, with honest gaps.
- **Advice, not a list of names.** The Sintra day in the starter library is the
  most-added one because it says *"the 07:41 is the whole trick"*. A day that is
  five venue names in time order is a search result, not a playbook.
- **Mixed kinds.** Real days have a `transit` hop and a `pending` table
  somebody has not booked yet, among the `planned` stops.

## Loose activities

The smallest thing a bundle carries: stops belonging to no day and no playbook —
a wishlist.

```json
"activities": [
  { "title": "Asador Etxebarri in Axpe", "kind": "pending",
    "location": { "name": "Asador Etxebarri", "city": "Axpe", "area": "Atxondo" },
    "notes": "Books out months ahead. Worth planning a day around, not fitting in." }
]
```

A section of its own rather than "a playbook with one stop", because a playbook
is a **day** — with an order and a shape somebody chose — and calling a list of
unrelated ideas one would be lying about what it is. They land in a trip's
backlog, where an idea with no slot yet already lives, so they need `--trip`
before the importer writes them.

## A notebook template

```json
{
  "key": "dinner-tracker",
  "title": "Dinner tracker",
  "description": "Every meal on the trip, what it cost, and what still needs booking.",
  "seedIntoNewTrips": false,
  "content": { "v": 1, "type": "doc", "content": [] }
}
```

`content` is a `PageDoc` — the same AST the editor's write path enforces
(ADR-038). A widget is a `macro` node:

```json
{ "type": "macro", "attrs": { "name": "stop.rows", "params": { "tag": "meal" } } }
```

The twelve primitives and what they take are in
`packages/pages/src/registry.ts`; the named combinations people browse are
`presets.ts`. **An absent filter means "every one", not "unset"** — a
`day.detail` with no `day` shows every day, which is what makes a template
trip-agnostic.

`seedIntoNewTrips: true` plants it in every new trip. Default `false` puts it in
"Start from a template" only; a library that seeds itself into every trip stops
being a library at about four entries.

**A seeded template carries no widgets, and `templates.test.ts` enforces it in
both directions.** The rule: *a template planted before there is a plan prompts
writing; a template you choose once you have one builds itself.* A brand-new
trip has no dates, no cities and no stops, so a widget-bearing seeded page opens
as a column of grey "no dates set" chips — and those two pages are also the
blank sheet the rest of the product reaches for. Put the widgets in a gallery
template instead; "A day in detail" and "Full trip breakdown" are the two that
exist.

## Importing

```
pnpm --filter web dev                                  # in one terminal
pnpm --filter web content:import                       # in another — imports content/
pnpm content:verify                                    # parse + lint + report, no server
pnpm --filter web content:import -- --dir content/playbooks
pnpm --filter web content:import -- --trip <uuid>      # also create the notebooks in that trip
```

`pnpm --filter web db:reseed` runs `db:reset`, `db:seed` and `content:import` in
that order, which is the whole seeded database from nothing.

**Re-importing replaces; renaming leaves a stray.** A playbook's row id is
derived from its key, so changing a *key* orphans the old row and changing
anything else updates in place. A trip's id is minted by the server, so the
importer clears trips by the exact names it is about to create — rename a trip
in a bundle and the previously-imported one stays until the next `db:reset`.

The importer signs in through dev-login exactly as `db:seed` does, then:

- **trips** go through `POST /api/trips` and the batch command endpoint, one
  batch per day, so History reads a day at a time;
- **playbooks** go through `POST /api/dev/content/playbooks`, which validates the
  bundle **server-side** and writes through `newSavedDayRow` and `recordAdd` —
  the same derivation and the same ledger-plus-counter pair a real save and a
  real add use, so nothing in a file can set `cities` or `adds`;
- **notebooks** are validated always, and created as pages only when `--trip`
  names one. A template is trip-agnostic, and writing every template into every
  trip is the thing `seedIntoNewTrips` exists to avoid;
- **activities** land in `--trip`'s backlog, in one batch so a wishlist reads as
  one History entry.

`pnpm content:verify` is `import-content.ts --dry-run`: it parses, lints and
prints the summary without writing anything and without needing a server. It is
the same code path as the import with the writes switched off — deliberately,
because a separate verifier would be a second reader of the same files, free to
disagree with the importer about what it accepts.

**Everything under `content/` is imported.** There is no manifest to add a file
to; a bundle you do not want in a seeded database is a bundle that does not live
there. `--dir` narrows a run, and resolves against your current directory first
and the repo root second — so the paths above work whether you type them from
the repo root or from `apps/web`.

## Adding a bundle to the repo

1. Write the JSON under `content/playbooks/` (or `trips/`).
2. `pnpm content:verify` — schema, and the content rules a schema cannot state
   (a future `keptOn`, an owner in their own adds ledger, a day with no city).
3. `pnpm --filter web db:reseed` and look at it in Discover.

`pnpm --filter @tc/fixtures test` runs the same lint in CI
(`src/bundle/content.test.ts`), so a bundle added in a later PR is checked
whether or not anybody remembers step 2. That test also asserts the whole set
still fills every season and every budget band Discover filters on, and that no
two derived ids collide.

## Coordinates

Nothing above asks for `lat`/`lng`, and a bundle without them is complete and
importable. A stop with no coordinate is a real product state — the Map lens
says "N stops have no place yet" — and it is a much better one than a pin in the
wrong country, which is what KI-39 cost the Japan seed.

So coordinates arrive afterwards, from `scripts/geocode-content.py`, and the
script's job is to NARROW what a person has to look at rather than replace them.

```
python3 scripts/geocode-content.py --status                 # what is queued; no network
python3 scripts/geocode-content.py --sample 40              # measure the hit rate first
python3 scripts/geocode-content.py                          # the run; Ctrl-C is safe
python3 scripts/geocode-content.py --review                 # READ THIS
python3 scripts/geocode-content.py --apply
pnpm content:verify
```

Reads `LOCATIONIQ_API_KEY` from `apps/web/.env.local`; `--provider nominatim`
ignores any key and uses OpenStreetMap's own service, which is slower (~1.1s per
request) but has **no daily cap**. That distinction decides which to use: when
the constraint is rate, LocationIQ; when it is a spent daily quota, Nominatim.

It commits after every request, so Ctrl-C, a closed laptop or a dead battery
costs at most one lookup and a re-run resumes exactly where it stopped.

**The review is not optional.** Three tiers of answer come back and they are not
equally good:

| precision | query | written by `--apply` |
| --- | --- | --- |
| `venue` | `name, city` | yes |
| `area` | `area, city` | yes — but it only means "something in the right city" |
| `city` | the city centre | **no**, unless `--include-city-level` |

City pins are withheld because putting every stop of a day on one point draws a
map that says something false about the day.

**2026-09-12 — the runtime no longer withholds them, and this table's three words
are now a stored field.** `Location.precision` (`packages/contracts`) carries
exactly `venue`/`area`/`city`, and `enrichCommandLocations` writes a city-level
coordinate when no vendor can corroborate a venue — which KI-2026-08-30-f says is
the common case for any trip not built from landmarks. Two things make that safe,
and both are what this paragraph's objection was actually about:

* the Map lens draws a city-level stop as a **disc, not a teardrop**, so the pin
  makes an area claim rather than a point claim; and
* coincident city-level stops in one day **collapse into a single pin carrying a
  count**, so five stops sharing one coordinate are drawn as five stops sharing
  one coordinate rather than as five places.

**This script is unchanged: `--apply` still withholds `city` without
`--include-city-level`.** A checked-in bundle is authored content that a human
reviews once and thousands of trips inherit, so "a wrong pin is worse than no
pin" still binds harder here than it does on one user's own trip. Revisiting that
is a separate decision; what has changed is that the product can now express the
difference, so the option is open where before it was not.

`--review` writes `content/.geocode-review.json` with what to actually look at:

* **`cityDisagreements`** — cities where the anchor and the pins disagree, with
  a verdict saying WHICH half is wrong. `bad-pins` (the anchor is corroborated,
  the listed pins are wrong), `bad-anchor` (the pins agree with each other and
  beat one lookup), `split` (no agreement — everything withheld). Each pin
  carries what was matched and a map link.
* **`farFromCityCentre`** — pins far from their own city, with the match. A
  remote trailhead and a same-named town in the next country produce the same
  number, and only the match tells them apart.
* **`unresolved`** — no result. Often correct: an activity is not a place, and
  "Return crossing to Port Douglas" was never going to geocode.

**A coordinate already in the file always wins.** `--apply` skips any stop that
has a `lat`, so anything authored by hand is permanent and survives every future
run — the Japan pattern, where the geocoder is a proposal and the hand-authored
value is the reference. The cost is that a coordinate written before a defect
was found is equally permanent, which is what `--retract` is for: it removes
coordinates the audit now condemns, and only ones that still match the cache, so
it can never delete somebody's correction.

**`--apply` also writes `countryCode`** (2026-09-23, M12 link 7), because
Discover's country filter reads `saved_days.countries`, which is derived from it
and nothing else. A city's code is written onto every stop in that city, but
only when every accepted pin in the city agrees on it, with the pins the audit
withholds left out of the vote; a city whose pins disagree gets no code and is
listed. A code already in the file wins here too: one that differs from the
geocoder's is reported with both values, never overwritten, and that stop's
coordinate is withheld with it. Unlike coordinates, a code is written onto stops
that already have a `lat`, so re-running `--apply` over an already-geocoded
library is how the codes get there. After it: `pnpm content:verify`, re-import,
then `pnpm --filter web db:backfill-countries` for rows imported before, which
prints its coverage.

Changing how a result is JUDGED invalidates the answers already recorded, so
`STRATEGY` in the script is bumped whenever the query or the verdict changes and
stale rows are re-queued automatically.

`scripts/geocode-test/replay.py` runs the script against a fake provider across
every way a real one misbehaves, plus every command that reads the cache. No
network, no quota, about a minute. **Run it after any change to the geocoder** —
the alternative was measured at twenty minutes and several hundred API calls per
attempt, three times over.

## The landing's live days, refreshed weekly

The landing draws a committed snapshot (`landingSea.generated.json`), so a
Playbook published on the site is not on it by itself. Every Monday
`landing-refresh.yml` reads production's public library, picks up to 60 days
(`scripts/lib/landing-live.ts`: the newest day of up to 45 countries the landing
has none from, then the newest of the rest, three a country at most), and opens a **draft** pull request.
Look through it and mark it ready, which starts CI. Dispatch the workflow to
refresh sooner, or by hand:

```sh
SITE_URL=https://caesura.today pnpm --filter web landing:live
pnpm --filter web landing:generate
```

- **The hero panels' cards never move.** They are days of `content/`, found by
  bundle; a live day's group is `live-<country>`, which no panel looks in.
- **The e2e build leaves the live days out** (`NEXT_PUBLIC_LANDING_LIVE=off`), so
  a refresh does not move the landing's screenshots. Unit tests draw them.
- **A preview has no live day**, so those tiles open a 404 there. Production's are
  opened daily by `landing-sea-links-production.yml`; if one is unpublished
  mid-week, dispatch the refresh.

## Publishing to production

`pnpm content:import` talks to a dev server through the dev-login route, which
fails closed to a 404 in production. Production goes through a dispatched
workflow instead, in up to three steps from `main`. Previews import
automatically on every build (without `--prune`; see
`environments-and-deploys.md`); production never does:

1. **Migrations apply themselves**: `deploy-production` runs them on every push
   to `main`, before it deploys (ADR-091). `migrate-production` (`confirm: migrate`)
   is the break-glass if that run is red.
2. **`import-content-production`** — `confirm: import`, `dry_run` **on** first.
   Re-dispatch with it off once the plan looks right.
3. **`backfill-countries-production`** — `confirm: backfill`. Only after a
   change to `countryCode`s. The import already derives `countries` for the
   playbook days it rewrites; this fills the rows it does not (days people
   saved) and prints the coverage numbers M12's gate asks for.

**Plan retrieval sees an imported playbook only once it is embedded** (ADR-075).
The import queues every playbook day it writes, unchanged ones included, and the
daily 04:00 UTC sweep drains 50 rows a run, oldest first. A full library
(~240 days) therefore takes about five sweeps, and a new playbook waits behind
the re-queued ones. Unchanged days cost no provider call, so to make new content
retrievable the same day, drain by hand until the summary's `pending` is 0:
`curl -H "Authorization: Bearer $CRON_SECRET" https://<prod>/api/cron/embed-days`.

Needs one secret: `PRODUCTION_DATABASE_URL`, which the migration workflow
already uses.

`CONTENT_OWNER_ID` is optional. A trip has an owner, and left unset the demo
trips belong to a service account the importer creates — **"Travel Collab AI"**
(`service-ai-library`). That account **cannot be signed in as**: a user id is
minted from the OAuth provider's subject (PR #150) and no provider will return
that string, so the row is addressable by the importer and reachable by nobody
*as a signed-in user*. Its content is nevertheless public in one place: the
RAG plan-retrieval privacy filter (`retrieval.ts`, `PUBLIC_LIBRARY_OWNER_ID`)
treats everything owned by this account as visible to every reader, including
logged-out (Mitchell's decision 2026-10-16: "anything owned by that id is owned
by everyone").
It carries no email, because there is no inbox behind it. Set the secret only to
hand the trips to a real account instead.

The alternative — a person's own account — puts four demo trips in their real
trip list for good, removable only one `DeleteTrip` at a time, and shows a human
name on the member list of trips nobody planned by hand.

Only the trips and their notebooks have an owner in this sense. The 148 playbook
days take theirs from the bundle file (`ownerId` on each day) and never consult
this variable at all.

**It is safe to re-run**, because every id derives from the file:

* playbook days are deleted and rewritten by derived id, so an edited day
  updates in place and a person's saved days are never touched;
* trips are **create-if-absent** — a trip is an event stream and re-creating one
  would discard real history. The one exception is **stop locations**: for a
  trip that already exists, each stop's `location` is compared with its
  activity's, and any that differ get an `UpdateActivity` through the command
  pipeline — new events on the existing trip, so a corrected coordinate ships
  on an ordinary run and shows up in the trip's History (KI-2026-09-23-e). A
  stop is paired with its activity by title within its own day (or the
  backlog), because activity ids are minted at import and the file carries
  none; a stop that pairs with nothing — renamed, added, removed — is listed
  in the run output and left alone. `--dry-run` prints each move, old → new,
  without writing. **Every other change to a trip** — titles, notes, times,
  costs, stops added or removed — still does not reach an imported trip; to
  publish that, change the trip's `key`;
* `prune` removes rows a bundle no longer declares, which plain re-import cannot
  see. It only considers rows whose `source_bundle` is set, so a day somebody
  saved is not reachable by it. Off by default: deleting library content should
  be asked for.

A run that dies between `CreateTrip` and the content after it leaves a trip with
no days. That is not silent and not permanent — the next run resumes it rather
than skipping it, and says so.
