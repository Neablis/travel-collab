# M68 plan — The assistant plans a whole trip, and you see it before you take it

Milestone: `docs/milestones/M68-the-assistant-plans-a-whole-trip.md` (decisions 1–10, answered 2026-12-12). ADR: `docs/architecture/ADR-095-a-waiting-proposal-is-the-next-turns-draft.md`.
Part 0 is the prose-only tracking PR on `claude/gracious-franklin-828qtd`; it merges last.
Deleted at gate close (`docs/plans/README.md`).

Paths are relative to `apps/web/src/` unless they start with `packages/`, `apps/` or `docs/`.
Line numbers are from `main` at `ba07a61`, so treat them as a starting point, not as fact.
**New** marks a file that does not exist yet.

## Order

| Part | Branch | Depends on | Can run beside |
|---|---|---|---|
| 1 The drawer says whose a stop is | `claude/m68-part1-drawer-day-headings` | — | — |
| 2 The picker asks before it plans | `claude/m68-part2-picker-asks-first` | 1 (stacked) | — |
| 3 Tight transfers are a conflict | `claude/m68-part3-tight-transfer` | 2 (stacked) | — |
| 4 Stop, and a held message | `claude/m68-part4-stop-and-held-message` | 3 (stacked) | — |
| 5 A waiting proposal is the next turn's draft | `claude/m68-part5-proposal-draft` | 4 (stacked) | — |
| 6 A waiting proposal shows on the board | `claude/m68-part6-proposal-ghosts` | 5 (stacked) | — |
| 7 A plan turn plans every day, in order, with times | `claude/m68-part7-plan-turn-covers-every-day` | 6 (stacked) | — |
| 8 The eval holds it | `claude/m68-part8-plan-eval` | 7 (stacked) | — |

**Split at planning:** the seven parts proposed at scoping had decisions 3 and 4 in one part
(`…-part5-proposal-draft-and-ghosts`). Its entry points and test files came to 19, over the
15 a brief may name, so it is two parts here, and the parts after it move up one.

One stack: part 1 branches from `main` and its PR targets `main`; part K+1 branches from part
K's head and its PR targets part K's branch. Every PR is a draft, and each body says `Part K of 8`,
its base, and that it lands through the top part's PR. The top PR (part 8) is retargeted to `main`
and marked ready at close, for the milestone's one full CI run.

Files more than one part touches, in stack order so each part builds on the one below:
`server/ai/handleAskRequest.ts` (4 abort branch, 5 draft, 7 plan loop),
`components/assistant/useAskThread.ts` (4 Stop and held message, 5 draft in the body),
`components/assistant/AssistantRail.tsx` (4 button, 6 eye toggle),
`components/assistant/ProposalCard.tsx` (4 partial, 5 *Replaced*, 6 eye toggle, 7 *Continue
with days…*), `app/api/trips/[tripId]/ask/route.int.test.ts` (4, 5, 7) and
`e2e/m16-assistant.spec.ts` (4, 5).

Facts the parts share (the survey, 2026-12-12):
- **No migration.** The next free number stays `0081`. *Replaced* and the draft live in message
  metadata and the ask body.
- **The trip has no travel-mode field.** A trip carries `pace` and style `tags`
  (`packages/contracts/src/trip.ts` :251-256); only a transit stop carries a `mode`
  (`ActivityMode`, `packages/contracts/src/activity.ts` :344). Part 3 uses a transit stop's mode
  between two stops when there is one, and transit otherwise, and adds no field.
- **`Conflict.kind` is `z.string()`** (`packages/contracts/src/conflict.ts` :6), not a union: a
  new kind is additive. Kinds are emitted in `packages/domain/src/trip/conflicts.ts` (:137,
  :197, :221, :247).
- **Ask request**: `apiClient.ts` `askAssistant` :2102 posts `{ messages, scope, timeZone }`
  (:2114); the request schema is `AskRequest` in `server/assistant/admission.ts`; the route
  hands `grant.messages` to the loop at `handleAskRequest.ts` :361.
- **Ghosts have one caller**: `components/trip/context/TripProvider.tsx` :985 calls
  `placeGhosts`. `GhostDayColumn.tsx`, `DayRiver.tsx` and `SuggestionReviewList.tsx` render what
  it returns.
- **Step budget**: `MAX_ASK_STEPS = 8` (`handleAskRequest.ts` :249; read at :353, :1455, and in
  `stopWhen` at :996 and :1595). `MAX_PROPOSAL_INSERTS` (`server/assistant/limits.ts` :56) caps
  playbook inserts, not `AddActivity`.
- **Paid model calls are Mitchell's.** No part runs `EVAL_CONFIRM=1` or any live model; part 8
  asks him for both eval runs.
- **Write "PR 807" style references**, never a hash and digits, in code, comments and test names (the colour wall, `CLAUDE.md` rule 5).

## Part 1 — The drawer says whose a stop is (~6 files)

**Theme.** Decision 9: a visible day heading per group in the Unscheduled drawer, and the day
column's *N Unscheduled* chip opens the drawer scrolled to that group with its stops briefly
highlighted. UI only. The phone's end-of-day row is left as it is.

| File | Entry point | Change | Test |
|---|---|---|---|
| `components/trip/UnscheduledRack.tsx` | `groupByDay` :54; group render :321-329 (the "No visible heading" comment); `day.heading` doc :42-46 | Draw `group.day.heading` (*Day 3 · Kyoto*) as a visible heading; accept a target `dayId` to scroll to and highlight | `components/trip/UnscheduledRack.test.tsx` |
| `components/board/Board.tsx` | `onAnyTime` / the chip-click prop ~:124-130 | Pass the clicked day to the rack as its scroll target | `components/board/DayRiver.test.tsx` |
| `components/board/DayRiver.tsx` | the *Unscheduled* chip | Chip click names its day (likely unchanged beyond the callback) | `components/board/DayRiver.test.tsx` |
| `apps/web/e2e/m10-unscheduled-rack.spec.ts` | — | A chip click opens the rack on that day's heading | itself, via `test:e2e:ci-like` |

Gate box carried: **[walk] Drawer**.

**Preview walk:** open a trip with untimed stops on two days. Open the drawer: each day's stops
sit under *Day N · City*. Close it, click *2 Unscheduled* on a day column: the drawer opens
scrolled to that day's group, and its cards flash once.

## Part 2 — The picker asks before it plans (~7 files)

**Theme.** Decision 1: Review gets an optional *"Anything I should know?"* field with chips
(*kids*, *slow mornings*, *short day trips*, *accessible*, *no early starts*). *Plan with AI*
adds its text to the kickoff; *Start empty* ignores it. The board still sends the kickoff on
open.

| File | Entry point | Change | Test |
|---|---|---|---|
| `components/home/NewTripWizard.tsx` | `kickoffFor` :226; `create(planWithAi)` :552 (kickoff at :557); `createEmpty` :573; Review summary ~:852 | The field and chips on Review; `kickoffFor(answers, brief)` appends the brief; `createEmpty` ignores it | `components/home/NewTripWizard.test.tsx` |
| `components/board/TripBoardScreen.tsx` | `setHandOff({ text: into.kickoff })` :362 | Unchanged unless the kickoff shape changes; confirm the brief reaches the first turn | `components/board/TripBoardScreen.firstForm.test.tsx`, `TripBoardScreen.test.tsx` |
| `apps/web/e2e/m56-new-trip.spec.ts` | Review page | Type a brief, click a chip, *Plan with AI* | itself, via `test:e2e:ci-like` |
| `apps/web/e2e/m56-into-a-new-trip.spec.ts` | the hard-coded kickoff string :49 | Updated to the kickoff with the brief | itself, via `test:e2e:ci-like` |

Gate box carried: **[walk] Asks first** (the production half is Mitchell's walk at close).

**Preview walk:** Home → New trip, go through the picker to Review. Type *"kids"*, click
*short day trips*: the field reads both. *Plan with AI*: the board opens and the first message
in the Ask panel carries the brief. Repeat with *Start empty*: no turn starts.

## Part 3 — Tight transfers are a conflict (~11 files)

**Theme.** Decision 8: `tight-transfer` in `detectConflicts`. Two consecutive timed stops on a
day whose gap is shorter than haversine distance × a detour factor ÷ a per-mode speed (walk,
transit, drive). Mode: a transit stop's `mode` between them, else transit. Shown wherever
conflicts show, and carried by the assistant's reads. No routing API, no new trip field.

| File | Entry point | Change | Test |
|---|---|---|---|
| `packages/domain/src/trip/conflicts.ts` | `GEO_INFEASIBLE_KM` :25, `haversineKm` :94, `impossible-geography` emit :197, `ConflictContext` :28/:35, `detectConflicts` :267, `sortConflicts` :276 | New constants (detour factor, speeds per mode) and the `tight-transfer` emit; sort order placed beside `impossible-geography` | `packages/domain/test/conflicts.test.ts` (fast-check: never fires on a gap ≥ the estimate; monotone in distance) |
| `packages/factories/src/conflicts.test.ts` | — | A factory case for two close-timed far-apart stops | itself |
| `components/board/ConflictBanner.tsx` | kind → words | Words for `tight-transfer` (*"30 min from Shibuya to Asakusa; about 45 by transit"*) | `components/board/ConflictBanner.test.tsx` |
| `components/board/ConflictsChip.tsx` | — | Counts the new kind | `components/board/ConflictsChip.test.tsx` |
| `components/trip/editor/ActivityConflicts.tsx` | — | Shows it on the stop | covered by `ConflictBanner.test.tsx` |
| `server/assistant/context.ts` | `activeConflicts` :261, `conflictsOnDay` :285 | Carries the new kind (likely no change beyond words) | `server/assistant/tools/read.test.ts` |
| `server/assistant/tools/read.ts` | `ConflictSummarySchema` :79; :161, :342 | Summary includes `tight-transfer` with its minutes | `server/assistant/tools/read.test.ts` |
| `docs/contracts/CHANGELOG.md` | — | A line: a new conflict kind value (no schema change) | — |

Gate box carried: **Tight transfers** (the detection half; the "no eval plan ends with one" half
is part 8's), seen red.

**Preview walk:** on a trip day, time a stop in Shibuya 10:00–11:00 and one in Asakusa
11:10–12:00. The conflict chip counts one more, the banner names the tight transfer, and the
stop's editor shows it. Widen the gap to 12:00: it clears.

## Part 4 — Stop, and a held message (~9 files)

**Theme.** Decision 2: while a turn streams the Ask button reads **Stop** (Esc too). Stop ends
the turn and the server returns a proposal from the change calls made so far, through the branch
page turns already use. A message typed during a turn is held, shown with *"Sends when this
answer finishes"*, editable, and sent when the turn ends.

| File | Entry point | Change | Test |
|---|---|---|---|
| `components/assistant/AssistantRail.tsx` | Ask button :871, :883, :898; textarea ~:1365 | Button becomes Stop while `asking`; Esc stops; Enter while asking holds the text and shows the note | `components/assistant/AssistantRail.test.tsx` |
| `components/assistant/useAskThread.ts` | `runAsk` :341; abort ref :220, :372, :476, :559 | `stop()` aborts and keeps the partial proposal event; a held message queue sent on turn end | `components/assistant/useAskThread.stop.test.tsx` **New**; `useAskThread.persistence.test.tsx` |
| `lib/apiClient.ts` | `askAssistant` :2102 | Reads the final partial `proposal` event after an abort | covered by `useAskThread.stop.test.tsx` |
| `server/ai/handleAskRequest.ts` | abort → `recorder.abandon` :1096-1101; `finalOutcome` :1131-1153; page-turn partial inserts :1197-1203 | A board turn's abort emits the buffered commands as a partial proposal; ledger still records `abort`. Verify the final part is emitted when the client drops | `app/api/trips/[tripId]/ask/route.int.test.ts` |
| `components/assistant/ProposalCard.tsx` | `ProposalCard` :163 | A *Stopped early* line on a partial card | `components/assistant/ProposalCard.test.tsx` |
| `apps/web/e2e/m16-assistant.spec.ts` | — | Stop mid-turn keeps a card; a held message sends after | itself, via `test:e2e:ci-like` |

Gate box carried: **[walk] Stop and held message**.

**Preview walk:** on a trip, ask *"plan days 1–5"*. While it streams the button reads *Stop*.
Type *"make it kid friendly"* and press Enter: the note *"Sends when this answer finishes"*
shows. Press Esc: the turn ends with a card holding what it had built, then the held message
sends on its own.

## Part 5 — A waiting proposal is the next turn's draft (~9 files)

**Theme.** Decision 3 (ADR-095 §1). The waiting proposal's commands ride in the ask body as
`draft`; the server applies them to an in-memory copy of the trip before the turn's reads; the
new proposal holds the whole result and replaces the old card, which reads *Replaced* (message
metadata, no migration). No ghosts: part 6.

| File | Entry point | Change | Test |
|---|---|---|---|
| `server/assistant/admission.ts` | `AskRequest` | Optional `draft` (the waiting proposal's commands) | `app/api/trips/[tripId]/ask/route.int.test.ts` |
| `lib/apiClient.ts` | `askAssistant` body at :2114 | Sends `draft` | covered by the hook test |
| `components/assistant/useAskThread.ts` | `runAsk` :341; `isOpenProposal` :135 | Sends the waiting proposal as `draft`; marks the old turn *Replaced* when the new proposal lands | `components/assistant/useAskThread.persistence.test.tsx` |
| `server/ai/handleAskRequest.ts` | :361 (`grant.messages`) | Applies `draft` before reads; the new proposal keeps the draft's changes unless the turn removed them | `app/api/trips/[tripId]/ask/route.int.test.ts` |
| `components/assistant/ProposalCard.tsx` | `ProposalStatus` :21, `ProposalCard` :163 | A `replaced` status, read-only, with no Approve | `components/assistant/ProposalCard.test.tsx` |
| `apps/web/e2e/m16-assistant.spec.ts` | — | A follow-up while a card waits replaces it | itself, via `test:e2e:ci-like` |

Gate box carried: **[walk] Draft, not discard**.

**Preview walk:** ask *"add a museum on day 2 and dinner on day 3"*, and do not approve. Ask
*"make the dinner earlier"*: the first card reads *Replaced*, and the new card has the museum
and the earlier dinner. Approve it: both land.

## Part 6 — A waiting proposal shows on the board (~11 files)

**Theme.** Decision 4 (ADR-095 §3). A new pure mapper turns a proposal into
`SuggestionChange[]`, and `placeGhosts` draws them with the suggestions' code: an added stop
dashed in place, a moved one with a ghost at its destination, a removed one struck through.
Ghosts show by default; an eye toggle on the card hides them; tapping a sentence scrolls to its
ghost. `lib/suggestionOverlay.ts` (`suggestionOverlay` :85, `placeGhosts` :359) is expected not
to change: a change the mapper cannot express through it is a finding, not a second overlay.

| File | Entry point | Change | Test |
|---|---|---|---|
| `lib/proposalGhosts.ts` **New** | `proposalToSuggestionChanges` | Proposal commands → `SuggestionChange[]` (add, move, remove, update) | `lib/proposalGhosts.test.ts` **New** |
| `components/trip/context/TripProvider.tsx` | `placeGhosts(` :985 | Merges the waiting proposal's changes into the ghosts while shown | `components/board/suggestions.test.tsx` |
| `components/assistant/AssistantRail.tsx` | — | Lifts the waiting proposal and its toggle to the provider | `components/assistant/AssistantRail.test.tsx` |
| `components/assistant/ProposalCard.tsx` | `ProposalCard` :163, `proposalWords` :85 | The eye toggle; a sentence tap scrolls to its ghost | `components/assistant/ProposalCard.test.tsx` |
| `components/board/SuggestionReviewList.tsx` | — | Names an assistant proposal's ghost as such | `components/board/suggestions.test.tsx` |
| `apps/web/e2e/suggester.spec.ts` | — | Ghosts on the board before Approve; gone on *Not now* | itself, via `test:e2e:ci-like` |

Gate box carried: **[walk] Preview**.

**Preview walk:** ask *"add a museum on day 2 and dinner on day 3"*. Before approving, the board
shows both as dashed ghosts on their days. Click the eye: they hide; click again: back. Tap the
dinner sentence: the board scrolls to day 3's ghost. *Not now*: the ghosts go. Ask again and
Approve: the ghosts become stops.

## Part 7 — A plan turn plans every day, in order, with times (~12 files)

**Theme.** Decisions 5, 6 and 7 (ADR-095 §4). On a `plan` turn: every activity gets a
`timeWindow`; the planning order (fixed points → main activities → `meal` stops → transit) is
in the instruction; the turn runs in passes with a server coverage check over trip + draft +
buffer; the step budget is 16 (8 for an edit); a turn that stops short names the missing days
and the card offers *Continue with days…*. The model reads `tight-transfer` from part 3, and the draft from part 5 and is
told to fix them before proposing.

| File | Entry point | Change | Test |
|---|---|---|---|
| `server/ai/handleAskRequest.ts` | `MAX_ASK_STEPS` :249 (:353, :1455, `stopWhen` :996/:1595); `wrapUpStep` :781/:924; `instructionBlocks` :2325; "never guess a time" :2393 and :2709; "ONE message" :2430 | Per-task step budget; plan-turn instruction (times, order, passes, fix tight transfers); continue while coverage is missing; missing days on the outcome | `server/ai/surfaceVoice.test.ts`, `server/ai/contextBudget.test.ts` |
| `server/ai/planCoverage.ts` **New** | `missingDays(trip, draft, buffer, scope)` | Days in scope with no timed activity | `server/ai/planCoverage.test.ts` **New** |
| `server/assistant/taskClass.ts` | — | Step budget per task class (`plan` 16, otherwise 8) | `server/assistant/taskClass.test.ts` |
| `server/ai/askIntent.ts` | `classifyAskIntent` :544 | *"Continue with days …"* classifies as `plan` | `server/ai/askIntent.test.ts` |
| `server/ai/writeTools.ts` | `AddActivity` | Plan-turn hint that `timeWindow` is expected (no schema change) | `server/ai/writeTools.test.ts` |
| `components/assistant/ProposalCard.tsx` | `ProposalCard` :163 | *Missing days 12–14* and *Continue with days 12–14* | `components/assistant/ProposalCard.test.tsx` |
| `app/api/trips/[tripId]/ask/route.int.test.ts` | — | A simulated plan turn that stops short reports missing days; one that covers all does not | itself |
| `server/ai/eval/replay.int.test.ts` | — | Replays still pass under the new instruction | itself |

Gate boxes carried: **Times on a plan**, **Every day covered** (offline halves; the live halves
are part 8's eval).

**Preview walk:** create a 5-day trip with *Plan with AI* (the preview's model is simulated
unless `ai-live` is on; say which). The proposal times every stop. With a scope wider than the
turn covers, the card names the missing days and *Continue with days…* sends the next turn.
Server-side, verify with the route integration test's output.

## Part 8 — The eval holds it (~6 files)

**Theme.** Decision 10: plan cases in the live set (a multi-day plan from an empty trip, the
Tokyo brief among them) and grading for: a timed activity every day, lunch and dinner as `meal`
stops on full days, no `tight-transfer` left, the brief's must-dos present, steps and tokens per
turn. **The builder writes cases and grading and runs only the offline tests. Both paid runs
(before, on `main`, and after, on this head) are asked of Mitchell, never run by the builder**;
their results go into the milestone file.

| File | Entry point | Change | Test |
|---|---|---|---|
| `server/ai/eval/live-set.json` | — | New plan cases (Tokyo two weeks with kids, transit only, Kyoto overnight, teamLab, DisneySea; one shorter) | `server/ai/eval/grade.test.ts` (every live-set id has an expectation) |
| `server/ai/eval/cases.ts` | `EvalExpectation` | Fields: per-day timed activity, meals on full days, no tight transfer, must-dos, cost per turn | `server/ai/eval/grade.test.ts` |
| `server/ai/eval/grade.ts` | `grade` :318; proposal counts :79-91 | Grades the new fields, using `detectConflicts` for tight transfers | `server/ai/eval/grade.test.ts` |
| `server/ai/eval/trips.ts` | — | An empty 14-day Tokyo trip fixture | `server/ai/eval/replay.int.test.ts` |
| `server/ai/eval/live.eval.ts` | — | Reports cost per turn for the plan cases | — (paid; Mitchell runs it) |
| `docs/milestones/M68-the-assistant-plans-a-whole-trip.md` | Exit gate | The two runs' results and cost per turn, once Mitchell has run them | — |

Gate boxes carried: **Order of a day**, **Eval**, and the eval halves of **Times on a plan**,
**Every day covered** and **Tight transfers**.

**Preview walk:** nothing on screen. Verify with `grade.test.ts` green and red-first on a removed
expectation, then ask Mitchell for `EVAL_CONFIRM=1 pnpm --filter web eval` on `main` and on the
top head.

## Gate

The milestone's exit gate has 11 boxes (milestone file, *Exit gate*), tracked in part 0's PR
body. E2e boxes read CI on the top part's PR once it is retargeted to `main` and ready
(parts 1, 2, 4, 5 and 6 each extend a spec, run locally only through `test:e2e:ci-like <spec>`).
The eval box reads Mitchell's paid run. The five **[walk]** boxes (asks first, Stop and held
message, draft not discard, preview, drawer) are Mitchell's walk of production after the top PR
merges; *Asks first* is walked on production only. **CI green** is the top part's PR.
