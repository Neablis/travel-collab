"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AssistantProposal, TripDetail } from "@tc/contracts";
import { proposalToSuggestionChanges } from "@/lib/proposalGhosts";
import { placeGhosts, type SuggestionGhosts } from "@/lib/suggestionOverlay";

/**
 * The waiting proposal the board draws as ghosts (M68 decision 4), and whether
 * it is shown. The card is where a person decides and the board is where the
 * ghosts sit, and neither owns the other, so the one waiting proposal is lent
 * here by its card and read by `useBoardSuggestions`. Nothing in it is planning
 * state: it is a preview of a batch nobody has approved, gone with the card.
 *
 * The placement is made here, once, so the card and the board agree on what is
 * drawn: the card offers an eye and a tappable sentence only for a change the
 * board actually draws, which is not every change (an untimed stop has no
 * place on a river, W42).
 */
type ProposalPreviewCtx = {
  /** The card waiting on a decision, or null. */
  proposal: AssistantProposal | null;
  /** The proposal placed on the trip, whether or not it is shown; null with no proposal. */
  placed: SuggestionGhosts | null;
  /** The change ids `placed` draws on the board, which is what a sentence can lead to. */
  drawn: ReadonlySet<string>;
  /** The eye on the card: ghosts are shown by default, and hiding is per proposal. */
  shown: boolean;
  setShown: (shown: boolean) => void;
  /** A card lends its proposal while it waits… */
  offer: (proposal: AssistantProposal) => void;
  /** …and takes it back when it is decided or replaced. Another card's is left alone. */
  withdraw: (proposalId: string) => void;
  /**
   * A card that is merely gone (the phone's sheet shut) lets go of its proposal
   * unless it asked to `keep` it: the proposal still waits, and its ghosts are
   * the reason the sheet was shut.
   */
  release: (proposalId: string) => void;
  keep: (proposalId: string) => void;
  /**
   * Shows the ghosts if hidden and takes the one for `changeId` into focus.
   * `afterClose` is for a sheet being put away in the same tap: focus waits for
   * the sheet to hand focus back to its opener first. This is the board's
   * `afterSheet` close-then-focus (`TripBoardScreen`) over again, and it stays
   * a second one: that one lives in the screen that owns the assistant's open
   * state, which this provider sits above (inside `TripProvider`) and so cannot
   * read, and a card's tap has the sheet's `onGlance` to close it with. Both lean on the same Radix
   * timing; a change to the sheet's close must be made in both.
   */
  reveal: (changeId: string, afterClose?: boolean) => void;
};

const Ctx = createContext<ProposalPreviewCtx | null>(null);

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

const NONE: ReadonlySet<string> = new Set();

/**
 * @param trip - The confirmed trip a proposal is predicted on, as a collaborator's change is.
 * @param drawn - The trip the board draws, which carries the reader's unconfirmed edits: a ghost can only sit where the board has the day or stop.
 */
export function ProposalPreviewProvider({ trip, drawn, children }: { trip: TripDetail | null; drawn: TripDetail | null; children: ReactNode }) {
  const [proposal, setProposal] = useState<AssistantProposal | null>(null);
  // Which proposal the eye hid, not a flag: the next card's ghosts show by default.
  const [hiddenId, setHiddenId] = useState<string | null>(null);
  const kept = useRef<string | null>(null);
  const [target, setTarget] = useState<{ changeId: string; afterClose: boolean } | null>(null);

  const withdraw = useCallback((proposalId: string) => {
    if (kept.current === proposalId) kept.current = null;
    setProposal((now) => (now?.proposalId === proposalId ? null : now));
  }, []);
  const release = useCallback(
    (proposalId: string) => {
      if (kept.current !== proposalId) withdraw(proposalId);
    },
    [withdraw],
  );
  // A card that comes back (the sheet reopened) is a card that can be settled
  // again, so the keep that its closing asked for is spent; without this a
  // later unmount, such as New conversation, would leave the ghosts with no card.
  const offer = useCallback((next: AssistantProposal) => {
    if (kept.current === next.proposalId) kept.current = null;
    setProposal(next);
  }, []);
  const keep = useCallback((proposalId: string) => {
    kept.current = proposalId;
  }, []);

  const drawnDays = drawn?.days;
  const drawnStops = drawn?.activities;
  // Predicted on the confirmed trip and placed on the days the board draws, as
  // `TripProvider` does a collaborator's suggestions.
  const placed = useMemo(
    () =>
      proposal === null || trip === null
        ? null
        : placeGhosts(
            trip,
            proposalToSuggestionChanges(proposal),
            drawnDays === undefined || drawnStops === undefined ? trip : { ...trip, days: drawnDays, activities: drawnStops },
          ),
    [proposal, trip, drawnDays, drawnStops],
  );
  const drawnIds = useMemo(() => (placed === null ? NONE : new Set(placed.onBoard.map((g) => g.changeId))), [placed]);

  const shown = proposal === null || proposal.proposalId !== hiddenId;
  const reveal = useCallback((changeId: string, afterClose = false) => {
    setHiddenId(null);
    setTarget({ changeId, afterClose });
  }, []);
  useEffect(() => {
    if (target === null || !shown || !drawnIds.has(target.changeId)) return;
    const go = () => {
      focusGhost(target.changeId);
      setTarget(null);
    };
    // A sheet's close hands focus back to its opener on a zero timeout,
    // scheduled as it unmounts; this one comes after it and keeps focus.
    if (!target.afterClose) return go();
    const timer = setTimeout(go, 0);
    return () => clearTimeout(timer);
  }, [target, shown, drawnIds]);

  const value = useMemo<ProposalPreviewCtx>(
    () => ({
      proposal,
      placed,
      drawn: drawnIds,
      shown,
      setShown: (next) => setHiddenId(next || proposal === null ? null : proposal.proposalId),
      offer,
      withdraw,
      release,
      keep,
      reveal,
    }),
    [proposal, placed, drawnIds, shown, offer, withdraw, release, keep, reveal],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Null outside a trip: a card on a page with no board has nowhere to draw ghosts. */
export function useProposalPreview(): ProposalPreviewCtx | null {
  return useContext(Ctx);
}
