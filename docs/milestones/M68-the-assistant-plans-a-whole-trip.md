# M68 — The assistant plans a whole trip, and you see it before you take it

**Status (2026-12-12): scoped and current.** Minted by Mitchell the same day, after
dogfooding a new AI-planned trip on production (*"Yes write this up for a milestone right after
m67 for now"*), then scoped the same day: every decision below is answered, each as
recommended. **M68 moves ahead of M65**, which is paused with its part 0 (PR 807) left open as a
draft. Order: M68 → M65 → M53, with M48 still parked (`docs/milestones/README.md`,
*2026-12-12 — M68 scoped, ahead of M65*). ADR-095; plan
`docs/plans/2026-12-12-M68-the-assistant-plans-a-whole-trip.md`; part 0 on
`claude/gracious-franklin-828qtd`.

**Scope change, 2026-12-12 (Mitchell, his own answers):** before merging, M68 also has to cut
the assistant's cost. Decisions 11 to 18 below add five parts (9 to 13) on top of the stack, and
ADR-096 records the provider switch and the removal of Opus. Closing waits on them.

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
| 7, 10 | The drawer groups untimed stops by day, but the heading was dropped on Mitchell's earlier call (*"Drop the header, i can see the Day 3 in the card"*). With 20 stops the per-card tag does not carry it, and the column's chip does not point at its stops. | `trip/UnscheduledRack.tsx` `groupByDay` (:54; the `heading` it builds is documented at :42-46 and not drawn) |
| 8 | The only distance check is **150 km between two stops on one day** (`impossible-geography`). Nothing compares a gap's minutes with the distance and the mode, and the model has no tool to ask. | `packages/domain/src/trip/conflicts.ts:25` |
| 9 | No instruction orders a day. Turn 1 folded meals into sights (`"tags":["sight","meal"]`) and added no lunches or dinners. | `instructionBlocks`, `handleAskRequest.ts:2325` |

## Decisions

### Answered

All ten answered by Mitchell on 2026-12-12, in session, **each as its recommendation was
written**, with no amendments. The specifics he added are under each one, marked *Answered*.

1. **What the picker does before the first turn.** *Answer (as recommended):* the picker's last page
   (Review) gets one optional field, *"Anything I should know?"* with example chips (*kids*,
   *slow mornings*, *short day trips*, *accessible*, *no early starts*). Its text is added to
   the kickoff. The board still sends the kickoff on open. The other choice, rejected, was to put the
   kickoff in the composer for the person to edit and send: that adds a step for everyone, and
   it hides the brief inside a text box.
   - *Interaction:* Review shows the summary, then the field and its chips. A chip click adds
     its words to the field. *Plan with AI* sends the kickoff with the field's text;
     *Start empty* ignores it.
2. **What a message sent during a turn does.** *Answer (as recommended):* the Ask button becomes
   **Stop** while a turn streams. Stop ends the turn and keeps a proposal built from the change
   calls made so far. An aborted turn proposes nothing today, so the server has to build one on
   Stop. A message typed during a turn is
   held and sent when the turn ends. It is not dropped and does not interrupt.
   - *Interaction:* while streaming, the button reads *Stop* (Esc does the same). Enter in the
     box shows *"Sends when this answer finishes"* under it. The held message can be edited or
     cleared until then.
   - *Answered:* Stop also on Esc. The server builds a proposal on abort: today an abort only
     calls `recorder.abandon` (`handleAskRequest.ts` :1096-1101) and the final outcome is built
     only on finish (:1131-1153). Page turns already return their partial inserts on abort or
     error (:1197-1203); a board turn's Stop takes the same branch. The part checks that the
     abort path still emits its final part when the client drops the stream.
3. **What a follow-up does while a card is waiting.** *Answer (as recommended):* the waiting proposal
   goes to the model as **the working draft**: the next turn reads the trip *with* the draft
   applied, and its proposal **replaces** the old card (the old one is marked *Replaced*).
   "Make it kid friendly" then refines the draft rather than starting over. The other choice
   was to ask *"Apply these first?"*, which interrupts every follow-up.
   - *Answered:* the draft rides in the ask body beside `messages`; nothing about a waiting
     proposal is stored server-side today. *Replaced* lives in the turn's message metadata, so no
     migration.
4. **How a waiting proposal is previewed.** *Answer (as recommended):* draw it on the board with the
   ghost overlay the suggestions use: added stops dashed in place on their day and time, moved
   ones with a ghost at the destination, removed ones struck through. The card's sentences stay,
   and tapping one scrolls to its ghost. Approve and *Not now* stay on the card.
   - *Interaction:* a waiting card shows ghosts by default, with an eye toggle on the card to
     hide them. Opening a ghost shows its sentence (`SuggestionReviewList`). Approve commits the
     batch and the ghosts become stops; *Not now* removes them.
   - *Answered:* ghosts are shown by default, and the eye toggle on the card hides them. The
     overlay is reused through a new proposal → `SuggestionChange` mapper, not a second overlay
     (ADR-095).
5. **Whether a plan turn sets times.** *Answer (as recommended):* yes. On a `plan` turn, the "never guess
   a time" rule is replaced: **every activity gets a `timeWindow`** chosen from opening hours
   where a place has them, a typical duration otherwise, and the day's pace. A stop is left
   untimed only when the person asked for that. Prices, places and dates are still never
   guessed.
6. **How a plan covers every day.** *Answer (as recommended):* a plan turn works **in passes, a few days
   at a time**, each pass appended to the same proposal, until every day in the request is
   covered. A server-side coverage check (days in scope with no timed activity) decides whether
   the turn continues. The turn gets a larger step budget than an edit (16 rather than 8, the
   number to be measured on the eval) and stops when coverage is complete, when the budget is
   spent, or at the deadline. If it stops short, the card says which days are missing and offers
   *Continue with days 12–14*, which sends that as the next turn. The other choice was a planner
   that runs as a background job: more machinery than the problem needs today.
   - *Answered:* the plan step budget is **16, against 8 for an edit**, to be tuned on the
     eval (decision 10).
7. **What order a day is built in.** *Answer (as recommended):* one written planning order, given to plan
   turns and checked by the eval:
   1. **Fixed points** first: ticketed entries, Shinkansen and flights, lodging check-in and out.
   2. **One or two main activities** per day, near each other, sized to the trip's pace and
      party (kids: shorter, with a rest gap).
   3. **Meals** in the gaps, near the activity before or after: lunch and dinner every full
      day, breakfast where it is a thing to do.
   4. **Transit** between consecutive stops in different areas, using the trip's mode, with the
      travel time checked (decision 8).

   Meals get their own stops, tagged `meal`, not folded into a sight.
8. **How a too-tight transfer is caught.** *Answer (as recommended):* a new domain conflict,
   `tight-transfer`: two consecutive timed stops whose gap is shorter than the distance between
   them at the day's mode. Use straight-line distance × a detour factor ÷ a per-mode speed
   (walk, transit, drive), with no routing API. It shows wherever conflicts show, and the model
   gets the same check, so the plan turn sees its own tight transfers and fixes them before
   proposing. Real routing (Google, OSRM) was considered: it costs money or another service
   on the box, for a warning a rough estimate already gets right.
   - *Answered:* the mode comes from the trip's travel setting, and is transit when unset. The
     survey found **no trip-level travel-mode field** (a trip carries `pace` and style `tags`,
     `packages/contracts/src/trip.ts` :251-256; only a transit stop has a `mode`,
     `ActivityMode`). So the part adds no field: a gap uses the `mode` of a transit stop between
     the two stops when there is one, and **transit** otherwise. That fallback is the rule until
     a trip-level setting exists.
9. **How the drawer says whose a stop is.** *Answer (as recommended):* bring back a visible day heading
   per group (*Day 3 · Kyoto*), reversing the earlier "drop the header" call because a drawer
   of 20 stops needs it. The day column's *N Unscheduled* chip opens the drawer scrolled to that
   group, with its stops briefly highlighted. On a phone the end-of-day row already scopes to
   one day, and it stays as it is.
10. **How the result is measured.** *Answer (as recommended):* new eval cases in the live set for a
    multi-day plan from an empty trip (this Tokyo brief among them), asserting: every day has a
    timed activity, lunch and dinner on full days, no `tight-transfer` left, the brief's
    must-dos present, and the step and token cost per turn. They run through
    `EVAL_CONFIRM=1 EVAL_ONLY=w-tokyo-two-weeks,w-tokyo-four-days pnpm --filter web eval`, paid and
    capped, before and after the prompt changes. `EVAL_ONLY` is needed: the two plan cases are last
    in the set, so a bare run under the default $0.10 cap never reaches them
    (`apps/web/src/server/ai/eval/live.eval.ts` :9; size `EVAL_MAX_USD` to two 16-step turns per
    repeat).
    - *Answered:* every paid eval run is still asked of Mitchell first. The builder writes the
      cases and the offline grading; the runs are his to start.

### Added 2026-12-12: cut the assistant's cost

Mitchell's own answers, the same day, after the first plan turns were costed. A 14-day plan turn
on Opus costs about **$0.60 to $0.90**, against about $0.15 to $0.20 before M68. About 65% of it
is output, roughly 200 tokens per `AddActivity`, and the turn re-sends about 180k to 190k input
tokens, over `ASK_INPUT_TOKEN_CEILING` (150k, `handleAskRequest.ts` :299). These are new
decisions, numbered after the last. ADR-096 records 11 to 16 and 18.

11. **Provider.** (Decision 14 below, the candidate list, was superseded 2026-12-13; this
    decision stands.) An **OpenRouter gateway** sits behind the existing per-tier model config
    (`AI_MODEL_CHEAP`, `AI_MODEL_MID`, `AI_MODEL_STRONG`). An eval bake-off sets each tier to the
    cheapest model that passes.
12. **Data.** The cheapest model for the value is the goal, not privacy. Any host is allowed,
    Chinese first-party APIs included. The public statement must say truthfully where inference
    runs (part 13).
13. **Opus leaves the assistant entirely.** Plan turns go to the mid tier, or to whichever model
    wins the bake-off.
    **Rule, Mitchell, 2026-12-13:** *"We should never remove models, we should deprecate them so
    they are no longer used, but we keep the historic costs and usages with them."* So Opus is
    deprecated, not removed: no tier selects it, and its `modelRates` row stays so historic costs
    and usage remain priceable. The code has no explicit deprecated status yet
    (`KI-20261213-no-explicit-deprecated-status-for-models.md`).
14. **Bake-off candidates. SUPERSEDED 2026-12-13** by the lineup below (the original list was
    DeepSeek V3.x, Qwen3 (largest instruct), Kimi K2 and GLM-4.6, against today's Sonnet and
    Haiku as the baseline).

    **New lineup, relayed by Mitchell in the session on 2026-12-13, not verified by this session**
    (openrouter.ai was unreachable from the container). His goals: first price, second quality,
    any vendor reachable through OpenRouter. Cheap tier, against Haiku 5.5:
    `qwen/qwen3.7-flash`, `deepseek/deepseek-v4-flash-0731`, `z-ai/glm-5.3-flash`. Mid tier,
    against Sonnet 5.5: `minimax/minimax-m3`, `z-ai/glm-5.2`, `minimax/minimax-m4`,
    `google/gemini-3.7-flash`. Kimi K2 no longer exists on OpenRouter. The ids and rates in
    `modelRates.ts` were typed from this relay and are unchecked
    (`KI-20261213-openrouter-assumptions-never-verified-live.md`).
15. **Pass bar.** The eval score is within 5% of today's model for that tier, and at least 98%
    of tool calls are valid. The cheapest model that passes takes the tier.
16. **Fallback.** OpenRouter's fallback list for a tier ends with today's Anthropic model for
    that tier (Haiku or Sonnet). One key, one bill.
17. **Scheduling.** The model orders the places; the server sets the times. A new plan tool takes
    each day's places in order (`placeRef`, `kind`, `minutes`), and the server sets the times
    from pace, meal slots and the tight-transfer speeds, reusing `planCoverage`. That is about 40
    output tokens per stop instead of about 200. Pace and meal-slot logic is new: the survey
    found none (`TripPace` is used only in prompt text, `handleAskRequest.ts` :2479-2509).
18. **Every paid eval run, the bake-off included, is asked of Mitchell first.** The winning
    models are written into the config only after he approves the run and its result.

Settled from the survey, not asked: the input ceiling is met by a step budget sized to the days
left (about missing ÷ 3 + 3), `search_places` readouts dropping the address (it already returns
3 candidates), plan turns starting in the Discover persona with a narrowed plan tool set (no
`switch_persona`, so no cache reset), per-turn content (the clock, examples) moving out of the
instruction into a message for cross-turn caching, and step quotas weighted by dollars
(`modelRates`) rather than steps. Part 10 first reads ai-usage ledger query 4: M45 saw 0 cached
tokens on ask steps.

### Settled in the plan, and not asked

Each follows from the answers or from the survey:

- **`tight-transfer` needs no contract schema change.** `Conflict.kind` is `z.string()`
  (`packages/contracts/src/conflict.ts` :6), not a union, so the new kind is additive. The
  contracts changelog still gets a line, since consumers that switch on `kind` meet a new value.
- **No migration.** *Replaced* and the draft live in message metadata and the request body.
  The next free number stays `0081`.
- **The plan step budget is separate from `MAX_PROPOSAL_INSERTS`**, which caps playbook inserts
  (`assistant/limits.ts` :56), not `AddActivity`.

### Known gaps at the close of the build

Recorded so the walk and the retro do not rediscover them:

- **Distant stops with no transit leg between them are not graded.** The eval checks transit
  between stops in different areas only where a transit leg exists; two far-apart consecutive
  stops with none pass. `haversineKm` is exported for it; the check is not added.
- **Untimed proposed stops get no ghost** (part 6). A stop without a time has no slot to draw on
  the board, so it shows on the card only.
- **Plan §Part 6 touched 16 files against ~11 estimated.**
- **The `writeTools` `timeWindow` hint was dropped**; the plan-turn instruction carries it.
- **Token measurement** (PR 854 body, scripted 14-day plan, 8 stops a day): passes of 3 days cost
  about 91k to 106k input tokens over 7 steps, against 90k over 6 for passes of 4. The 150k input
  cap was not raised (a cost decision for Mitchell); about 44k is left at 8 stops a day.
- **Four known issues filed 2026-12-13** (pointers, not restated here):
  `KI-20261213-openrouter-host-not-pinned-price-from-served-host.md`,
  `KI-20261213-openrouter-assumptions-never-verified-live.md`,
  `KI-20261213-sonnet-cache-read-rate-is-double-openrouters.md`,
  `KI-20261213-bake-off-dry-run-prints-nothing-without-eval-confirm.md`.
- **"No Opus left" is not literally true:** `modelRates.ts` keeps the Opus 5.5 row on purpose
  (append-only history for ledger rows written since 2026-10-10) and `config.test.ts` names the
  id, so the box stays open until Mitchell reads the wording as satisfied or amends it.
  **Update 2026-12-13:** Mitchell's rule is that models are deprecated, never removed, so the row
  staying is correct and the gate box is reworded to "no tier can select a deprecated model". It
  stays unticked until he reads it as met; `config.test.ts` still names the id.
- **Check on the walk:** part 6's `ProposalCard` title button lost `leading-[inherit]`; confirm the
  title's line height has not changed.

## Parts

One stack of thirteen (PRs 848 to 855 and 857 to 861; eight at scoping, five added the same day for cost; all merged through PR 861 as merge commit 6fd3f28 on 2026-12-13), ordered so the prompt work lands on the tools it relies on. Part 0 (this
file, ADR-095 and the plan) is on `claude/gracious-franklin-828qtd`, outside the stack, and
merges last. Details are in the plan. The seven parts proposed at minting became eight at
planning: decisions 3 and 4 were one part, and its entry points and test files came to 19, over
the 15 a builder's brief may name.

1. **The drawer says whose a stop is** (decision 9; `claude/m68-part1-drawer-day-headings`).
   Headings, chip → scrolled group. UI only.
2. **The picker asks before it plans** (decision 1; `claude/m68-part2-picker-asks-first`). The
   Review field and chips, and the kickoff text.
3. **Tight transfers are a conflict** (decision 8; `claude/m68-part3-tight-transfer`). Domain
   rule and its property tests, conflict UI, exposed to the assistant's reads.
4. **Stop, and a held message** (decision 2; `claude/m68-part4-stop-and-held-message`).
   Composer, `useAskThread`, and the server's proposal on abort.
5. **A waiting proposal is the next turn's draft** (decision 3;
   `claude/m68-part5-proposal-draft`). The draft passed to the next turn, *Replaced* cards.
6. **A waiting proposal shows on the board** (decision 4; `claude/m68-part6-proposal-ghosts`).
   Ghosts from `suggestionOverlay` through a proposal mapper, and the eye toggle.
7. **A plan turn plans every day, in order, with times** (decisions 5, 6 and 7;
   `claude/m68-part7-plan-turn-covers-every-day`). The plan-turn instruction, the coverage check
   and its continuation, the step budget, *Continue with days…* on the card.
8. **The eval holds it** (decision 10; `claude/m68-part8-plan-eval`). Cases and grading; the
   before/after paid runs are asked of Mitchell and recorded here.
9. **The model orders, the server schedules** (decision 17;
   `claude/m68-part9-schedule-tool`). The plan tool, pace and meal-slot logic, the context-budget
   baseline, the plan eval cases and grader.
10. **Plan turns start in Discover, and the prefix caches** (`claude/m68-part10-plan-persona-cache`).
    Narrowed plan tool set with no `switch_persona`; the clock and examples move out of the
    instruction. Reads ledger query 4 first.
11. **A step budget that fits under the ceiling** (`claude/m68-part11-step-budget`). Budget by
    days left, `search_places` without the address, step quotas weighted by dollars.
12. **OpenRouter, and no Opus** (decisions 11 to 16; `claude/m68-part12-openrouter`). The
    provider, `OPENROUTER_API_KEY`, plan to mid, every Opus reference removed, fallback list,
    candidates, grading for tool-call validity and cost per turn, OpenRouter rates. The bake-off
    run is Mitchell's.
13. **The public statement of where inference runs** (decision 12;
    `claude/m68-part13-inference-hosts`). On `/security`, related to KI-20260924-o.

## Out of scope

- A routing or directions API, and live transit times.
- A background planner that keeps working after the turn ends.
- Bookings and tickets (still `to: "nowhere"` in `ai.capability_gap`).
- Changing which models serve which task class, except as decisions 11 to 18 do for cost.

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
- [ ] **Scheduling tool:** a plan turn emits each day's places through the plan tool (about 40
  output tokens per stop), and the server sets the times from pace, meal slots and transfer
  speeds; no eval plan ends with a tight transfer.
- [ ] **No tier can select a deprecated model:** no tier, task class or fallback can select Opus
  (`taskClass`, `eval/models.json`, `spend.test` no longer name it), and `plan` maps to the mid
  tier. The Opus 5.5 `modelRates` row stays, by the 2026-12-13 rule (deprecate, never remove).
- [ ] **Bake-off approved and written in:** Mitchell approved the paid bake-off run and its
  result, and only then were the winning models written into the tier config; each passes the
  bar (within 5% of today's score, at least 98% valid tool calls), with cost per turn recorded
  beside the pre-change run. The plan turn's input stays under 150k.
- [ ] **Production key:** Mitchell has added `OPENROUTER_API_KEY` in Coolify before production
  uses OpenRouter.
- [x] **Inference hosts stated:** the public statement says truthfully where inference runs,
  including any Chinese first-party host that wins a tier. Evidence: `apps/web/src/app/(front)/security/page.tsx` builds the statement from `inferenceHosts(...)` (`apps/web/src/lib/inferenceHosts.ts`), so a winning vendor appears without an edit; the part 13 security-page spec passed 3/3 through `test:e2e:ci-like`, and e2e passed in run 49136299020.
- [x] **CI green** on the top part's PR, and the full suite passes. Evidence: PR 861 head 83439946, run 49136299020 (`ci-ok`, unit, integration, e2e 1/2 and 2/2, lint, typecheck, scripts all success; CodeQL success); PR 861 merged as 6fd3f28.
