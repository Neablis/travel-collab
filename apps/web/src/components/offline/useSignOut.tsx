"use client";

import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { hasUnsentChanges } from "@/lib/offline/outbox";
import { defaultAdapter } from "@/lib/offline/store";
import { signOutHere } from "@/lib/signOutHere";

/**
 * Sign out that asks first while this device holds changes not yet sent, which signing out wipes
 * (ADR-098 decision 6). `dialog` is the question, or nothing: render it beside the button.
 */
export function useSignOut(userId: string | null) {
  // Why it is asking: something is unsent, or the device could not say.
  const [asking, setAsking] = useState<"unsent" | "unknown" | null>(null);
  const signOut = async () => {
    // A device that cannot be read must not keep a person signed in, nor be wiped unasked: it may
    // answer the wipe a moment later.
    const unsent = await hasUnsentChanges(defaultAdapter()).then(
      (any) => (any ? ("unsent" as const) : null),
      () => "unknown" as const,
    );
    if (unsent !== null) setAsking(unsent);
    else signOutHere(userId);
  };
  const dialog = asking ? (
    <ConfirmDialog
      title="Sign out and lose unsent changes?"
      body={
        asking === "unsent"
          ? "Some of your changes have not been sent yet. Signing out deletes them from this device."
          : "We could not check this device for changes that have not been sent. Signing out deletes any there are."
      }
      confirmLabel="Sign out"
      busy={false}
      onOpenChange={(open) => !open && setAsking(null)}
      onConfirm={() => signOutHere(userId)}
    />
  ) : null;
  return { signOut: () => void signOut(), dialog };
}
