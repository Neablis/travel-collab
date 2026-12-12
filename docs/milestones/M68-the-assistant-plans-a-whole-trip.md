# M68 — The assistant plans a whole trip, and you see it before you take it

**Status (2026-12-12): proposed, not scoped.** Minted by Mitchell the same day, after
dogfooding a new AI-planned trip on production (*"Yes write this up for a milestone right after
m67 for now"*). Placed **after M67, ahead of M53** (`docs/milestones/README.md`, *2026-12-12 —
minted: M68*). Every decision below has a recommendation, and none has been answered. No
plan, ADR or part branch exists yet: those come with scoping (`plan-a-milestone`).

## Why this exists

Mitchell made a trip through the New trip picker with *Plan with AI* on 2026-12-12: two weeks
in Tokyo with kids, public transit only, one night in Kyoto by Shinkansen, teamLab and Tokyo
DisneySea. The rest of the product held up. The planning did not. His list, verbatim in
substance:

1. Finishing the trip builder goes straight into picking activities, with no chance to add
   anything first ("kid friendly, short day trips").
2. The first pass added activities while his next message was queued, then threw them away
   when that message started. He wants to interrupt, or to be handled better while changes wait.
3. Waiting changes cannot really be previewed. You have to accept them to see them.
4. Once accepted, every stop was unscheduled: about 20 stops dumped in the drawer.
5. Told to put them on the trip, it filled only the first half. Even at a cap, the agent should
   get to keep going while it is going well.
6. Told to add all of them, it added some.
7. One day still shows an "Unscheduled" stop, and you cannot tell which.
8. Some consecutive stops are too far apart for the time between them.
9. Activities, meals and transit need a deliberate order when a trip is built.
10. The drawer does not make clear which day an untimed stop belongs to.

### What the turns did (production logs, trip `1ad4708f…`, 2026-12-12)

Three `ai.ask` records for this trip are in `caesura-web`'s retained logs. The kickoff turn
before them is not.

| Turn | Asked | What the model did |
|---|---|---|
| 1, `plan` | "Help me plan out this kid friendly tokyo trip, think 2 weeks…" | `read_trip`, `switch_persona` → discover, two `search_places`, `SetTripName`, **16 `AddActivity`, none with a `timeWindow`**, on days 1–11 only. 5 of 8 steps, `finishReason: stop`: it stopped itself and did not hit the step cap. 17 commands proposed. |
| 2, `edit` | "Everything is pending and not on the days… so add a time." | Read days 1–11, then 15 `UpdateActivity` (times), 4 `MoveActivity`, 2 `RemoveActivity`. Days 12–14 untouched. 20 commands. |
| 3, `edit`, day 13 | "A bunch of unscheduled things in the drawer + nothing on days 12-13 and 14" | Read days 12–14, timed 3 stops. |

### Where each complaint comes from

| # | Cause | Where |
|---|---|---|
| 1 | The picker writes a kickoff from its answers and the board **sends it as the trip opens**. Nothing asks for more first. | `NewTripWizard.tsx` `create()` (`kickoffFor(answers)`), `TripBoardScreen.tsx:362` |
| 2 | While a turn streams, the composer takes text but cannot send, and there is no Stop. The next turn sees the saved trip and the chat text. A **pending proposal is not part of either**, so the model re-plans from the empty trip, and the old card stays pending and stale. | `AssistantRail.tsx` (Ask button `pending={asking}`), `useAskThread.ts` `runAsk` |
| 3 | A proposal is a list of sentences on a card. The board already draws **ghosts** for collaborators' suggestions (ADR-067), and the AI proposal does not use them. | `ProposalCard.tsx`, `lib/suggestionOverlay.ts` (`suggestionOverlay`, `placeGhosts`) |
| 4 | Every turn is told *"you never guess a time, a price, a place or a date"*. On a plan turn the model obeyed, and an untimed stop is drawn in the drawer. | `handleAskRequest.ts:2393` |
| 5, 6 | One turn is told to emit everything *"in ONE message"*. Nothing tells it to cover every day, nothing checks coverage, and nothing continues. | `handleAskRequest.ts:2430`, `MAX_ASK_STEPS = 8` (`:249`), `MAX_PROPOSAL_INSERTS` (`assistant/limits.ts`) |
| 7, 10 | The drawer groups untimed stops by day, but the heading was dropped on Mitchell's earlier call (*"Drop the header, i can see the Day 3 in the card"*). With 20 stops the per-card tag does not carry it, and the column's chip does not point at its stops. | `trip/UnscheduledRack.tsx:43`, `groupByDay` |
| 8 | The only distance check is **150 km between two stops on one day** (`impossible-geography`). Nothing compares a gap's minutes with the distance and the mode, and the model has no tool to ask. | `packages/domain/src/trip/conflicts.ts:25` |
| 9 | No instruction orders a day. Turn 1 folded meals into sights (`"tags":["sight","meal"]`) and added no lunches or dinners. | `instructionBlocks`, `handleAskRequest.ts:2325` |

## Decisions

### Open

1. **What the picker does before the first turn.** *Recommendation:* the picker's last page
   (Review) gets one optional field, *"Anything I should know?"* with example chips (*kids*,
   *slow mornings*, *short day trips*, *accessible*, *no early starts*). Its text is added to
   the kickoff. The board still sends the kickoff on open. The other choice was to put the
   kickoff in the composer for the person to edit and send: that adds a step for everyone, and
   it hides the brief inside a text box.
   - *Interaction:* Review shows the summary, then the field and its chips. A chip click adds
     its words to the field. *Plan with AI* sends the kickoff with the field's text;
     *Start empty* ignores it.
2. **What a message sent during a turn does.** *Recommendation:* the Ask button becomes
   **Stop** while a turn streams. Stop ends the turn and keeps a proposal built from the change
   calls made so far. An aborted turn proposes nothing today, so the server has to build one on
   Stop (to be confirmed at scoping). A message typed during a turn is
   held and sent when the turn ends. It is not dropped and does not interrupt.
   - *Interaction:* while streaming, the button reads *Stop* (Esc does the same). Enter in the
     box shows *"Sends when this answer finishes"* under it. The held message can be edited or
     cleared until then.
3. **What a follow-up does while a card is waiting.** *Recommendation:* the waiting proposal
   goes to the model as **the working draft**: the next turn reads the trip *with* the draft
   applied, and its proposal **replaces** the old card (the old one is marked *Replaced*).
   "Make it kid friendly" then refines the draft rather than starting over. The other choice
   was to ask *"Apply these first?"*, which interrupts every follow-up.
4. **How a waiting proposal is previewed.** *Recommendation:* draw it on the board with the
   ghost overlay the suggestions use: added stops dashed in place on their day and time, moved
   ones with a ghost at the destination, removed ones struck through. The card's sentences stay,
   and tapping one scrolls to its ghost. Approve and *Not now* stay on the card.
   - *Interaction:* a waiting card shows ghosts by default, with an eye toggle on the card to
     hide them. Opening a ghost shows its sentence (`SuggestionReviewList`). Approve commits the
     batch and the ghosts become stops; *Not now* removes them.
5. **Whether a plan turn sets times.** *Recommendation:* yes. On a `plan` turn, the "never guess
   a time" rule is replaced: **every activity gets a `timeWindow`** chosen from opening hours
   where a place has them, a typical duration otherwise, and the day's pace. A stop is left
   untimed only when the person asked for that. Prices, places and dates are still never
   guessed.
6. **How a plan covers every day.** *Recommendation:* a plan turn works **in passes, a few days
   at a time**, each pass appended to the same proposal, until every day in the request is
   covered. A server-side coverage check (days in scope with no timed activity) decides whether
   the turn continues. The turn gets a larger step budget than an edit (16 rather than 8, the
   number to be measured on the eval) and stops when coverage is complete, when the budget is
   spent, or at the deadline. If it stops short, the card says which days are missing and offers
   *Continue with days 12–14*, which sends that as the next turn. The other choice was a planner
   that runs as a background job: more machinery than the problem needs today.
7. **What order a day is built in.** *Recommendation:* one written planning order, given to plan
   turns and checked by the eval:
   1. **Fixed points** first: ticketed entries, Shinkansen and flights, lodging check-in and out.
   2. **One or two main activities** per day, near each other, sized to the trip's pace and
      party (kids: shorter, with a rest gap).
   3. **Meals** in the gaps, near the activity before or after: lunch and dinner every full
      day, breakfast where it is a thing to do.
   4. **Transit** between consecutive stops in different areas, using the trip's mode, with the
      travel time checked (decision 8).

   Meals get their own stops, tagged `meal`, not folded into a sight.
8. **How a too-tight transfer is caught.** *Recommendation:* a new domain conflict,
   `tight-transfer`: two consecutive timed stops whose gap is shorter than the distance between
   them at the day's mode. Use straight-line distance × a detour factor ÷ a per-mode speed
   (walk, transit, drive), with no routing API. It shows wherever conflicts show, and the model
   gets the same check, so the plan turn sees its own tight transfers and fixes them before
   proposing. Real routing (Google, OSRM) was considered: it costs money or another service
   on the box, for a warning a rough estimate already gets right.
9. **How the drawer says whose a stop is.** *Recommendation:* bring back a visible day heading
   per group (*Day 3 · Kyoto*), reversing the earlier "drop the header" call because a drawer
   of 20 stops needs it. The day column's *N Unscheduled* chip opens the drawer scrolled to that
   group, with its stops briefly highlighted. On a phone the end-of-day row already scopes to
   one day, and it stays as it is.
10. **How the result is measured.** *Recommendation:* new eval cases in the live set for a
    multi-day plan from an empty trip (this Tokyo brief among them), asserting: every day has a
    timed activity, lunch and dinner on full days, no `tight-transfer` left, the brief's
    must-dos present, and the step and token cost per turn. They run through
    `EVAL_CONFIRM=1 pnpm --filter web eval`, paid and capped, before and after the prompt changes.

## Parts (proposed; fixed at scoping)

One stack, ordered so the prompt work lands on the tools it relies on.

1. **The drawer says whose a stop is** (decision 9). Headings, chip → scrolled group. UI only.
2. **The picker asks before it plans** (decision 1). The Review field and chips, and the
   kickoff text.
3. **Tight transfers are a conflict** (decision 8). Domain rule and its property tests, conflict
   UI, exposed to the assistant's reads.
4. **Stop, and a held message** (decision 2). Composer and `useAskThread`.
5. **A waiting proposal is the draft, and it shows on the board** (decisions 3 and 4). The
   draft passed to the next turn, *Replaced* cards, ghosts from `suggestionOverlay`.
6. **A plan turn plans every day, in order, with times** (decisions 5, 6 and 7). The plan-turn
   instruction, the coverage check and its continuation, the step budget, *Continue with
   days…* on the card.
7. **The eval holds it** (decision 10). Cases and the before/after run, recorded here.

## Out of scope

- A routing or directions API, and live transit times.
- A background planner that keeps working after the turn ends.
- Bookings and tickets (still `to: "nowhere"` in `ai.capability_gap`).
- Changing which models serve which task class.

## Exit gate

- [ ] **[walk] Asks first:** on production, New trip → *Plan with AI* with *"kids, short day
  trips"* typed on Review; the first turn's brief carries it and the plan reflects it.
- [ ] **Times on a plan:** a plan turn from an empty multi-day trip proposes every activity
  with a time; the drawer holds nothing the person did not ask to leave untimed.
- [ ] **Every day covered:** a 14-day plan request ends with a timed activity on every day,
  in one turn or through *Continue with days…*, and never stops silently short.
- [ ] **Order of a day:** on the eval's plan cases, every full day has lunch and dinner as
  their own `meal` stops, and transit between stops in different areas.
- [ ] **Tight transfers:** `tight-transfer` is detected, with a test seen red; no eval plan ends
  with one.
- [ ] **[walk] Stop and held message:** Stop during a plan keeps the proposal built so far; a
  message typed during a turn is sent when it ends.
- [ ] **[walk] Draft, not discard:** a follow-up while a card waits refines it; the old card
  reads *Replaced*, and nothing the first draft had is lost unless the follow-up removed it.
- [ ] **[walk] Preview:** a waiting proposal shows as ghosts on the board before Approve.
- [ ] **[walk] Drawer:** each day's untimed stops sit under a visible day heading, and a
  column's *Unscheduled* chip opens its group.
- [ ] **Eval:** the new plan cases pass on production's models, with cost per turn recorded
  here beside the pre-change run.
- [ ] **CI green** on the top part's PR, and the full suite passes.
