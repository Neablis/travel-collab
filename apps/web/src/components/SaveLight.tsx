"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { Button, PHONE_TOUCH } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { cn } from "@/lib/cn";
import { BrandMark } from "@/components/BrandMark";
import type { SendFailure } from "@/components/trip/context/optimistic";
import { HOME_PATH } from "@/lib/homePath";
import {
  discardStuckSends,
  getPendingSends,
  getSendFailures,
  keepStuckSends,
  retryFailedSends,
  subscribeSendFailures,
} from "@/lib/net";
import { useConflictCount } from "@/lib/offline/conflicts";
import { isUnitKey, outbox } from "@/lib/offline/outbox";
import { useOnline } from "@/lib/useOnline";

// RULES.md 1 says the top bar is account scope only, and SPEC §"The logo is
// the save light" answers the objection head-on rather than leaving it to be
// rediscovered here: "Save state is technically trip-scoped while the logo is
// account-scope; it stays there because it is *status*, not an action."
//
// The wiring problem that creates: save state is born inside TripProvider,
// which mounts *below* the header in the tree, so the logo cannot read it as
// context the ordinary way. This module is the channel — a provider mounted
// in the root layout, above both, that the trip publishes into and the mark
// reads out of. AppHeader itself stays a server component (its own comment
// explains why that matters); only the mark is a client island, the same
// shape as the account menu it sits beside.
//
// Nothing else is allowed to publish where a trip already does: a second
// writer would race the trip's own state and there is only one light to show
// it on. The one other writer is `PageScreen`, on the notebook route, which
// mounts no `TripProvider` — one writer per screen either way.

export type SaveState = {
  unsent: number;
  failure: SendFailure | null;
  retry: () => void;
  /** Set here, never published: why the writes left were refused, when `retry` only dismisses them. */
  refusal?: string;
  /** Set here too: the changes still on this device that the press asks about throwing away. */
  discards?: readonly string[];
};

const REST: SaveState = { unsent: 0, failure: null, retry: () => {} };

type SaveLightContext = {
  state: SaveState;
  publish: (state: SaveState | null) => void;
};

const Context = createContext<SaveLightContext | null>(null);
const noneQueued = () => false;

// The second source of failures is `send()` (ADR-099): an optimistic write it
// could not confirm was taken back off the screen, and what the person tried is
// still unsent. Those writes belong to no screen, so they are read here from
// `net.ts` rather than published, and added to whatever the screen reports;
// Retry sends both again. The ones still waiting for their answer are read the
// same way, and count as saving.
const NO_FAILURES: readonly never[] = [];
const NO_DISCARDS: readonly never[] = [];

export function SaveLightProvider({ children }: { children: React.ReactNode }) {
  const [published, setState] = useState<SaveState | null>(null);
  const publish = useCallback((next: SaveState | null) => setState(next), []);
  const sendFailures = useSyncExternalStore(subscribeSendFailures, getSendFailures, () => NO_FAILURES);
  const pending = useSyncExternalStore(subscribeSendFailures, getPendingSends, () => 0);
  const state = useMemo<SaveState | null>(() => {
    if (sendFailures.length === 0 && pending === 0) return published;
    const screen = published ?? REST;
    return {
      unsent: screen.unsent + sendFailures.length + pending,
      // Only refusals left: nothing to send again, so the light says why instead.
      refusal:
        !screen.failure && sendFailures.every((f) => f.refused) ? sendFailures.map((f) => f.message).join("; ") : undefined,
      // Only once nothing is left to send again: until then the press is Retry.
      discards: sendFailures.every((f) => f.refused) ? sendFailures.flatMap((f) => f.discards ?? []) : undefined,
      failure: screen.failure ?? sendFailures[0] ?? null,
      retry: () => {
        screen.retry();
        // With the screen's own failure up, no refusal has been said yet, so this press is not its Dismiss.
        if (!screen.failure || sendFailures.some((f) => !f.refused)) retryFailedSends();
      },
    };
  }, [published, sendFailures, pending]);
  const value = useMemo(() => ({ state: state ?? REST, publish }), [state, publish]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

// Publish this trip's save state to the header logo for as long as the
// component calling it is mounted, and hand the light back to rest on the way
// out. Without that cleanup the mark would keep showing the last trip's
// "saving…" after you navigated away from it — the light is account-scope
// chrome, so it outlives every trip that writes to it.
export function usePublishSaveState(state: SaveState): void {
  const context = useContext(Context);
  const publish = context?.publish;
  const { unsent, failure, retry } = state;

  useEffect(() => {
    if (!publish) return;
    publish({ unsent, failure, retry });
    return () => publish(null);
    // Depending on the three fields rather than the `state` object: callers
    // build it inline (TripProvider's context value is a fresh object every
    // render), so an object-identity dependency would republish on every
    // render of every trip screen.
  }, [publish, unsent, failure, retry]);
}

function useSaveLight(): SaveState {
  return useContext(Context)?.state ?? REST;
}

// SPEC: "One mark, two jobs. The mark is brand at rest, breathes (1.5s opacity
// pulse, no spinner) while saving, and turns `--color-danger` when it cannot
// reach the trip." The mark itself is `BrandMark` since SPEC §28 replaced the
// circled dot with the caesura's two strokes; the design puts the beat on the
// strokes rather than the tile (`dc.html:186`'s `animation: {{ logoBeat }}` is
// on the inner span), which is why `pulsing` is a prop of the mark and not a
// class on a wrapper here.
//
// One deviation, deliberate: in the failed state the mark is a button that
// retries. The design gives the failure a colour but no way out of it, and
// RULES.md 6 asks every screen to "recover from the worst" — the retry
// affordance the old in-trip indicator carried (KI-36 shipped it precisely
// because the queue only retries when asked) would otherwise be deleted along
// with the indicator, leaving unsent work with nothing to press. It stays an
// icon-sized target with an accessible name, not new chrome, and it is a
// button *only* while there is a failure to clear.
export function SaveLightMark() {
  const { unsent, failure, retry, refusal, discards = NO_DISCARDS } = useSaveLight();
  const [asking, setAsking] = useState(false);
  // What was asked about has landed or gone: nothing left to ask.
  if (asking && discards.length === 0) setAsking(false);
  // A write waiting in the outbox (no signal) is neither saving nor saved: the light says where it is.
  // A board unit is kept while this page sends it (ADR-100), which is not worth saying; with no signal, or with no
  // sender here, it is.
  const online = useOnline();
  const onDevice = useSyncExternalStore(
    outbox.subscribe,
    () => outbox.getSnapshot().pending.some((key) => !online || !isUnitKey(key) || !outbox.claims(key)),
    noneQueued,
  );
  // One with no sender here may be stuck for good, so what waits behind it is not "Saving…".
  const unsentHere = useSyncExternalStore(
    outbox.subscribe,
    () => outbox.getSnapshot().pending.some((key) => isUnitKey(key) && !outbox.claims(key)),
    noneQueued,
  );
  // A refused one has left the outbox for a record only its own page shows, so the light says so anywhere.
  const toChoose = useConflictCount();
  const failed = Boolean(failure);
  const saving = !failed && !unsentHere && unsent > 0;
  const changes = `${unsent} ${unsent === 1 ? "change" : "changes"}`;
  // M54: when the breathing stops on a save, not a failure, the mark takes one
  // short beat (`[data-save-beat]` in globals.css), so "saved" is a moment and
  // not only the absence of breathing. Set as `saving` falls, during render,
  // and spent on its animation's end. Under reduced motion it never animates,
  // so it stays set and draws nothing until the next save clears it.
  const [beat, setBeat] = useState(false);
  const [wasSaving, setWasSaving] = useState(saving);
  if (saving !== wasSaving) {
    setWasSaving(saving);
    setBeat(!saving && !failed);
  }

  const mark = <BrandMark size={32} tone={failed ? "danger" : "brand"} pulsing={saving} className="save-light-mark" />;

  // The status text lives in a live region beside the mark rather than on it,
  // for the reason SyncIndicator recorded before it: assistive tech registers
  // a live region when it mounts, so a region that is always present and
  // changes its text announces reliably, where one that appears and
  // disappears with the state does not. It stays polite, not assertive —
  // TripBoardScreen already raises the server's own rejection in an alert,
  // and two announcements of one event talk over each other.
  // sr-only, because the design gives the mark itself the whole job of
  // showing state — there is no visible label to read any more. The name is
  // carried on `aria-label` as well as in the text: it is the same string
  // either way, and m6-optimistic/m8-make-it-real both assert the state by
  // that attribute, a contract that predates this move and still holds.
  const resting = toChoose > 0 ? `${toChoose} ${toChoose === 1 ? "change needs" : "changes need"} your choice` : onDevice ? "Saved on this device" : "All changes saved";
  const name = !failed
    ? saving
      ? "Saving…"
      : resting
    : refusal === undefined
      ? `Couldn't save — ${changes} not sent`
      : `Couldn't save — ${changes} ${discards.length > 0 ? "not sent" : "refused"}: ${refusal}`;
  const one = discards.length === 1;
  const action =
    discards.length > 0
      ? `Discard ${discards.length} unsent ${one ? "change" : "changes"}`
      : refusal === undefined
        ? `Retry saving ${changes}`
        : `Dismiss ${unsent} refused ${unsent === 1 ? "change" : "changes"}`;
  const status = (
    <span role="status" aria-label={name} title={name} className="sr-only">
      {name}
    </span>
  );

  if (failed) {
    return (
      <span className="flex items-center gap-2.5">
        {/* The ui Button primitive rather than a bare <button> (the
            design-system lint wall bars the latter), stripped back to the
            mark's own geometry — the same treatment TripHeader gives the trip
            title when it became the settings trigger. */}
        <Button
          variant="ghost"
          // Discarding cannot be undone, and the board never drew these, so it asks first.
          onClick={discards.length > 0 ? () => setAsking(true) : retry}
          // Named for the action, not the state: the mark's colour and the
          // status region beside it already say "couldn't save", and a
          // control's name should say what pressing it does. Same name the
          // retired SyncIndicator's Retry button carried, which m6-optimistic
          // asserts.
          title={action}
          aria-label={action}
          className="h-auto rounded-xl p-0 hover:bg-transparent"
        >
          {mark}
        </Button>
        {status}
        <span className="font-display text-md font-semibold text-ink">Caesura</span>
        {asking && discards.length > 0 ? (
          <ConfirmDialog
            title={one ? "Discard this unsent change?" : `Discard ${discards.length} unsent changes?`}
            body={`${new Intl.ListFormat("en").format(discards)} ${one ? "has" : "have"} not been saved, because the server could not save ${one ? "it" : "them"}. Discarding removes ${one ? "it" : "them"} from this device for good. Later edits that depend on ${one ? "it" : "them"} may be lost too.`}
            cancelLabel={one ? "Keep it" : "Keep them"}
            confirmLabel="Discard"
            busy={false}
            onOpenChange={() => {
              keepStuckSends();
              setAsking(false);
            }}
            onConfirm={() => {
              discardStuckSends();
              setAsking(false);
            }}
          />
        ) : null}
      </span>
    );
  }

  return (
    // §13.1's phone floor on a NAV ITEM, which is what this is — the wordmark
    // is the way home from every route, and it measured 32px tall at 411px on
    // all seven of them (M26 link 14's sweep). `PHONE_TOUCH` rather than the
    // `Button` base, because a link is not a button.
    //
    // The status is a SIBLING of the link, not inside it: inside, its text
    // became part of the link's name, so the way home was announced as "All
    // changes saved Caesura". It is `sr-only`, so moving it moves nothing.
    <span className="flex items-center">
      <Link
        href={HOME_PATH}
        data-save-beat={beat || undefined}
        onAnimationEnd={() => setBeat(false)}
        className={cn("flex items-center gap-2.5 no-underline", PHONE_TOUCH)}
      >
        {mark}
        <span className="font-display text-md font-semibold text-ink">Caesura</span>
      </Link>
      {status}
    </span>
  );
}
