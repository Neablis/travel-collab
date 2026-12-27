"use client";

import { useState } from "react";
import { atRiskSentence, countAtRisk, type AtRisk } from "@/components/account/useSignOut";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Heading } from "@/components/ui/heading";
import { Text } from "@/components/ui/text";
import { signOutHere } from "@/lib/signOutHere";
import { FreshCheckOnDemand } from "./FreshCheckOnDemand";
import { send, OPT_OUT_REASON } from "@/lib/net";

// **Close account, at the foot of Profile** (2026-12-12 decision 3).
//
// The confirm carries the terms' own claims, in their words where it can:
// closing flags the account as closed and ends access to it, it does not
// delete your data, Caesura retains your data after closing, shared trips
// and published Playbooks stay up for everyone else, and restoring goes
// through support. No em dashes, per the site copy rule. The address
// matches the one the privacy and terms pages publish; when the support
// mailbox is verified and those pages swap, this swaps with them.
//
// A failure leaves the account open (the route says so), and the screen
// says that rather than a bare error: the one thing a person must not be
// left unsure about is whether they still have an account.

/** The confirm's body, exported so its wording is one place to keep true. */
export const CLOSE_ACCOUNT_CONFIRM_BODY =
  "Closing your account flags it as closed and ends access to it, on every device. " +
  "Your API tokens and connected apps stop working, and a paid plan stops renewing. " +
  "It does not delete your data: Caesura retains your data after closing, so closing " +
  "an account is not the same as erasing it. Trips you share stay available to the " +
  "people you share them with, and Playbooks you have published stay public. " +
  "To restore a closed account, or to ask for erasure " +
  "where the law requires it, write to mitchell@demarcosoftware.com.";

/** The close-account section: one quiet button, one confirm, then sign out. */
export function CloseAccountSection({ userId }: { userId?: string }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState(false);
  const [risk, setRisk] = useState<AtRisk>(null);

  // Asked before the confirm, not after: a closed account can send nothing.
  async function ask() {
    setRisk(await countAtRisk());
    setConfirming(true);
  }

  async function close() {
    setBusy(true);
    setFailed(false);
    let leaving = false;
    try {
      const res = await send({ path: "/api/account/close", method: "POST" }, { family: "account", optimistic: false, reason: OPT_OUT_REASON.ACCOUNT });
      if (res.status === 403) {
        // Two-step sign-in is on and wants a fresh check; retry after it.
        setConfirming(false);
        setChecking(true);
        return;
      }
      if (!res.ok) {
        setFailed(true);
        return;
      }
      // Closed. This browser's session is already refused server-side (the
      // epoch moved); the one sign-out clears the cookie, the hint and the
      // device copy of this account's trips.
      // Sign-out waits on the wipe before it leaves the page: the dialog stays busy until it does.
      leaving = true;
      await signOutHere(userId, { ended: true });
    } catch {
      setFailed(true);
    } finally {
      if (!leaving) setBusy(false);
    }
  }

  return (
    <section aria-labelledby="account-close-heading" className="flex flex-col gap-3 border-t border-hairline pt-6">
      {/* h2 under the page's h1, as Security's sections are. */}
      <Heading level={2} id="account-close-heading" className="text-lg">
        Close account
      </Heading>
      <Text variant="secondary" className="text-sm">
        Closing ends access to your account. It does not delete your data.
      </Text>
      {failed ? (
        <Text variant="secondary" className="text-sm" role="alert">
          Your account could not be closed just now. It is still open; try again.
        </Text>
      ) : null}
      <div>
        <Button variant="destructive" size="sm" data-testid="account-close" onClick={() => void ask()}>
          Close account
        </Button>
      </div>
      {confirming ? (
        <ConfirmDialog
          title="Close your account?"
          body={risk === null ? CLOSE_ACCOUNT_CONFIRM_BODY : `${atRiskSentence(risk, "Closing your account")} ${CLOSE_ACCOUNT_CONFIRM_BODY}`}
          confirmLabel="Close my account"
          busy={busy}
          onOpenChange={(open) => setConfirming(open)}
          onConfirm={() => void close()}
        />
      ) : null}
      {checking ? (
        <FreshCheckOnDemand
          purpose="Closing your account"
          returnTo="/account"
          onClose={() => setChecking(false)}
          onChecked={() => {
            setChecking(false);
            void close();
          }}
        />
      ) : null}
    </section>
  );
}
