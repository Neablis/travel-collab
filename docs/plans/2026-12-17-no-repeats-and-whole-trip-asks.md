# No place twice, and a trip-wide ask covers the trip — plan

**Where it came from:** the retro on the 2026-12-14 Kyoto build
(`docs/reviews/2026-12-14-kyoto-trip-build-review.md` for the evidence,
`docs/reviews/2026-12-16-kyoto-trip-retro.md` for the options). Mitchell picked these two issues and took
every recommendation ("Take all four", 2026-12-17).

**Where it lives: a standalone plan, built after M65.** It builds on M68's plan-loop code, which is already
on main (`planCoverage.ts`, the coverage note, `planStepBudget`). It does not wait on M68's open part 0
(PR 847), and it changes none of M68's decisions. If M68 is scoped first, its part 0 should list this plan
as already decided.

## Decisions (Mitchell, 2026-12-16 and 2026-12-17)

1. **No place twice on a trip.**
   - A hotel (a stop tagged `lodging`) and a travel leg (kind `transit`) always may repeat. A station
     visited as a sight is not exempt ("Only travel legs", 2026-12-17).
   - **A restaurant counts as a repeat on a plan turn.** The check steers and never blocks, so a restaurant
     the person names themselves stays their call.
2. **#1 takes options A and B.**
   - **A:** `read_trip` shows each day's stop titles.
   - **B:** a server repeat check in the plan turn's coverage note.
   - Option C (flag or drop on the card) waits on the eval.
3. **#2 takes option B.** The intent classifier returns the request's reach (`day` or `trip`), and a `trip`
   turn runs at trip scope.
   - Option C (a completion check for trip-wide edits, meals only) waits on the eval.
4. **No paid eval without Mitchell's go, in his words, with a dollar cap.**

## What "the same place" means

Two stops are one place when both have a place and their place names (`location.name`) match, or when
either has no place and their titles match. Two lunches titled "Lunch" at two different places are two
places. The match ignores case, accents and punctuation: "Tenryū-ji" and "tenryu ji" are one.
- **No coordinate rule.** A lunch spot next to a temple is a different place 30 m away, and `Location` holds
  no provider place id to compare instead.
- **The known gap:** "Kinkaku-ji" and "Kinkakuji Temple" do not match. Every stop on the Kyoto trip came
  from `search_places`, which names a place the same way each time, so the gap did not bite there.

The eval (`repeatedPlaces` in `apps/web/src/server/ai/eval/grade.ts`) and the server check share this
definition but not the code, so the eval never grades the code it tests (`cases.ts`' rule).

## Parts

Each part is one PR, built by the `build-a-part` recipe (red-first, the scoped check, a `part-reviewer`
after each push).

### Part 0 — the eval cases (this PR, stacked on PR 881)

The cases are below, under *How it is proven*. Part 0 also adds:
- the two grader checks, `noRepeatedPlace` and `dinnerOnFullDays`
- the two trips, `kyoto-14-started` and `kyoto-14-planned`
- a live-set prompt's `scope` (`{"kind": "day", "day": N}`, 1-based), which the runner sends as that
  day's scope
- `noRepeatedPlace` added to both Tokyo plan cases

Not run paid.

### Part 1 — `read_trip` names each day's stops (#1 A)

- **Scope:** `readTrip` / `TripReadout` in `apps/web/src/server/assistant/tools/read.ts`, `read_trip`'s
  description, and its tests.
- **Per day:** add `stops`, the titles of the day's timed and untimed stops in order, beside `stopCount`.
  Transit legs and lodging are left out, like the repeat rule; a day's own city already says where it is.
- **The overview above 20 days:** add `placesOnTrip`, each place once with the days it is on, capped.
  Over the cap, a count and the instruction to `find_days` by name.
- **Cost:** about 10 tokens a stop in each `read_trip` result, about 400 on the Kyoto trip. The description
  changes, so `contextBudget.baseline.json` moves and is re-measured in this part, on purpose.
- **Proven by:** `w-kyoto-continue` (the continuation can now see days 1 to 3), and a unit test that the
  readout carries each day's titles.

### Part 2 — the repeat check in the coverage note (#1 B)

- **Scope:** `apps/web/src/server/ai/planCoverage.ts` (`repeatedPlaces(detail, buffer, scope)` beside
  `tightTransfers`), the note's wording in `handleAskRequest.ts`, and their tests.
- **What the note adds:** "Already on this trip, so pick something else: Kinkaku-ji (days 3 and 9)". It
  lists only repeats that touch a day in scope and are not lodging or transit, capped like the tight list.
- **Plan turns only;** an edit turn has no steering loop. The note sits at the end of the history, so the
  prompt cache survives it.
- **Proven by:** `w-kyoto-continue` and both Tokyo cases (`noRepeatedPlace`), and a unit test of
  `repeatedPlaces` against a draft whose buffer repeats a seeded place.
- **Carried from the review of part 1 (PR 884):**
  - **Match like the eval, not like part 1's overview** (Mitchell accepted, 2026-12-17). The overview groups
    by title in any case, so "Kinkaku-ji" and "Kinkaku-ji Temple" stay two entries. That is fine for a list
    the model reads. The check that steers must use the eval's rule: place names when both stops have one,
    titles otherwise, ignoring case, accents and punctuation. There is no provider place id to match on, and
    coordinates are ruled out (*What "the same place" means*).
  - **A station visited as a sight is a place like any other.** Mitchell, 2026-12-17: "Only travel legs".
    The exemption is a `transit` leg and a `lodging` stop. "Kyoto Station Building" planned as a sight is
    a repeat the second time, which is what part 1 and the eval already do.
  - **Places past the overview's cap.** Past 60 places the overview counts the rest, and `find_days` cannot
    look one up by name. It is rare (over 20 days and over 60 places), and this part's server check sees the
    whole trip regardless.

### Part 3 — the classifier decides a request's reach (#2 B)

- **Scope:** `apps/web/src/server/ai/askIntent.ts` (the verdict schema and its prompt), how
  `handleAskRequest.ts` builds the turn's scope from it, the scope rule's wording, and the
  `classification` record (`askAnalytics.ts`), which gains `reach`.
- **The verdict** gains `reach: "day" | "trip"`, asked only on a day-scoped turn. On any uncertainty it is
  biased to `trip` for plural or every-day wording ("the evenings", "every day", "wherever").
- **On `trip`:**
  - The turn's scope becomes the trip, and the day rule becomes "Asked from day N's page; the request
    covers the whole trip."
  - `read_day` and `find_free_time` stop defaulting to day N.
- **On `day`:** nothing changes. A rule-matched turn (continuation, affirmation) skips the classifier and
  keeps its scope.
- **Risk:** a misread widens a day question. `q-first-stop-day-page` guards it, and the existing day-scope
  tests must stay green.
- **Proven by:** `e-dinners-from-day-page` (dinner on every full day) and `q-first-stop-day-page` (still
  day 2), plus classifier unit tests for both wordings.

### Part 4 — the paid run (Mitchell's go and cap)

Run the three Kyoto cases and the two Tokyo cases, on the production models and on Sonnet 5.5 as the
strong-tier comparison. The cost is about $0.03 a mid-tier turn and several times that on Sonnet. Record
the run under `docs/evals/`.

- **Each case must fail on main and pass with parts 1 to 3.** "Fail on main" can be read from a run before
  part 1 merges.
- If `e-dinners-from-day-page` still stops after a day or two at trip scope, that is decision 3's
  follow-up, the meals-only completion check.

## How it is proven

| Case | Trip | Asked | Graded on | Fails today because |
|---|---|---|---|---|
| `w-kyoto-continue` | `kyoto-14-started`: days 1–3 hold Fushimi Inari, Kiyomizu-dera, Kinkaku-ji, Arashiyama, Nishiki Market, one hotel each night; days 4–14 empty | "Continue with days 4–14" (the card's words, routed as a continuation) | `noRepeatedPlace`, `timedEveryDay`, `noTightTransfer`, the plan budget | `read_trip` hides days 1–3's stops, so the obvious sights come back |
| `e-dinners-from-day-page` | `kyoto-14-planned`: 14 days, a sight and a lunch each, dinner on days 1–2 only | From day 2's page: "Can you fit some more dinners into the evenings where they are missing?" | `dinnerOnFullDays` (days 2–13), `noRepeatedPlace` | the day rule and the tools' defaults narrow it to day 2 |
| `q-first-stop-day-page` | the same | From day 2's page: "what's the first thing I do?" | names Arashiyama Bamboo Grove, never Fushimi Inari | passes today; it is the guard part 3 must keep green |

The grader's new checks and the fixtures were each seen red before green (PR body). Which models fail which
case is unknown until part 4 runs. The cases are outcome-graded, so they judge Sonnet the same as gemini.

## Not in this plan

- Meals on a plan turn, days that end early, the misplaced pin, and the plan-loop shape (hypothesis 6 in
  the review: the budget and the coverage note reward covering days over filling them). These are
  recorded in the review and were not picked. Hypothesis 6 is probably the bigger lever for meals and
  short days.
- The opening prompt's "short overnights nearby", which the plan never honoured.
