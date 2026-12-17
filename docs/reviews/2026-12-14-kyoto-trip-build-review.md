# Review: how the assistant built "Slow Family Kyoto Discovery" (2026-12-14)

**What this is:** the evidence for a retro of one real trip build, the first after cheap moved to
deepseek-v4-flash-0731 and mid to gemini-3.7-flash (PR 877; Coolify switched 2026-12-14 at 04:25 UTC).
It records what happened, with the source of each fact. It lists hypotheses, not decisions: solutions
are for the brainstorm session.

**Sources:**
- the trip as stored (`get_trip` through the Caesura connector, read 2026-12-14 about 09:30 UTC)
- the `ai.ask`, `ai.grant`, `ai.ask.outcome` and `ai.proposal.apply` log lines in `caesura-web`'s container
  logs (Coolify API, the 412 lines held since the 04:25 restart)

- the production ledger (`ai_usage`, `ai_usage_steps`, `ai_usage_tool_calls`) and the trip's event stream,
  read 2026-12-16 by Mitchell in Coolify's Postgres terminal with the read-only queries in
  `2026-12-14-kyoto-trip-ledger.sql` (see *The ledger* below)

Model names are `<REDACTED>` in those logs. **The ledger settles it: all four turns, all 27 steps, ran on
gemini-3.7-flash (tier mid, provider Google), with no fallback and no escalation.**

## The trip

- Trip `fa9d9324-7868-4271-9320-a8d27ff58bf0`, owner Mitchell, created 2026-12-14 04:41:56 UTC.
- Description "Foodie", pace `slow`, name says "Family". It has 14 days with no dates.
- **37 stops, but only 30 different places** (7 repeats). Every stop has a venue-level pin and a time window.

| Day | Stops (time) | Meals | Last stop ends |
|---|---|---|---|
| 1 | Kyoto Gyoen National Garden Information 10:00, Nishiki Market 12:00 (meal), Gion Duck Noodles 18:30 (meal) | lunch + dinner | 19:30 |
| 2 | Arashiyama Bamboo Grove 10:00, Tenryū Temple 11:30, STEAK OTSUKA 13:00 (meal), Monkey Park Iwatayama 14:30, Dinner at Yoshimura 18:00 (meal) | lunch + dinner | 19:30 |
| 3 | Kinkaku-ji 10:00, Umekōji Park 11:45, Kyoto Railway Museum 13:15, Honke Daiichiasahi 18:30 (meal) | dinner | 19:30 |
| 4 | Kiyomizu-dera 10:00, Gion Duck Noodles 12:05 (meal), Gion Corner 13:35 | lunch | 14:35 |
| 5 | Fushimi Inari-taisha 10:00, Nishiki Market 12:15 (meal) | lunch | 13:30 |
| 6 | Nijō Castle 10:00, Kyoto International Manga Museum 12:00 | none | 13:30 |
| 7 | Nara Park 10:00, Todai-ji Temple 12:00 | none | 13:30 |
| 8 | Kyoto Botanical Garden 10:00, Kamo River 12:15 | none | 13:30 |
| 9 | Kinkaku-ji 10:00, TOEI Kyoto Studio Park 11:45 | none | 13:45 |
| 10 | Ginkaku-ji temple 10:00, Nanzen-ji 11:45 | none | 13:00 |
| 11 | Kyoto Aquarium 10:00, Umekōji Park 12:00 | none | 13:15 |
| 12 | Heian Shrine 10:00, Maruyama Park 11:45 | none | 13:00 |
| 13 | Kyoto Botanical Garden 10:00, Kyoto International Manga Museum 12:00, Gion Tanto 14:00 (meal) | lunch at 14:00 | 15:15 |
| 14 | Kinkaku-ji 10:00, Kyoto Tower 11:45, Kyoto Station Building 13:15 | none | 14:30 |

## What worked

- **Family fit.** It picked well for children: the Railway Museum, the Aquarium, Monkey Park Iwatayama,
  TOEI Studio Park, the Manga Museum and the deer at Nara Park.
- **Some days are well built:**
  - Day 2 is one coherent Arashiyama day: grove, Tenryū-ji, lunch, monkey park, then dinner nearby.
  - Day 7 is a sensible Nara day trip.
  - Day 10 (Ginkaku-ji to Nanzen-ji, the Philosopher's Path) and day 12 (Heian Shrine to Maruyama Park)
    pair neighbours.
- **Slow pace honoured:** 2 to 3 stops on most days.
- **Every stop is real and placed.** Each has a venue pin from `search_places`, and nothing was invented
  without a place.
- **The turns were fast, cheap and error-free.** Both visible turns completed (`outcome: completed`,
  `finishReason: stop`), with no dropped calls and no failed tool calls. They took 25 s and 21 s, and the
  proposals applied cleanly (`ai.proposal.apply` applied in 27 ms).
- **The days 13–14 continuation was routed by rule** (`classification.source: continuation`), so no
  classifier call was paid for.

## What did not work

1. **Places repeat across days.**
   - Kinkaku-ji is on days 3, 9 and 14.
   - The Botanical Garden (8, 13), the Manga Museum (6, 13), Umekōji Park (3, 11), Nishiki Market (1, 5) and
     Gion Duck Noodles (1, 4) each appear twice.

   The days 13–14 turn called `read_trip` and `read_day {"days": [13, 14]}`, then searched and scheduled
   Kinkaku-ji again. `read_trip` returns each day's city and stop *count*, not its stops
   (`apps/web/src/server/assistant/tools/read.ts`, `readTripTool`). So nothing that turn read could show it
   the place was already on days 3 and 9.
2. **Meals are thin for a "Foodie" trip.**
   - Only days 1 and 2 have lunch and dinner. Day 3 has dinner only.
   - Days 6 to 12 and day 14 (8 days) have no meal at all.
   - Day 13's only meal is at 14:00.

   The days 13–14 turn searched "Honke Owariya Main Branch" (a noodle restaurant) and then did not schedule
   it. M68's bake-off case `w-tokyo-four-days` checks "lunch and dinner on every full day", and **every
   model failed it there, Sonnet 5.5 included** (`docs/evals/2026-12-14-model-bakeoff-results.md`, PR 878).
   So this is not a gemini-only weakness.
3. **"Fit some more dinners into the evenings where they are missing" fixed one evening of eleven.**
   - The turn was classified `edit`, ran on mid, took 7 steps and used 56,309 input tokens.
   - Its calls: `read_trip`, `read_day {"days": [2]}`, then `switch_persona` to discover ("Look up dinner
     spots in Arashiyama/Kyoto to suggest for Day 2."), `search_places` (3 Arashiyama queries),
     `find_free_time {"day": 2}`, and one `AddActivity` (Yoshimura, day 2, 18:00).
   - It proposed 1 command, and it was applied.
   - The grant's surface was `day`, so it was asked from a day page. It read the request as day 2 only,
     although the words are trip-wide.
4. **Days end early.** From day 4 on, the last stop ends between 13:00 and 15:15, and no evening has
   anything after day 3. That is "slow", but it leaves the afternoon and evening empty. Every day also starts
   at 10:00, in the same shape: visit, about 30 minutes' gap, visit.
5. **One pin looks wrong.**
   - "Gion Duck Noodles" is pinned at 35.0153, 135.6788, in Ukyō (Arashiyama), about 10 km from Gion.
   - On day 4 it is scheduled 35 minutes after Kiyomizu-dera ends, which is not a realistic transfer.

   Smaller label issues:
   - TOEI Kyoto Studio Park says area "Sakyō Ward"; its pin (135.708) is in Ukyō.
   - STEAK OTSUKA's city is "Kyoto-shi" where the others say "Kyoto".
   - The first stop is titled "Kyoto Gyoen National Garden Information", the visitor centre's name, not the
     garden's.
6. ~~**The plan examples were retrieved and not used.**~~ The days 13–14 turn logged
   `rag: plan examples {count: 5}`, then `rag: plan examples used {used: []}`. **Corrected 2026-12-16:** this
   is not evidence that they went unused, and the 5-against-3 mismatch is not a bug either.
   - 5 is how many were retrieved. 3 is how many went into the prompt (`selectPromptExamples`), and the ledger's
     `plan_examples` records the 3.
   - "Used" means an 8-word verbatim run from an example in the model's *final reply text*
     (`detectUsedExamples`, `planExamples.ts`). The examples' own rule tells the model never to copy verbatim,
     and a plan turn's work goes into `schedule_day` calls, not its reply. So `used: []` is what a plan turn
     that follows the rule reports. The detector cannot tell use from non-use.
7. **Stops carry no tags except `meal`.** The trip's tag list includes museum, sight, show and outdoors, but
   the stops are untagged, so filters by tag find nothing.

## The two turns in the logs

| Turn | Class (source) | Tier | Steps | Input / output tokens | Calls | Latency | Result |
|---|---|---|---|---|---|---|---|
| "Continue with days 13–14" | plan (continuation) | mid | 4 | 35,113 / 2,003 | read_trip, read_day, search_places (8 queries), schedule_day ×2, AddActivity ×6 | 25.1 s | 6 commands suggested |
| "Can you fit some more dinners into the evenings where they are missing?" | edit (model) | mid | 7 | 56,309 / 1,660 | read_trip, read_day, switch_persona, search_places, find_free_time, AddActivity | 20.9 s | 1 command, applied |

Per-step input tokens:
- Days 13–14 turn: 7,713, 8,192, 9,178, 10,030.
- Dinners turn: 6,493, 7,022, 7,358, 8,347, 8,692, 8,948, 9,449.

~~At gemini-3.7-flash's list rates, before any cache discount, about $0.034 and $0.048.~~ **Corrected
2026-12-16:** those figures ignored cache reads. Priced per step from the ledger at `modelRates.ts`' entry
($0.75 in, $0.075 cached, $3.75 out per M tokens), they are $0.020 and $0.031. The whole trip is in
*The ledger* below.

## The ledger (added 2026-12-16)

Read with `2026-12-14-kyoto-trip-ledger.sql`, queries A to D. `ai_usage` has **no `trip_id` column**, so the
owner's turns were matched by time window (04:40 to 12:00 UTC) and cross-checked against the trip's event
batches. The four turns line up one-to-one with the four batches that added stops. The ledger keeps tool
names, outcomes and sizes, but not arguments.

### Four turns built the trip, all on gemini-3.7-flash

| Turn (created) | Class (source) | Steps | In / cached / out tokens | Latency | Cost | Applied batch |
|---|---|---|---|---|---|---|
| `f158879a` 04:42:46 | plan (classifier, Haiku 5.5, sure) | 8 | 74,410 / 53,019 / 2,709 | 46.7 s | $0.030 | 04:43:16, days 1–3, 11 stops + name |
| `e9370f64` 04:44:07 | plan (continuation) | 8 | 77,747 / 56,467 / 3,197 | 47.9 s | $0.032 | 04:45:07, days 4–12, 19 stops |
| `ec3bc190` 04:45:42 | plan (continuation) | 4 | 35,113 / 21,078 / 2,003 | 25.1 s | $0.020 | 04:46:40, days 13–14, 6 stops |
| `6ce91dbf` 04:47:32 | edit (classifier, Haiku 5.5, sure) | 7 | 56,309 / 26,312 / 1,660 | 20.9 s | $0.031 | 04:49:02, 1 stop (Yoshimura) |

- **All 27 steps ran on `google/gemini-3.7-flash`**, tier mid, provider Google, `escalated` and `pivoted`
  false. No step fell back to Sonnet, so every weakness below is gemini's on this trip. But the bake-off
  (PR 878) saw Sonnet fail the same meal check, so that does not make it gemini's alone.
- **The whole trip cost about $0.11**, plus two Haiku classifier calls, priced per step with cache reads.
  Cached reads were 47–73% of each turn's input. From step 2 on they are about 75–85% of each step.
- **The cache broke once:** the edit turn's step 3, the first after `switch_persona` to discover, read 0
  cached tokens. M68 part 10 removed that switch on plan turns only.
- Three plan turns each put 3 examples in the prompt (`plan_examples` = 3). See correction 6 above.

### What each turn called (query D, every call `ok`)

Steps are in order. The order of calls inside one step is not recorded: the ledger stamps every call of a
turn with one time. Nothing below depends on it.

- `f158879a` (days 1–3): `read_trip`; `search_places` ×4 over steps 1–4; then `SetTripName` and
  `schedule_day` ×3 in step 5; one more `search_places` in step 6, after scheduling, never used.
- `e9370f64` (days 4–12): `read_trip` and **no `read_day`**; then three passes of one `search_places`
  followed by `schedule_day` ×3. **Nine days from three searches.**
- `ec3bc190` (days 13–14): `read_trip` and `read_day` (days 13–14, both empty: a 142-byte result);
  `search_places`; `schedule_day` ×2.
- `6ce91dbf` (dinners): `read_trip`, `read_day` (day 2), `switch_persona`, `search_places`,
  `find_free_time`, `AddActivity`.

### What the ledger settles

1. **No repeats within a turn. All seven came across turns.** Turn 2 re-picked Gion Duck Noodles, Nishiki
   Market, Kinkaku-ji and Umekōji Park from turn 1's days, which it never read. Turn 3 re-picked the Botanical
   Garden and the Manga Museum from turn 2, and Kinkaku-ji again, having read only its own empty days. The
   model does not repeat what is in its context; it repeats what `read_trip`'s counts hide. **Hypothesis 1 is
   confirmed.**
2. **The thin days come from the plan loop's shape, not only the model.** Read with `handleAskRequest.ts`
   and `taskClass.ts`:
   - `planStepBudget` gives `max(8, ceil(missing / 3) + 3)` steps. For 14 missing days that is 8 steps for
     the whole trip: one step per three days, plus three of overhead.
   - The coverage note steered in after each step says "No timed activity yet on days …. Plan them next,
     **three days a pass**." A day counts as covered once it has **one** timed stop (`missingDays`).
   - So the server rewards covering days, not filling them. Turn 1 spent four steps researching and covered
     3 days well (meals and evenings included). Turn 2, with 9 days left and the note pressing, did one search
     per three days and covered each day with two sights and about 100 output tokens. The note says nothing
     about meals, the length of the day or places already used.
3. **The split into 3 + 9 + 2 days was the budget's, not Mitchell's.** Turn 1 ended with days missing, and
   the card's *Continue with days…* started turns 2 and 3 (`classification.source: continuation`).

### Still missing

- **The opening prompt's words.** They are in no log held and no ledger column. Ask Mitchell.
- **Whether Sonnet does better on the same asks.** There is still no side-by-side, and none runs without
  Mitchell's go and a dollar cap.

## Hypotheses to test in the brainstorm (not decisions)

1. **Confirmed by the ledger (2026-12-16).** A planning or continuation turn cannot see the trip's existing
   stops without reading every day. `read_trip` shows counts, not names. Every repeat crossed a turn boundary.
   Candidate directions:
   - stop titles in `read_trip`'s per-day readout
   - a "places already on this trip" list in the plan turn's context
   - a deterministic de-duplication check on the proposal
2. A trip-wide request asked from a day page is narrowed to that day. Checked 2026-12-16: with no day named,
   `read_day` and `find_free_time` both fall back to the page's day (`tools/read.ts`). `find_free_time`
   already takes `wholeTrip: true` for every day, and the dinners turn did not pass it.
3. "Lunch and dinner every full day" is a rule no model keeps on its own, Sonnet included. Candidate
   directions:
   - a deterministic post-plan check that lists meal gaps back to the model
   - meal slots in `schedule_day`'s input
4. The pin for "Gion Duck Noodles" suggests `search_places` can return a same-named or nearby-named venue in
   the wrong neighbourhood. Check what the query returned and whether the area biasing used the day's city.
5. ~~Plan examples that are retrieved and never used cost tokens for nothing.~~ Checked 2026-12-16: `used`
   is empty by construction (correction 6 above). Whether the examples help is still unmeasured; the
   detector cannot answer it.
6. **New (2026-12-16): the plan loop rewards coverage, not content.** The step budget (one step per three
   missing days, plus three) and the coverage note ("Plan them next, three days a pass", where a day with one
   timed stop counts as covered) push a long trip toward many thin days. That explains days 4–12 better than
   the model alone does. The coverage note is also the cheapest place to add more: it sits at the end of the
   history, so the prompt cache survives it. Candidate directions:
   - count a day as covered only with a meal or a minimum span, not one stop
   - add the places already used and the meal gaps to the note
   - size the budget per day planned, not per three days

## Eval cases this suggests

- **No place twice across days:** a continuation turn on a trip whose earlier days already hold the
  obvious sights.
- **A trip-wide edit asked from a day page:** "add dinners where they are missing", graded on every
  evening, not one.
- **Meal coverage on a plan turn:** the existing `w-tokyo-four-days` check, but on a trip whose description
  asks for food.
