# Review: how the assistant built "Slow Family Kyoto Discovery" (2026-12-14)

**What this is:** the evidence for a retro of one real trip build, the first after cheap moved to
deepseek-v4-flash-0731 and mid to gemini-3.7-flash (PR 877; Coolify switched 2026-12-14 at 04:25 UTC).
It records what happened, with the source of each fact. It lists hypotheses, not decisions: solutions
are for the brainstorm session.

**Sources:**
- the trip as stored (`get_trip` through the Caesura connector, read 2026-12-14 about 09:30 UTC)
- the `ai.ask`, `ai.grant`, `ai.ask.outcome` and `ai.proposal.apply` log lines in `caesura-web`'s container
  logs (Coolify API, the 412 lines held since the 04:25 restart)

Model names are `<REDACTED>` in those logs. Both turns below ran on the **mid** tier, so they were served by
gemini-3.7-flash, unless a step fell back to Sonnet 5.5; the logs cannot tell which.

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
6. **The plan examples were retrieved and not used.** The days 13–14 turn logged
   `rag: plan examples {count: 5}`, then `rag: plan examples used {used: []}`.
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

At gemini-3.7-flash's list rates ($0.75 in, $3.75 out per M tokens, before any cache discount), those are
about $0.034 and $0.048. The same turns on Sonnet 5.5 would cost several times more.

## Evidence still missing

- **The turns that built days 1 to 12.** The container's log held only these two `ai.ask` records for the
  trip. The ledger on the production database has them: `ai_usage`, `ai_usage_steps` and
  `ai_usage_tool_calls` by `trip_id`, run on the box by `.claude/skills/ai-usage/ledger.sql`'s pattern.
  They would show:
  - how many turns it took
  - which models each step actually ran on (the ledger has `model` per step, unredacted)
  - whether any step fell back to Sonnet
  - whether the repeats on days 9 and 11 came from the same blindness as day 14
- **The first prompt's words.** The opening question is not in the logs held. The name and description
  suggest a family foodie trip; ask Mitchell.
- **Whether Sonnet does better on the same asks.** There is no side-by-side yet.

## Hypotheses to test in the brainstorm (not decisions)

1. A planning or continuation turn cannot see the trip's existing stops without reading every day.
   `read_trip` shows counts, not names. This would explain the repeats. Candidate directions:
   - stop titles in `read_trip`'s per-day readout
   - a "places already on this trip" list in the plan turn's context
   - a deterministic de-duplication check on the proposal
2. A trip-wide request asked from a day page is narrowed to that day. Check how the day scope enters the
   instruction and `read_day`'s default, and whether `find_free_time` can answer for the whole trip at once.
3. "Lunch and dinner every full day" is a rule no model keeps on its own, Sonnet included. Candidate
   directions:
   - a deterministic post-plan check that lists meal gaps back to the model
   - meal slots in `schedule_day`'s input
4. The pin for "Gion Duck Noodles" suggests `search_places` can return a same-named or nearby-named venue in
   the wrong neighbourhood. Check what the query returned and whether the area biasing used the day's city.
5. Plan examples that are retrieved and never used cost tokens for nothing. Check why `used` is empty.

## Eval cases this suggests

- **No place twice across days:** a continuation turn on a trip whose earlier days already hold the
  obvious sights.
- **A trip-wide edit asked from a day page:** "add dinners where they are missing", graded on every
  evening, not one.
- **Meal coverage on a plan turn:** the existing `w-tokyo-four-days` check, but on a trip whose description
  asks for food.
