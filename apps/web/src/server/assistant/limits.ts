// Request-size ceilings for the AI entry point.
//
// Extracted here when there were two endpoints, rather than declared twice:
// two doors spending the same key off two copies of the literal 4000 was
// exactly the drift that produced KI-67, and the second copy is the one nobody
// remembers to change. ADR-033 Decision 4 left one door, and these stay in
// their own module anyway — `handleAskRequest` is not the only reader
// (`apiClient` mirrors nothing, but the caps are quoted in the route's error
// strings), and a ceiling is easier to find by name than inside a 700-line
// handler.

// Ceiling on a single prompt (security review 2026-08-28, H1). The prompt is
// re-sent to the provider on EVERY step alongside the whole envelope, so its
// cost is multiplied by the step budget — an unbounded prompt was an unbounded
// bill on someone else's key. 4,000 characters is ~1k tokens: several
// paragraphs, well past any real "plan me a week in Rome", and small enough
// that many steps of it is not the dominant term next to the envelope itself.
export const MAX_PROMPT_CHARS = 4000;

// /ask is multi-turn, so the same reasoning applies to the THREAD, not just to
// the newest message: every prior turn is re-sent on every step of every
// subsequent turn. Two more ceilings follow from that.

// Turns kept in one thread — see `@/lib/askLimits` for the number and the
// reasoning. Re-exported here so both AI entry points still read their ceilings
// from one import.
//
// It lives in `src/lib` rather than here because the CLIENT has to know it too:
// this cap was a server 400 with no counterpart in the rail, so the 41st message
// failed the turn with "a thread may hold at most 40 messages" and nothing on
// screen said that New conversation was the way out (final branch review,
// 2026-08-29, finding 2). `src/lib` is the one place UI and server may share a
// value — the same split `authConfig.ts` uses, and for the same reason.
export { MAX_ASK_MESSAGES } from "@/lib/askLimits";

// Total serialized request body. `MAX_PROMPT_CHARS × MAX_ASK_MESSAGES` alone
// would permit 160 KB of text plus every message's parts scaffolding, and the
// per-message cap says nothing about a thread padded with thousands of empty
// parts. Measured on the raw body, before parsing, so a hostile body is
// refused without ever being deserialized.
export const MAX_ASK_BODY_BYTES = 128 * 1024;

// Playbook days one proposal may carry (ADR-042 Decision 1).
//
// "One day per turn" is prompt-only — a sentence in `insert_playbook_day`'s
// description — and `/ask/apply` is authenticated but otherwise untrusted: a
// 128 KiB body holds thousands of `{"savedDayId":"…"}` entries, and
// `commitProposal` does one sequential `readableSavedDay` per id and expands
// each into commands. Unbounded batch, unbounded round trips.
//
// Eight, which was `MAX_ASK_STEPS` (handleAskRequest.ts) when it was set: the
// most times a model could legitimately call the tool in one turn is once per
// step. A plan turn may now take up to 12 steps, sized by `planStepBudget` (M68
// decision 6), and eight stays as a deliberate cap: a plan turn writes its
// days, it does not insert a dozen playbook days. It is deliberately far above
// the ONE the instruction asks for — this is a blast-radius ceiling, not a second copy of the prompt's rule.
export const MAX_PROPOSAL_INSERTS = 8;

// Changes one waiting card may carry back as the next turn's draft (M68
// decision 3). A plan turn proposes a few dozen (a 14-day trip at six stops a
// day is 84 adds), and the 128 KiB body cap already bounds the bytes; this
// bounds the dry run, which is one `decideTripCommand` per command.
export const MAX_DRAFT_COMMANDS = 400;

// Distinct days `read_day` may return in full across ONE turn (2026-10-10).
//
// `MAX_READ_DAYS` caps a call at five, but calls in one step run in parallel,
// so the per-call cap never bounded a turn: a 100-day trip read whole is ~44k
// tokens (~160k at 366 days, `tripDetailFactory`, 6 stops a day) and every
// later step re-sends it. Fifteen is three full calls — the Japan fixture is
// 14 days (ADR-030), so a trip of the size this product is mostly used for can
// still be read end to end — and a question that needs more than fifteen days'
// stops is one to answer from `read_trip`'s overview and `find_days`, or to
// narrow with the user. `newDayReadBudget` (deps.ts) keeps the count.
export const MAX_DAYS_READ_PER_TURN = 15;

// Chat messages `read_chat` returns when the model leaves `limit` unset, and
// the most it returns whatever it asks for (M52 decision 18). Named here so the
// numbers can be tuned without touching the tool (Mitchell, 2026-10-22: "keep
// in a config to play with"). Twenty is a conversation's last few exchanges,
// the span in which "can you fix this problem?" names its problem; the ceiling
// bounds how many messages one call re-sends on every later step, as the day
// cap above does.
export const CHAT_CONTEXT_MESSAGES = 20;
export const MAX_CHAT_MESSAGES_READ = 50;

// Characters of one chat message `read_chat` returns, the rest cut at an
// ellipsis. The ceiling above bounds the count only, and a message may be
// `CHAT_MESSAGE_MAX` (4,000) long: any member, free or not, could swell the
// readout to 200k characters, re-sent on every later step of the asker's paid
// turn. A thousand is longer than nearly anything people say to each other.
export const MAX_CHAT_CHARS_PER_MESSAGE = 1000;
