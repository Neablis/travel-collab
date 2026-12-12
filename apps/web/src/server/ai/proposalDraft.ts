// A waiting proposal as the next turn's draft (M68 decision 3, ADR-095).
//
// The client sends the commands of a card nobody has decided; the turn plans on
// the trip WITH them applied, and its own proposal keeps them. **Nothing here is
// trusted:** the draft is parsed command by command, must name this trip, and
// is dry-run against the trip as it is now through the same decider every write
// uses. A draft that fails any of that is dropped whole, with a sentence for the
// card's `skipped`, because the turn still has to answer and a half-applied
// draft is a trip nobody proposed. Approve goes through `/ask/apply`, which
// re-validates everything again.
import { BatchableCommand, type AssistantProposal, type TripDetail } from "@tc/contracts";
import { predictBatch } from "@tc/domain/predict";
import type { RawDraft } from "@/server/assistant/admission";
import { MAX_DRAFT_COMMANDS, MAX_PROPOSAL_INSERTS } from "@/server/assistant/limits";
import { describeCommand } from "@/server/ai/planSummary";

export interface AppliedDraft {
  /** The trip the turn reads and proposes against: the saved one with the draft applied, or unchanged when there is none or it was dropped. */
  detail: TripDetail;
  /** The draft's commands, in order; empty when there is none or it was dropped. */
  commands: BatchableCommand[];
  inserts: AssistantProposal["inserts"];
  /** The card's sentence for each command, worded against the saved trip. */
  changes: AssistantProposal["changes"];
  /** Why a draft was sent and not used, as a sentence for the card; null otherwise. */
  dropped: string | null;
}

// The earlier card stays waiting when this is said (`draftDropped`), so the
// sentence tells the person where their changes went.
const DROPPED = "Your earlier changes could not be carried over, because the trip no longer fits them";

/** Replays the person's earlier edits (`raw`) onto `detail`; a draft that no longer fits comes back dropped, with the sentence for the card. */
export function applyDraft(detail: TripDetail, tripId: string, raw: RawDraft | undefined): AppliedDraft {
  const none: AppliedDraft = { detail, commands: [], inserts: [], changes: [], dropped: null };
  if (raw === undefined || (raw.commands.length === 0 && (raw.inserts ?? []).length === 0)) return none;
  const dropped = (reason: string): AppliedDraft => ({ ...none, dropped: `${DROPPED} (${reason}); they are kept aside on the earlier card.` });

  // The ceilings `/ask/apply` puts on an approval: a card carrying more could never be approved.
  if (raw.commands.length > MAX_DRAFT_COMMANDS) return dropped(`more than ${MAX_DRAFT_COMMANDS} changes`);
  if ((raw.inserts ?? []).length > MAX_PROPOSAL_INSERTS) return dropped(`more than ${MAX_PROPOSAL_INSERTS} library days`);

  const parsed = raw.commands.map((command) => BatchableCommand.safeParse(command));
  const commands: BatchableCommand[] = [];
  for (const result of parsed) {
    if (!result.success) return dropped("one of them was not a valid change");
    if (result.data.tripId !== tripId) return dropped("one of them was for another trip");
    commands.push(result.data);
  }
  // A no-op in the draft (a stop since added by hand) is skipped, as it is when
  // a stored suggestion is replayed; anything else the trip refuses drops it.
  let applied = detail;
  if (commands.length > 0) {
    const predicted = predictBatch(detail, commands, { skipNoOps: true });
    if (!predicted.ok) return dropped(predicted.rejection.message);
    applied = predicted.detail;
  }
  return {
    detail: applied,
    commands,
    // One of a day named twice: the card would otherwise carry it twice.
    inserts: (raw.inserts ?? []).filter((insert, at, all) => all.findIndex((other) => other.savedDayId === insert.savedDayId) === at),
    changes: commands.map((command) => ({ type: command.type, text: describeCommand(command, detail, "proposed") })),
    dropped: null,
  };
}

/**
 * The turn's proposal with the draft kept in front of it: the draft's commands
 * and sentences, then what this turn added, so the card holds the whole result
 * (a change the turn removed is a command of its own, after the add it undoes).
 * `proposal` is what the turn built against the drafted trip, or null when it
 * proposed nothing of its own: a draft alone is never re-offered, because the
 * old card is still waiting then.
 */
export function withDraft(proposal: AssistantProposal | null, draft: AppliedDraft): AssistantProposal | null {
  if (proposal === null) return null;
  const notes = draft.dropped === null ? [] : [draft.dropped];
  return {
    ...proposal,
    changes: [...draft.changes, ...proposal.changes],
    commands: [...draft.commands, ...proposal.commands],
    inserts: [...draft.inserts, ...proposal.inserts],
    skipped: [...notes, ...proposal.skipped],
  };
}
