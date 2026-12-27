"use client";

import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { countUnsentChanges } from "@/lib/offline/outbox";
import { defaultAdapter } from "@/lib/offline/store";
import { signOutHere } from "@/lib/signOutHere";

/** What a wipe of this device would lose: a count, `"unknown"` when the device cannot say, or `null`. */
export type AtRisk = number | "unknown" | null;

/** What this device holds that the server does not, as {@link AtRisk}. It never rejects. */
export function countAtRisk(): Promise<AtRisk> {
  return countUnsentChanges(defaultAdapter()).then(
    (count) => (count > 0 ? count : null),
    () => "unknown" as const,
  );
}

/** The words for it, before `wiper` (signing out, closing the account) goes ahead. */
export function atRiskSentence(risk: number | "unknown", wiper: string): string {
  if (risk === "unknown") return `We could not check this device for changes that have not been saved. ${wiper} deletes any there are.`;
  const [changes, them] = risk === 1 ? ["1 change hasn't", "it"] : [`${risk} changes haven't`, "them"];
  return `${changes} been saved: not sent yet, or waiting on you. ${wiper} deletes ${them} from this device.`;
}

/**
 * Sign out that asks first while this device holds changes not yet saved, which signing out wipes
 * (ADR-098 decision 6). `dialog` is the question, or nothing: render it beside the button.
 */
export function useSignOut(userId: string | null) {
  // Why it is asking: so many changes are unsaved, or the device could not say.
  const [asking, setAsking] = useState<AtRisk>(null);
  const signOut = async () => {
    // A device that cannot be read must not keep a person signed in, nor be wiped unasked: it may
    // answer the wipe a moment later.
    const risk = await countAtRisk();
    if (risk !== null) setAsking(risk);
    else signOutHere(userId);
  };
  const dialog = asking !== null ? (
    <ConfirmDialog
      title="Sign out and lose unsent changes?"
      body={atRiskSentence(asking, "Signing out")}
      cancelLabel="Stay"
      confirmLabel="Sign out"
      busy={false}
      onOpenChange={(open) => !open && setAsking(null)}
      onConfirm={() => signOutHere(userId)}
    />
  ) : null;
  return { signOut: () => void signOut(), dialog };
}
