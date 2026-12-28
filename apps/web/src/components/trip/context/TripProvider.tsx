"use client";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  PRESENCE_WINDOW_MS,
  SUGGESTION_UNIT_COMMANDS_MAX,
  SUGGESTION_UNITS_MAX,
  type BatchableCommand,
  type TripAccess,
  type TripDetail,
  type TripHistory,
  type TripRole,
} from "@tc/contracts";
import { usePublishSaveState } from "@/components/SaveLight";
import {
  createTripSuggestion,
  fetchTripAccess,
  fetchTripDetail,
  fetchTripDetailAt,
  fetchTripEvents,
  fetchTripHistory,
  sendTripCommand,
  sendTripUnits,
  type BoardCommand,
  type CommandOutcome,
} from "@/lib/apiClient";
import { subscribeRetriedWrites, unitsAhead } from "@/lib/net";
import { attachedAccount, browserCopy, deviceCopy } from "@/lib/offline/device";
import { outbox, unitKey } from "@/lib/offline/outbox";
import { cachedRead, invalidate, writesOpen, writesSettled } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";
import {
  activeDetail,
  activeHistory,
  clearFailure,
  confirmHead,
  adoptOutcome,
  enqueue,
  failHead,
  unsentCount,
  type OptimisticState,
  type SendFailure,
} from "./optimistic";
import { isDemoTripId } from "@/lib/demoTrip";
import { firstDataSpent, primeTripSeed, seedFrom, spendFirstData, type TripFirstData, type TripSeed } from "@/lib/tripFirstData";
import { placeGhosts } from "@/lib/suggestionOverlay";
import { ProposalPreviewProvider } from "./ProposalPreview";
import { boardMode } from "@/lib/tripRole";
import { RECONNECT_TO_EDIT } from "@/lib/net";
import { writeModeFor } from "@/lib/offline/policy";
import { useOnline } from "@/lib/useOnline";
import { headSeqOf, useTripBroadcast } from "./broadcast";
import { draftStops, enqueueDraft } from "./draftQueue";
import { answered, behindStranded, drainAfter, dropKeptUnits, keepUnit, keepUnits, leaveRefusals, recordRefusal, releaseUnits, sayRefused, sendUnit, type RefusedHead } from "./queueDrain";
import { unloadFlushAfterHead } from "./unloadFlush";
import { useTripSuggestions } from "./useTripSuggestions";
import { TripSeedContext } from "./tripSeed";
import { TripCtxContext, type DispatchResult, type Status, type SuggestionDraft } from "./tripContext";

// The context and its read hooks live in `./tripContext`, zod-free, and are
// re-exported here so the call sites that already read the trip through
// this module keep working. The homepage's first load imports them from
// there directly, without this file's typed-client import — see that file.
export { useOptionalTrip, useTrip } from "./tripContext";
export type { DispatchResult, SuggestionDraft, TripCtx } from "./tripContext";

// W66: why a suggester's edit is refused while their draft is being sent.
const DRAFT_BUSY = "Your suggestion is still sending. Make this change once it has gone.";
const NOBODY_ONLINE: ReadonlySet<string> = new Set();

// History commands (undo/redo/revert) are NOT optimistically predicted — they
// depend on the full event log, which the client does not hold. They're sent
// directly and reconciled from the authoritative response, and refuse to run
// while anything is pending (don't interleave with unconfirmed optimistic edits).
const HISTORY_TYPES = new Set(["UndoLastChange", "RedoChange", "RevertToState"]);

/**
 * The seed this provider starts from, decided once, on its first render: the
 * server's first data decoded, or `null` to read everything on mount.
 *
 * Primed into the query cache HERE, during render, and only in a browser
 * (`primeTripSeed` holds its own guard too): the board's reads and the
 * Overview's are children, and React runs a child's effects before its
 * parent's, so a prime in an effect would come after the reads it exists to
 * answer. `null` for a replayed page whose answer this document has already
 * adopted (`firstDataSpent`) — its data is as old as the visit it came from —
 * and while a write to this trip is still open (`writesOpen`): the server may
 * have read before it landed, and nothing may be stored under an open write
 * scope (`queryCache.ts`), so that mount reads for itself, as before.
 */
function adoptFirstData(tripId: string, initial: TripFirstData | null): TripSeed | null {
  if (initial === null || initial.trip.trip.tripId !== tripId) return null;
  const browser = typeof window !== "undefined";
  if (browser && (firstDataSpent(initial) || writesOpen(tripKeys.all(tripId)))) return null;
  const seed = seedFrom(initial);
  if (browser) primeTripSeed(tripId, seed);
  return seed;
}

export function TripProvider({
  tripId,
  initial = null,
  children,
}: {
  tripId: string;
  /**
   * The trip's first reads, answered by the page on the server
   * (`server/planning/tripFirstData.ts`). With it the provider starts `ready`, issues
   * none of `load`'s reads, and the board's header and the view's placeholder
   * are in the first HTML (the lens mounts at hydration); without
   * it, everything is read on mount as before.
   */
  initial?: TripFirstData | null;
  children: React.ReactNode;
}) {
  const [seed] = useState(() => adoptFirstData(tripId, initial));
  useEffect(() => {
    if (initial !== null) spendFirstData(initial);
  }, [initial]);
  const [optimistic, setOptimistic] = useState<OptimisticState | null>(() =>
    seed === null ? null : { confirmed: { detail: seed.detail, history: seed.history }, pending: [] },
  );
  const [status, setStatus] = useState<Status>(seed === null ? "loading" : "ready");
  const [error, setError] = useState<string | null>(null);
  // From here to `inviteOut`, a seed starts the state `adoptAccess` below would
  // set from the same read — on the first render, so a viewer's first HTML is
  // already a viewer's board.
  const [myRole, setMyRole] = useState<TripRole | null>(seed?.access.myRole ?? null);
  const [access, setAccess] = useState<TripAccess | null>(seed?.access ?? null);
  const [accessUnknown, setAccessUnknown] = useState(false);
  const [online, setOnline] = useState<ReadonlySet<string>>(NOBODY_ONLINE);
  // Every 2s poll reports it; an unchanged answer keeps the same set, so the
  // avatars do not re-render on every tick. An answer is dropped once it is as
  // old as the server's window: polling stops under a history preview, and a
  // poll whose presence read failed carries none, so nothing else would.
  const onlineExpiry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onPresence = useCallback((ids: readonly string[]) => {
    setOnline((prev) => (ids.length === prev.size && ids.every((id) => prev.has(id)) ? prev : new Set(ids)));
    clearTimeout(onlineExpiry.current);
    onlineExpiry.current = setTimeout(() => setOnline(NOBODY_ONLINE), PRESENCE_WINDOW_MS);
  }, []);
  useEffect(() => () => clearTimeout(onlineExpiry.current), []);
  // An invite still out, as of the access read or one made here since (W73).
  const [inviteOut, setInviteOut] = useState(() => seed?.access.invites.some((i) => i.status === "pending") ?? false);
  // See `remoteRevision` on the context type for why this is a counter.
  const [remoteRevision, setRemoteRevision] = useState(0);
  // The same value twice is no re-render, so every poll may set it.
  const [chatRev, setChatRev] = useState<string | null>(null);
  const [accessLost, setAccessLost] = useState(false);
  const [previewSeq, setPreviewSeq] = useState<number | null>(null);
  const [previewTrip, setPreviewTrip] = useState<TripDetail | null>(null);
  const [draftSending, setDraftSending] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  // A ref, like `inFlight`: a double click, or an edit, lands before the
  // re-render that would show the send is out. `runDispatch` reads it (W66).
  const sendingDraft = useRef(false);
  // Mirrors `optimistic` so `runDispatch` can predict against the CURRENT queue
  // without taking it as a dependency. Two things depend on that: the callback
  // keeps a stable identity (a drag captures it once and must not see it swap
  // mid-gesture), and a second dispatch in the same tick chains off the first
  // instead of re-reading a render-old value. Both broke the unscheduled-rack
  // drag when this was written as a plain dependency.
  const optimisticRef = useRef<OptimisticState | null>(null);

  // The last `accessRev` this provider has acted on, and one being acted on.
  // Read and written by `onAccessRevision` below; seeded here.
  const seenAccessRev = useRef<string | null>(seed?.access.accessRev ?? null);
  const readingAccessRev = useRef<string | null>(null);

  // Nothing a read sets lands after the provider unmounts: the first load, a
  // time-travel read (`enter`), the poll's refetch (`onRemoteChange`) and the
  // access re-read (`reloadAccess`) all set state after an await, so React
  // reading `window.event` to price a late update, after a test's jsdom is
  // gone, would reject a promise no caller sees
  // (KI-2026-10-28-d; `useTripSuggestions` has the same guard for
  // KI-2026-10-25-w).
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const adoptAccess = useCallback((value: TripAccess) => {
    setAccess(value);
    // **The read's own revision is the baseline** (KI-2026-10-05-g, spec W22).
    // The server reads it before the members, so it is never newer than the
    // list adopted here: any rev the poll reports after this that differs is a
    // write this list may not show, and is re-read. Seeding from the first
    // poll instead absorbed a write made between `load` and that poll, such
    // as an invite accepted inside the first 2s interval.
    //
    // This also re-baselines after a local write's re-read. W19 avoided that,
    // because a rev from the poll could include a concurrent remote change
    // the list did not. A rev read before its list cannot.
    if (value.accessRev !== undefined) seenAccessRev.current = value.accessRev;
    setMyRole(value.myRole);
    // Only an owner is shown invites (`TripAccess`), and only an owner can be
    // alone on a trip someone is about to join: an editor or a suggester is
    // already a second member.
    setInviteOut(value.invites.some((i) => i.status === "pending"));
    // A later read that answered means the role is known again.
    setAccessUnknown(false);
  }, []);

  const load = useCallback(async () => {
    try {
      const [detailResult, historyResult, accessResult] = await Promise.all([
        // Read through the cache (ADR-046). These three fire on every MOUNT of
        // this provider, which is every arrival at the trip route — so home →
        // trip → home → trip paid for six reads of documents that had not
        // moved, and the first of them duplicated the `TripDetail` the home
        // page's hero had just fetched for its stats.
        //
        // `DEDUPE.NAVIGATION` (5s) and not longer, deliberately. This used
        // to say "with no polling and no socket anywhere in this app,
        // remounting IS how you find out a co-traveller edited the trip" —
        // true when ADR-046 wrote it, and **no longer true since M13 link 2**:
        // `useTripBroadcast` below polls this trip's log and refetches when it
        // moves. The window is still sized to one navigation round trip, and
        // every command invalidates it (`sendTripCommand`'s `finally`), so it
        // can only ever hide a REMOTE write, never one of yours — and the
        // broadcast refetch invalidates before it reads, so the poll is never
        // answered out of the cache it exists to bypass.
        cachedRead(tripKeys.detail(tripId), () => fetchTripDetail(tripId)),
        cachedRead(tripKeys.history(tripId), () => fetchTripHistory(tripId)),
        // Failure here is deliberately non-fatal: `myRole` stays null and the
        // board behaves exactly as it did before roles existed. The server is
        // the boundary; this read only decides what the UI *offers*.
        cachedRead(tripKeys.access(tripId), () => fetchTripAccess(tripId)),
      ]);
      if (!mounted.current) return;
      if (accessResult.ok) adoptAccess(accessResult.value);
      else {
        setAccess(null);
        setMyRole(null);
        setInviteOut(false);
      }
      // Reviewed and kept non-fatal, deliberately, against the alternative
      // (docs/reviews/2026-08-28-m11-pr71-review.md §5's PLAUSIBLE edge): a
      // failed access read for a real VIEWER leaves the board live, and every
      // write they then attempt 403s into a retained queue whose retry can
      // never succeed. Treating an unknown role as read-only would fix that
      // case and break the commoner one — an OWNER locked out of their own
      // trip by one 500 on a secondary read, with no way back but a reload.
      // A false "view only" is the worse failure, and it would be the more
      // frequent one, so the failure is surfaced rather than acted on:
      // `accessUnknown` is what TripHeader says out loud, so a later refusal
      // is expected rather than mystifying. The security boundary is
      // unchanged either way — the server refuses every write independently
      // (accessPolicy.ts), and it is the only thing that ever did.
      setAccessUnknown(!accessResult.ok);
      if (!detailResult.ok) {
        // Not on the trip: the screens say that, not the server's bare `forbidden` (KI-2026-10-05-h).
        if (detailResult.error.status === 403) setAccessLost(true);
        setStatus(detailResult.error.status === 401 ? "unauthenticated" : "error");
        setError(detailResult.error.message);
        return;
      }
      setAccessLost(false);
      setOptimistic({
        confirmed: {
          detail: detailResult.value,
          history: historyResult.ok
            ? historyResult.value
            : { tripId, entries: [], canUndo: false, canRedo: false },
        },
        pending: [],
      });
      setStatus("ready");
    } catch (err) {
      // `status` has exactly one terminal-looking value that renders nothing
      // and says nothing — "loading" — so any throw that escapes here leaves
      // a permanent spinner with no error and no retry
      // (docs/reviews/2026-08-28-project-review.md §1.1, second site). The
      // apiClient helpers resolve rather than reject now, which makes this
      // unreachable through them; it is kept because the cost of being wrong
      // about that is a page that never loads and never explains itself.
      setStatus("error");
      setError(err instanceof Error ? err.message : "Could not load this trip.");
    }
  }, [tripId, adoptAccess]);

  // KI-2026-09-14-e: the read above is correct when taken, but a write to this
  // trip already on the wire when it was taken may be applied after it — the
  // previous board's in-flight head, or KI-5's unmount flush, landing after
  // you navigated back. On a solo trip nothing else would ever read again, so
  // the board stayed without that write until a reload. Asked once, at mount,
  // and acted on only after `load` has set its state, so the re-read cannot be
  // overtaken by the answer it corrects.
  const onRemoteChangeRef = useRef<() => void>(() => {});
  // A seeded provider skips `load` — the server answered it — and keeps the
  // check: a write the previous board left on the wire is just as likely to
  // land after a server render as after a read of the provider's own.
  //
  // **And asks once whether the log has moved past the seed** (PR 486 e2e,
  // m26-phone-plan). A write sent as the last page went — KI-5's `pagehide`
  // flush, a reload straight after an edit — can land after the server read
  // this page's seed, and no write scope in this document knows of it. A solo
  // trip runs no poll timer, so nothing else would ever look: the board showed
  // the edit undone until the next reload. One events read, from the seed's
  // head; news is the same re-read the poll makes.
  //
  // News is measured against the confirmed head when the answer arrives, not
  // the seed's: a command of your own confirmed meanwhile has moved the head,
  // and re-reading for it could briefly undo a second edit (`adoptOutcome`
  // has no seq guard). The answer is used for its head only; the revisions it
  // carries are left to the poll.
  const seedIsCurrent = useCallback(
    async (stillMounted: () => boolean) => {
      if (seed === null) return;
      const result = await fetchTripEvents(tripId, headSeqOf(seed.history));
      if (!result.ok || !stillMounted()) return;
      const confirmed = optimisticRef.current ? headSeqOf(optimisticRef.current.confirmed.history) : 0;
      const known = Math.max(headSeqOf(seed.history), confirmed);
      if (result.value.resync || result.value.headSeq > known) onRemoteChangeRef.current();
    },
    [seed, tripId],
  );
  useEffect(() => {
    let live = true;
    const settled = writesSettled(tripKeys.all(tripId));
    void (seed === null ? load() : seedIsCurrent(() => live)).then(async () => {
      if (!settled) return;
      await settled;
      if (live) onRemoteChangeRef.current();
    });
    return () => {
      live = false;
    };
  }, [load, tripId, seed, seedIsCurrent]);

  const exit = useCallback(() => {
    setPreviewSeq(null);
    setPreviewTrip(null);
  }, []);

  const pending = (optimistic?.pending.length ?? 0) > 0;

  const enter = useCallback(
    async (seqArg: number) => {
      if (pending) return; // cannot branch history preview from unconfirmed state
      const result = await fetchTripDetailAt(tripId, seqArg);
      if (!mounted.current) return;
      if (result.ok) {
        setPreviewSeq(seqArg);
        setPreviewTrip(result.value);
      } else {
        setError(result.error.message);
      }
    },
    [tripId, pending],
  );

  // A viewer holds read access and executes no planning command at all
  // (accessPolicy.ts's MINIMUM_ROLE table has no "viewer" entry), and nor
  // does a suggester. Stopping a viewer at dispatch rather than at the network
  // means the optimistic queue never predicts a change that is going to be
  // refused — which is what would otherwise make a card visibly move and then
  // jump back. A suggester's edits are queued and held instead (spec §2.3).
  //
  // `myRole === null` writes: an unknown role leaves the board as it was
  // before roles existed — see `load()` for why, which `boardMode` alone would
  // reverse (it answers "read" for no role).
  //
  // W8, default closed: `readOnly` is "may not write directly", so it is true
  // for a suggester and every consumer keeps hiding its control until it opts
  // in to suggest mode through `canEditBoard`.
  const mode = myRole === null ? "write" : boardMode(myRole);
  // With no signal the board reads and does not edit (D4): whether it may is the policy table's say, the
  // same row `send()` consults, so this folds into `readOnly` rather than adding a second rule.
  const hasSignal = useOnline();
  // A viewer is read-only either way, and is told that rather than to reconnect.
  const offline = !hasSignal && mode !== "read" && writeModeFor("units", [])?.mode === "refuse";
  const readOnly = mode !== "write" || offline;
  const canEditBoard = mode !== "read" && !offline;
  // Read by the unload paths below, which are registered once and must see the
  // mode as it is when the page goes, not as it was when they were made.
  const suggesting = useRef(false);
  suggesting.current = mode === "suggest";

  // Sequential sender: whenever there is a pending head and nothing already in
  // flight, send the head; reconcile or roll back on its result. Only one send
  // is ever in flight — `inFlight` is a ref (not state) so re-renders that fire
  // while a send is outstanding don't kick off a second send for the same head.
  const inFlight = useRef(false);
  // KI-5. Units this sender has put on the wire and the server has not
  // refused. The in-app drain sends only units NOT in here: it waits for the
  // unit in flight to answer, so it has no reason to send it again. The
  // `pagehide` flush sends them too, by key (ADR-066), because it cannot wait.
  // Tracked by id rather than read off `inFlight`, which is cleared a render
  // before `confirmHead` removes the head it was about.
  const sentIds = useRef(new Set<string>());
  // KI-5. Units the unload flush has taken over. The sender never sends one:
  // it stops at the first and waits for the flush to answer.
  const handedOff = useRef(new Set<string>());
  // KI-5. The sender's current send, so an unmount can wait for it to settle
  // before draining what is behind it (`drainAfter`).
  const inFlightSend = useRef<Promise<void> | null>(null);
  // Set when the server refuses the head for good, until Retry: nothing behind it is kept (ADR-100), so
  // nothing behind it is sent without the user asking, here or at the next open.
  const headRefused = useRef<RefusedHead | null>(null);
  // The account this board's edits are made under: the first whose copy this provider saw.
  const madeBy = useRef<string | null>(null);
  madeBy.current ??= attachedAccount();
  // The outbox moving is what lets a sender that was waiting on an earlier unit try again.
  const kept = useSyncExternalStore(outbox.subscribe, outbox.getSnapshot, outbox.getSnapshot);
  const [wake, setWake] = useState(0);
  useEffect(() => {
    // The `failure` clause is load-bearing (KI-36): now that a failed send
    // RETAINS its queue, emptiness alone no longer stops the sender, and
    // without this the effect re-fires on the retained head and re-sends the
    // same rejected command without bound. Only `retry()` lifts the gate.
    if (!optimistic || optimistic.pending.length === 0 || optimistic.failure || inFlight.current) return;
    // A suggester's queue is the draft: it waits for `draft.send`, and the
    // server would refuse it as commands anyway.
    if (mode === "suggest") return;
    const head = optimistic.pending[0]!;
    if (handedOff.current.has(head.id)) return;
    inFlight.current = true;
    inFlightSend.current = (async () => {
      let result: { ok: true; value: CommandOutcome } | { ok: false; error: { status: number; message: string; code?: string } };
      try {
        // Units an earlier page left on the device were made first, so they go first. Until the server
        // has answered them this one waits: sent now, they would land on top of it.
        let ahead = false;
        // Asked only where there can be an answer: with no copy at all, the send goes in this same tick.
        if (attachedAccount() !== null || browserCopy() !== null) {
          ahead = await unitsAhead(tripId, head.id);
          // The drain or the unload flush took it while this was being decided.
          // With the board gone it is the drain's, unless an earlier send of it got no answer: then the
          // cleanup counted it as on the wire, the drain will not send it, and it goes from here.
          const resend = sentIds.current.has(head.id);
          if (handedOff.current.has(head.id) || (!mounted.current && !resend)) return;
          // Kept, it waits on the device until the outbox moves.
          if (ahead && outbox.holds(unitKey(tripId, head.id))) {
            inFlight.current = false;
            // Gone while this was being decided: no change of the outbox is coming to run it again.
            if (!behindStranded(tripId, head)) setWake((n) => n + 1);
            return;
          }
        }
        // Not kept, it has nowhere to wait: a send that failed, with the light's Retry like any other.
        if (ahead && mounted.current) result = { ok: false, error: { status: 0, message: "Your earlier changes have not been saved yet" } };
        else {
          sentIds.current.add(head.id);
          result = await sendUnit(tripId, head);
        }
      } catch (err) {
        // A throw here is a failed send like any other, and is treated as one
        // so the user gets KI-36's retained queue and manual retry. It should
        // be unreachable — every apiClient helper resolves rather than
        // rejects (see its module invariant) — but this is the site where
        // being wrong was catastrophic: the reset below was skipped, the
        // sender stayed gated for the life of the page, and every queued edit
        // was lost on navigation with the header still saying "Saving…"
        // (docs/reviews/2026-08-28-project-review.md §1.1).
        result = { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
      } finally {
        // Unconditional, and the whole point of the try/finally: nothing on
        // any path may leave the sequential sender permanently in flight.
        inFlight.current = false;
      }
      // Unanswered stays kept; with the board gone, the drain that took this unit over releases it.
      if (answered(result)) dropKeptUnits(tripId, [head]);
      // Refused for good with the board up: what is behind it waits for Retry, in memory only. With the
      // board gone the drain sends those, each decided on its own.
      if (mounted.current && !result.ok && result.error.code !== "no-op" && answered(result)) {
        headRefused.current = { unit: head, reason: result.error.message, at: Date.now() };
        const behind = (optimisticRef.current?.pending ?? []).filter((u) => u.id !== head.id);
        recordRefusal(tripId, headRefused.current, behind.length, madeBy.current);
        dropKeptUnits(tripId, behind);
      } else if (!result.ok && result.error.code !== "no-op" && answered(result)) sayRefused(tripId, head, result.error.message, madeBy.current);
      // Built out here, not inside the updater below: `new Date()` is a
      // wall-clock read and updaters must stay pure (React may invoke them
      // more than once), which is the same reason setError is decided out
      // here. `failHead` takes the timestamp as a parameter and never reads a
      // clock itself, so the reducer stays testable with a fixed instant.
      const failure: SendFailure | null =
        result.ok || result.error.code === "no-op"
          ? null
          : {
              at: new Date().toISOString(),
              message: result.error.message,
              ...(result.ok || result.error.status !== 0 ? {} : { unanswered: true as const }),
            };
      // Refused, so not applied: the head is retained and is unsent work again.
      // Only a refusal the SERVER answered, though. `status: 0` is a request
      // that produced no response — and a reload produces exactly that for the
      // unit in flight: Chromium cancels its fetch as the page goes, which can
      // be after the server applied it. From Chromium 151 on that rejection
      // lands just before `pagehide`, ahead of the render that would record
      // the failure (PR #234's CI red, KI-5). Unknown is treated as sent. The
      // flush now carries it either way, by key (ADR-066), and the server
      // leaves it out if it landed; this keeps the in-app drain from sending
      // it a second time.
      if (failure && !result.ok && result.error.status !== 0) sentIds.current.delete(head.id);
      setOptimistic((prev) => {
        if (!prev) return prev;
        if (result.ok) {
          return confirmHead(prev, result.value);
        }
        // A "no-op" (e.g. re-setting a value to what it already is) changed
        // nothing — surfacing it as a page alert alarms the user for a
        // harmless action (#7HuQy). Treat it as a benign no-op: no error, and
        // the (already-applied-optimistically) head is simply confirmed away
        // against the existing confirmed state. `failure === null` on a failed
        // result means exactly this case.
        if (!failure) return confirmHead(prev, prev.confirmed);
        return failHead(prev, failure);
      });
      // Decided from `result` (already known, outer scope) rather than from
      // inside the setOptimistic updater above — updater functions must stay
      // pure, since React may invoke them more than once.
      if (result.ok) {
        setError(null);
      } else if (result.error.code !== "no-op") {
        setError(result.error.message);
      }
    })();
  }, [optimistic, tripId, mode, kept, wake]);

  // Both refusals below say the same thing, but not in the same words: on the
  // demo board (`/demo`, ADR-031) the reader is a stranger who was invited to
  // poke at it, and "you have view-only access to this trip" reads as a
  // permissions problem they did something wrong to hit. It is neither — it is
  // the answer to "what would happen if I could edit this", and the honest
  // reply names the way to find out.
  const refusal = isDemoTripId(tripId)
    ? "This is an example trip, so nothing here changes. Make it yours and every part of it becomes editable."
    : "You have view-only access to this trip.";

  // Suggest mode enqueues exactly as write mode does; only the sender differs.
  const runDispatch = useCallback((commands: BatchableCommand[]): DispatchResult => {
    if (offline) {
      setError(RECONNECT_TO_EDIT);
      return { ok: false, message: RECONNECT_TO_EDIT };
    }
    if (mode === "read") {
      setError(refusal);
      return { ok: false, message: refusal };
    }
    // Predicted OUTSIDE the updater, against `optimistic` from this render.
    //
    // It used to be computed inside `setOptimistic`, assigning to a `let` that
    // the line after the call then read. React does not run an updater
    // synchronously — updaters run in the render phase — so that read always
    // saw `null` and EVERY predicted rejection was silent: no send, no
    // message, a click that did nothing. Mitchell hit this walking the #71
    // preview: a trip whose state rejects every command (a deleted one, say,
    // which `decideCommand` refuses wholesale) looked simply inert.
    //
    // The send effect above already computes its failure in the outer scope
    // for exactly this reason and says so — "updater functions must stay pure,
    // since React may invoke them more than once". This is that rule applied
    // to the path that was still breaking it.
    const base = optimisticRef.current;
    if (!base) return { ok: false, message: "This trip hasn't finished loading. Try again in a moment." };
    // W50: the suggestions route takes no more than this, and refuses a draft
    // past it whole. Refused at the edit instead, which the author can act on;
    // the draft already made is untouched.
    if (mode === "suggest" && commands.length > SUGGESTION_UNIT_COMMANDS_MAX) {
      const overCap = `One suggested change holds up to ${SUGGESTION_UNIT_COMMANDS_MAX} edits. Make it in smaller steps.`;
      setError(overCap);
      return { ok: false, message: overCap };
    }
    // W66: the draft is paused while it is being sent. An edit now would be
    // predicted on top of units that are leaving it, and could name a stop
    // only they create — a dependency on another suggestion (W9 rules those
    // out). Refused before it is queued, so nothing moves and jumps back.
    if (mode === "suggest" && sendingDraft.current) {
      setError(DRAFT_BUSY);
      return { ok: false, message: DRAFT_BUSY };
    }
    // W75: in a draft, an edit to a stop the draft added joins the change that
    // added it, so the count is of changes a reviewer will see.
    const result = (mode === "suggest" ? enqueueDraft : enqueue)(base, crypto.randomUUID(), commands);
    if (!result.ok) {
      // A no-op changed nothing, which is not worth alarming anyone about —
      // the same judgement the send effect makes on the server's own no-op.
      setError(result.code === "no-op" ? null : result.message);
      return result.code === "no-op" ? { ok: true } : { ok: false, message: result.message };
    }
    // W50, after the fold: an edit that joins or cancels a change adds none,
    // so a full draft still takes it.
    if (mode === "suggest" && result.state.pending.length > SUGGESTION_UNITS_MAX) {
      const overCap = `A suggestion holds up to ${SUGGESTION_UNITS_MAX} changes. Send these first.`;
      setError(overCap);
      return { ok: false, message: overCap };
    }
    // Advanced before `setOptimistic` so anything dispatched later in this same
    // tick predicts against this result rather than the pre-dispatch queue.
    optimisticRef.current = result.state;
    setError(null);
    setOptimistic(result.state);
    // On the device before it is sent (ADR-100). Never a draft: only its author sends one.
    if (mode === "suggest") return { ok: true };
    if (headRefused.current) recordRefusal(tripId, headRefused.current, result.state.pending.length - 1, madeBy.current);
    else keepUnit(tripId, result.state.pending.at(-1)!, madeBy.current);
    return { ok: true };
  }, [mode, refusal, offline, tripId]);

  // ---- M13 link 2: a co-traveller's edits arrive ------------------------
  //
  // The poll says only "the trip moved"; the authoritative detail comes from
  // the server's own projection. **Deliberately a refetch and not a client-side
  // fold of the envelopes the poll returns**: `tripDetailFromState` takes a
  // ConflictContext and the server projects with `serverConflictContext()`, so
  // folding here with a different one would let `confirmed` — which is supposed
  // to BE authoritative server state — disagree with the server about which
  // conflicts exist. That is precisely the area link 4 is about, and a
  // divergence there would be invisible until it mattered. The envelopes are
  // not wasted: they are what link 4 reads to know which stop a remote edit
  // touched.
  const onRemoteChange = useCallback(() => {
    // Bumped FIRST, and outside the async body on purpose: a reader of this
    // trip's notebook pages has its own fetch to do, and making it wait for
    // this provider's detail+history round trip would add latency for no
    // reason. The two reads are independent.
    setRemoteRevision((n) => n + 1);
    void (async () => {
      // Invalidate BEFORE reading. `cachedRead`'s 5s window and the poll's 5s
      // interval are the same order of magnitude, so without this the refetch
      // triggered by a poll could be answered out of the very cache entry the
      // poll just proved stale.
      invalidate(tripKeys.all(tripId));
      const [detailResult, historyResult] = await Promise.all([
        cachedRead(tripKeys.detail(tripId), () => fetchTripDetail(tripId)),
        cachedRead(tripKeys.history(tripId), () => fetchTripHistory(tripId)),
      ]);
      if (!mounted.current) return;
      // A failed refetch is silent for the same reason a failed poll is: the
      // next tick tries again, and nothing local is lost by missing one.
      if (!detailResult.ok || !historyResult.ok) return;
      // Through `adoptOutcome`, never around it (ADR-049 Decision 4). A remote
      // edit arriving mid-queue is the same problem as a local outcome arriving
      // mid-queue: adopt the authoritative state, re-predict what is queued.
      // Assigning `{ confirmed, pending: [] }` here would have made remote edits
      // a fourth member of the KI-5/KI-90 loss class link 3 just closed.
      setOptimistic((prev) =>
        prev
          ? adoptOutcome(prev, { detail: detailResult.value, history: historyResult.value })
          : prev,
      );
    })();
  }, [tripId]);
  onRemoteChangeRef.current = onRemoteChange;

  // ---- Travellers D11: who is on the trip moved ---------------------------
  //
  // Accepting an invite, revoking one, removing someone, a role change and a
  // travelling toggle write no planning event, so `headSeq` stays still for
  // all of them. The trip detail still moves: its per-person totals count
  // travellers, overlaid on read (`server/access/overlay.ts`). So this is
  // `onRemoteChange` — which clears the trip's cache and re-reads the detail —
  // plus the access read it does not make. `onRemoteChange` runs first: its
  // `invalidate` is what keeps the access read below from being answered out
  // of the 5s cache.
  //
  // Only the newest read lands. A poll's and a local write's can cross.
  const accessTicket = useRef(0);
  // Resolves with what was read, or null when the read failed.
  const reloadAccess = useCallback(async (): Promise<TripAccess | null> => {
    onRemoteChange();
    const ticket = ++accessTicket.current;
    const result = await cachedRead(tripKeys.access(tripId), () => fetchTripAccess(tripId));
    if (!mounted.current) return result.ok ? result.value : null;
    // Silent on failure, like the detail re-read: the last good answer stays,
    // and `accessUnknown` is about the load, not about a background read.
    if (ticket === accessTicket.current && result.ok) adoptAccess(result.value);
    return result.ok ? result.value : null;
  }, [tripId, onRemoteChange, adoptAccess]);
  const refreshAccess = useCallback(() => void reloadAccess(), [reloadAccess]);
  // A write the save light's Retry landed has no screen waiting on it to ask for this.
  useEffect(() => subscribeRetriedWrites(tripKeys.all(tripId), refreshAccess), [tripId, refreshAccess]);

  // The poll's `accessRev`, against the baseline `adoptAccess` seeded from the
  // access read itself (W22).
  //
  // **Only a fallback: with no baseline, the first rev seen becomes it.** This
  // happens when the load's access read failed or carried no rev, such as on
  // the demo trip or when the server's rev read failed. Then the first poll
  // is the trip as `load` read it, give or take one interval, and an Access
  // write inside that window shows only on the next one (KI-2026-10-05-g).
  //
  // Marked seen only once the re-read has landed (suggester spec W68's rule for
  // `suggestionsRev`): a failed one leaves it behind, so the next poll retries.
  // A re-read that carried its own rev has already been adopted with it, and
  // that rev is at least as new as this one, so it is not overwritten.
  const onAccessRevision = useCallback(
    (rev: string) => {
      if (seenAccessRev.current === null) {
        seenAccessRev.current = rev;
        return;
      }
      if (rev === seenAccessRev.current || rev === readingAccessRev.current) return;
      readingAccessRev.current = rev;
      void reloadAccess().then((read) => {
        if (readingAccessRev.current === rev) readingAccessRev.current = null;
        if (read !== null && read.accessRev === undefined) seenAccessRev.current = rev;
      });
    },
    [reloadAccess],
  );

  // `boardMode(myRole)`, not `mode`: an unknown role leaves the board live
  // (W21), but a list we may not be allowed to read is not worth asking for
  // until the role is known.
  const { suggestions, onRevision: onSuggestionsChanged } = useTripSuggestions({
    tripId,
    enabled: status === "ready" && boardMode(myRole) !== "read",
    onAccepted: onRemoteChange,
  });

  const dispatch = useCallback(
    async (command: BoardCommand): Promise<DispatchResult> => {
      // History commands need "editor" (W13), so a suggester is refused them
      // as a viewer is; anything else is runDispatch's to decide.
      if (offline) {
        setError(RECONNECT_TO_EDIT);
        return { ok: false, message: RECONNECT_TO_EDIT };
      }
      if (readOnly && (mode === "read" || HISTORY_TYPES.has(command.type))) {
        setError(refusal);
        return { ok: false, message: refusal };
      }
      if (HISTORY_TYPES.has(command.type)) {
        // The REF, not the render-time `pending` (KI-70). This used to be the
        // only thing that made the reconcile below safe; since M13 link 3 that
        // reconcile re-predicts rather than clearing, so the guard no longer
        // carries correctness — it is now a PRODUCT rule, and the one KI-90
        // declined to decide: a history command does not start while unsent
        // work is queued. Whether it should (and whether the silent `return`
        // should say so) is still open, and is a decision, not a bug.
        //
        // It used to read a value derived during render — so an undo/redo/revert
        // fired in the same tick as an accepted enqueue saw the PRE-enqueue
        // `false`, passed, and reconciled away the unit that had been queued a
        // moment earlier. One user edit gone, with no error and no count.
        //
        // `runDispatch` advances `optimisticRef.current` synchronously for
        // exactly this hazard ("anything dispatched later in this same tick
        // predicts against this result rather than the pre-dispatch queue");
        // the history branch now guards on the same value it is guarding.
        // Refused, not accepted (CodeRabbit, PR #269): nothing was sent, and
        // `DispatchResult` means "accepted" by `ok: true`. Still silent on the
        // board, as KI-90 left it — this only stops the result lying.
        if ((optimisticRef.current?.pending.length ?? 0) > 0) {
          return { ok: false, message: "Your last changes are still saving. Try again in a moment." };
        }
        setError(null);
        const result = await sendTripCommand(command);
        if (!result.ok) {
          // An undo that named its batch (an assistant card's, M27 D17) and
          // found another change on top. Nothing was appended, and the refusal
          // itself proves the log moved — so this is remote news, fetched the
          // same way a poll's is. The card that sent it derives "Changed
          // since" from the history that comes back; a banner would say the
          // same thing a second time, somewhere else.
          if (result.error.code === "undo-target-changed") {
            onRemoteChange();
            return { ok: false, message: result.error.message };
          }
          if (result.error.code !== "no-op") {
            setError(result.error.message);
            return { ok: false, message: result.error.message };
          }
          return { ok: true };
        }
        // KI-90: this was `{ confirmed: result.value, pending: [] }`. The guard
        // above runs BEFORE the await, so a unit enqueued while the undo was in
        // flight — a window measured in network latency — was discarded here on
        // arrival. `adoptOutcome` re-predicts the queue onto the authoritative
        // result instead of clearing it, so the reconcile is non-lossy whatever
        // the queue holds by the time it lands.
        setOptimistic((prev) => (prev ? adoptOutcome(prev, result.value) : prev));
        exit();
        return { ok: true };
      }
      return runDispatch([command as BatchableCommand]);
    },
    // No `pending` here any more: the guard above reads the ref instead, so
    // this callback no longer has to be rebuilt on every queue change — and
    // one fewer render-time value closed over is one fewer way to read a
    // stale one.
    [runDispatch, exit, readOnly, mode, refusal, offline, onRemoteChange],
  );

  // ---- KI-5: the queue outlives the page ---------------------------------
  //
  // The queue lives in memory and the sender drains it one unit per round
  // trip, so a reload, a closed tab or an in-app navigation away from the trip
  // used to drop everything still queued behind the unit in flight — with the
  // header having already shown it as applied. Two exits, handled differently:
  //
  // - **`pagehide`** — the document is going. Nothing can be waited for, so
  //   the whole queue goes to the server at once as ONE keepalive batch
  //   (`unloadFlush.ts` says why one), the unit in flight included. Every unit
  //   carries its key (ADR-066): a unit the server has already applied is left
  //   out, and one that never arrived is applied first, in its place. A flush
  //   that loses the race to the unit in flight is run again and then leaves
  //   it out, and a unit in flight that loses to the flush is answered from
  //   its receipt. Nothing is applied twice, and what lands is always a prefix
  //   of what the user did.
  // - **Unmount with the page alive** — an in-app navigation away from the
  //   trip. Here there is time, so the queue is drained properly: after the
  //   unit in flight has answered, one unit at a time, in order, each its own
  //   history entry, by a drain that outlives this provider (`queueDrain.ts`).
  //
  // Deliberately not a `beforeunload` prompt, and nothing here delays leaving
  // (Mitchell, 2026-07-20). The save light still says "Saving…" for as long
  // as it is true. The one prompt is a suggester's draft's, below (W72),
  // because nothing sends a draft on its own.
  //
  // What neither sends, on purpose:
  // - **On an in-app navigation, a unit already sent.** The drain waits for
  //   its answer instead (see `sentIds`).
  // - **A queue whose head the server refused** (KI-36). Nothing re-sends a
  //   refused change without the user asking, and leaving is not asking.
  // - **A suggester's draft** (W7). Flushed, it would go as commands, which
  //   the server refuses: lost anyway, and noisily. An unsent draft is lost on
  //   leaving in v1, once the browser has asked (W72).
  const unsentUnits = useCallback(() => {
    const state = optimisticRef.current;
    if (!state || state.failure || suggesting.current) return [];
    return state.pending.filter((u) => !sentIds.current.has(u.id) && !handedOff.current.has(u.id));
  }, []);

  const flushOnPageHide = useCallback(
    () => {
      const state = optimisticRef.current;
      // A failure the server never answered (`unanswered`: the fetch was
      // cancelled as the page went) refused nothing, and the flush resends
      // under the same key (ADR-066), so it does not hold the queue back. A
      // refusal the server did answer still does (KI-36).
      if (!state || (state.failure && !state.failure.unanswered) || suggesting.current) return;
      // The unit in flight goes too, by key: its answer may never arrive.
      const queued = state.pending.filter((u) => !handedOff.current.has(u.id));
      const head = queued[0];
      // Behind one with no sender, nothing goes: what is kept is the replay's, in order.
      if (head !== undefined && behindStranded(tripId, head)) return;
      const flush = unloadFlushAfterHead(queued, { headSent: head !== undefined && sentIds.current.has(head.id) });
      if (!flush) return;
      // The flush takes over only the units the sender had not sent. One it had
      // sent is still the sender's to confirm or fail, if the page survives.
      const ids = flush.units.filter((u) => !sentIds.current.has(u.id)).map((u) => u.id);
      for (const id of ids) handedOff.current.add(id);
      void sendTripUnits(tripId, flush.body, { keepalive: flush.keepalive }).then((result) => {
        // Reached only if this page is still alive — restored from the
        // back/forward cache, or a provider that survived its own cleanup. A
        // provider that is gone ignores both updates.
        const applied = result.ok || result.error.code === "no-op";
        if (applied) dropKeptUnits(tripId, flush.units);
        else if (!mounted.current) releaseUnits(tripId, flush.units);
        for (const id of ids) {
          handedOff.current.delete(id);
          if (applied) sentIds.current.add(id);
        }
        if (applied) {
          // Applied (or changed nothing): the units leave the queue, and the
          // authoritative trip is fetched rather than guessed at.
          setOptimistic((prev) => (prev ? { ...prev, pending: prev.pending.filter((u) => !ids.includes(u.id)) } : prev));
          onRemoteChange();
        } else {
          // Refused whole, so none of it was applied: hand the units back to
          // the sender, which sends them one at a time and reports a refusal
          // the way it reports any other (KI-36).
          setOptimistic((prev) => (prev ? { ...prev } : prev));
        }
      });
    },
    [tripId, onRemoteChange],
  );

  useEffect(() => {
    const handed = handedOff.current; // one Set for the provider's life
    const onTheWire = sentIds.current;
    window.addEventListener("pagehide", flushOnPageHide);
    return () => {
      window.removeEventListener("pagehide", flushOnPageHide);
      // The provider is going and the page is not. Its state updates stop
      // here, so the drain's answers are not reconciled into anything: the
      // board that mounts next reads the trip after the drain is done
      // (KI-2026-09-14-e, fed by the drain's write scope).
      const units = unsentUnits();
      // The head the sender has on the wire goes with the drain too, by key,
      // so a `pagehide` while the drain runs can flush it ahead of the rest
      // (window 6); the sender only ever sends `pending[0]`. A lone head with
      // nothing queued behind it is handed over as well (PR 568 review): the
      // drain then sends nothing itself, and only guards it until it answers.
      const first = optimisticRef.current?.pending[0];
      // Not on the wire while the sender is still asking what goes ahead of it: then it is the drain's.
      const onWire = inFlight.current && first !== undefined && onTheWire.has(first.id) ? first : null;
      // What neither the drain nor the sender will send is the outbox's now.
      const rest = (optimisticRef.current?.pending ?? []).filter(
        (u) => u !== onWire && !units.includes(u) && !handed.has(u.id),
      );
      releaseUnits(tripId, rest);
      leaveRefusals(tripId);
      if (units.length === 0 && onWire === null) return;
      for (const unit of units) handed.add(unit.id);
      void drainAfter(tripId, inFlightSend.current && { send: inFlightSend.current, unit: onWire }, units, madeBy.current);
    };
  }, [flushOnPageHide, unsentUnits, tripId]);

  // Units made before the device copy attached, or dropped at a refusal the person is retrying.
  const keepPending = useCallback(() => {
    if (suggesting.current) return;
    const pending = optimisticRef.current?.pending ?? [];
    // Refused before the account was known: recorded now that it is.
    if (headRefused.current) recordRefusal(tripId, headRefused.current, pending.length - 1, madeBy.current);
    else keepUnits(tripId, pending, madeBy.current);
  }, [tripId]);
  const copy = useSyncExternalStore(deviceCopy.subscribe, deviceCopy.getVersion, () => 0);
  useEffect(() => keepPending(), [copy, keepPending]);

  // KI-36: the manual retry. Clearing the failure is all it takes — the
  // sequential sender's effect re-runs on the new state and picks the retained
  // head back up. No re-enqueue, no re-prediction: the queue never left.
  const retry = useCallback(() => {
    // Its record stays until the server has it: this send may get no answer either.
    headRefused.current = null;
    keepPending();
    setError(null);
    setOptimistic((prev) => (prev ? clearFailure(prev) : prev));
  }, [keepPending]);

  const dispatchBatch = useCallback(
    async (commands: BatchableCommand[]) => runDispatch(commands),
    [runDispatch],
  );

  // ---- Suggest mode: the draft -------------------------------------------
  //
  // Discarding and a stored draft leave the queue the same way: the units go,
  // and whatever is left is re-predicted onto the confirmed trip it no longer
  // sits on top of. Confirmed itself never moves — a suggestion applies
  // nothing (ADR-064).
  const dropUnits = useCallback((ids: ReadonlySet<string>) => {
    dropKeptUnits(tripId, (optimisticRef.current?.pending ?? []).filter((u) => ids.has(u.id)));
    if (headRefused.current && ids.has(headRefused.current.unit.id)) headRefused.current = null;
    setOptimistic((prev) =>
      prev ? adoptOutcome({ ...prev, pending: prev.pending.filter((u) => !ids.has(u.id)) }, prev.confirmed) : prev,
    );
  }, [tripId]);
  // A role that turned out to be a suggester's: what was kept is a draft now.
  useEffect(() => {
    if (mode === "suggest") dropKeptUnits(tripId, optimisticRef.current?.pending ?? []);
  }, [mode, tripId]);

  // Re-read the trip's suggestions once a draft is stored, so its author sees
  // the changes as ghosts without waiting for the poll.
  const refreshSuggestions = suggestions?.refresh;
  const onSuggestionsSent = useCallback(() => {
    void refreshSuggestions?.();
  }, [refreshSuggestions]);

  const sendDraft = useCallback(
    async (note?: string): Promise<boolean> => {
      const units = optimisticRef.current?.pending ?? [];
      if (sendingDraft.current || units.length === 0) return false;
      sendingDraft.current = true;
      setDraftSending(true);
      setDraftError(null);
      const trimmed = note?.trim() ?? "";
      const result = await createTripSuggestion(tripId, {
        units: units.map((u) => ({ commands: u.commands })),
        ...(trimmed === "" ? {} : { note: trimmed }),
      });
      sendingDraft.current = false;
      setDraftSending(false);
      // True only while the send was out, so it goes when the send does.
      setError((e) => (e === DRAFT_BUSY ? null : e));
      if (!result.ok) {
        // Kept whole: nothing was stored (W4), and what to change is the
        // author's call. When the server named the unit, so does the message.
        const failed = result.error.code === "does-not-apply" ? units[result.error.index ?? -1] : undefined;
        setDraftError(
          failed
            ? `“${failed.description}” no longer applies to the trip as it is now. Nothing was sent.`
            : result.error.message,
        );
        return false;
      }
      // Only what was sent: an edit made while the request was out stays.
      dropUnits(new Set(units.map((u) => u.id)));
      onSuggestionsSent();
      return true;
    },
    [tripId, dropUnits, onSuggestionsSent],
  );

  const discardDraft = useCallback(() => {
    setDraftError(null);
    dropUnits(new Set((optimisticRef.current?.pending ?? []).map((u) => u.id)));
  }, [dropUnits]);

  // **A suggester's draft asks before the page goes** (W72; Mitchell's
  // production test, 2026-10-04: he made an edit, reloaded, and it was gone
  // with nothing said). The exception to "deliberately not a `beforeunload`
  // prompt" above, and for the reason that rule exists: the queue is sent on
  // its own, so leaving loses nothing, but a draft is never sent unless its
  // author presses Send — leaving is the one way it is lost (W7). Registered
  // only while there is one, so every other board leaves without asking.
  const draftHeld = mode === "suggest" && (optimistic?.pending.length ?? 0) > 0;
  useEffect(() => {
    if (!draftHeld) return;
    const ask = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Chrome before 119 and Safari read this rather than `preventDefault`.
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [draftHeld]);

  const noteInvites = useCallback((pending: boolean) => setInviteOut(pending), []);

  const applyOutcome = useCallback((outcome: CommandOutcome) => {
    // `outcome` is `{ detail, history }` — exactly the `confirmed` shape.
    //
    // This used to clear `pending` and carry a PRECONDITION on the caller:
    // only apply an outcome when the queue is empty, because the server decided
    // this outcome without seeing anything still queued here. That precondition
    // was unenforceable — it lived in this comment, and a third caller would
    // have inherited it by reading it — and it is KI-5's ledger row of the same
    // name. `adoptOutcome` re-predicts the queue onto the outcome instead, so
    // an ungated caller no longer costs the user their unsent work.
    //
    // The existing callers still gate their own affordance, and should: being
    // TOLD why a control is unavailable beats watching it silently do something
    // subtler than expected. AddSavedDayButton disables the button and
    // TripBoardScreen's assistant ask reports it in the rail
    // (docs/reviews/2026-08-28-m11-pr71-review.md §4). That is now a UX choice
    // rather than the only thing standing between a caller and data loss.
    setOptimistic((prev) => (prev ? adoptOutcome(prev, outcome) : prev));
    setError(null);
  }, []);

  useTripBroadcast({
    tripId,
    // While the board is previewing an older seq, the present moving underneath
    // it is noise rather than news. The demo trip is refused inside the hook.
    enabled: status === "ready" && previewSeq === null,
    // A solo trip has no second writer, so a TIMER would be pure cost — but the
    // same person in a second tab is a writer, and coming back to this one
    // still asks once (ADR-049 Decision 2).
    //
    // **An invite out counts as a second person** (W73, amending that
    // decision). `members` is read once, at load, and joining writes no event,
    // so nothing here re-reads it: an owner whose board was open when the
    // invite was accepted ran no timer, and never saw the newcomer's
    // suggestion without a reload (Mitchell's production test, 2026-10-04).
    // A solo trip with no invite out still runs none, including once the last
    // invite is revoked from this page (`noteInvites`; CodeRabbit on #314).
    interval: (optimistic?.confirmed.detail.members.length ?? 0) > 1 || inviteOut,
    // Read at poll time, not captured: the confirmed head advances every time
    // the user's own work lands, and a stale cursor would re-report those as
    // remote news on every tick.
    cursor: () => (optimisticRef.current ? headSeqOf(optimisticRef.current.confirmed.history) : 0),
    onChanged: onRemoteChange,
    onSuggestionsChanged,
    onAccessChanged: onAccessRevision,
    onChatChanged: setChatRev,
    onRefused: () => setAccessLost(true),
    onAllowed: () => setAccessLost(false),
    onPresence,
  });

  // Kept in step with the state on every render, so a change made anywhere
  // else — the initial load, the sender confirming a head, applyOutcome,
  // retry — is what the next dispatch predicts against.
  optimisticRef.current = optimistic;

  const confirmedDetail = optimistic ? activeDetail(optimistic) : null;
  const history: TripHistory | null = optimistic ? activeHistory(optimistic, mode === "suggest") : null;
  const trip = optimistic?.confirmed.detail ?? null;
  const activeTrip = previewSeq !== null && previewTrip !== null ? previewTrip : confirmedDetail;
  const suggestionChanges = suggestions?.changes ?? null;
  // Predicted on the confirmed trip, placed on the days the board draws
  // (KI-2026-10-04-a, `placeGhosts`). Keyed on the drawn trip's days and stops,
  // not on `activeTrip`: `activeDetail` copies the trip on every render while
  // a remote conflict is open, and placement reads neither conflicts nor fields.
  const drawnDays = activeTrip?.days;
  const drawnStops = activeTrip?.activities;
  const suggestionGhosts = useMemo(
    () =>
      trip === null || suggestionChanges === null
        ? null
        : placeGhosts(
            trip,
            suggestionChanges,
            drawnDays === undefined || drawnStops === undefined ? trip : { ...trip, days: drawnDays, activities: drawnStops },
          ),
    [trip, suggestionChanges, drawnDays, drawnStops],
  );

  // One object for the context and for the header's save light, so the two
  // can never disagree about whether there is unsent work.
  //
  // A draft is not unsent work in the save light's sense — nothing is trying
  // to send it — so it counts zero there, and the tray says it instead.
  const unsent = optimistic && mode !== "suggest" ? unsentCount(optimistic) : 0;
  const failure = optimistic?.failure ?? null;
  const sync = useMemo(() => ({ unsent, failure, retry }), [unsent, failure, retry]);

  const draftUnits = optimistic?.pending;
  const draft = useMemo<SuggestionDraft | null>(
    () =>
      mode === "suggest"
        ? {
            count: draftUnits?.length ?? 0,
            stops: draftStops(draftUnits ?? []),
            sending: draftSending,
            error: draftError,
            discard: discardDraft,
            send: sendDraft,
          }
        : null,
    [mode, draftUnits, draftSending, draftError, discardDraft, sendDraft],
  );

  const confirmedSeq = optimistic ? headSeqOf(optimistic.confirmed.history) : 0;
  // The seed stays on offer while the trip is still what the server sent: no
  // remote change, and no command of yours confirmed since. After either, a
  // reader that mounts must not start from it — it would paint the trip as it
  // was, until its own read caught up.
  const liveSeed = seed !== null && remoteRevision === 0 && confirmedSeq === headSeqOf(seed.history) ? seed : null;

  return (
    <TripCtxContext.Provider
      value={{
        tripId,
        trip,
        history,
        activeTrip,
        status,
        error,
        pending,
        dispatch,
        dispatchBatch,
        applyOutcome,
        myRole,
        readOnly,
        boardMode: mode,
        canEditBoard,
        offlineReason: offline ? RECONNECT_TO_EDIT : null,
        draft,
        noteInvites,
        access,
        online,
        refreshAccess,
        suggestions,
        suggestionGhosts,
        accessUnknown,
        sync,
        preview: { seq: previewSeq, enter, exit },
        remoteRevision,
        confirmedSeq,
        chatRev,
        accessLost,
      }}
    >
      {/* The header logo is the save light (SPEC "The logo is the save
          light"), and it renders above this provider, so the state has to be
          published upward rather than read down. Done here rather than in
          TripHeader because it is the provider that owns the value — and
          because TripHeader returns early while the trip is loading, which is
          exactly when "saving…" matters. */}
      <PublishSaveState sync={sync} />
      <TripSeedContext.Provider value={liveSeed}>
        <ProposalPreviewProvider trip={trip} drawn={activeTrip}>{children}</ProposalPreviewProvider>
      </TripSeedContext.Provider>
    </TripCtxContext.Provider>
  );
}

// A component rather than a bare `usePublishSaveState(sync)` call inside
// TripProvider: the hook subscribes to the SaveLight context, and calling it
// in the provider body would re-render the whole trip tree whenever the light
// changed. As a leaf with no children, it re-renders alone.
function PublishSaveState({ sync }: { sync: { unsent: number; failure: SendFailure | null; retry: () => void } }) {
  usePublishSaveState(sync);
  return null;
}
