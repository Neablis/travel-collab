"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { MoreVertical } from "lucide-react";
import type { ListedTripSummary, TripSummary } from "@tc/contracts";
import { Heading } from "@/components/ui/heading";
import { useIsPhone } from "@/lib/useIsPhone";
import { Text } from "@/components/ui/text";
import { DataText } from "@/components/ui/data-text";
import { Button } from "@/components/ui/button";
import { Popover } from "@/components/ui/popover";
import { Toast } from "@/components/ui/toast";
import { PageContainer } from "@/components/ui/page-container";
import { formatTripDateLong } from "@/lib/formatDate";
import { NextTripHero } from "@/components/home/NextTripHero";
import { InstallNudge } from "@/components/install/InstallNudge";
import { NextTripHeroSkeleton, TripGridSkeleton } from "@/components/home/HomeSkeletons";
import { RegionError } from "@/components/ui/skeleton";
import { TripCard } from "@/components/home/TripCard";
import { TripSection } from "@/components/home/TripSection";
import { KeepOffline } from "@/components/offline/KeepOffline";
import { UnsavedTripWarning } from "@/components/offline/UnsavedTripWarning";
import { NewTripWizard, focusNewTripPage, type KeyedHandOff } from "@/components/home/NewTripWizard";
import { FirstTripStart } from "@/components/home/FirstTripStart";
import { NextTripPrompt } from "@/components/home/NextTripPrompt";
import { ImportTripButton, type ImportTripHandle } from "@/components/home/ImportTripButton";

/**
 * The inline first run's current page, so the page head's "New trip" can
 * focus it. On page one that lands in Where's search, which is on no other.
 */
const FIRST_TRIP_PAGE_ID = "first-trip-page";
import { duplicateTrip, createTrip as createTripApi, leaveTrip, sendTripCommand, fetchTrips } from "@/lib/apiClient";
import { cachedRead, invalidate } from "@/lib/queryCache";
import { accountKeys } from "@/lib/queryKeys";
import { viewerOwnsTrip } from "@/lib/tripRole";
import { useSessionUser } from "@/components/account/useSessionUser";
import { takeDemoClone } from "@/lib/pendingDemoClone";
import { pendingPlaybookAddDay } from "@/lib/pendingPlaybookAdd";
import { takeNewTripHandOff } from "@/lib/pendingCarriedAsks";
import { plannedOfBudgetLine } from "@/lib/cost";
import { homeTripSection, orderHomeTrips, type HomeTripSection } from "@/lib/homeTripOrder";
import { newTripCommand } from "@/components/palette/commands";
import { PAGE_SOURCES, usePaletteSource } from "@/components/palette/paletteRegistry";
import { AssistantAskButton, BeyondTripAssistant } from "@/components/assistant/BeyondTripAssistant";
import { clearSignedInHint } from "@/lib/sessionHint";
import { NEW_TRIP_PARAM } from "@/lib/homePath";

/** Home's assistant answers across every trip you travelled on (M45 D7). */
const ACCOUNT_SCOPE = { kind: "account" } as const;

/**
 * **Where New trip lands: the trip's Plan.** A bare `/trips/<id>` opens on
 * Overview (`landingView`), which is read-only, and a trip just made is one to
 * plan (Mitchell, 2026-10-30). Both New trip surfaces, the sheet and the first
 * run, go here.
 */
function newTripHref(tripId: string): string {
  return `/trips/${tripId}?view=Plan`;
}

/**
 * Home's list with its assistant, once opened, docked beside it: a flex row, so the rail
 * takes its width from the list as on the trip page, rather than lying over it.
 */
function withAssistant(page: React.ReactNode) {
  return (
    <div className="flex">
      {page}
      <BeyondTripAssistant scope={ACCOUNT_SCOPE} />
    </div>
  );
}

/**
 * A grid card's "{planned} planned of {budget}" line (Task 4.1, M10 Phase 4),
 * from the figures the list carries (`ListedTripSummary.spend`) — each card
 * used to fetch its own `TripDetail` for them. Undefined when the server had
 * no figures, so `TripCard` draws no line rather than a made-up one.
 */
function plannedOfBudgetOf(trip: ListedTripSummary): string | undefined {
  if (trip.spend === null) return undefined;
  return plannedOfBudgetLine({ total: trip.spend.totalMinor, budget: trip.spend.budgetMinor }, trip.spend.currency);
}

// Today's calendar date as YYYY-MM-DD in local time, so formatTripDateLong
// (which expects a calendar date, not an instant — see lib/formatDate.ts)
// never mis-renders across a UTC offset the way `new Date().toISOString()`
// would near midnight.
function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** What the server hands Home with its first HTML (`app/(app)/home/page.tsx`). */
export interface HomeScreenProps {
  /**
   * The reader's trip list as `fetchTrips()` would have returned it, read on
   * the server. `null` (or omitted) when the server had none to give — no
   * session, or the read threw — and Home reads it for itself as it always did.
   */
  initialTrips?: ListedTripSummary[] | null;
  /** The server's UTC calendar date as `YYYY-MM-DD`, or `null`/omitted for none. */
  initialToday?: string | null;
}

/** Home's sections under the hero, top to bottom: past trips last. */
const SECTIONS: readonly { id: HomeTripSection; title: string }[] = [
  { id: "coming", title: "Coming up" },
  { id: "unscheduled", title: "Not scheduled yet" },
  { id: "past", title: "Past trips" },
];

/**
 * Home ("Your trips"): the next-trip hero, the other trips as cards in three
 * paged sections, and the new-trip sheet — and where a copy of the demo trip,
 * or a Playbook add, asked for before sign-up is finished.
 */
export function HomeScreen({ initialTrips = null, initialToday = null }: HomeScreenProps) {
  const router = useRouter();
  // `todayIso()` reads the wall clock, so evaluating it during render would
  // make the server's render (server's local time) and the browser's
  // hydration render (the actual viewer's local time) disagree whenever
  // they're in different timezones — a real hydration mismatch, not just a
  // cosmetic one, since it can also just be a WRONG date until some later,
  // unrelated re-render happens to overwrite it (CodeRabbit, PR 35).
  //
  // So the first render on both sides uses the same value, handed down as a
  // prop: `initialToday`, the server's UTC date, which the server's own render
  // also used. Not `null` any more, because the hero is in the server HTML now
  // and `orderHomeTrips` with no date orders every dated trip soonest-start
  // first — a trip that ended last month could be drawn as the hero and
  // swapped out on hydration. The effect below then replaces it with the
  // viewer's own local date, which differs from UTC's only within hours of
  // midnight, and changes the hero only for a trip that starts or ends that
  // very day. Kept as the raw ISO (not the pre-formatted label) so the
  // rendered <time> can carry an honest machine-readable `dateTime`, not just
  // human-readable text (CodeRabbit, PR 35).
  const [dateIso, setDateIso] = useState<string | null>(initialToday);
  useEffect(() => {
    setDateIso(todayIso());
  }, []);
  const [trips, setTrips] = useState<ListedTripSummary[] | null>(initialTrips);
  const [unauthenticated, setUnauthenticated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Why this is separate from `error` above: `error` is delete/duplicate
  // feedback about a trip that is already on screen, and the page around it
  // still works. This one says the list itself never arrived, which is the
  // only thing on the page worth reading — so it carries its own retry and
  // survives independently of a later delete failure clearing the other.
  const [loadError, setLoadError] = useState<string | null>(null);
  // New-trip is now the 4-step NewTripWizard (page head "New trip" trigger,
  // Phase 7 Task 7.2), hosted in the same Sheet-in-a-Dialog-slot this single
  // field Dialog used to be. CreateTrip itself still only ever carries a name
  // (packages/contracts/src/trip.ts) — the wizard's other real fields
  // (dates, budget/currency) apply as separate SetTripDates/SetTripBudget/
  // SetTripCurrency commands against the tripId CreateTrip returns, per the
  // phase doc's sequence. Nothing it shows is a Preview shell any more (M56
  // part 6 wired the last one, `preview-registry.ts`).
  // SPEC §32.2 — the new-trip conversation owns the whole frame on a phone.
  const isPhone = useIsPhone();
  // Who is reading, so a card's menu can offer Delete or *Leave this trip*
  // rather than always the first (M26 link 6b). `undefined` while the session
  // probe is in flight, which `viewerOwnsTrip` answers as "not the owner" —
  // see its note for why that is the safe side to be wrong on.
  const viewer = useSessionUser();
  // `undefined` while the session probe is in flight, `null` once it says
  // nobody: the unplanned card and hero hold their space for the first and
  // settle on the second, which `viewer?.id` would flatten into the first.
  const viewerId = viewer === null ? null : viewer?.id;
  const [newTripOpen, setNewTripOpen] = useState(false);
  // What an assistant's hand-off to New trip knew (ADR-084 §5), for the open
  // it was taken by: its prefill, and the asks the new trip shows as chips.
  // Numbered, so each one taken remounts the pages it fills (`KeyedHandOff`).
  const [newTripHandOff, setNewTripHandOff] = useState<KeyedHandOff | null>(null);
  const handOffSeq = useRef(0);
  // Set when a hand-off remounts the inline first run: focus waits for the new page.
  const focusFirstRun = useRef(false);
  // True while the "Make this trip mine" copy this page inherited from `/demo`
  // is in flight — see `lib/pendingDemoClone.ts` for why the intent arrives
  // here at all. It also holds the first-run wizard shut — both while it is
  // open (the effect below force-closes it the moment cloning starts) and
  // against being opened — because a submit of that wizard while the clone
  // request is in flight creates an extra trip nobody asked for (CodeRabbit,
  // pull request 104): the wizard's own `createTrip` has no idea a copy is already
  // headed for this same list. Both launchers into the wizard — the page-head
  // "New trip" button and the first-run conversation's own "create an empty one" — are disabled
  // below for the same reason.
  const [cloningDemo, setCloningDemo] = useState(false);
  /**
   * **The one file picker on Home, whichever link asks for it** (SPEC §35.2).
   * Three links import a trip — the sheet's, the phone link under the grid,
   * and the empty state's — and exactly one `ImportTripButton` is mounted at a
   * time to own the hidden input and the refusal banner: under the grid when
   * there are trips, in `FirstTripStart` when there are none. The sheet's link
   * cannot own one, because it closes the sheet and so unmounts itself before
   * the file is chosen; it reaches whichever is mounted through this.
   */
  const importPicker = useRef<ImportTripHandle>(null);
  const [openMenuTripId, setOpenMenuTripId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ tripId: string; name: string } | null>(null);
  // Optimistically-deleted trip ids: filtered from the render the instant the
  // user confirms, before the DeleteTrip request even starts — there's no
  // TripProvider/predictBatch path for this (DeleteTrip is deliberately
  // excluded from BatchableCommand), so this list-level filter is the
  // optimistic mechanism. A failure removes the id again, bringing the row
  // back; a success leaves it removed permanently via the `trips` filter below.
  const [deletingIds, setDeletingIds] = useState<Set<string>>(new Set());
  // **A grid card sinks out rather than vanishing** (M54). Gone from the list
  // on the click, as above, it is still drawn from here, inert, until its exit
  // has run; a failed delete takes it back out of here and it rises in again.
  // A copy of the trip, because a delete that lands first takes it out of
  // `trips` before the exit is over. Never the hero's: that is no card.
  const [leavingTrips, setLeavingTrips] = useState<readonly ListedTripSummary[]>([]);
  // Whether the list has been on screen: a card mounting after it is a new
  // trip (or one back from a failed delete), and rises in.
  const [listDrawn, setListDrawn] = useState(false);
  useEffect(() => {
    if (trips !== null) setListDrawn(true);
  }, [trips]);

  // Computed above the effects that read it, not beside the render — "does
  // this person have any trips" is what decides whether the first run fires,
  // and hooks cannot read a value declared below them.
  const visibleTrips = (trips ?? []).filter((t) => !deletingIds.has(t.tripId));
  const hasNoTrips = trips !== null && visibleTrips.length === 0;
  // **Three states, named once.** `trips === null` used to mean both "still
  // reading" and "the read failed" to every branch below, which is exactly why
  // a failure rendered a title row and nothing else forever. `loadError` is
  // what separates them, so the placeholder is drawn only while an answer is
  // genuinely still coming.
  const loading = trips === null && loadError === null;

  // **One composer, and an open sheet wins it.**
  //
  // "New trip" is pressable while `trips` is still null, so the sheet can be
  // open when the list lands empty and the first-run screen appears under it.
  // Two earlier shapes were tried here and both were wrong. Rendering both was
  // the original defect — two fields with one accessible name. Closing the
  // sheet when `hasNoTrips` flipped (the guard CodeRabbit's round 2 produced)
  // fixed that and introduced a worse one: it threw away whatever the reader
  // had already typed INTO the sheet, leaving a permanently disabled "Create
  // empty" (as it then was) over an empty inline field. `createEmptyTripViaWizard`
  // hung on exactly that for its full 30s timeout (e2e, 2026-09-18).
  //
  // So the sheet opens whenever it is asked to, and `FirstTripStart` yields
  // its conversation while it is open (`showConversation`). Nothing latches,
  // because nothing is ever requested-but-hidden — which also retires the
  // resurfacing case that guard existed for: a reader cannot create a first
  // trip inline while the sheet is up, so there is no moment for it to
  // reappear over.

  /**
   * **"New trip" opens the sheet — unless the conversation is already on the
   * page**, which it is on a Home with no trips, where `FirstTripStart` renders
   * it inline. Opening the sheet there would put a second composer with the
   * same accessible name on one screen: ambiguous to a screen reader, and a
   * strict-mode violation for any test that addresses the field by its label.
   * So here the button moves the cursor into the conversation that exists.
   */
  function startNewTrip() {
    // A waiting hand-off is taken by whichever New trip this opens, the sheet
    // or the inline first run, so none is left to fire later (PR 643 review).
    const handOff = takeNewTripHandOff();
    const keyed = handOff === null ? null : { ...handOff, seq: ++handOffSeq.current };
    if (keyed !== null) setNewTripHandOff(keyed);
    if (!hasNoTrips) {
      setNewTripOpen(true);
      return;
    }
    if (keyed !== null) {
      focusFirstRun.current = true;
      return;
    }
    // `focus()` only — **`scrollIntoView` is banned repo-wide** (SPEC §30.6,
    // KI-2026-09-13-a): it scrolls every scrollable ancestor, which is the bug
    // `usePinToBottom` exists to avoid on this very flow. Focusing a form
    // control brings it into view natively, so the ban costs nothing here.
    focusNewTripPage(document.getElementById(FIRST_TRIP_PAGE_ID));
  }

  // Every render branch below is gated on `trips !== null`, so "the read
  // failed" and "the read has not finished" are the same state to them —
  // which is why a failure that leaves `trips` null renders a title row, a
  // "New trip" button and nothing else, forever, with only an unhandled
  // rejection in the console to say so. This is the third site of the class
  // the 2026-08-28 review named (§1.1); `TripProvider.load` got its try/catch
  // then and this one did not (KI-2026-09-05-y / F-G03). Two things escape
  // without it: `res.json()` on a non-JSON 500 body, and the `fetch` itself
  // rejecting (offline, DNS) — both are covered here.
  //
  // Only a 401 means the landing. A 500 is not "you are signed out", and
  // sending someone to the front door on one would log them out of a working
  // session.
  // LAST WRITER WINS, AND THE LAST WRITER IS THE LAST REQUEST — not the last
  // response. `load` is called from the first-run effect, from Try again, and
  // after a create or a restore, so two can be in flight at once; without this
  // a slow earlier call settling second would reinstate a stale error over a
  // good result, or overwrite newer trips with older ones (CodeRabbit, PR 155).
  // A monotonic ticket rather than an AbortController because the loser here
  // must not CANCEL the winner's work — both may legitimately be running, only
  // one may write.
  const loadTicket = useRef(0);
  // **Trips this page has deleted or left, which no read may bring back.** A
  // read sent before the removal landed — the mount's own, or one after a
  // restore or a create — can answer with the trip still in it. Its answer is
  // filtered by this rather than thrown away, because the same read may carry
  // other news (a trip deleted elsewhere, the one just restored or created).
  // Undo takes its id back out before the read that restores it.
  // For the page's lifetime: a trip deleted here and restored from another tab,
  // or left here and re-invited from another tab, stays hidden until Home
  // mounts again.
  const removedIds = useRef(new Set<string>());
  const load = useCallback(async () => {
    const ticket = ++loadTicket.current;
    const isStale = () => ticket !== loadTicket.current;
    // Through the client rather than a bare fetch (KI-2026-09-05-q): it never
    // rejects, so there is no try/catch to forget, and it parses each summary
    // against the contract rather than casting. And through the shared read path, which keeps the list on
    // the device and answers from there with no signal; never from memory, so each load asks the server.
    invalidate(accountKeys.trips);
    const result = await cachedRead(accountKeys.trips, fetchTrips, { inMemory: false });
    if (isStale()) return;
    if (!result.ok) {
      if (result.error.status === 401) {
        setUnauthenticated(true);
        return;
      }
      // Deliberately not `result.error.message`: a `Failed to fetch` or a
      // parse error is about the transport, not about anything the reader can
      // act on. The retry is the actionable half.
      setLoadError("Could not load your trips.");
      return;
    }
    setUnauthenticated(false);
    setLoadError(null);
    setTrips(result.value.filter((t) => !removedIds.current.has(t.tripId)));
  }, []);

  // **On mount, even when the server already sent the list** — stale while
  // revalidate. The served list paints first, with no skeleton, which is what
  // the server read is for; this read keeps the page honest when that list is
  // old. Browser Back restores Home from the router's cache with the RSC
  // payload it had then, so without it a first trip created a moment ago, or
  // one just deleted, would be drawn the way it was before. Its answer
  // replaces the list. The cost is one `/api/trips` after hydration, off the
  // critical path. It fails the way any read here does: a 401 sends an
  // expired session to the landing, and anything else draws the error region
  // and its retry above the list that is still on screen — which, restored by
  // Back, may be the old one.
  useEffect(() => {
    void load();
  }, [load]);

  // Finish the copy somebody asked for on `/demo` before they had an account.
  //
  // Here rather than only on `/demo`, because this is the page every
  // successful sign-in actually reaches: a refusal round trip
  // (`/signup?error=…`) is built server-side and cannot carry a callback, and
  // the sign-in ⇄ sign-up swap dropped the callback too until this branch's
  // `AuthScreen` change. `takeDemoClone` reads AND clears, so StrictMode's
  // double-invoked effect finds nothing on its second pass and the ref below
  // is belt to that braces.
  //
  // Gated on `trips !== null`: it must not race the first `/api/trips` read,
  // whose 401 is what sends an expired session to the landing. Running the copy
  // first would fire a duplicate request that 401s and leaves the marker spent.
  // When the server sent the list, `trips` is non-null on mount and this runs
  // straight away, beside the mount's own read, which is right: that list
  // exists only because the server found a live session for this very
  // request, so neither request is the one that discovers an expired session.
  const demoCloneAttempted = useRef(false);
  useEffect(() => {
    if (demoCloneAttempted.current || trips === null || unauthenticated) return;
    const demoTripId = takeDemoClone();
    if (demoTripId === null) return;
    demoCloneAttempted.current = true;
    setCloningDemo(true);
    // The wizard may already be open (page-head button, or the first-run
    // card) when this fires — without a list from the server, `takeDemoClone`
    // only runs once `/api/trips` has answered, and someone can click "New
    // trip" in that same window. A trip they're actively naming is about to be
    // blown away by a navigation to the demo copy, so close it rather than let
    // the submit race the clone (CodeRabbit, pull request 104).
    setNewTripOpen(false);
    void duplicateTrip(demoTripId).then((result) => {
      if (result.ok) {
        // Left true across the navigation on purpose: `router.push` does not
        // unmount synchronously, and flipping this back would flash the empty
        // state — or the first-run sheet — on the way out.
        router.push(`/trips/${result.value.tripId}`);
        return;
      }
      setCloningDemo(false);
      // Not fatal and not silent. The trip list is a perfectly good place to
      // be; they simply did not get the copy, and the demo is still one link
      // away. Reusing the page's own error line rather than a second surface.
      setError("We could not take a copy of the example trip. Open the demo and press it again.");
    });
  }, [trips, unauthenticated, router]);

  // Back to the Playbook somebody pressed *Add* on before they had an account
  // (ADR-061). Same reason as the demo copy above: this is where a sign-up
  // that lost its `callbackUrl` lands. The day page spends the marker: a new
  // account gets a new trip, one with trips the add dialog (M50 decisions 5
  // and 15); this only takes them there. After the demo copy,
  // which wins if both were somehow banked. Gated on the list for the demo
  // copy's reason, and so on mount too when the server sent it.
  const playbookReturnAttempted = useRef(false);
  useEffect(() => {
    // `demoCloneAttempted` too: it is set in the same commit, before
    // `cloningDemo`'s state lands.
    if (playbookReturnAttempted.current || trips === null || unauthenticated) return;
    if (cloningDemo || demoCloneAttempted.current) return;
    playbookReturnAttempted.current = true;
    const savedDayId = pendingPlaybookAddDay();
    if (savedDayId !== null) router.replace(`/playbooks/day/${encodeURIComponent(savedDayId)}`);
  }, [trips, unauthenticated, cloningDemo, router]);

  // The first run remounted with a hand-off's answers: its page is new.
  useEffect(() => {
    if (!focusFirstRun.current) return;
    focusFirstRun.current = false;
    focusNewTripPage(document.getElementById(FIRST_TRIP_PAGE_ID));
  }, [newTripHandOff]);

  /** Delete's and Leave's optimistic half: off the list now, and a grid card on its way out. */
  function startLeaving(trip: TripSummary) {
    setOpenMenuTripId(null);
    setDeletingIds((prev) => new Set(prev).add(trip.tripId));
    // Only a grid card has an exit to run: the hero is no `TripCard`, so it
    // leaves at once, and a copy kept for it here would never be forgotten.
    const listed = visibleTrips.find((t) => t.tripId === trip.tripId);
    if (listed === undefined || listed.tripId === nextTrip?.tripId) return;
    setLeavingTrips((prev) => [...prev.filter((t) => t.tripId !== listed.tripId), listed]);
  }

  function forgetLeaving(tripId: string) {
    setLeavingTrips((prev) => prev.filter((t) => t.tripId !== tripId));
  }

  // **SPEC §27: the card goes on the CLICK, and there is no confirm dialog.**
  //
  // > Delete is optimistic. The card goes on the click; the toast carries a
  // > single Undo that restores it. **The undo window is a toast, not a trash
  // > view** — that is the one thing the design asserts beyond the contract.
  //
  // The dialog that used to sit here asked "Delete <name>? You can undo this
  // from the toast that follows", which is a modal whose own copy explains that
  // the action is reversible — a confirm step for something that does not need
  // confirming. The recovery is real and immediate (`RestoreTrip`, below, is a
  // command the server already has), so the toast IS the safety net and the
  // dialog was a second one charging for the first.
  async function deleteTrip(trip: TripSummary) {
    startLeaving(trip);
    const result = await sendTripCommand({ type: "DeleteTrip", tripId: trip.tripId });
    if (!result.ok) {
      setDeletingIds((prev) => {
        const next = new Set(prev);
        next.delete(trip.tripId);
        return next;
      });
      forgetLeaving(trip.tripId);
      setError(result.error.message);
      return;
    }
    // So a read sent before this landed cannot put the card back (`removedIds`).
    removedIds.current.add(trip.tripId);
    setTrips((prev) => (prev ?? []).filter((t) => t.tripId !== trip.tripId));
    setDeletingIds((prev) => {
      const next = new Set(prev);
      next.delete(trip.tripId);
      return next;
    });
    setToast({ tripId: trip.tripId, name: trip.name });
  }

  /**
   * **Leave this trip** — M26 link 6b, SPEC §27.
   *
   * The card goes optimistically, the same way Delete's does and for the same
   * reason: the act is about this reader's own list, and waiting on a round
   * trip to remove a row from it is a pause with nothing behind it.
   *
   * **No undo toast, where Delete has one**, and that is the difference
   * between the two verbs rather than an omission. §27's toast exists because
   * deleting is destructive and `RestoreTrip` can put the trip back. Leaving
   * destroys nothing — the trip and everyone else on it are untouched — and
   * there is no verb that puts you back on somebody else's trip. Only its
   * owner can re-invite you, so an Undo here would be a button that cannot
   * keep its promise.
   */
  async function leave(trip: TripSummary) {
    startLeaving(trip);
    const result = await leaveTrip(trip.tripId);
    if (!result.ok) {
      setDeletingIds((prev) => {
        const next = new Set(prev);
        next.delete(trip.tripId);
        return next;
      });
      forgetLeaving(trip.tripId);
      setError(result.error.message);
      return;
    }
    // So a read sent before this landed cannot put the card back (`removedIds`).
    removedIds.current.add(trip.tripId);
    setTrips((prev) => (prev ?? []).filter((t) => t.tripId !== trip.tripId));
    setDeletingIds((prev) => {
      const next = new Set(prev);
      next.delete(trip.tripId);
      return next;
    });
  }

  async function undoDelete() {
    if (!toast) return;
    const { tripId } = toast;
    setToast(null);
    const result = await sendTripCommand({ type: "RestoreTrip", tripId });
    if (!result.ok) {
      setError(result.error.message);
      return;
    }
    // Restored, so the read below may draw it again.
    removedIds.current.delete(tripId);
    await load();
  }

  async function duplicate(trip: TripSummary) {
    setOpenMenuTripId(null);
    const result = await duplicateTrip(trip.tripId);
    if (!result.ok) {
      setError(result.error.message);
      return;
    }
    router.push(`/trips/${result.value.tripId}`);
  }

  // "Next trip" (README §1 next-trip hero): the soonest upcoming trip by its
  // start date, then undated trips newest first, then past ones — the rule and
  // its tie-break are `orderHomeTrips`'s (KI-034). It was `visibleTrips[0]`,
  // the head of a list with no ORDER BY, so the hero was whichever trip the
  // heap happened to return first. `dateIso` is the reader's own calendar day.
  const orderedTrips = orderHomeTrips(visibleTrips, dateIso);
  const nextTrip = orderedTrips[0] ?? null;
  // **"Other trips", and the hero is not one of them** (SPEC §35.2). The grid
  // was "All trips" and drew the hero's trip a second time directly under it.
  // In the same order, so the grid reads on from the hero.
  const otherTrips = orderedTrips.slice(1);
  // What the grid draws: the other trips, and any card still leaving, in the
  // place it had.
  const leavingOnly = leavingTrips.filter((t) => !visibleTrips.some((v) => v.tripId === t.tripId));
  const gridTrips =
    leavingOnly.length === 0
      ? otherTrips
      : orderHomeTrips([...visibleTrips, ...leavingOnly], dateIso).filter((t) => t.tripId !== nextTrip?.tripId);

  // M15 (ADR-023), ADR-078: `src/proxy.ts` handles *arrival* — a signed-out
  // request for `/home` is sent to sign in before this page ever renders, so
  // this branch no longer fires on first load. What it still covers is
  // *expiry-in-place*: a session that lapses while this page is already open
  // produces a 401 the next time `load()` fetches /api/trips (a manual
  // refresh, a background poll, etc.), and that visitor should still be sent
  // to the front door rather than left looking at a stuck or broken
  // authenticated view. The landing page lives at `/`, outside this route
  // group's AppHeader shell. `replace`, not `push`, so the back button
  // doesn't bounce them straight back into a page that will only redirect
  // them again. The signed-in hint goes first: with it, a later full load of
  // `/` would send them straight back here.
  useEffect(() => {
    if (!unauthenticated) return;
    clearSignedInHint();
    router.replace("/");
  }, [unauthenticated, router]);

  // **Arriving to start a trip** (ADR-084 §2): an assistant hand-off's "Start a
  // new trip" on a page without New trip links to `NEW_TRIP_PATH`, which opens
  // it here through the page-head button's own `startNewTrip`. Once the list is
  // known, since that decides which way it opens, and not while a demo copy
  // holds it shut. The param goes at once, so a reload or Back does not reopen
  // it. Read from the router, not `window`: on a client navigation the router
  // commits the new URL after this tree first renders. The effect has no deps
  // because `startNewTrip` is a new function every render; the ref opens it
  // once per arrival, until the param's removal reaches the router.
  const arrivedToStart = useSearchParams().has(NEW_TRIP_PARAM);
  const startedOnArrival = useRef(false);
  useEffect(() => {
    if (!arrivedToStart) startedOnArrival.current = false;
    if (!arrivedToStart || startedOnArrival.current || trips === null || unauthenticated || cloningDemo) return;
    startedOnArrival.current = true;
    const url = new URL(window.location.href);
    url.searchParams.delete(NEW_TRIP_PARAM);
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    startNewTrip();
  });

  // ⌘K's *New trip* is this page's button (ADR-068): the same function, under
  // the same `disabled`.
  usePaletteSource(PAGE_SOURCES.home, unauthenticated || cloningDemo ? [] : [newTripCommand(startNewTrip)]);

  if (unauthenticated) return null;

  /**
   * **A trip's lifecycle menu — one builder, for the cards and the hero** (M27
   * D3). §35.2 takes the hero out of the grid, and the grid's cards were the
   * only place Duplicate / Delete / Leave lived on Home; without the hero
   * carrying the same menu, a one-trip account could not delete or leave its
   * only trip from here.
   */
  function tripMenu(t: TripSummary) {
    return (
      <Popover
        open={openMenuTripId === t.tripId}
        onOpenChange={(open) => setOpenMenuTripId(open ? t.tripId : null)}
        align="end"
        contentClassName="w-40 p-1"
        trigger={
          <Button variant="ghost" size="icon" aria-label={`Trip actions for ${t.name}`}>
            <MoreVertical className="size-3.5" aria-hidden />
          </Button>
        }
      >
        {/* **Delete OR Leave, never both, and never the wrong one** (M26 link
            6b, SPEC §27: *"a trip someone shared with you offers Leave this
            trip"*).

            This offered Delete unconditionally, so a guest on somebody else's
            trip was shown a verb the server refuses — `MINIMUM_ROLE.DeleteTrip`
            is `owner` — and got a silent nothing for it. The gate is a display
            gate only; the server still decides. */}
        <div role="menu" className="flex flex-col">
          <KeepOffline tripId={t.tripId} endDate={t.endDate} as="popoverItem" onDone={() => setOpenMenuTripId(null)} />
          <Button role="menuitem" variant="ghost" className="justify-start" onClick={() => void duplicate(t)}>
            Duplicate
          </Button>
          {viewerOwnsTrip(t.members, viewer?.id) ? (
            <Button
              role="menuitem"
              variant="ghost"
              className="justify-start text-danger-ink"
              onClick={() => void deleteTrip(t)}
            >
              Delete
            </Button>
          ) : (
            <Button
              role="menuitem"
              variant="ghost"
              className="justify-start text-danger-ink"
              onClick={() => void leave(t)}
            >
              Leave this trip
            </Button>
          )}
        </div>
      </Popover>
    );
  }

  return withAssistant(
    <PageContainer as="main" width="content" className="home-rhythm min-w-0 flex-1">
      <div className="home-stack">
        <div>
          {/* Task 8.5: a mono uppercase date line above the page title —
              the codebase's established "uppercase label" convention
              (NextTripHero's own "Shape of the trip" label, table.tsx's
              column headers) is text-xs/tracking-wide/text-slate; DataText
              already supplies the mono digits + slate color that pattern
              wants, so this reuses it rather than hand-rolling a new
              combination for one line. */}
          <DataText
            as="time"
            size="xs"
            data-testid="page-date-line"
            className="uppercase tracking-wide"
            dateTime={dateIso ?? undefined}
          >
            {/* A no-break space until the client's date is known, so the line
                holds its height in the server HTML: empty, it was 0px, and the
                whole page below — the hero's skeleton included — moved down a
                line when the effect filled it in (layout-shift probe on Home). */}
            {dateIso !== null ? formatTripDateLong(dateIso) : " "}
          </DataText>
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-3">
            <Heading level={1}>Your trips</Heading>
            {/* **"New trip" and Ask** (SPEC §35.2, amended for M45 D7). The head carried
                *Import a file* and *Start from a Playbook* beside it. Import is
                rare, so it is a quiet link now — in the new-trip sheet, under
                the grid on a phone, and in the empty state. Starting from a
                Playbook already lives in the new-trip sheet's own row and in
                the empty state, so a third copy here was the duplicate. */}
            <div className="flex items-center gap-2">
              {/* And Ask, which opens Home's assistant: closed until asked
                  for (Mitchell, 2026-10-12). A phone's is the tab bar's. */}
              <AssistantAskButton />
              <Button type="button" variant="primary" disabled={cloningDemo} onClick={startNewTrip}>
                New trip
              </Button>
            </div>
          </div>
        </div>

        {/* The wizard's own createTrip/Create-empty failures render their own
            inline alert inside the Sheet (NewTripWizard.tsx) — this top-level
            `error` is now exclusively delete/duplicate-trip feedback, so no
            newTripOpen gate is needed to avoid a stranded duplicate. */}
        {error && (
          <Text role="alert" variant="secondary" className="text-danger-ink">
            {error}
          </Text>
        )}

        {/* Said out loud, because this page is about to navigate away on its
            own and an unexplained pause on somebody's very first authenticated
            screen reads as the app hanging. */}
        {cloningDemo && (
          <Text role="status" variant="secondary">
            Taking your copy of the example trip…
          </Text>
        )}

        <NewTripWizard
          // Open whenever it is asked for — see the note by `hasNoTrips`
          // above. The inline conversation is what yields, because it is not
          // the surface the reader is typing into.
          open={newTripOpen}
          onOpenChange={(open) => {
            setNewTripOpen(open);
            if (!open) setNewTripHandOff(null);
          }}
          {...(newTripHandOff === null ? {} : { handOff: newTripHandOff })}
          createTrip={createTripApi}
          dispatch={sendTripCommand}
          // **Full screen on a phone, the rail above it** (SPEC §32.2: *"the
          // phone gets the flow… full-screen conversation"*). A 390px-wide rail
          // is a rail in name only — it is already the whole width — and the
          // `max-w-measure` cap it carries buys nothing there while the
          // rounded, inset chrome costs real room for a conversation somebody
          // is typing into.
          //
          // **`useIsPhone()` is the right tool here and the wrong one for
          // chrome.** It starts `false` on the server and the first client
          // paint, which is why `PhoneTabBar` uses `md:hidden` instead — but
          // this sheet only renders after somebody presses New trip, long after
          // that first paint, and the size is a discrete class set that CSS
          // cannot switch between.
          //
          // The first-run framing that used to ride on this prop is gone and
          // not coming back: `open` is gated on `!hasNoTrips`, so it was
          // unreachable, and first run is the inline conversation now (§32.1).
          size={isPhone ? "full" : "rail"}
          // Review's create buttons (the answers applied) navigate straight to
          // the new trip, matching the phase doc's own "create... apply
          // dates and budget... then navigate" sequence. "create an empty one"
          // is the old single-field dialog's escape hatch and keeps that
          // dialog's exact behavior — close, refresh the list, stay put — so
          // e2e specs built around it can still find the new trip on this
          // page (it lands as the hero: the list is newest-first) rather than
          // having already been navigated away from it (CI, PR 32).
          onCreated={(tripId, { navigate }) => {
            if (navigate) {
              router.push(newTripHref(tripId));
            } else {
              void load();
            }
          }}
          // Synchronous inside the link's click, which is what keeps the
          // browser's user gesture — see `ImportTripHandle`. Only once the list
          // has landed: before that neither picker is mounted, and a link that
          // closed the sheet and then did nothing would be worse than none.
          {...(trips === null ? {} : { onImportFile: () => importPicker.current?.pick() })}
        />

        <UnsavedTripWarning trips={visibleTrips} today={dateIso} />

        {/* **The two regions Home paints before its list lands** — M26 link 7,
            §3b, `LOAD_PLAN.home`. Before this the page drew its date line, its
            heading and its three buttons and then NOTHING, for as long as the
            read took, and on failure added one danger-coloured line at the top
            whose *Try again* re-ran everything. That is the dead screen §3b
            forbids.

            **They resolve together, and that is not a stagger faked.** The
            artboard lands `homeHero` at 320ms and `homeTrips` at 680ms because
            its prototype invents the timings; here both are the ONE
            `/api/trips` read, so they arrive in the same frame. Painting both
            SHAPES is "a page paints its own shape immediately"; making one
            appear before the other would be inventing a seam that does not
            exist, which §3b names as the thing not to do. The page's real
            second wave is the hero's own `TripDetail`, which already degrades
            to honest absence; the grid cards' budget lines come in the list.

            Not drawn while `loadError` is set: the region below says what
            happened instead, and a breathing placeholder above a failure
            notice promises an arrival that is not coming. */}
        {loading ? (
          <NextTripHeroSkeleton />
        ) : (
          nextTrip && (
            <NextTripHero
              trip={nextTrip}
              menuSlot={tripMenu(nextTrip)}
              viewerId={viewerId}
              unreadChat={nextTrip.unreadChat}
            />
          )
        )}

        <div className="flex flex-col gap-3.5">
          {/* The failed region, in place. The heading and "New trip"
              above are untouched — that is the whole difference from the
              page-level line this replaces, and `RegionError`'s second
              sentence is what tells the reader so. */}
          {loadError !== null && (
            <RegionError
              title={loadError}
              onRetry={() => void load()}
              data-testid="home-trips-error"
            />
          )}
          {loading ? (
            <TripGridSkeleton />
          ) : trips !== null && visibleTrips.length === 0 ? (
            /* M15's first-run moment, rebuilt. Mitchell, 2026-09-01: *"The
               first time walkthrough to build a trip when you have no trips is
               not working, i get the empty landing screen 'Plan your first
               trip' which is pretty underwhelming on first login"*, alongside
               *"building a trip from total scratch is a rough experience"*.

               What stood here was an `EmptyState` card — a title, a sentence,
               and one button — which is the component this app uses for "this
               filter matched nothing". A person's first authenticated screen is
               not an empty filter, and the one route it offered was the hardest
               one: invent a trip from a blank field.

               `FirstTripStart` replaces it with the three ways in that actually
               exist (name it, take somebody's day, look around the example
               trip) and says what the wizard is about to ask. The wizard it
               opens is the same one the page-head button opens — and it opens
               full screen here, because there is nothing behind it to keep
               context with (`SheetSize`).

               Deliberately NOT auto-opened. A modal that opens itself would
               cover the page-head "New trip" button and Radix's overlay would
               swallow the click — and whether it opened at all would depend on
               whether this account happens to have a trip yet, which in the e2e
               suite is a function of which spec ran first. A first run that is
               one obvious click away is worth more than one that is sometimes
               a trap. */
            <FirstTripStart
              createTrip={createTripApi}
              dispatch={sendTripCommand}
              pageId={FIRST_TRIP_PAGE_ID}
              disabled={cloningDemo}
              showConversation={!newTripOpen}
              importHandle={importPicker}
              {...(newTripHandOff === null ? {} : { handOff: newTripHandOff })}
              // **SPEC §32.1's `ntLand()` is already satisfied here, and
              // widening it would break nine e2e specs.** §32.1 says finishing
              // a first run has to land you in an app. Review's create buttons
              // and *Open the trip* pass `navigate: true`, so they push. *create an empty one*
              // is not one of them — it is this build's own escape hatch from
              // the old single-field dialog, and making IT navigate is the
              // precise regression CI caught on PR 32: `createEmptyTripViaWizard`
              // reaches this component on an empty list and then asserts the
              // new trip on THIS page. The prototype needs `ntLand` because its
              // first-run screen has no app behind it; ours re-renders Home
              // with the new trip as its hero, which is an app, and is not
              // "staring at nothing".
              onDone={(tripId, navigate) => {
                setNewTripHandOff(null);
                if (tripId !== null && navigate) {
                  router.push(newTripHref(tripId));
                } else {
                  void load();
                }
              }}
            />
          ) : trips === null ? null : (
            <>
              {/* **Three sections, not one grid** (2026-12-16, Mitchell): what
                  is coming, what has no dates yet, and what is over, last.
                  Each pages on its own (`TripSection`), and a rule marks where
                  one ends. In `orderHomeTrips`'s order within each. */}
              {gridTrips.length > 0 && (
                <div data-testid="home-trip-sections" className="flex flex-col">
                  {SECTIONS.map(({ id, title }) => ({ id, title, trips: gridTrips.filter((t) => homeTripSection(t, dateIso) === id) }))
                    .filter((section) => section.trips.length > 0)
                    .map((section, index) => (
                      <TripSection
                        key={section.id}
                        title={section.title}
                        trips={section.trips}
                        separated={index > 0}
                        testId={`home-trips-${section.id}`}
                        isLeaving={(t) => leavingOnly.some((l) => l.tripId === t.tripId)}
                        onLeftUnseen={(t) => forgetLeaving(t.tripId)}
                        renderCard={(t) => (
                          <TripCard
                            key={t.tripId}
                            trip={t}
                            plannedOfBudget={plannedOfBudgetOf(t)}
                            menuSlot={tripMenu(t)}
                            viewerId={viewerId}
                            unreadChat={t.unreadChat}
                            arriving={listDrawn}
                            leaving={leavingOnly.some((l) => l.tripId === t.tripId)}
                            onGone={() => forgetLeaving(t.tripId)}
                          />
                        )}
                      />
                    ))}
                </div>
              )}
              {/* **One trip, and nothing under it** — Mitchell, PR 269
                  preview, asked for a larger call to action here on a new
                  account (see `NextTripPrompt`). This branch already means the
                  list landed non-empty, so the hero is above; zero other trips
                  and no load error is the rest of the condition. It runs
                  `startNewTrip`, the page-head button's own handler, so there
                  is still one wizard. */}
              {otherTrips.length === 0 && loadError === null && (
                <NextTripPrompt onStart={startNewTrip} disabled={cloningDemo} />
              )}
              {/* **Import on a phone: a centred text link under the grid**
                  (SPEC §35.2), where the head's button used to be. It was a
                  dashed full-width button; import is rare, so it is quiet now,
                  with §13.1's 44px target kept. `md:hidden` is on the link only
                  — the refusal banner above it also answers the sheet's
                  *import a trip file*, which is how a wider screen imports, so
                  it must show at every width. */}
              <div className="mt-1 flex flex-col items-center gap-2">
                <ImportTripButton
                  label="Import a trip file"
                  disabled={cloningDemo}
                  className="px-2 text-sm md:hidden"
                  handle={importPicker}
                />
              </div>
            </>
          )}
        </div>

        {/* A returning phone's one-time *Keep Caesura on your home screen*
            card (Mitchell, 2026-10-10: install moved off the trip and out of
            the desktop account menu). It renders nothing on a desktop, on a
            first visit, where installing would not work, and once answered.

            **Under the trips, last in the column** (PR 384 review). It was
            above the hero, and since whether it shows is only known after its
            effects read storage and the viewport, it arrived after the hero
            had painted and pushed the hero and the list down about 130px.
            Nothing follows it here, so its arrival moves nothing — and it is
            still on *Your trips*, the list a returning reader opens to. */}
        <InstallNudge />
      </div>

      {toast && (
        <Toast
          message={`Deleted "${toast.name}"`}
          actionLabel="Undo"
          onAction={() => void undoDelete()}
          onDismiss={() => setToast(null)}
        />
      )}
    </PageContainer>,
  );
}
