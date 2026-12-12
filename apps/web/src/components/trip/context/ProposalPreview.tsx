"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { AssistantProposal } from "@tc/contracts";

/**
 * The waiting proposal the board draws as ghosts (M68 decision 4), and whether
 * it is shown. The card is where a person decides and the board is where the
 * ghosts sit, and neither owns the other, so the one waiting proposal is lent
 * here by its card and read by `useBoardSuggestions`. Nothing in it is planning
 * state: it is a preview of a batch nobody has approved, gone with the card.
 */
type ProposalPreviewCtx = {
  /** The card waiting on a decision, or null. */
  proposal: AssistantProposal | null;
  /** The eye on the card: ghosts are shown by default, and hiding is per proposal. */
  shown: boolean;
  setShown: (shown: boolean) => void;
  /** A card lends its proposal while it waits… */
  offer: (proposal: AssistantProposal) => void;
  /** …and takes it back when decided, replaced or gone. Another card's is left alone. */
  withdraw: (proposalId: string) => void;
};

const Ctx = createContext<ProposalPreviewCtx | null>(null);

export function ProposalPreviewProvider({ children }: { children: ReactNode }) {
  const [proposal, setProposal] = useState<AssistantProposal | null>(null);
  // Which proposal the eye hid, not a flag: the next card's ghosts show by default.
  const [hiddenId, setHiddenId] = useState<string | null>(null);
  const withdraw = useCallback((proposalId: string) => setProposal((now) => (now?.proposalId === proposalId ? null : now)), []);
  const value = useMemo<ProposalPreviewCtx>(
    () => ({
      proposal,
      shown: proposal === null || proposal.proposalId !== hiddenId,
      setShown: (shown) => setHiddenId(shown || proposal === null ? null : proposal.proposalId),
      offer: setProposal,
      withdraw,
    }),
    [proposal, hiddenId, withdraw],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Null outside a trip: a card on a page with no board has nowhere to draw ghosts. */
export function useProposalPreview(): ProposalPreviewCtx | null {
  return useContext(Ctx);
}
