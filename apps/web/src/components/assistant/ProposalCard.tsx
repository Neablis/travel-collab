"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AssistantProposal, TripHistory } from "@tc/contracts";
import { usePaletteCommands } from "@/components/palette/paletteRegistry";
import { useProposalPreview } from "@/components/trip/context/ProposalPreview";
import { formatDays } from "@/lib/planDays";
import { proposalChangeId, proposalToSuggestionChanges } from "@/lib/proposalGhosts";
import { alreadyThere, decideOffer, useOfferStatus, type OfferStatus } from "./runPaletteCommands";

/**
 * Where a proposal is in its life. Six states, and the three that matter are
 * terminal:
 *
 *   * `pending` — the assistant has drafted it; the trip is untouched.
 *   * `applying` — *Make the change* was clicked and the batch is in flight.
 *   * `applied` — one atomic batch committed (ADR-013), one undo.
 *   * `rejected` — the user said *Not now*. **Nothing happened**: rejecting is
 *     the apply endpoint not being called, not an operation that undoes one.
 *   * `failed` — the batch was refused (a stale ref, a lost race). The trip is
 *     unchanged, and the card says which.
 *   * `replaced` — a follow-up took this card's changes as its draft (M68
 *     decision 3), so the newer card holds them and this one is history, with
 *     nothing to approve: approving both would apply them twice.
 */
export type ProposalStatus = "pending" | "applying" | "applied" | "rejected" | "failed" | "replaced";

export interface ProposalState {
  proposal: AssistantProposal;
  status: ProposalStatus;
  /** The server's derived receipt once applied, or the reason it was refused. */
  note: string | null;
  /**
   * The history batch the apply committed, once applied — the head entry of
   * the outcome's own history. It is what lets the card know whether its
   * change is still the trip's last one (M27 D17). Absent before the apply,
   * and on anything applied before this field existed.
   */
  batchId?: string | null;
}

/** What an applied card may say about undoing it — see `proposalUndoFor`. */
export type ProposalUndo = "available" | "changed" | "undone";

/**
 * **Whether an applied card may still offer Undo** (M27 D17).
 *
 * *Undo* dispatches the trip's `UndoLastChange`, which undoes the LAST batch —
 * whoever made it. So it is offered only while this card's batch is still the
 * head of the trip's history — ignoring page-only batches (notebook saves),
 * which the server never undoes. Once anyone has written since, pressing it would
 * undo *their* change, and the card points at History instead.
 *
 * This is the affordance, not the guarantee: the history can be a poll
 * interval old. The Undo it sends names this card's batch (`undoesBatchId`),
 * and the server refuses `undo-target-changed` rather than undo anything else.
 *
 * Derived from the history the board already holds, never stored: an undo
 * made from History, or by a collaborator, reads correctly here too.
 *
 * @returns `available`, `changed` or `undone`; `null` when there is nothing
 *   to say — not applied, or no batch recorded.
 */
export function proposalUndoFor(state: ProposalState, history: TripHistory | null): ProposalUndo | null {
  if (state.status !== "applied" || state.batchId == null || history === null) return null;
  const mine = history.entries.find((entry) => entry.batchId === state.batchId);
  if (mine?.undone === true) return "undone";
  // The head the SERVER would undo: the newest entry that is not a page-only
  // batch. A notebook save lands on top of `entries`, but `deriveUndoRedo`
  // never stacks it (KI-2026-09-22-c), so it does not stand between this card
  // and its undo (KI-2026-09-23-f). Keyed on `pageOnly`, not `pageId`: a
  // page-only batch touching two notebooks has no `pageId` and is stepped over
  // all the same (KI-2026-09-24-h). `pageId` stays as a fallback for an entry
  // served before `pageOnly` existed.
  const head = history.entries.find((entry) => entry.pageOnly !== true && entry.pageId === undefined);
  return head !== undefined && head.batchId === state.batchId && history.canUndo ? "available" : "changed";
}

/**
 * **The card's words, derived from the proposal** (M27 D16). The contract
 * carries only `changes[].text` — the server's sentence for each resolved
 * command — and widening it so the model could write a title and a button
 * would be a contracts change for words the client can already compose.
 *
 * One change is its own title. Several are counted, and listed underneath,
 * because the decision is per-change even though the commit is all-or-nothing
 * — "add two stops to day 3" is approvable; "some changes" is not. What the
 * server could not match rides in the detail line either way.
 */
export function proposalWords(proposal: AssistantProposal): { title: string; detail: string } {
  return changeWords(
    proposal.changes.map((change) => change.text),
    proposal.skipped,
  );
}

/**
 * **Where the proposal's new things came from** (KI-2026-09-08-c), so a guess
 * and a sourced answer stop looking alike on the card.
 *
 * Derived from what the proposal already carries rather than from a flag the
 * model could set:
 *
 *   * `library` — each inserted day, which the server read from the library
 *     (`insert_playbook_day` refuses an id it cannot open), with its author.
 *   * `suggested` — the title of each stop the assistant made up: an
 *     `AddActivity` whose location is not one the server resolved. A place the
 *     turn's search found arrives with `precision` (`groundCitedPlaces`), and
 *     anything the model claimed for itself is stripped of it, so its absence
 *     at propose time means nobody looked the place up. A change to a stop
 *     already on the trip invents nothing, so it is not listed.
 */
export function proposalSources(proposal: AssistantProposal): {
  library: { name: string; author: string | null }[];
  suggested: string[];
} {
  return {
    library: proposal.inserts.map((insert) => ({ name: insert.name, author: insert.author ?? null })),
    suggested: proposal.commands.flatMap((command) =>
      command.type === "AddActivity" && command.location?.precision === undefined ? [command.title] : [],
    ),
  };
}

/** The card's provenance lines, from `proposalSources`: one per library day, one for every suggestion. */
function sourceLines(proposal: AssistantProposal): { lead: string; rest: string }[] {
  const { library, suggested } = proposalSources(proposal);
  const lines = library.map(({ name, author }) => ({
    lead: "From the library:",
    rest: `“${name}”, a saved day${author === null ? "" : ` by ${author}`}.`,
  }));
  if (suggested.length > 0) {
    const quoted = suggested.map((title) => `“${title}”`);
    const named = quoted.length === 1 ? quoted[0]! : `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]!}`;
    lines.push({
      lead: "The assistant's suggestion:",
      rest:
        suggested.length === 1
          ? `${named} is not a saved day or a place it looked up.`
          : `${named} are not saved days or places it looked up.`,
    });
  }
  return lines;
}

/**
 * Takes a ghost on the board into view by focusing it: `focus()` scrolls to it,
 * and `scrollIntoView` is banned (SPEC §30.6). The block's own button where it
 * has one, else the ghost itself.
 */
function focusGhost(changeId: string): void {
  const marked = document.querySelectorAll<HTMLElement>("[data-proposal-ghost]");
  const ghost = [...marked].find((el) => el.dataset.proposalGhost?.split(" ").includes(changeId));
  if (ghost === undefined) return;
  const target = ghost.querySelector<HTMLElement>("button") ?? ghost;
  if (target === ghost) ghost.tabIndex = -1;
  target.focus();
}

function changeWords(texts: readonly string[], skipped: readonly string[]): { title: string; detail: string } {
  const [only] = texts;
  if (texts.length === 1 && only !== undefined) {
    return { title: only, detail: skipped.join(" · ") };
  }
  return { title: `${texts.length} changes`, detail: [...texts, ...skipped].join(" · ") };
}

/**
 * The review step of propose → review → approve (M9, ADR-022's Consequences),
 * drawn as a control rather than a question in prose (SPEC §35.9): *"an
 * action in a chat is a control, not a sentence."*
 *
 * Everything on this card is the SERVER's description of already-resolved
 * commands (`writeTools.ts`), never the model's narration and never a client
 * reading of a command object: a card that described the change differently
 * from the batch that applies is the whole failure this step exists to prevent.
 *
 * **The group outlives the decision.** Settled, it shrinks to one line — what
 * happened, and Undo while that is still honest — but it keeps its name, so
 * the answer's card is still findable as the same thing after it is decided.
 */
export function ProposalCard({
  state,
  onApprove,
  onReject,
  disabled = false,
  disabledReason = null,
  touch = false,
  undo = null,
  onUndo,
  rise = true,
}: {
  state: ProposalState;
  onApprove: () => void;
  onReject: () => void;
  /** True when approving is not available right now (view-only, or unsent edits queued). */
  disabled?: boolean;
  disabledReason?: string | null;
  /** The phone sheet: §35.9's 44px targets and 13px radius, where the desktop has 34px and 10px. */
  touch?: boolean;
  /** See `proposalUndoFor`. */
  undo?: ProposalUndo | null;
  onUndo?: () => void;
  /** False under a turn that holds still: one restored, not arriving. */
  rise?: boolean;
}) {
  const { proposal, status, note } = state;
  // A receipt decided while the card was open is new, and rises in even under
  // a turn that holds still. Keyed on the status at mount, not on a change of
  // status: pending to applying would start the open card rising on Approve.
  const [settledAtMount] = useState(status === "applied" || status === "rejected" || status === "replaced");
  const arrives = rise || !settledAtMount;

  // M68 decision 4: while the card waits on a decision its changes are ghosts on
  // the board. Lent for as long as it waits (a failed apply keeps its Approve),
  // and taken back on approve, Not now and Replaced, which is how the ghosts go.
  const waiting = status === "pending" || status === "applying" || status === "failed";
  const preview = useProposalPreview();
  const offer = preview?.offer;
  const withdraw = preview?.withdraw;
  useEffect(() => {
    if (!waiting || offer === undefined || withdraw === undefined) return;
    offer(proposal);
    return () => withdraw(proposal.proposalId);
  }, [waiting, proposal, offer, withdraw]);
  // The sentences that have a ghost to point at: one per command, by its place.
  const ghosted = useMemo(
    () => new Set(proposalToSuggestionChanges(proposal).map((change) => change.id)),
    [proposal],
  );
  const shown = preview?.shown ?? false;
  const setShown = preview?.setShown;
  // A tap on a sentence while the ghosts are hidden shows them first, then goes.
  const [goTo, setGoTo] = useState<string | null>(null);
  useEffect(() => {
    if (goTo === null || !shown) return;
    focusGhost(goTo);
    setGoTo(null);
  }, [goTo, shown]);
  const tap = (index: number) => {
    const id = proposalChangeId(proposal.proposalId, index);
    if (!shown) setShown?.(true);
    setGoTo(id);
  };

  if (status === "applied" || status === "rejected" || status === "replaced") {
    return (
      <div
        role="group"
        aria-label="Suggested change"
        data-rise-in={arrives ? "" : undefined}
        className="flex min-h-7.5 flex-wrap items-center gap-x-2 gap-y-1 text-a-note"
      >
        {status === "replaced" ? (
          <span role="status" className="text-slate">
            Replaced by the newer suggestion below.
          </span>
        ) : status === "rejected" ? (
          // Nothing happened, so there is nothing to undo — said as such.
          <span role="status" className="text-slate">
            Left as it is.
          </span>
        ) : undo === "undone" ? (
          <span role="status" className="text-slate">
            Put back the way it was.
          </span>
        ) : (
          <>
            <span role="status" className="text-success-ink">
              {/* Settles in by a transform, so the receipt beside it never moves. */}
              <span data-settle-in={arrives ? "" : undefined} className="inline-block">
                ✓
              </span>{" "}
              {note ?? "Done."}
            </span>
            {undo === "available" && onUndo !== undefined && (
              <Button
                variant="ghost"
                size="sm"
                onClick={onUndo}
                className="h-auto px-0 font-semibold text-ink underline underline-offset-2 hover:bg-transparent"
              >
                Undo
              </Button>
            )}
            {undo === "changed" && <span className="text-slate">Changed since — undo it from History.</span>}
          </>
        )}
      </div>
    );
  }

  const { title, detail } = proposalWords(proposal);
  const applying = status === "applying";
  const previewable = preview !== null && ghosted.size > 0;
  const sentence = (index: number, text: string): ReactNode =>
    previewable && ghosted.has(proposalChangeId(proposal.proposalId, index)) ? (
      <Button
        variant="ghost"
        onClick={() => tap(index)}
        className="h-auto min-h-0 w-full justify-start rounded-sm p-0 text-left text-a-note font-normal leading-normal text-pretty text-brand-pressed underline-offset-2 hover:bg-transparent hover:underline fine:min-h-0"
      >
        {text}
      </Button>
    ) : (
      text
    );
  const several = proposal.changes.length > 1;

  return (
    <PendingCard
      label="Suggested change"
      title={title}
      detail={detail}
      {...(previewable
        ? {
            // Each sentence is where its ghost is found; what was skipped has none.
            lines: several ? (
              <>
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0 pt-0.5">
                  {proposal.changes.map((change, index) => (
                    <li key={index}>{sentence(index, change.text)}</li>
                  ))}
                </ul>
                {proposal.skipped.length > 0 && (
                  <p className="pt-0.5 text-a-note leading-normal text-pretty text-brand-pressed">{proposal.skipped.join(" · ")}</p>
                )}
              </>
            ) : undefined,
            onTitle: several ? undefined : () => tap(0),
            headerAction: (
              <Button
                variant="ghost"
                size="icon"
                aria-label="Preview on the board"
                aria-pressed={shown}
                onClick={() => setShown?.(!shown)}
                className="ml-auto size-7 rounded-full p-0 text-brand-pressed hover:bg-transparent fine:min-h-0"
              >
                {shown ? <Eye className="size-4" aria-hidden /> : <EyeOff className="size-4" aria-hidden />}
              </Button>
            ),
          }
        : {})}
      touch={touch}
      rise={rise}
      approveLabel="Make the change"
      approvePendingLabel="Applying…"
      approvePending={applying}
      onApprove={onApprove}
      approveDisabled={disabled}
      onReject={onReject}
      rejectDisabled={applying}
    >
      {/* Where it came from (KI-2026-09-08-c): a library day by its author, a
          made-up stop as the assistant's suggestion — never the one drawn as
          the other. */}
      {sourceLines(proposal).map(({ lead, rest }) => (
        <p key={lead + rest} className="pt-1 text-a-note text-pretty text-slate">
          <span className="font-semibold text-brand-pressed">{lead}</span> {rest}
        </p>
      ))}
      {/* ADR-067: several changes meant for the board that could not be put
          there. The server's sentence says why; the card is the fallback. */}
      {proposal.notSuggested !== undefined && (
        <p className="pt-1 text-a-note text-pretty text-slate">{proposal.notSuggested}</p>
      )}
      {status === "failed" && note !== null && (
        <p role="status" className="pt-1 text-a-note text-danger-ink">
          {note}
        </p>
      )}
      {disabled && disabledReason !== null && (
        <p role="status" className="pt-1 text-a-note text-slate">
          {disabledReason}
        </p>
      )}
    </PendingCard>
  );
}

/**
 * **The days a plan turn left unplanned** (M68 decision 6): the server's count,
 * named, and one control that asks for exactly those days as the next turn.
 * Under the card or the board suggestion the turn ended in, never inside it:
 * what to approve and what is still to plan are two questions.
 */
export function MissingDays({
  days,
  onContinue,
  disabled = false,
  rise = true,
}: {
  days: readonly number[];
  onContinue: (days: number[]) => void;
  /** True while a turn is in flight or the composer's gates are shut. */
  disabled?: boolean;
  rise?: boolean;
}) {
  const named = `${days.length === 1 ? "day" : "days"} ${formatDays(days)}`;
  return (
    <div
      role="group"
      aria-label="Days still to plan"
      data-rise-in={rise ? "" : undefined}
      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-a-note text-slate"
    >
      <span>{`Missing ${named}`}</span>
      <Button
        variant="ghost"
        size="sm"
        disabled={disabled}
        onClick={() => onContinue([...days])}
        className="h-auto px-0 font-semibold text-brand-pressed underline underline-offset-2 hover:bg-transparent"
      >
        {`Continue with ${named}`}
      </Button>
    </div>
  );
}

/**
 * What a chat `@assistant` proposed (M52 decision 18): the suggestion its turn
 * stored, by the server's description of each change, as the Ask tab's card
 * draws a proposal. `may` is the reader's part in it (ADR-067's 2026-10-23
 * amendment): the asker decides; anyone else reads `lead`, who it waits on,
 * and the trip's owner may still dismiss it, never accept it.
 */
export function SuggestionCard({
  descriptions,
  may,
  lead,
  busy,
  note,
  onAccept,
  onDismiss,
  rise = true,
}: {
  descriptions: readonly string[];
  may: "decide" | "dismiss" | "wait";
  /** What a reader who does not decide is told: whom it waits on. */
  lead: string;
  busy: boolean;
  /** Why the last decision did not land. */
  note: string | null;
  onAccept: () => void;
  onDismiss: () => void;
  /** False inside a chat line that holds still. */
  rise?: boolean;
}) {
  const { title, detail } = changeWords(descriptions, []);
  return (
    <PendingCard
      label="The assistant's suggestion"
      lead={may === "decide" ? undefined : lead}
      title={title}
      detail={detail}
      // Its own 44px floor either way; the chat has no docked variant to size for.
      touch={false}
      rise={rise}
      approveLabel="Accept"
      approvePendingLabel="Accepting…"
      approvePending={busy}
      onApprove={may === "decide" ? onAccept : undefined}
      approveDisabled={false}
      rejectLabel="Dismiss"
      onReject={may === "wait" ? undefined : onDismiss}
      rejectDisabled={busy}
    >
      {note !== null && (
        <p role="status" className="pt-1 text-a-note text-danger-ink">
          {note}
        </p>
      )}
    </PendingCard>
  );
}

/**
 * An open card, waiting on you: what it would do, and the two buttons. Shared
 * by a proposal, a palette command (ADR-072 §4) and a chat `@assistant`'s
 * suggestion, so the one place a person decides looks and reads the same
 * whichever kind of change it is. A button with no handler is not drawn: on a
 * suggestion it is not the reader's, and `lead` then says whose it is.
 */
function PendingCard({
  label,
  lead = "Ready when you are",
  title,
  detail,
  touch,
  rise,
  approveLabel,
  approvePendingLabel,
  approvePending = false,
  onApprove,
  approveDisabled,
  rejectLabel = "Not now",
  onReject,
  rejectDisabled,
  lines,
  onTitle,
  headerAction,
  children,
}: {
  label: string;
  lead?: string | undefined;
  title: string;
  detail: string;
  touch: boolean;
  /** Whether it rises in: false under a turn or a line that holds still. */
  rise: boolean;
  approveLabel: string;
  /** The accessible name while `approvePending`; the visible label holds (M54). */
  approvePendingLabel?: string;
  approvePending?: boolean;
  onApprove: (() => void) | undefined;
  approveDisabled: boolean;
  rejectLabel?: string;
  onReject: (() => void) | undefined;
  rejectDisabled: boolean;
  /** The detail as one control per sentence (a proposal's, each finding its ghost); replaces `detail`. */
  lines?: ReactNode;
  /** A single change is its own title: tapping it finds its ghost. */
  onTitle?: (() => void) | undefined;
  /** The eye that hides a proposal's ghosts, at the end of the header. */
  headerAction?: ReactNode;
  children?: ReactNode;
}) {
  // `min-h` on both sides of the release: `Button`'s base lets its phone floor
  // go under a mouse at `md` (`fine:`, M39 D3), and this card's target is its
  // own either way. The smaller target is a mouse's only: a wide touch screen
  // shows the docked rail (`touch` false) and still needs 44px (CodeRabbit,
  // PR #365).
  const target = touch ? "min-h-11 fine:min-h-11" : "min-h-11 fine:min-h-8.5";

  return (
    <div
      role="group"
      aria-label={label}
      data-rise-in={rise ? "" : undefined}
      className={`border border-brand bg-brand-tint p-3 ${touch ? "rounded-a-card-touch" : "rounded-a-card"}`}
    >
      <div className="flex items-center gap-1.75">
        <span
          aria-hidden
          className="grid size-4.5 place-items-center rounded-full bg-brand text-xs font-bold text-surface"
        >
          ↻
        </span>
        {/* Said out loud, in the one place the user decides: the sentence above
            this card is the model's, and a model's word for what it has done is
            not evidence. "Ready when you are" is the not-yet, in §35.9's voice. */}
        <span className="font-mono text-a-label font-semibold uppercase tracking-a-label text-brand-pressed">{lead}</span>
        {headerAction}
      </div>
      <p className={`pt-1.75 font-semibold text-pretty text-brand-pressed ${touch ? "text-base" : "text-a-chat"}`}>
        {onTitle === undefined ? (
          title
        ) : (
          <Button
            variant="ghost"
            onClick={onTitle}
            className="h-auto min-h-0 w-full justify-start rounded-sm p-0 text-left font-[inherit] text-[length:inherit] leading-[inherit] text-pretty text-brand-pressed underline-offset-2 hover:bg-transparent hover:underline fine:min-h-0"
          >
            {title}
          </Button>
        )}
      </p>
      {lines !== undefined ? (
        lines
      ) : (
        detail !== "" && (
          <p className="pt-0.5 text-a-note leading-normal text-pretty text-brand-pressed">{detail}</p>
        )
      )}
      {children}
      {(onApprove !== undefined || onReject !== undefined) && (
        <div className="flex gap-2 pt-2.5">
          {onApprove !== undefined && (
            <Button
              variant="primary"
              size="sm"
              onClick={onApprove}
              disabled={approveDisabled}
              pending={approvePending}
              pendingLabel={approvePendingLabel}
              className={`h-auto flex-1 rounded-full font-semibold ${target}`}
            >
              {approveLabel}
            </Button>
          )}
          {/* On a proposal or a command it is always available, and
              declining sends nothing. */}
          {onReject !== undefined && (
            <Button
              variant="secondary"
              size="sm"
              onClick={onReject}
              disabled={rejectDisabled}
              className={`h-auto rounded-full border-brand bg-transparent px-3.5 text-brand-pressed hover:bg-brand-tint ${target}`}
            >
              {rejectLabel}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * A palette command a reply named that waits for Approve: its id, the key its
 * decision is kept under, and for a toggle the state it was asked for.
 */
export type PaletteOffer = { id: string; key: string; on?: boolean };

/** What a settled command card says, one line, like a settled proposal. */
const SETTLED: Record<Exclude<OfferStatus, "pending">, string> = {
  ran: "✓ Done.",
  declined: "Left as it is.",
  unavailable: "I couldn't do that from this page.",
};

/**
 * **A change the assistant asked to make to the app, not the trip** (ADR-072
 * §4): turning a notebook's editing on, for one. Approve runs the command the
 * page registered for ⌘K, once; Not now runs nothing.
 *
 * Its title is the page's own name for the command, read live, so it says
 * what Approve will do now: a toggle reads "Turn editing off" once editing is
 * on, whatever the reply said. A command the page does not offer has no
 * Approve at all (§5).
 */
export function CommandCard({
  offer,
  touch = false,
  rise = true,
}: {
  offer: PaletteOffer;
  touch?: boolean;
  /** False under a turn that holds still. */
  rise?: boolean;
}) {
  const status = useOfferStatus(offer.key);
  const command = usePaletteCommands().find((candidate) => candidate.id === offer.id);

  // Read live, like the title: the person may have flipped it since.
  const there = command !== undefined && alreadyThere(command, offer.on);
  if (status !== "pending" || command === undefined || there) {
    const said =
      status === undefined
        ? "This was asked before the page reloaded. Ask again if you still want it."
        : status !== "pending"
          ? SETTLED[status]
          : there
            ? `Editing is already ${offer.on === true ? "on" : "off"}.`
            : SETTLED.unavailable;
    return (
      <div role="group" aria-label="Suggested action" className="flex min-h-7.5 items-center text-a-note">
        <span role="status" className={status === "ran" ? "text-success-ink" : "text-slate"}>
          {said}
        </span>
      </div>
    );
  }

  return (
    <PendingCard
      label="Suggested action"
      title={command.target?.label ?? command.action}
      detail="Nothing changes until you approve it."
      touch={touch}
      rise={rise}
      approveLabel="Approve"
      onApprove={() => decideOffer(offer.key, offer.id, true)}
      approveDisabled={false}
      onReject={() => decideOffer(offer.key, offer.id, false)}
      rejectDisabled={false}
    />
  );
}
