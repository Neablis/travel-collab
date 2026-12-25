"use client";

import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { countUnsentChanges } from "@/lib/offline/outbox";
import { defaultAdapter } from "@/lib/offline/store";
import { signOutHere } from "@/lib/signOutHere";

/**
 * Sign out that asks first while this device holds changes not yet sent, which signing out wipes
 * (ADR-098 decision 6). `dialog` is the question, or nothing: render it beside the button.
 */
export function useSignOut(userId: string | null) {
  // Why it is asking: so many changes are unsent, or the device could not say.
  const [asking, setAsking] = useState<number | "unknown" | null>(null);
  const signOut = async () => {
    // A device that cannot be read must not keep a person signed in, nor be wiped unasked: it may
    // answer the wipe a moment later.
    const unsent = await countUnsentChanges(defaultAdapter()).then(
      (count) => (count > 0 ? count : null),
      () => "unknown" as const,
    );
    if (unsent !== null) setAsking(unsent);
    else signOutHere(userId);
  };
  const dialog = asking !== null ? (
    <ConfirmDialog
      title="Sign out and lose unsent changes?"
      body={
        asking === "unknown"
          ? "We could not check this device for changes that have not been sent. Signing out deletes any there are."
          : `${asking === 1 ? "1 change hasn't" : `${asking} changes haven't`} been sent. Signing out deletes ${asking === 1 ? "it" : "them"} from this device.`
      }
      cancelLabel="Stay"
      confirmLabel="Sign out"
      busy={false}
      onOpenChange={(open) => !open && setAsking(null)}
      onConfirm={() => signOutHere(userId)}
    />
  ) : null;
  return { signOut: () => void signOut(), dialog };
}
