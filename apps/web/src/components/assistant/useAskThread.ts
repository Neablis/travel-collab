"use client";
import { useEffect, useRef, useState } from "react";
import { ASK_ANSWER_PART, AskAnswer, STOPPED_EMPTY } from "@tc/contracts";
import {
  ASK_ABORTED_CODE,
  askAssistant,
  stopAsk,
  type ApiError,
  type AskEvent,
  type AskWhere,
  type AskWireMessage,
  type ProposalDraft,
  withoutRetracted,
} from "@/lib/apiClient";
import { MAX_ASK_MESSAGES } from "@/lib/askLimits";
import { clearAskThread, loadAskThread, saveAskThread } from "@/components/assistant/askThreadStore";
import { SIGNED_OUT_OWNER, ownedAskName } from "@/lib/askOwnership";
import { useKnownSessionUser } from "@/components/account/useSessionUser";
import { offerPaletteCommand, runPaletteCommands } from "./runPaletteCommands";

import { toolNoteLabel, type AssistantTurn } from "./Transcript";

/** The line a turn whose every change was refused ends on: nothing changed, and the server's why. */
export function notAppliedNote(skipped: readonly string[]): string {
  return `\n\nNothing was changed: ${skipped.join(" ")}`;
}

/**
 * The line a turn whose proposal could not be built ends on (KI-2026-09-24-w):
 * the answer stands, and the server's note says the change was never prepared
 * for approval. Text, not a card, because there is nothing to approve.
 */
export function proposalFailedNote(message: string): string {
  return `\n\n${message}`;
}

/**
 * A turn's parts on the wire: its words, and an answer as data beside them
 * (ADR-084 §2). A stored answer this build cannot read is left off, so an old
 * thread costs its data, never the whole request.
 */
function wireParts(text: string, answer: AskAnswer | undefined): AskWireMessage["parts"] {
  const parsed = answer === undefined ? null : AskAnswer.safeParse(answer);
  return [{ type: "text", text }, ...(parsed?.success ? [{ type: `data-${ASK_ANSWER_PART}` as const, data: parsed.data }] : [])];
}

// How long Stop waits for the server to end the turn and send its card before
// it hangs up on it instead. A stopped turn ends at its next await, so this is
// for a server that took the request and then went quiet.
const STOP_GRACE_MS = 8000;

/** Why a reply's page-leaving command waits while a card above is undecided: the card would not come along. */
const CARD_WAITING = "the change above is waiting for you to approve or turn it down";

// One conversation with the assistant, and everything a rail needs to render
// it: the thread, whether a turn is in flight, the error, the simulated badge,
// how many questions are left, and the draft to put back after a rollback.
//
// **It was `TripBoardScreen`'s, and it is here because M14 link 8's second half
// gives the Notebook the same rail.** The board's copy was ~150 lines of
// conversation machinery threaded through a component that is otherwise about a
// plan; a page needed all of it and none of the board. Copying it would have
// meant two thread ceilings, two rollback rules and two definitions of "this
// turn was abandoned" — and the abandonment rule in particular is the kind that
// is subtly wrong in the second copy.
//
// **What stayed behind is what is genuinely the caller's**: which scope a turn
// is about, the refusals that happen BEFORE a turn is posted (the board refuses
// a viewer and refuses while unsent edits are queued), and what to do with an
// event only that surface can act on — a `proposal` for the board, a
// `page-inserts` for a page. Those arrive through `onEvent` below.

/**
 * A caller's hook into the stream, for the events only it can act on.
 *
 * `patchAnswer` edits THIS turn's answer and no other, by id — a stale stream
 * that outlived its turn cannot write into a newer one. It is handed over
 * rather than exposed on the returned object for exactly that reason: outside
 * the turn there is no correct answer to patch.
 */
export type AskEventHandler = (
  event: AskEvent,
  patchAnswer: (fn: (turn: Extract<AssistantTurn, { role: "assistant" }>) => AssistantTurn) => void,
) => void;

/** What the rail shows of a message held for the turn's end, and how it edits it. */
export interface HeldMessage {
  value: { text: string } | null;
  /** Adds to what is held: a second Enter must not throw the first away. */
  hold: (text: string) => void;
  edit: (text: string) => void;
  clear: () => void;
}

export interface AskThread {
  thread: AssistantTurn[];
  asking: boolean;
  askError: string | null;
  /**
   * The server's `code` for that refusal, when it had one.
   *
   * Carried beside the message rather than folded into it because two refusals
   * are not failures and one of them is actionable: M20's `ai-not-entitled`
   * wants an upgrade path, not a red alert, and a surface cannot tell which it
   * has from prose. `null` for a client-side refusal and for any error the
   * server did not code.
   */
  askErrorCode: string | null;
  simulated: boolean;
  asksRemaining: number;
  restoredDraft: string | null;
  /** Drops `restoredDraft` once the rail has it, so the next open does not restore it again. */
  clearRestoredDraft: () => void;
  /** Posts a turn. Deliberately not awaited by callers — see the board's own note. */
  runAsk: (text: string, answer?: AskAnswer) => Promise<void>;
  startNewConversation: () => void;
  /** Aborts the turn in flight and keeps the thread. See the implementation. */
  cancel: () => void;
  /**
   * Ends the turn in flight but keeps what it built (M68 decision 2): the
   * server answers with a proposal from the change calls made so far. Falls
   * back to `cancel` where the server cannot.
   */
  stop: () => void;
  /**
   * The message typed while a turn streams, held here rather than in the rail
   * so it outlives the rail unmounting mid-turn (M68 decision 2).
   */
  heldMessage: HeldMessage;
  /**
   * A refusal the CALLER decided, shown through the same surface as a server
   * error. The board uses it for its two pre-ask refusals; without it those
   * would need their own error channel beside this one, and the rail would
   * have to know which of two errors to render.
   */
  refuse: (message: string) => void;
  /** Edits one turn's proposal by id. Board-only; a page turn has no proposals. */
  patchTurn: (turnId: string, fn: (turn: AssistantTurn) => AssistantTurn) => void;
}

/**
 * The highest turn number in a restored thread.
 *
 * Ids are `u3`/`a4` — a prefix and the shared counter — so a restored
 * conversation ends at some number this session's counter has to start past.
 * Anything unparseable contributes 0, which is the safe direction: it can only
 * make the counter start lower, and the `Math.max` against the live counter is
 * what stops that mattering.
 */
function highestTurnSeq(thread: readonly AssistantTurn[]): number {
  return thread.reduce((highest, turn) => {
    const parsed = Number.parseInt(turn.id.slice(1), 10);
    return Number.isFinite(parsed) && parsed > highest ? parsed : highest;
  }, 0);
}

/**
 * Whether `turn` carries a card still waiting on the person: neither approved
 * nor turned down. A failed apply keeps its Approve, so it is still waiting.
 */
function awaitsDecision(turn: AssistantTurn): boolean {
  return (
    turn.role === "assistant" &&
    turn.proposal != null &&
    turn.proposal.status !== "applied" &&
    turn.proposal.status !== "rejected" &&
    turn.proposal.status !== "replaced"
  );
}

/**
 * The card the next turn takes as its draft (M68 decision 3): the newest one
 * still open for a decision. One mid-apply is left out: its batch is in flight,
 * so a draft carrying it would apply twice.
 */
function waitingDraft(thread: readonly AssistantTurn[]): { turnId: string; draft: ProposalDraft } | undefined {
  for (const turn of [...thread].reverse()) {
    if (turn.role !== "assistant" || turn.proposal == null || !awaitsDecision(turn) || turn.proposal.status === "applying") continue;
    const { commands, inserts } = turn.proposal.proposal;
    return { turnId: turn.id, draft: { commands, inserts } };
  }
  return undefined;
}

/**
 * Conversation `name` as the signed-in user keeps it (`ownedAskName`), or
 * undefined (keep nothing) while who that is is not known yet, or with no
 * session provider above to say. A signed-out visitor's has an owner of its
 * own, so nothing they ask is read back by an account.
 */
export function useOwnedAskName(name: string | undefined): string | undefined {
  const user = useKnownSessionUser();
  if (name === undefined || user === undefined) return undefined;
  if (user === null) return ownedAskName(SIGNED_OUT_OWNER, name);
  return user.id ? ownedAskName(user.id, name) : undefined;
}

export function useAskThread({
  onEvent,
  onTurnEnd,
  errorMessage,
  persistAs: conversation,
  holdsLeaving,
  ...where
}: AskWhere & {
  onEvent?: AskEventHandler;
  /**
   * Called once a turn's request settles — answered, failed, stopped or
   * cancelled. The board re-reads its suggestions here: a planning turn may
   * have stored some (ADR-067) even when no `suggested` event reached it.
   */
  onTurnEnd?: () => void;
  /** How this surface words a transport failure. */
  errorMessage: (error: ApiError) => string;
  /**
   * **Where to keep this conversation across a reload** (M9 design §6), or
   * undefined to keep it only as long as the surface is mounted.
   *
   * Opt-in and NAMED BY THE CALLER, because "which conversation is this?" is a
   * question only the surface can answer. Three surfaces mount this hook and
   * two of them share a `tripId` — a key derived from the hook's own arguments
   * would make the board and a notebook page the same thread, which is exactly
   * the collision a caller-supplied name cannot have by accident.
   *
   * Opt-in rather than on-by-default so a surface that has not thought about
   * what a restored transcript means on it gets the behaviour it has today.
   *
   * Stored under the signed-in user as well (`useOwnedAskName`), which the
   * caller does not spell: two accounts on one browser keep two threads.
   */
  persistAs?: string;
  /**
   * Why the person must not be taken off this page right now, as the end of
   * "I didn't open that notebook, because …", or null. Asked when a reply
   * names somewhere to go. The board answers while its stop editor is open:
   * leaving unmounts the sheet and the fields typed into it. A notebook answers
   * while a turn's inserts wait on its role read (ADR-072 §4).
   */
  holdsLeaving?: () => string | null;
}): AskThread {
  // Stored under the signed-in user, so another account on this browser never
  // gets this conversation back. `persistAs` is the caller's half of the name.
  const persistAs = useOwnedAskName(conversation);
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const [askError, setAskError] = useState<string | null>(null);
  const [askErrorCode, setAskErrorCode] = useState<string | null>(null);
  // The conversation itself, oldest turn first.
  //
  // Client-held (Ruling R1): there is no conversations table and no migration,
  // so this IS the conversation and the whole of it is posted back on every
  // turn. It survives hiding the rail (the holder stays mounted) and dies with
  // the page, which is the honest lifetime for something the server keeps
  // nothing of.
  const [thread, setThread] = useState<AssistantTurn[]>([]);
  const [simulated, setSimulated] = useState(false);
  // The text of a turn that was rolled back, for the rail's composer. See the
  // rollback in `runAsk`.
  const [restoredDraft, setRestoredDraft] = useState<string | null>(null);
  // Turn ids only have to be unique within one thread and stable across
  // re-renders; a counter says so and stays deterministic under test, where
  // `crypto.randomUUID` would not.
  const turnSeq = useRef(0);
  // Held so "New conversation" — and unmounting — can hang up on a turn that
  // is still streaming. Without it the composer stays disabled behind an answer
  // nobody wants, and navigating away mid-answer leaves the read running and
  // its setState firing into a tree that is gone.
  const abort = useRef<AbortController | null>(null);
  // The server's id for the turn in flight, from its first chunk: what Stop names.
  const liveTurnId = useRef<string | null>(null);
  // Set by the first Stop of a turn: a second must not be sent, because the
  // server has already taken the turn and would answer it 404, which reads as
  // "cannot stop" and hangs up on the card the first Stop promised.
  const stopRequested = useRef(false);
  // An object, so the rail's effect can tell one hold from the next by identity
  // and StrictMode's second run cannot send it twice.
  const [held, setHeld] = useState<{ text: string } | null>(null);
  /** The key `thread` is known to belong to; see the save effect below. */
  const savedKey = useRef<string | undefined>(undefined);
  // Runs on unmount only, so it must not be keyed on anything that changes.
  useEffect(() => () => abort.current?.abort(), []);

  // `onEvent` is called from inside a stream that outlives the render it
  // started in. A ref keeps the CURRENT handler without making `runAsk` depend
  // on a callback identity every caller would then have to memoise.
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const onTurnEndRef = useRef(onTurnEnd);
  onTurnEndRef.current = onTurnEnd;
  const errorMessageRef = useRef(errorMessage);
  errorMessageRef.current = errorMessage;
  const holdsLeavingRef = useRef(holdsLeaving);
  holdsLeavingRef.current = holdsLeaving;
  // Read when a reply names somewhere to go, which is mid-stream: the thread
  // as last rendered holds every earlier turn's card and where it stands.
  const threadRef = useRef(thread);
  threadRef.current = thread;

  // **Rehydrated in an effect, not in `useState`'s initialiser.** The
  // initialiser runs during the server render too, where `window` does not
  // exist — and even guarded, it would make the first client render disagree
  // with the server's HTML, which is a hydration mismatch rather than a missing
  // thread. So the surface mounts empty and the conversation arrives one paint
  // later, which is invisible and correct.
  //
  // Keyed on `persistAs`: the name IS the conversation's identity, so a surface
  // that switches conversations replaces the thread rather than keeping the
  // old one. Replacing unconditionally — including with an empty thread — is
  // what makes that one rule instead of two.
  useEffect(() => {
    if (persistAs === undefined) return;
    // **Learning who is signed in is not a switch of conversation.** The name
    // is owned (`useOwnedAskName`), so it only exists once the session read
    // answers, and a question can be asked before it does. That turn is this
    // conversation's: it is kept, in flight or not, with the stored turns put
    // before it under fresh ids (`patchAnswer` targets the live turn's).
    if (savedKey.current === undefined && (threadRef.current.length > 0 || abort.current !== null)) {
      const base = turnSeq.current;
      const earlier = loadAskThread(persistAs).map((turn, i) => ({ ...turn, id: `${turn.role === "user" ? "u" : "a"}${base + i + 1}` }));
      turnSeq.current = base + earlier.length;
      setThread((current) => [...earlier, ...current]);
      return;
    }
    // **A request in flight belongs to the conversation being left.** Its
    // deltas would otherwise keep arriving after the new one is loaded, and
    // `patchAnswer` patches BY ID — a restored `a3` under the new key is a
    // legitimate target for the old turn's `a3`. Clearing the ref is what
    // makes the identity guard in `runAsk` reject them; aborting stops the
    // work as well as the writes. (CodeRabbit, PR #188.)
    abort.current?.abort();
    abort.current = null;
    // **Everything transient belongs to the conversation being left**
    // (CodeRabbit, PR #188). Aborting stops the request; it does not clear what
    // the request already put on screen. Without this, switching trips carried
    // the previous trip's error banner, its "simulated" notice and its restored
    // draft into a conversation that never produced them — and a status still
    // reading "loading" would leave the composer disabled for a request that
    // was cancelled.
    setStatus("idle");
    setAskError(null);
    setAskErrorCode(null);
    setSimulated(false);
    setRestoredDraft(null);
    // The held message was typed into the conversation being left; the rail
    // sends it once `asking` drops, and that would be into the new trip's.
    setHeld(null);
    const stored = loadAskThread(persistAs);
    setThread(stored);
    // The stored ids have to stay unique against the ones this session mints.
    // `nextTurnId` counts from zero, so a restored `u3` and a new `u3` would
    // collide — and `patchAnswer` patches BY ID. Starting the counter past
    // anything restored is what keeps that impossible.
    turnSeq.current = Math.max(turnSeq.current, highestTurnSeq(stored));
  }, [persistAs]);

  const nextTurnId = (prefix: string) => {
    turnSeq.current += 1;
    return `${prefix}${turnSeq.current}`;
  };

  // **Written whenever the thread changes, including mid-stream.**
  //
  // A `status === "loading"` guard was written here first, to save once per
  // TURN rather than once per delta — and then deleted, because no test in this
  // lane can falsify it: `act` batches, so four deltas are one render and one
  // write either way. A claim a test cannot make is a comment with a timer on
  // it (CLAUDE.md rule 3), so what is left is the behaviour that can be
  // asserted. The cost it was guarding is a `JSON.stringify` of at most 40
  // turns; the thing it was giving up is a transcript that survives a reload
  // taken mid-answer, which `storable` settles on the way in exactly as
  // `runAsk` settles a partial failure.
  //
  // **It never REMOVES, and that is what makes the restore above safe.**
  // Effects run in declaration order after a commit, so on first mount the
  // restore schedules its state update and this one then runs against the
  // render's thread, which is still empty. A save that treated empty as "forget
  // this" would delete the stored conversation on the way to showing it — and a
  // tab closed inside that window would lose the thread it was about to show.
  // `saveAskThread` returns on an empty thread for exactly this reason; the
  // first spelling had the removal there and a latch here trying to outrun it,
  // which a mutation test would not let stand.
  useEffect(() => {
    if (persistAs === undefined) return;
    // **The transition render is skipped, and that is the whole fix**
    // (CodeRabbit, PR #188). Effects run in declaration order, so on the
    // render where `persistAs` goes A -> B the restore above has only
    // SCHEDULED its `setThread`: `thread` here is still A's. Writing it
    // stored A's conversation under B's name — and because `saveAskThread`
    // returns early on an empty thread rather than removing, the next save
    // could not undo it. Opening B then showed A's conversation.
    //
    // A ref rather than state: it has to be readable in the same commit the
    // key changed in, which is exactly what state cannot do.
    if (savedKey.current !== persistAs) {
      savedKey.current = persistAs;
      return;
    }
    saveAskThread(persistAs, thread);
  }, [persistAs, thread]);

  const runAsk = async (text: string, answer?: AskAnswer) => {
    // One turn at a time: a second would take over `abort` and strand the
    // first's answer turn pending while its request runs on, billed.
    if (status === "loading") return;
    const userTurn: AssistantTurn = { id: nextTurnId("u"), role: "user", text, ...(answer !== undefined && { answer }) };
    const answerId = nextTurnId("a");
    // `thread` from this render's closure is the thread the user is looking at:
    // only one turn can be in flight (the composer and the suggestion chips are
    // both disabled while asking), so there is no newer one.
    // Only the trip's door takes a draft; the beyond-trip door ignores it, so a
    // card it never carried must not be marked Replaced.
    const waiting = where.tripId === undefined ? undefined : waitingDraft(thread);
    const posted: AskWireMessage[] = [
      ...thread
        // A turn that failed before it produced any text is dropped below, but
        // a partial one is kept — and an empty `parts` array is not a message
        // the server's validator will accept.
        .filter((turn) => turn.text.trim() !== "")
        .map((turn) => ({ id: turn.id, role: turn.role, parts: wireParts(turn.text, turn.role === "user" ? turn.answer : undefined) })),
      { id: userTurn.id, role: "user" as const, parts: wireParts(text, answer) },
    ];
    setThread((current) => [
      ...current,
      userTurn,
      { id: answerId, role: "assistant", text: "", tools: [], pending: true },
    ]);
    setStatus("loading");
    setAskError(null);
    setAskErrorCode(null);
    setSimulated(false);
    // Cleared so a second rollback of the SAME text still re-fires the rail's
    // restore effect — the value has to change for the effect to see it.
    setRestoredDraft(null);

    const controller = new AbortController();
    abort.current = controller;
    liveTurnId.current = null;
    stopRequested.current = false;

    // Only ever touches the one answer turn this call owns, by id.
    const patchAnswer = (fn: (turn: Extract<AssistantTurn, { role: "assistant" }>) => AssistantTurn) =>
      setThread((current) => current.map((t) => (t.id === answerId && t.role === "assistant" ? fn(t) : t)));

    // Accumulated here as well as in the turn, because the rollback below has
    // to know whether ANY text arrived, and `askAssistant` only returns the
    // text when it succeeds.
    let streamed = "";
    // **A turn that changed something is never rolled back** (KI-2026-09-26-r).
    // A page turn can deliver its inserts on a turn that then fails or is
    // stopped; the page has changed, so removing the question and answer —
    // and whatever the page wrote under it — would leave an edit nothing in
    // the chat accounts for, and asking again would insert it twice.
    let delivered = false;
    let stopped = false;
    // This turn's proposal, which reaches the thread through the caller's
    // `onEvent` and so is not in `threadRef` yet when the palette event that
    // follows it in the same chunk arrives.
    let proposed = false;
    let draftDropped = false;
    const result = await askAssistant(
      where,
      posted,
      (event) => {
        // **An abandoned turn stops writing anywhere, including into its
        // caller.** The identity guard below covers the turn's own completion;
        // this is the same rule applied per FRAME, and it is what makes
        // `cancel()` mean something to a surface that acts on events.
        //
        // `askAssistant` stops calling this once the signal aborts, but a frame
        // it has already parsed can still arrive — and a stream abandoned by
        // "New conversation" would otherwise patch text into a thread the user
        // has cleared, and hand `page-inserts` to a page that hung up on it.
        // Cancellation could never close that window from the caller's side,
        // which is why the notebook ALSO guards its insert on whether the page
        // is still being edited: two different questions, both worth asking.
        if (abort.current !== controller) return;
        if (event.type === "text") {
          streamed += event.delta;
          patchAnswer((turn) => ({ ...turn, text: turn.text + event.delta }));
        } else if (event.type === "retract") {
          // The model's note beside a tool call (KI-2026-10-12-e). Gone from the
          // turn, so it is neither saved nor posted back as history.
          streamed = withoutRetracted(streamed, event.text);
          patchAnswer((turn) => ({ ...turn, text: withoutRetracted(turn.text, event.text) }));
        } else if (event.type === "tool") {
          patchAnswer((turn) => ({
            ...turn,
            tools: [...turn.tools, { id: event.toolCallId, label: toolNoteLabel(event.toolName, event.input) }],
          }));
        } else if (event.type === "meta") {
          // Ruling B: read from the response header the server sets, not from a
          // phrase in the model's own answer. It arrives before the first
          // delta, so a turn that dies mid-stream is still badged correctly —
          // which the prose sniff could not do, because the sentence it matched
          // is the LAST one.
          setSimulated(event.simulated);
        } else if (event.type === "turn") {
          liveTurnId.current = event.turnId;
          patchAnswer((turn) => ({ ...turn, serverTurnId: event.turnId }));
        } else if (event.type === "page-inserts") {
          delivered = true;
        } else if (event.type === "stopped") {
          stopped = true;
        } else if (event.type === "missing-days") {
          patchAnswer((turn) => ({ ...turn, missingDays: event.days }));
        } else if (event.type === "draft-dropped") {
          // The server could not carry the waiting card's changes into this
          // outcome, so that card is the only place they live.
          draftDropped = true;
        } else if (event.type === "proposal" || event.type === "suggested") {
          // Only a card waits for Approve, so only a card holds a leaving back.
          if (event.type === "proposal") proposed = true;
          // The new outcome holds the draft's changes, so the card they came
          // from is history. Only on arrival: a turn that proposes nothing
          // leaves the old card waiting.
          if (waiting !== undefined && !draftDropped) {
            setThread((current) =>
              current.map((t) =>
                t.id === waiting.turnId && t.role === "assistant" && t.proposal != null
                  ? { ...t, proposal: { ...t.proposal, status: "replaced" } }
                  : t,
              ),
            );
          }
        } else if (event.type === "not-applied") {
          // Said in the answer itself, after the model's own words — which may
          // well claim the changes were made: the model is told its write calls
          // were collected, and only the final resolve finds the trip refusing
          // them. Text, not a card, because there is nothing to approve.
          patchAnswer((turn) => ({ ...turn, text: `${turn.text}${notAppliedNote(event.skipped)}` }));
        } else if (event.type === "proposal-failed") {
          // KI-2026-09-24-w: the answer streamed, then building the proposal
          // threw. The turn keeps its answer and says the change was never
          // prepared for approval — text, not a card, because there is nothing
          // to approve.
          patchAnswer((turn) => ({ ...turn, text: `${turn.text}${proposalFailedNote(event.message)}` }));
        } else if (event.type === "ask") {
          patchAnswer((turn) => ({ ...turn, widget: { kind: "ask", ask: event.ask } }));
        } else if (event.type === "options") {
          patchAnswer((turn) => ({ ...turn, widget: { kind: "options", options: event.options } }));
        } else if (event.type === "hand-off") {
          patchAnswer((turn) => ({ ...turn, widget: { kind: "handOff", handOff: event.handOff } }));
        } else if (event.type === "palette") {
          // **Where the reply takes you, run by the page's own commands**
          // (ADR-072). Navigation runs now; a change becomes a card that runs
          // on Approve. What could not run is said under the answer, which may
          // well have claimed it went.
          const held = proposed || threadRef.current.some(awaitsDecision) ? CARD_WAITING : (holdsLeavingRef.current?.() ?? null);
          const { notes, awaiting } = runPaletteCommands(event.commands, held);
          const offers = awaiting.map((ref) => ({ id: ref.id, key: offerPaletteCommand(), ...(ref.on !== undefined && { on: ref.on }) }));
          patchAnswer((turn) => ({
            ...turn,
            text: notes.reduce((text, note) => `${text}\n\n${note}`, turn.text),
            ...(offers.length > 0 ? { offers } : {}),
          }));
        }
        // Everything else belongs to whoever mounted this. The board attaches a
        // `proposal` to the answer; a page inserts `page-inserts` into its
        // document. Neither is something a conversation can decide.
        onEventRef.current?.(event, patchAnswer);
      },
      controller.signal,
      waiting?.draft,
    );
    // Before the identity guard: a turn abandoned by `cancel` or "New
    // conversation" may still have stored something server-side.
    onTurnEndRef.current?.();
    // **Identity, not a bare clear.** `abort.current = null` unconditionally
    // meant a turn that had already been abandoned — by "New conversation", or
    // by `cancel` below — could resolve LATER and clear the controller of the
    // turn that replaced it, leaving the new turn uncancellable and letting the
    // dead one's status and rollback write over it. `ComposePanel` guarded this
    // exact way before it retired; the guard did not come across with the
    // machinery. Found by Copilot on PR 139.
    if (abort.current !== controller) return;
    abort.current = null;

    if (result.ok) {
      // A turn the server stopped at its deadline with nothing to show says
      // so, rather than ending on an empty answer that reads as a hang.
      patchAnswer((turn) => ({
        ...turn,
        pending: false,
        text: stopped && streamed === "" && !delivered ? `${turn.text}${STOPPED_EMPTY}` : turn.text,
      }));
      setStatus("idle");
      return;
    }

    // Abandoned by "New conversation": its turn is already gone, and the user
    // asked for it. Not an error.
    if (result.error.code === ASK_ABORTED_CODE) return;

    // A turn that produced no text at all did not happen — drop both halves so
    // the thread stays a conversation rather than accumulating orphan
    // questions, and let the inline error carry the reason. A turn that got
    // PART of an answer out keeps it: the words are on screen already, and
    // deleting them under the user is the worse lie.
    if (streamed !== "" || delivered) {
      patchAnswer((turn) => ({ ...turn, pending: false }));
    } else {
      setThread((current) => current.filter((t) => t.id !== answerId && t.id !== userTurn.id));
      // ...and the question goes back in the composer with it. A refusal the
      // user has to retype reads as the box being broken, and it is the
      // actionable 400s ("your message must be 4000 characters or fewer") that
      // make this more than a nicety: being told to shorten a message you can
      // no longer see is not actionable.
      setRestoredDraft(text);
    }
    setStatus("error");
    setAskError(errorMessageRef.current(result.error));
    setAskErrorCode(result.error.code ?? null);
  };

  const startNewConversation = () => {
    abort.current?.abort();
    abort.current = null;
    // **Forgotten, not just emptied**, and this is the only thing that forgets:
    // the save effect never removes (see its own note), so without this line a
    // "New conversation" would clear the screen and leave the old thread in
    // storage to come back on the next reload.
    if (persistAs !== undefined) clearAskThread(persistAs);
    setThread([]);
    setStatus("idle");
    setAskError(null);
    setAskErrorCode(null);
    setSimulated(false);
    setRestoredDraft(null);
    setHeld(null);
  };

  /**
   * Hang up on the turn in flight, keeping the thread.
   *
   * Distinct from `startNewConversation`, which also empties it. A caller needs
   * this when the SURFACE goes away but the conversation has not: closing the
   * rail, or leaving Editing on a notebook page. Without it the request kept
   * streaming and its `page-inserts` still reached the editor — writing into a
   * document the user had just put back into Reading, and autosaving it.
   * Found by Copilot and CodeRabbit on PR 139.
   *
   * The pending answer is marked settled as well as aborted: the early return
   * in `runAsk` means nothing else will, and a thread reopened later would
   * otherwise show a turn that streams forever.
   */
  const cancel = () => {
    if (abort.current === null) return;
    abort.current.abort();
    abort.current = null;
    setThread((current) =>
      current.map((t) => (t.role === "assistant" && t.pending ? { ...t, pending: false } : t)),
    );
    setStatus("idle");
  };

  /**
   * **Stop is a request, not a hang-up** (M68 decision 2). A dropped connection
   * has nowhere to carry the proposal the server builds from what the turn had
   * collected, so the server is asked to end the turn and the same response is
   * read to its end, `abort` part and proposal included. Only where that cannot
   * be done — the turn's id never arrived, the server is not holding that turn,
   * or it does not answer within `STOP_GRACE_MS` — does this hang up, which
   * keeps the words and loses the card, as Stop always did.
   */
  const stop = () => {
    const controller = abort.current;
    if (controller === null) return;
    const turnId = liveTurnId.current;
    if (turnId === null || where.tripId === undefined) return cancel();
    if (stopRequested.current) return;
    stopRequested.current = true;
    const hangUp = () => {
      if (abort.current === controller) cancel();
    };
    setTimeout(hangUp, STOP_GRACE_MS);
    void stopAsk(where.tripId, turnId).then((result) => {
      if (!result.ok) hangUp();
    });
  };

  const refuse = (message: string) => {
    setStatus("error");
    setAskError(message);
    // A client-side refusal has no server code, and clearing it is what stops
    // a stale `ai-not-entitled` from turning the next unrelated refusal into an
    // upgrade prompt.
    setAskErrorCode(null);
    setSimulated(false);
  };

  const patchTurn = (turnId: string, fn: (turn: AssistantTurn) => AssistantTurn) =>
    setThread((current) => current.map((t) => (t.id === turnId ? fn(t) : t)));

  // The server refuses a body over `MAX_ASK_MESSAGES` with a 400, so this is
  // counted from the SAME filter `runAsk` applies when it builds `posted` — a
  // turn with no text is not on the wire — and the two cannot disagree about
  // what the server will see. Each answered question adds two messages, so
  // `(cap − posted + 1) / 2` is what is left: at 39 posted, one more question
  // fits (40) and none after it.
  const postedThreadLength = thread.filter((turn) => turn.text.trim() !== "").length;
  const asksRemaining = Math.max(0, Math.floor((MAX_ASK_MESSAGES - postedThreadLength + 1) / 2));

  return {
    thread,
    asking: status === "loading",
    askError: status === "error" ? askError : null,
    askErrorCode: status === "error" ? askErrorCode : null,
    simulated,
    asksRemaining,
    restoredDraft,
    clearRestoredDraft: () => setRestoredDraft(null),
    runAsk,
    startNewConversation,
    cancel,
    stop,
    heldMessage: {
      value: held,
      hold: (text) => setHeld((current) => ({ text: current === null ? text : `${current.text} ${text}` })),
      edit: (text) => setHeld({ text }),
      clear: () => setHeld(null),
    },
    refuse,
    patchTurn,
  };
}
