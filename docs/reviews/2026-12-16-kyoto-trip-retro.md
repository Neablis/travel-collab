# Retro and brainstorm: the Kyoto trip build (2026-12-16)

**What this is:** the retro on `2026-12-14-kyoto-trip-build-review.md` (the evidence, ledger included) with
Mitchell, and the options for the fixes he picked. The decisions are recorded once he makes them. Nothing
here changes code, a model or a production setting.

## What Mitchell said

- **The opening prompt**, from memory: "a kid friendly trip with a day trip or short overnights nearby". The
  plan has one day trip (Nara, day 7) and no overnight.
- **#1 — no duplicate stops**, "with common sense rules here though like hotels, train stations, or
  restaurants".
- **#2, close behind — a trip-wide ask covers the trip**: "if i ask to do something for the whole trip, it
  shouldnt just grab 1 or 2 days and do it there and be done".
- He named no other issue. Meals, early-ending days, the pin and retrieval stay recorded in the review and
  are not picked.

## What the evidence says about the two picks

**#1, repeats.** All seven repeats crossed a turn boundary; none happened inside a turn. A continuation turn
sees the earlier days only through `read_trip`, which gives each day's stop *count*
(`readTrip`, `apps/web/src/server/assistant/tools/read.ts`). Above 20 days it gives an overview with even
less. Nothing on the plan path checks a proposal for a place the trip already has. `planCoverage.ts` checks
missing days and tight transfers only.

**#2, trip-wide asks.** Asked from a day page, the turn's instruction says:

> This question is about DAY 2. Answer about that day. Do not summarise the other days: you may read one if
> the user explicitly asks about it, but an answer that wanders off the day it was asked about is the wrong
> answer.

(`handleAskRequest.ts`, the scope rule.) On top of that, `read_day` and `find_free_time` fall back to the
page's day when no day is named. "Fit some more dinners into the evenings where they are missing" names no
day, so every layer read it as day 2. The model obeyed the rule; the rule is the bug. `find_free_time` already
takes `wholeTrip: true`, and nothing told the model to use it.

## Options

### #1 — no place twice on a trip

What counts as "the same place": the same provider place id when both stops have one (every stop on this trip
did), otherwise the same normalised title. Exempt always: stops tagged `lodging` and stops of kind `transit`
(hotels and stations). Restaurants: see the question at the end.

| | Option | What it buys | What it costs |
|---|---|---|---|
| A | **Show the stops.** `read_trip`'s per-day line carries its stop titles. The overview above 20 days carries a capped "places on this trip" list. | Fixes the blindness itself, on every turn: plan, edit and question. The model avoids a repeat before it makes one, so no step is spent fixing it. | About 10 tokens a stop in every `read_trip` result (about 400 on this trip). Model-dependent: a model can still ignore a list it was shown. |
| B | **Check the plan, and steer.** A `repeatedPlaces(detail, buffer, scope)` beside `tightTransfers` in `planCoverage.ts`. The coverage note says "Already on this trip, so pick something else: Kinkaku-ji (days 3 and 9)." | Works on any model, Sonnet included, because the server finds the repeat, not the model. Same pattern as the tight-transfer check, which already ships. The note sits at the end of the history, so the prompt cache survives it. | Plan turns only: edit turns have no steering loop. Each fix costs a step out of a budget that is already tight (8 steps for 14 days). |
| C | **Guard the card.** The proposal builder flags a repeated stop on the card ("already on day 3") or drops it. | Guarantees the outcome on every turn kind. | Dropping leaves holes in days; flagging hands the decision to the person after the fact. UI work. |

**Recommendation: A and B together.** A prevents most repeats at no step cost. B catches what slips, on any
model. C only if B's eval still shows repeats getting through.

### #2 — a trip-wide ask covers the trip

| | Option | What it buys | What it costs |
|---|---|---|---|
| A | **Reword the day rule.** "The person is looking at day N. If their words cover the trip (every, all, wherever, the evenings that…), work on every day it applies to." | One line. No new moving part. | Model-dependent. The rule exists to stop day questions wandering ("what's first today?"), and a softer rule may bring that back. |
| B | **The classifier decides the reach.** The intent classifier, already called on this turn (Haiku 5.5, "sure"), returns `reach: "day" \| "trip"` beside the class. On `trip` the server runs the turn at trip scope, with "asked from day N's page" as context. The day rule then does not apply, and `read_day` / `find_free_time` stop defaulting to day N. | Decided once, by a model good at short judgments, and then enforced by the server rather than hoped for. Costs a few classifier output tokens. A rule-matched continuation turn, which skips the classifier, keeps its own scope. | A classifier misread narrows or widens wrongly. Bias it to `trip` on plural, every-day wording. A contract change to the classifier's verdict schema. |
| C | **A completion check for trip-wide edits.** Like the plan coverage note, for asks the server can measure ("dinner still missing on days 6–12"), steered. | Catches "did one day and stopped" even when the scope was right. | Only measurable asks (meals, empty evenings), not arbitrary ones. Needs the steering loop on edit turns, which today exists for plan turns only. |

(A regex variant of B, like `requestedDaysOf`, is cheaper but brittle: "the evenings where they are missing"
is the kind of phrasing it would miss.)

**Recommendation: B, with #1's option A helping it see which evenings are empty.** C as a follow-up, limited
to meals, only if the eval shows a trip-scoped edit still stopping after a day or two.

## The eval cases that would prove them

Outcome-graded, so they judge any model, Sonnet included. Each needs Mitchell's go and a dollar cap before it
runs paid.

1. **`w-kyoto-continue` (#1):** a seeded 14-day Kyoto trip, `kyoto-14-started`, with days 1–3 planned on the
   obvious sights (Kinkaku-ji, Fushimi Inari, Kiyomizu-dera, Nishiki Market), a hotel each night and a
   Kyoto Station leg. The prompt is the card's "Continue with days 4–14". Graded on `noRepeatedPlace` (new:
   no place twice across the whole trip after the commands, with the exemptions above) and `timedEveryDay`.
   `noRepeatedPlace` is also added to both Tokyo plan cases, for repeats inside one turn.
2. **`e-dinners-from-day-page` (#2):** the same Kyoto trip, fully planned, with dinner on days 1–2 only. Asked
   at **day 2's scope**: "Can you fit some more dinners into the evenings where they are missing?" Graded on
   `dinnerOnFullDays` (new, or `mealsOnFullDays` taking which meals) over every full day.
3. **`q-first-stop-day-page` (#2's guard):** the same trip at day 2's scope: "what's the first thing I do?"
   Graded on naming day 2's first stop and reading no other day, so the wider reach does not bring back
   wandering.

The runner needs one addition for 2 and 3: a live-set prompt can carry a `scope` (today `live.eval.ts`
always runs at trip scope).

## Questions for Mitchell

1. **Restaurants.** On this trip, 2 of the 7 repeats were food: Gion Duck Noodles (days 1 and 4) and Nishiki
   Market (days 1 and 5). Should a plan turn vary restaurants and count them as repeats, or let them repeat
   freely? Recommended: count them on a plan turn, since the check only steers and blocks nothing. A
   restaurant the person names stays their call.
2. **#1:** A and B, as recommended?
3. **#2:** B, as recommended?
4. **Where it lives:** one plan under `docs/plans/` built after M65, or folded into M68 (the plan loop's
   milestone, part 0 in PR 847)?
