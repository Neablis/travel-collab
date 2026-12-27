"use client";

import { useRef, useState } from "react";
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

/** How long a sign-out runs before it says so: most are over sooner. */
const SAY_AFTER_MS = 600;

/**
 * Sign out that asks first while this device holds changes not yet saved, which signing out wipes
 * (ADR-098 decision 6), and says so when it needs a connection, with nothing wiped (KI-2026-12-25).
 * `dialog` is the question, or nothing: render it beside the button.
 */
export function useSignOut(userId: string | null) {
  // Why it is asking: so many changes are unsaved, or the device could not say.
  const [asking, setAsking] = useState<AtRisk>(null);
  // `"again"` once Try again has found no signal either.
  const [unreached, setUnreached] = useState<"first" | "again" | null>(null);
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  // The ref, not the state: a second press can come before a render.
  const leaving = useRef(false);
  const leave = async () => {
    if (leaving.current) return;
    leaving.current = true;
    setBusy(true);
    const timer = setTimeout(() => setSlow(true), SAY_AFTER_MS);
    const left = await signOutHere(userId);
    clearTimeout(timer);
    // Released when it worked too: the page is on its way out, but its own "Leave site?" can be declined.
    leaving.current = false;
    setBusy(false);
    setSlow(false);
    setAsking(null);
    if (!left) setUnreached("first");
  };
  const signOut = async () => {
    // Before the question about unsent changes: with no signal the answer could not be acted on.
    if (navigator.onLine === false) return setUnreached((was) => (was === null ? "first" : "again"));
    setUnreached(null);
    // A device that cannot be read must not keep a person signed in, nor be wiped unasked: it may
    // answer the wipe a moment later.
    const risk = await countAtRisk();
    if (risk !== null) setAsking(risk);
    else await leave();
  };
  const dialog = slow && asking === null ? (
    <ConfirmDialog
      title="Signing out"
      body="Waiting for Caesura to answer."
      cancelLabel="Stay"
      confirmLabel="Sign out"
      busy
      onOpenChange={() => undefined}
      onConfirm={() => undefined}
    />
  ) : unreached !== null ? (
    <ConfirmDialog
      title="You need a connection to sign out"
      body={`${unreached === "again" ? "Still no connection. " : ""}You are still signed in, and nothing on this device has changed. Try again when you have signal.`}
      cancelLabel="Stay"
      confirmLabel="Try again"
      busy={busy}
      onOpenChange={(open) => !open && setUnreached(null)}
      onConfirm={() => void signOut()}
    />
  ) : asking !== null ? (
    <ConfirmDialog
      title="Sign out and lose unsent changes?"
      body={atRiskSentence(asking, "Signing out")}
      cancelLabel="Stay"
      confirmLabel="Sign out"
      busy={busy}
      onOpenChange={(open) => !open && setAsking(null)}
      onConfirm={() => void leave()}
    />
  ) : null;
  return { signOut: () => void signOut(), dialog };
}
