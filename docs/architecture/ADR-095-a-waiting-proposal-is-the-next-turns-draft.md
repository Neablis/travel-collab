# ADR-095: A waiting proposal is the next turn's draft, and plan turns run in passes

**Status:** **Accepted 2026-12-12.** Mitchell scoped M68 on 2026-12-12
(`docs/milestones/M68-the-assistant-plans-a-whole-trip.md`, decisions 2, 3, 4, 5, 6 and 8, each
as recommended).
**Deciders:** Mitchell (product/eng); Claude (drafted).
**Amends:** ADR-042 and ADR-043 (the assistant proposes, a human applies) in what a proposal is
between turns. ADR-067 (suggestions and their ghosts) gains a second source for its overlay.
Nothing here writes without a human's Approve.

## Context

Mitchell planned a two-week Tokyo trip with *Plan with AI* on production on 2026-12-12. The turn
log (M68, *What the turns did*) shows four seams that this ADR settles:

- **A waiting proposal is invisible to the next turn.** A turn reads the saved trip and the chat
  text. A card still waiting for Approve is part of neither, so a follow-up re-plans from the
  empty trip, and the old card stays pending and stale.
- **An aborted turn proposes nothing.** On abort the server calls `recorder.abandon`
  (`handleAskRequest.ts` :1096-1101); the final outcome, which carries the proposal, is built only
  on finish (:1131-1153). Page turns already return their partial inserts on abort or error
  (:1197-1203). Board turns do not.
- **A proposal can only be read, not seen.** It is a list of sentences on a card. The board
  already draws ghosts for collaborators' suggestions (`lib/suggestionOverlay.ts`,
  `suggestionOverlay` :85, `placeGhosts` :359), and the assistant's proposal does not use them.
- **A plan turn stops wherever the model stops.** It is told to emit everything *"in ONE
  message"* (:2430), under `MAX_ASK_STEPS = 8` (:249), and told never to guess a time (:2393).
  Nothing checks which days it covered. Turn 1 proposed 16 untimed stops on days 1–11 of 14 and
  ended itself at 5 of 8 steps.
- **The only travel check is 150 km on one day** (`impossible-geography`,
  `packages/domain/src/trip/conflicts.ts` :25). Nothing compares a gap's minutes with the
  distance.

## Decision

1. **A waiting proposal is the next turn's draft, and the next turn's proposal replaces it**
   (D3). The client sends the waiting proposal's commands in the ask body beside `messages`.
   The server applies them to an in-memory copy of the trip before the turn's reads, so the
   model plans on the trip *with* the draft. Nothing is stored server-side: the draft lives in
   the request, and the old card's *Replaced* state lives in the turn's message metadata, so
   there is no migration. The new proposal holds the whole result, the draft's changes kept
   unless the follow-up removed them. Only one proposal waits at a time.
2. **Stop yields a partial proposal** (D2). A board turn ended by Stop (or Esc) takes the
   branch page turns already take: the change calls buffered so far leave as the turn's
   proposal, marked partial, and the turn is recorded as aborted in the ledger as today. A
   message typed during a turn is held on the client and sent when the turn ends; it never
   interrupts. The part proves the abort path still emits its final part when the client drops
   the stream.
3. **Proposal ghosts reuse the suggestion overlay** (D4). A pure mapper turns a proposal's
   commands into `SuggestionChange[]`, and `placeGhosts` draws them through the same code as a
   collaborator's suggestion: an added stop dashed in place, a moved one with a ghost at its
   destination, a removed one struck through. There is no second overlay. A waiting card shows
   its ghosts by default; an eye toggle on the card hides them. Approve still goes through
   `POST …/ask/apply`, and *Not now* clears the ghosts.
4. **A plan turn runs in passes, with a server coverage check and a larger step budget** (D5,
   D6). On a `plan` turn:
   - The "never guess a time" rule is replaced: every activity gets a `timeWindow` from opening
     hours, a typical duration and the day's pace. Prices, places and dates are still never
     guessed.
   - The turn works a few days at a time, each pass appended to the same proposal buffer.
     After each pass the server checks coverage: days in the request's scope with no timed
     activity in trip + draft + buffer. Missing days make the loop continue.
   - The step budget is **16 for a plan turn and 8 for an edit**, a starting number to be
     tuned on the eval. The turn stops when coverage is complete, the budget is spent, or the
     deadline arrives. A turn that stops short says so: its card names the missing days and
     offers *Continue with days…*, which sends that as the next turn (and decision 1 makes the
     first proposal its draft).
   - One planning order is written into the plan-turn instruction: fixed points, then one or
     two main activities, then meals as their own `meal` stops, then transit (D7).
5. **A too-tight transfer is a heuristic domain conflict, with no routing API** (D8).
   `tight-transfer` joins `detectConflicts`: two consecutive timed stops on a day whose gap in
   minutes is shorter than straight-line distance × a detour factor ÷ a per-mode speed. The mode
   is that of a transit stop between them when there is one, and transit otherwise: the trip
   has no travel-mode field, and this decision adds none. It is shown wherever conflicts are
   shown, and the assistant's reads carry it, so a plan turn sees its own tight transfers and
   fixes them before proposing. `Conflict.kind` is a free string
   (`packages/contracts/src/conflict.ts` :6), so the new kind needs no schema change.

## Alternatives considered

- **Ask "Apply these first?"** before a follow-up. Interrupts every follow-up, and the person
  has not seen the result yet.
- **Store the draft server-side** as a pending row. A table and a lifecycle for something the
  client already holds; the request carries it at no cost.
- **A second overlay for proposals.** Two renderers of the same ghost would drift; the mapper is
  one pure function.
- **A background planner job** that keeps working after the turn ends. More machinery than a
  14-day trip needs, and the person loses the Stop and Approve they have now.
- **Raise `MAX_ASK_STEPS` for every turn.** Edits do not need it, and every step is paid.
- **A routing API (Google Directions, OSRM).** Costs money or another service on the box, for a
  warning a rough estimate already gets right.

## Consequences

- The ask body grows by one optional field. An old client that omits it gets today's
  behaviour.
- A plan turn can cost up to twice an edit's steps. The eval (M68 part 8) records cost per turn
  before and after, and the 16 is tuned there.
- A stopped turn is no longer a loss: whatever it built is a card. The ledger still records it
  as aborted.
- `tight-transfer` is approximate. It will miss a slow transfer on a straight line and flag a
  fast train on a winding one; the detour factor and speeds are constants in one place, with
  property tests.
- Ghosts now have two sources. A suggestion and a proposal on the same stop are both drawn;
  the review list says which is which.
