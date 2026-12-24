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
  const [asking, setAsking] = useState(false);
  const signOut = async () => {
    // A device that cannot be read must not keep a person signed in.
    if (await hasUnsentChanges(defaultAdapter()).catch(() => false)) setAsking(true);
    else signOutHere(userId);
  };
  const dialog = asking ? (
    <ConfirmDialog
      title="Sign out and lose unsent changes?"
      body="Some of your changes have not been sent yet. Signing out deletes them from this device."
      confirmLabel="Sign out"
      busy={false}
      onOpenChange={setAsking}
      onConfirm={() => signOutHere(userId)}
    />
  ) : null;
  return { signOut: () => void signOut(), dialog };
}
