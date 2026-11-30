import type { PendingReason } from "@tc/contracts";

// Here rather than beside the picker's icons
// (`board/PendingReasonPicker.tsx`, which spreads these into
// `PENDING_REASON_DISPLAY`) so the map can name a pending stop's reason
// without `components/board` — the river block prints the badge from here,
// and the picker is the board's edit control. Exhaustive, so a third reason
// in the contract fails to compile here.
// The label is also the pending card's badge (activityKind.ts), so it stays
// one or two words (SPEC §36.9: "Card badges are one or two words and never
// wrap").

/** The word for each pending reason, as the pending badge prints it. */
export const PENDING_REASON_LABEL: Record<PendingReason, string> = {
  book: "To book",
  maybe: "Maybe",
};
