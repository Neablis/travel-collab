"use client";

import { useState, type ReactNode } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { TypingDots } from "@/components/ui/typing-dots";
import { cn } from "@/lib/cn";
import { useExitPresence } from "@/lib/useExitPresence";
import type { AskAnswer, AssistantSuggested } from "@tc/contracts";
import { CommandCard, MissingDays, ProposalCard, type PaletteOffer, type ProposalState, type ProposalUndo } from "./ProposalCard";
import { SuggestedNote, suggestedWords } from "./SuggestedNote";
import { TurnWidget, type OnAnswer, type TurnWidgetState } from "./TurnWidget";

/** The id an answer names a widget by; a hand-off is never answered. */
function widgetIdOf(widget: TurnWidgetState): string {
  return widget.kind === "ask" ? widget.ask.id : widget.kind === "options" ? widget.options.id : "";
}

/** One line of "showing its work" — a tool call, rendered as a sentence. */
export type ToolNote = { id: string; label: string };

/**
 * A turn in the conversation. Client-held: there is no conversations table and
 * no migration in this plan (Ruling R1), so this array IS the thread — it is
 * posted back in full on every turn and lives only as long as the board screen
 * is mounted.
 */
export type AssistantTurn =
  | {
      id: string;
      role: "user";
      text: string;
      /** What they picked, when this turn answers a question or a card (ADR-084): sent as data, never parsed from `text`. */
      answer?: AskAnswer;
    }
  | {
      id: string;
      role: "assistant";
      text: string;
      tools: ToolNote[];
      pending: boolean;
      /**
       * The server's id for this turn (M57), once the final chunk carried it:
       * the key of its ledger rows, so an outcome later (a proposal applied)
       * can name the turn it came from. Not the client `id` above.
       */
      serverTurnId?: string;
      /**
       * The turn's proposal, once the stream's final chunk carried one (M9).
       * Optional rather than a third union member: a proposal belongs TO an
       * answer — the prose above it says what would change and the card is
       * where it is decided — and splitting them would let a transcript render
       * one without the other.
       */
      proposal?: ProposalState | null;
      /**
       * Where a turn of several changes went instead of a card: one stored
       * suggestion on the board (ADR-067). A turn carries this or a proposal,
       * never both — the stream's final chunk is one or the other.
       */
      suggested?: AssistantSuggested | null;
      /**
       * The palette commands the reply named that wait for Approve (ADR-072
       * §4), each drawn as its own card. Beside a proposal rather than in it:
       * they change the app, not the trip, and nothing about them is undone by
       * History.
       */
      offers?: PaletteOffer[];
      /**
       * The question, cards or hand-off the turn ended in (ADR-084), once
       * the final chunk carried one. One per turn, like the proposal.
       */
      widget?: TurnWidgetState | null;
      /**
       * The days a plan turn ended without a timed activity (M68 decision 6),
       * from the final chunk. Offered as *Continue with days…* while this is
       * the thread's latest answer.
       */
      missingDays?: number[];
    };

/**
 * A tool call, said in one line. The full tool output is on the wire (a
 * trip-scoped `read_trip` on a 14-day trip is ~1.5 KB of JSON) and none of it
 * belongs on screen: the point of showing tool calls at all is that a
 * conversation which silently pauses for four seconds reads as broken, and one
 * quiet sentence fixes that where a JSON dump would replace it with a
 * different kind of broken.
 *
 * Day numbers arrive from the tools 1-based already (`readTools.ts` converts
 * once, server-side) — nothing here adds one.
 *
 * `read_day`'s `days` field is a bare number OR a list (`readTools.ts`'s
 * `ReadDayInput`) — a real model asking for several days in the ONE call this
 * whole change exists to make possible still deserves a note that says so,
 * rather than falling through to the single-day label or the empty one.
 */
function readDayNumbers(value: unknown): number[] | undefined {
  if (typeof value === "number") return [value];
  if (Array.isArray(value) && value.every((v) => typeof v === "number")) return value as number[];
  return undefined;
}

export function toolNoteLabel(toolName: string, input: unknown): string {
  const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : undefined;
  const day = typeof record?.day === "number" ? record.day : undefined;
  const onDay = typeof day === "number" ? ` on day ${day}` : "";
  switch (toolName) {
    case "read_trip":
      return "Read the trip";
    case "read_day": {
      const days = readDayNumbers(record?.days);
      if (days === undefined) return "Checked the day you're looking at";
      return days.length === 1 ? `Checked day ${days[0]}` : `Checked days ${days.join(", ")}`;
    }
    case "read_playbook":
      // A real tool (`server/assistant/tools/playbook.ts`): reading the
      // playbook a suggestion comes from, as the homepage example's turn does.
      return "Checked the playbook";
    case "find_free_time":
      return `Looked for free time${onDay}`;
    default:
      // The write tools (M9) are the DERIVED planning tools, so their names are
      // the `BatchableCommand` type literals — PascalCase, where every read
      // tool is snake_case. That is the actual naming convention of the two
      // families (assistant/tools/planning.ts vs read.ts), not a guess about this
      // one string, and it means a thirteenth command reads correctly here
      // without a second manifest to update. What the change IS belongs on the
      // proposal card underneath, which describes the resolved command; this
      // line only exists so the pause while the model drafts does not read as
      // the conversation having stopped.
      if (/^[A-Z]/.test(toolName)) return "Drafted a change";
      // A read tool this build has never heard of still gets a civil sentence
      // rather than a blank line.
      return `Used ${toolName.replace(/_/g, " ")}${onDay}`;
  }
}

/**
 * What a screen reader is told, and when.
 *
 * The transcript itself is NOT a live region. It used to be: `role="log"
 * aria-live="polite"` wrapped text that mutates on every streamed delta, with a
 * nested `role="status"` interleaved among the turns. A polite region
 * re-announces its changed contents, so a growing answer was read out again
 * from the top on every token — worse than no live region at all, because it
 * buries whatever the user was actually listening to (final branch review,
 * 2026-08-29, finding 4, rated above where it was first filed).
 *
 * So: announce turn BOUNDARIES and completion, never deltas. This returns one
 * of a small set of strings, and — the load-bearing part — the two "in
 * progress" strings are CONSTANTS. A turn that has streamed nine words and one
 * that has streamed nine hundred produce the same announcement, so nothing is
 * re-announced while it is still arriving. The finished answer is announced
 * exactly once, when it is finished and worth hearing.
 */
function announcementFor(turns: readonly AssistantTurn[], chat: boolean): string {
  const last = turns[turns.length - 1];
  if (last === undefined || last.role !== "assistant") return "";
  if (last.pending) {
    // The chat look's typing row is its own labelled status (§35.8).
    if (chat) return "";
    return last.text === "" && last.tools.length === 0 ? "Thinking…" : "Writing the answer…";
  }
  if (last.text === "") return "";
  const proposal =
    last.proposal != null && last.proposal.status === "pending"
      ? " A suggested change is waiting below — make it, or leave it as it is."
      : last.suggested != null
        ? ` ${suggestedWords(last.suggested)}`
        : "";
  return `Answer: ${last.text}${proposal}`;
}

/**
 * **How it got there, as one line until asked** (design §2b, SPEC §30.5).
 *
 * The tool notes used to be a flat, always-visible list above every answer.
 * Collapsed, they are `"<n> steps · <the last one>"` behind a disclosure.
 *
 * **The summary is derived, not captured, and that is load-bearing.** These
 * lines are the visible "something is happening" during a stream — the whole
 * reason they exist is that a conversation which silently pauses for four
 * seconds reads as broken. Collapsed to a snapshot taken when the first step
 * arrived, streaming would look stalled again in a new way. Reading
 * `tools[tools.length - 1]` on every render is what keeps the line moving.
 *
 * **The bordered container stays.** §30.5 is explicit that this is a
 * disclosure, not a third voice, and the border is what says so.
 *
 * No `role` and no live region: a second one nested inside the log is finding 4
 * of the 2026-08-29 branch review, and `aria-expanded` on a real button is
 * already the whole announcement a screen reader needs here.
 *
 * The list rises in and sinks out (M54): `listed` outlives `open` by the exit,
 * so the summary says "closed" at once while the list is still leaving, inert.
 */
function ToolSteps({
  tools,
  still = false,
  rise = !still,
  forceOpen = false,
}: {
  tools: readonly ToolNote[];
  still?: boolean;
  rise?: boolean;
  forceOpen?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [listed, setListed] = useState(false);
  const steps = useExitPresence<HTMLUListElement>();
  const last = tools[tools.length - 1];
  if (last === undefined) return null;
  const toggle = () => {
    if (open) {
      setOpen(false);
      steps.exit(() => setListed(false));
      return;
    }
    // Also what lets the next close run: the hook keeps a finished exit until
    // it is cancelled.
    steps.cancel();
    setOpen(true);
    setListed(true);
  };

  const summary = (
    <>
      <span>
        {open
          ? "Hide how it got there"
          : `${tools.length} ${tools.length === 1 ? "step" : "steps"} · ${last.label}`}
      </span>
      <span aria-hidden>{open ? "⌃" : "⌄"}</span>
    </>
  );
  // `h-auto` undoes `sm`'s fixed height so a wrapped summary grows instead of
  // spilling; `px-0` keeps the label flush with the list it reveals, so
  // expanding does not shift the text sideways.
  const look = "h-auto w-full justify-between gap-2 px-0 text-left text-xs font-normal";
  return (
    <div data-rise-in={rise ? "" : undefined} className="rounded-md border border-hairline px-2.5 py-1.5">
      {still ? (
        // A picture of the disclosure, closed so the moment keeps to its
        // frame: no button, and out of hit-testing so its hover colour never
        // shows. `forceOpen` draws the list under the closed-form summary
        // instead, for a picture that has the frame to fill.
        <span className={cn(buttonVariants({ variant: "ghost", size: "sm" }), look, "pointer-events-none cursor-default")}>{summary}</span>
      ) : (
        <Button variant="ghost" size="sm" aria-expanded={open} onClick={toggle} className={look}>
          {summary}
        </Button>
      )}
      {(still ? forceOpen : listed) && (
        <ul
          ref={steps.ref}
          {...(still ? {} : { "data-motion": "rise", "data-state": "open" })}
          className="mt-1.5 flex flex-col gap-0.5"
        >
          {tools.map((tool) => (
            <li key={tool.id} className="text-xs text-slate">
              {tool.label}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Whether this turn opens a run of assistant turns — where a chat shows who is talking. */
function startsRun(turns: readonly AssistantTurn[], index: number): boolean {
  return turns[index]?.role === "assistant" && turns[index - 1]?.role !== "assistant";
}

/**
 * **Cass's face, once per run** (SPEC §35.8). The column is always there, so
 * the later turns in a run indent under the first one, the way any chat lines
 * up a burst of messages under one avatar.
 *
 * The ‖ is the product's own mark in miniature, and the dot says someone is
 * there. `aria-hidden`: the name beside it is text, and says it better.
 */
function CassMark({ show }: { show: boolean }) {
  return (
    <span className="flex w-a-mark shrink-0 justify-center pt-px">
      {show && (
        <span
          aria-hidden
          data-testid="cass-mark"
          className="relative grid size-a-mark place-items-center rounded-full bg-brand"
        >
          <span className="flex h-3.25 gap-0.75">
            <span className="w-0.75 rounded-a-bar bg-surface" />
            <span className="w-0.75 rounded-a-bar bg-surface" />
          </span>
          <span className="absolute -right-px -bottom-px size-2.25 rounded-full border-2 border-surface bg-success" />
        </span>
      )}
    </span>
  );
}

/** The name line: who, and what they are for. */
function CassName() {
  return (
    <span className="flex items-baseline gap-1.75">
      <span className="text-sm font-semibold text-ink">Cass</span>
      <span className="text-xs text-slate">Trip planner</span>
    </span>
  );
}

/**
 * **This component does not scroll.** It has no scrollport — its consumers do
 * (`AssistantRail`'s `overflow-y-auto` column, and the New-trip sheet's
 * thread). It used to call `scrollIntoView({ block: "end" })` on a trailing
 * div, which moves EVERY scrollable ancestor rather than the intended one:
 * banned repo-wide by SPEC §30.6, and KI-2026-09-13-a was a bug in that
 * family. Pinning is `usePinToBottom`, called by whoever owns the scrollport.
 */
export function Transcript({
  turns,
  onApproveProposal = () => {},
  onRejectProposal = () => {},
  approvalBlockedReason = null,
  onUndoProposal,
  undoFor,
  touch = false,
  onGlance,
  renderTurnFooter,
  look = "prose",
  example = null,
  onAnswer,
  answering = false,
  onContinueDays,
}: {
  turns: AssistantTurn[];
  /** Commits the turn's proposal as one atomic batch. Keyed by turn id. */
  onApproveProposal?: (turnId: string) => void;
  /** Discards it. Nothing is sent — see ProposalCard's `rejected` state. */
  onRejectProposal?: (turnId: string) => void;
  /**
   * Why approving is unavailable right now, or `null`. Read once for every
   * card: the two reasons (view-only access, unsent edits still queued) are
   * properties of the board, not of a proposal.
   */
  approvalBlockedReason?: string | null;
  /** Undoes an applied card's change. Keyed by turn id, like the other two. */
  onUndoProposal?: (turnId: string) => void;
  /**
   * Whether an applied card may still offer Undo — a fact about the TRIP's
   * history, which this component does not hold (`proposalUndoFor`).
   */
  undoFor?: (state: ProposalState) => ProposalUndo | null;
  /** The phone sheet: the cards take §35.9's 44px targets there. */
  touch?: boolean;
  /** Puts the phone's sheet away so a proposal's ghost on the board can be seen; see `ProposalCard`. */
  onGlance?: () => void;
  /**
   * **An optional slot under each turn, whose contents this component never
   * learns about.** The New-trip flow needs a "Change" control under every
   * answered turn; "Change" has no meaning in the assistant panel (design §3),
   * so the shared component takes a render prop instead of the word.
   *
   * Optional, and `AssistantRail` passes nothing — it renders exactly as before.
   */
  renderTurnFooter?: (turn: AssistantTurn) => ReactNode;
  /**
   * **Which of the two transcript treatments to draw** (SPEC §31.1).
   *
   * `"prose"` is §30.5 and the default: no containers anywhere, the two voices
   * told apart by type. It is what the desktop panel and the phone Ask sheet
   * use, and passing nothing keeps them byte-identical to before this prop
   * existed.
   *
   * `"chat"` is the new-trip sheet, and only that. The divergence is decided
   * rather than accidental: there, half the transcript is two- and three-word
   * answers, and at that length a left-ruled quote is indistinguishable from a
   * caption. So the reader's turns become right-aligned bubbles and the
   * assistant gains a mark. §31.1 is explicit that this does NOT spread to the
   * other two surfaces.
   */
  look?: "prose" | "chat";
  /**
   * A conversation shown, not had: the front door's canned example (M51), a
   * picture whose controls are drawn but not there (Mitchell's walk of PR
   * 514: *"I don't think it makes sense for the assistant preview buttons to
   * be clickable"*). It says where its suggestions are decided, since no trip
   * header is on that page; it draws each turn's steps open when `stepsOpen`
   * is set, so the panel fills its frame and the suggestions land near its
   * foot (Mitchell, 2026-10-21 — a reversal of the PR 514 walk, which had
   * them closed: *"Unexpand the 'Hide how it got there'"*); without it the
   * steps stay closed as their one-line summary, so the moment keeps to its
   * frame; and it announces nothing, since nobody asked.
   */
  example?: { review: string; stepsOpen?: boolean } | null;
  /** Sends an answer to a question or a card the assistant ended on (ADR-084). Without it they are drawn, not sendable. */
  onAnswer?: OnAnswer;
  /** True while an answer cannot be sent: a turn in flight, or the composer's own gates shut. */
  answering?: boolean;
  /** Sends *Continue with days…* for the days the latest plan turn left. Without it the note is not drawn. */
  onContinueDays?: (days: number[]) => void;
}) {
  const chat = look === "chat";
  // The turns there when the thread was first shown. Each turn rises in as it
  // arrives (M54 decision 13), and opening on a restored thread is not an
  // arrival (PR 605 review). The exchange still being had is: a first question
  // is what mounts this. Two edges are accepted, since telling them apart
  // needs state from above: reopened mid-answer, that exchange rises a second
  // time; and history restored after the first question mounts this (an ask
  // before the session name resolves) rises in at once above it.
  const [shown] = useState(() => {
    const asked = turns.map((turn) => turn.role).lastIndexOf("user");
    const asking = turns.slice(asked + 1).some((turn) => turn.role === "assistant" && turn.pending);
    return new Set(turns.slice(0, asking ? Math.max(asked, 0) : turns.length).map((turn) => turn.id));
  });
  // A picture holds still.
  const rises = (turn: AssistantTurn) => example === null && !shown.has(turn.id);
  // The questions and cards a later turn already answered, which stay on
  // screen and can no longer be sent.
  const answered = new Set(turns.flatMap((turn) => (turn.role === "user" && turn.answer ? [turn.answer.answeredAsk] : [])));
  return (
    <>
      {/* `aria-live="off"` is explicit and load-bearing: `role="log"` carries
          an IMPLICIT polite live region, so leaving the attribute off would
          not turn the announcements off — only stop saying so. The one region
          that does announce is below, outside the mutating content. */}
      <div
        role="log"
        aria-label="Conversation"
        aria-live="off"
        className={chat ? "flex flex-col gap-a-turn-chat" : "flex flex-col gap-a-turn"}
      >
      {turns.map((turn, index) =>
        turn.role === "user" ? (
          // **No bubble** (design §2a, SPEC §30.5). A 2px rule and an indent,
          // not a filled box — and not right-aligned either, because a rule on
          // the left of a right-aligned block points at nothing.
          //
          // The bubble was `rounded-md bg-brand-tint … text-ink`, and removing
          // it is what the colour contract above `--color-a-you-ink` exists
          // for: ink that was legible ON the fill has to stay legible on the
          // panel once the fill is gone. `transcriptLook.test.ts` measures
          // that under Ledger, the only look (§35.1), rather than trusting
          // this comment.
          //
          // No max-width utility: an arbitrary Tailwind value trips the design
          // wall (scripts/check-color-wall.mjs), and the rail is 356px wide —
          // the column's own sizing is the cap.
          chat ? (
            // **§31.1 — a right-aligned bubble, and the notch marks the side.**
            // This is the one surface that keeps a filled message box; the
            // theme contract below still forbids looks from adding one to the
            // prose treatment, which is what `transcriptLook.test.ts` measures.
            <div key={turn.id} data-rise-in={rises(turn) ? "" : undefined} className="flex flex-col items-end gap-1">
              <p className="max-w-a-you rounded-a-bubble border border-hairline bg-moss px-a-bubble-x py-a-bubble-y text-right text-a-chat leading-a-you text-ink">
                {turn.text}
              </p>
              {renderTurnFooter?.(turn)}
            </div>
          ) : (
          <div key={turn.id} data-rise-in={rises(turn) ? "" : undefined} className="flex flex-col gap-1.5">
            <p className="border-l-2 border-a-you-rule pl-a-indent text-sm leading-a-you text-a-you-ink">
              {turn.text}
            </p>
            {renderTurnFooter?.(turn)}
          </div>
          )
        ) : chat && turn.pending ? (
          // **Cass is typing** (SPEC §35.8, M27 D14). The new-trip script is
          // local, so this is a beat, not latency — see `NewTripWizard`. A
          // `status` of its own, labelled, because it is the one thing on
          // screen saying why the dock went away; the sr-only announcer below
          // stays quiet for it rather than saying the same thing twice.
          <div key={turn.id} data-rise-in={rises(turn) ? "" : undefined} className="flex gap-2">
            <CassMark show={startsRun(turns, index)} />
            <div className="flex min-w-0 max-w-a-asst flex-col gap-1">
              {startsRun(turns, index) && <CassName />}
              <span
                role="status"
                aria-label="Cass is typing"
                className="inline-flex items-center gap-2 py-1.5 text-a-note text-slate"
              >
                <TypingDots />
                {turn.text}
              </span>
            </div>
          </div>
        ) : (
          <div key={turn.id} data-rise-in={rises(turn) ? "" : undefined} className={chat ? "flex gap-2" : "flex flex-col gap-1.5"}>
            {chat && <CassMark show={startsRun(turns, index)} />}
            <div className={chat ? "flex min-w-0 max-w-a-asst flex-col gap-1" : "contents"}>
            {chat && startsRun(turns, index) && <CassName />}
            <ToolSteps tools={turn.tools} still={example !== null} rise={rises(turn)} forceOpen={example?.stepsOpen ?? false} />
            {turn.text !== "" && (
              // `whitespace-pre-wrap`: the answer arrives as one text part
              // whose deltas concatenate with their spacing intact. Rendering
              // each delta as its own paragraph would break sentences in half.
              //
              // No container at all (§2a) — it already had none, so this is a
              // type change rather than a structural one: 14px/1.65 in place of
              // `text-sm leading-relaxed`.
              <p className="whitespace-pre-wrap text-base leading-a-asst text-a-asst-ink">
                {turn.text}
              </p>
            )}
            {turn.proposal != null && (
              <ProposalCard
                state={turn.proposal}
                onApprove={() => onApproveProposal(turn.id)}
                onReject={() => onRejectProposal(turn.id)}
                disabled={approvalBlockedReason !== null}
                disabledReason={approvalBlockedReason}
                touch={touch}
                {...(onGlance === undefined ? {} : { onGlance })}
                undo={undoFor?.(turn.proposal) ?? null}
                {...(onUndoProposal === undefined ? {} : { onUndo: () => onUndoProposal(turn.id) })}
                rise={rises(turn)}
              />
            )}
            {turn.suggested != null && (
              <SuggestedNote suggested={turn.suggested} hint={example?.review} still={example !== null} rise={rises(turn)} />
            )}
            {/* Only the thread's latest answer can be continued: an older one's days have since been asked for or not. */}
            {turn.missingDays !== undefined && onContinueDays !== undefined && turns.at(-1) === turn && (
              <MissingDays days={turn.missingDays} onContinue={onContinueDays} disabled={answering} rise={rises(turn)} />
            )}
            {/* Its own decision and its own handler, held beside the palette
                registry, so no surface has to wire an Approve for it. */}
            {turn.offers?.map((offer) => <CommandCard key={offer.key} offer={offer} touch={touch} rise={rises(turn)} />)}
            {turn.widget != null && (
              <TurnWidget
                widget={turn.widget}
                answered={answered.has(widgetIdOf(turn.widget))}
                busy={answering}
                {...(turn.serverTurnId === undefined ? {} : { turnId: turn.serverTurnId })}
                {...(onAnswer === undefined ? {} : { onAnswer })}
              />
            )}
            {/* Visible only, and no `role` — a second live region nested
                inside the log is what finding 4 was about. Once text is
                arriving the text IS the progress indicator, so this drops away
                rather than becoming an `sr-only` duplicate of it. The dots run
                beside the newest step, so the line moves on with each one
                (M54 decision 13). */}
            {turn.pending && turn.text === "" && (
              <p className="flex items-center gap-2 text-xs text-slate">
                <TypingDots size="sm" />
                <span>{turn.tools.at(-1)?.label ?? "Thinking…"}</span>
              </p>
            )}
            {renderTurnFooter?.(turn)}
            </div>
          </div>
        ),
      )}
      </div>
      {/* The one live region. `sr-only` because everything it says is already
          on screen — its job is timing, not content a sighted user is missing. */}
      {example === null && (
        <p role="status" aria-atomic className="sr-only">
          {announcementFor(turns, chat)}
        </p>
      )}
    </>
  );
}
