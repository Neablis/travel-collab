// The /ask endpoint's logic (M16, ADR-022) — and, since ADR-033, THE AI route.
// A streaming, multi-turn, tool-using agent that answers questions about a
// trip, PROPOSES changes to it for an editor (M9), and authors one Notebook
// page (ADR-033 Decision 4).
//
// **One door, one grant, chosen from server-resolved facts.** The capability
// boundary a second endpoint used to buy is now a computation: `grantFor` caps
// each tool domain, `toolsFor` filters the registry by it and `minimumRoleFor`
// says what the resulting set requires — all from the guard's answer and from a
// scope the server has VERIFIED, never from a client-supplied field (ADR-033
// Decision 2). The sets are disjoint where it matters: a page turn holds no
// planning write tool, and a planning turn holds no page insert tool, because
// the page surface caps `itinerary` at `read` and does not name `pages` on the
// planning one (assistant/grants.ts).
//
// The turn itself changes nothing. Its write tools collect (writeTools.ts) and
// the loop ends; what goes out on the stream's last chunk is a resolved
// proposal, and the only thing that commits is `handleApplyProposalRequest`
// (`ask/applyProposal.ts`), reached by a human clicking Approve. Rejecting is that handler not
// being called — there is no queued draft anywhere for a reject path to have to
// discard correctly. A composed page is the one exception and is not one: it
// rides the same final chunk, lands in the editor, and the Notebook's existing
// debounced autosave persists it. Nothing here writes a page either.
//
// Why this endpoint and not the command one it replaced: the command endpoint
// derived its user-facing message from the commands it COMMITTED — "so the
// response can never claim an edit the batch didn't make" (planSummary.ts) —
// which is exactly why it could not answer a question. A turn resolving to zero
// commands returned a fixed sentence and the model's own text was discarded
// (ADR-022 §4, amended by ADR-033 Decision 5).
//
// It lives outside app/api/**/route.ts because Next.js's route-shape validation
// only permits HTTP-method exports from a route file, so a function tests
// import directly to inject a model cannot live there.
//
// Every model call still goes through `selectAiModel()` and the `ai-live` kill
// switch — one chokepoint, now with one caller, so nothing can spend without
// the flag (ADR-019's 2026-08-25 amendment).
//
// **Since P3 the turn is orchestration: admission, then build the agent, then
// stream** (ADR-043 decision 3). The thirteen steps that decide who may spend
// the operator's money moved to `assistant/admission.ts` — inside the kernel's
// import wall since P4 — as a declared array of named stages, because the three things that mattered about them were properties of
// their ORDER and were defended by comments rather than by a test. Each of
// those comments moved with its stage.
//
// **Since the 2026-12-27 review this file is only the door's nameplate.** The
// 3,023-line god-file split by entry point into `ai/ask/`, and this module
// re-exports the public names so routes and tests keep one import site:
//
// - `ask/tripTurn.ts` — `handleAskRequest`, the trip turn's orchestration
// - `ask/chatTurn.ts` — the `@assistant` chat door
// - `ask/beyondTrip.ts` — the account and playbook-page doors
// - `ask/applyProposal.ts` — stop, and proposal-apply (the only commit path)
// - `ask/agent.ts` — the one agent construction every door shares
// - `ask/instructions.ts` — all system-prompt construction
// - `ask/streaming.ts` — stream shaping and final-chunk metadata helpers
// - `ask/shared.ts` — budgets, the off-topic reply, the analytics sink
export {
  APPLY_MINIMUM_ROLE,
  ASK_INPUT_TOKEN_CEILING,
  ASK_MINIMUM_ROLE,
  CLASSIFIER_ROUND_TRIPS,
  DEMO_TRIP_UNSUPPORTED_CODE,
  MAX_ASK_STEPS,
  MAX_STEP_OUTPUT_TOKENS,
  OFF_TOPIC_REPLY,
  PAGE_NOT_ON_TRIP_CODE,
  inputTokensSpent,
} from "@/server/ai/ask/shared";
export { handleAskRequest } from "@/server/ai/ask/tripTurn";
export { CHAT_ASK_LIMITED, CHAT_CHANGE_NOT_STORED, chatReplyOf, runChatAskTurn } from "@/server/ai/ask/chatTurn";
export {
  ACCOUNT_OFF_TOPIC_REPLY,
  PLAYBOOK_OFF_TOPIC_REPLY,
  handleBeyondTripAskRequest,
} from "@/server/ai/ask/beyondTrip";
export {
  handleApplyProposalRequest,
  handleStopTurnRequest,
  type ProposalApplyRecord,
  type ProposalApplySink,
} from "@/server/ai/ask/applyProposal";
export {
  accountInstructionBlocks,
  instructionBlocks,
  instructionsFor,
  playbookInstructionBlocks,
  scopeBlock,
  standingOf,
  tripShapeOf,
  turnContextBlocks,
  withTurnContext,
  type PageBrief,
  type TripShape,
  type TripStanding,
} from "@/server/ai/ask/instructions";
