"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Share } from "lucide-react";
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { SavedDay, TimeFormat, TripCover } from "@tc/contracts";
import { StopTagChips } from "@/components/board/StopTagChips";
import { Badge } from "@/components/ui/badge";
import { CoverCredit } from "@/components/cover/CoverCredit";
import { CoverImage } from "@/components/cover/CoverImage";
import { AddCoverLine, CoverMenu, type CoverAction } from "@/components/cover/CoverMenu";
import { CoverPicker, type CoverApi } from "@/components/cover/CoverPicker";
import { RepositionCover } from "@/components/cover/RepositionCover";
import { SharedDayMap } from "./SharedDayMap";
import { mapPanel } from "./sharedDayFacts";
import { scopedGeometry } from "./sharedDayGeometry";
import { useDistanceUnit } from "@/components/account/PreferencesProvider";
import { useSessionUser } from "@/components/account/useSessionUser";
import { useEntitled } from "@/lib/useAiEntitled";
import { Banner } from "@/components/ui/banner";
import { Button, PHONE_TOUCH } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogFooter } from "@/components/ui/dialog";
import { DataText } from "@/components/ui/data-text";
import { EmptyState } from "@/components/ui/empty-state";
import { Heading } from "@/components/ui/heading";
import { TabStrip } from "@/components/ui/tab-strip";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { Text } from "@/components/ui/text";
import { formatMoney } from "@/lib/formatMoney";
import {
  clearSavedDayCover,
  setSavedDayCoverPosition,
  deleteSavedDay,
  fetchPublicProfile,
  fetchSavedDay,
  fetchSavedDayCover,
  fetchTrips,
  publishSavedDay,
  searchSavedDayCovers,
  setSavedDayCover,
  setSavedDayCoverFromUrl,
  unpublishSavedDay,
  type ApiResult,
} from "@/lib/apiClient";
import { useCachedValue } from "@/lib/useCachedValue";
import { coverKeys } from "@/lib/queryKeys";
import type { SharedDayView } from "@/lib/sharedDayView";
import { takePlaybookAdd } from "@/lib/pendingPlaybookAdd";
import { addDayToNewTrip, type NewTripLatch } from "@/lib/addDayToNewTrip";
import { cn } from "@/lib/cn";
import { cityPath, dayPath, daySegment, linkedTagPath } from "@/lib/playbookUrls";
import { dayLength, savedDayFacts, DAY_LENGTH_LABELS } from "@/lib/savedDayFacts";
import { toClockLabel, toClockRange } from "@/lib/time";
import { useIsPhone } from "@/lib/useIsPhone";
import { useTimeFormat } from "@/components/account/PreferencesProvider";
import { backQuery } from "./backQuery";
import { LibraryMoved, SyncFailure } from "./ReadStates";
import { useLibraryRead } from "./useLibraryRead";
import { AddToTripDialog } from "./AddToTripDialog";
import { PlaybookAskButton, PlaybookAssistant } from "@/components/assistant/BeyondTripAssistant";
import { ReportAction } from "@/components/report/ReportDialog";
import { ReviewRail } from "./ReviewRail";
import { ReviewConflictBanner, ReviewsSection } from "./ReviewsSection";
import { SignInToAddDialog } from "./SignInToAddDialog";
import { useDayReviews } from "./useDayReviews";

// A shared day (M11b link 6). The full stop list with per-stop notes and city
// chips, an author strip, and a sticky rail of facts with "Add to a trip".
//
// **The rating, the 5→1 histogram and the review states are M12's** (links 3,
// 4 and 6), and this screen only wires them: `useDayReviews` owns the state,
// `ReviewRail` heads the sticky rail, `ReviewsSection` sits under the stop list,
// `ReviewConflictBanner` sits with the other banners, and `ReportAction` is the
// quiet "Report" on the day and on each review. They read the reviews endpoint,
// never the day's own read, so posting a review does not re-read the day.
//
// **Readable without an account** (ADR-061). A reader with no account sees
// everything a reader sees, and none of what only an account can do: no Report
// on the day or on a review, no review form. The add button stays, reads *Make
// this your trip*, and asks them to sign in. All of it keys on a CONFIRMED
// signed-out session (`null`), never on `undefined`, so a signed-in reader
// never watches their controls arrive.

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

/**
 * The month the day was lifted out of its source trip.
 *
 * **The season BUCKET is gone from this line** (M26 link 2, SPEC §33.2). It
 * read "Fall · September 2026", and the bucket was there for one reason,
 * written into the comment it replaces: *"the season is what Discover filters
 * on and the month is the fact behind it, so showing only the bucket would make
 * the filter unexplainable"*. §33.2 cut that filter, so the bucket now explains
 * nothing — it is a classification this product no longer acts on anywhere.
 *
 * **The month stays, because it is the half Mitchell actually asked for**
 * (2026-09-01: *"Kept in → Season ... but also should include month the first
 * trip it was cloned from used"*). Dropping the whole fact would have taken a
 * thing he requested along with a thing nobody used, and "Season is gone from
 * the rail" is a statement about the word and the bucket, not about the date.
 *
 * Pure so the wording is asserted directly rather than through a render.
 */
export function keptInLine(createdAt: string): string {
  const at = new Date(createdAt);
  if (Number.isNaN(at.getTime())) return "Not known";
  return `${MONTHS[at.getUTCMonth()]} ${at.getUTCFullYear()}`;
}

/**
 * One day of a Playbook, with what the divider above it has to say.
 *
 * **Walked from `dayCount`, not from the stops** — and that is the one place
 * this build deliberately parts company with the design. The artboard derives
 * its day list from the stops (`s.dayStart`), so an empty interior day simply
 * does not appear: a three-day Playbook with a free middle renders "Day 1" then
 * "Day 3" and leaves the reader to infer why. ADR-048 decision 2 says a gap
 * **is** an empty day — a rest day somebody deliberately kept — so the build
 * names every day, including empty interior ones and a trailing one, which no
 * stop could ever have carried.
 *
 * `number` is the stop's place in the **whole Playbook**, so `All days` merges
 * rather than concatenating: day 2 starts at 5 when day 1 held four stops
 * (§33.1). Scoped to one day the list renumbers from 1, because the number
 * answers "where am I in what I am looking at" and what you are looking at is
 * one day.
 */
export type PlaybookDay = {
  /** 0-based, as `SavedStop.dayIndex` is. */
  dayIndex: number;
  stops: readonly (SavedDay["stops"][number] & { number: number })[];
  /** This day's own clock range, or null when nothing on it carries a time. */
  window: { start: string; end: string } | null;
};

export function playbookDays(day: Pick<SavedDay, "stops" | "dayCount">): readonly PlaybookDay[] {
  let running = 0;
  return Array.from({ length: Math.max(1, day.dayCount) }, (_, dayIndex) => {
    // A one-day Playbook's stops may carry `dayIndex: 0` or nothing meaningful;
    // `dayCount === 1` means every stop belongs to the only day there is.
    const own = day.dayCount > 1 ? day.stops.filter((s) => s.dayIndex === dayIndex) : [...day.stops];
    const stops = own.map((stop) => ({ ...stop, number: ++running }));
    return { dayIndex, stops, window: savedDayFacts(own, 1).window };
  });
}

/**
 * What the stop list is a list of (`dc.html:6875`). The one line above the
 * list that reads the day count — because it names what is being shown, and
 * "the day" over three days would be false.
 */
export function ledgerLabel(dayCount: number, scope: "all" | number): string {
  if (dayCount <= 1) return "The day, as they ran it";
  return scope === "all" ? `All ${dayCount} days, as they ran them` : `Day ${scope + 1}, as they ran it`;
}

/** `9:45 am – 6:30 pm · 4 stops`, or what is true instead. */
export function dayDividerLine(group: PlaybookDay, clock: TimeFormat): string {
  if (group.stops.length === 0) return "Rest day";
  const count = `${group.stops.length} stop${group.stops.length === 1 ? "" : "s"}`;
  return group.window === null
    ? count
    : `${toClockRange(group.window.start, group.window.end, clock)} · ${count}`;
}

/**
 * How often, and how many times, the page reads again while the server is
 * placing the day's stops on its map (M27 link 10). One server pass is at most
 * `MAX_PIN_LOOKUPS_PER_READ` lookups at the vendor's two a second — about ten
 * seconds — and a long Playbook takes two passes, so eight reads four seconds
 * apart cover both with room to spare. Past that the frame stops waiting and
 * shows what there is: a vendor that never answers must not pulse forever.
 */
const PIN_REREAD_MS = 4_000;
const MAX_PIN_REREADS = 8;

/**
 * One read, two requests.
 *
 * The author strip's numbers come from the SAME endpoint the public profile
 * uses, rather than from a count computed here — which is what makes "days
 * shared / how often their days were added" say the same thing beside a day as
 * it does on the profile that day links to.
 */
async function readDay(savedDayId: string): Promise<ApiResult<SharedDayView>> {
  const dayResult = await fetchSavedDay(savedDayId);
  if (!dayResult.ok) return dayResult;
  const authorResult = await fetchPublicProfile(dayResult.value.savedDay.ownerId);
  if (!authorResult.ok) return authorResult;
  return {
    ok: true,
    value: {
      day: dayResult.value.savedDay,
      isAuthor: dayResult.value.isAuthor,
      author: authorResult.value.author,
      pinning: dayResult.value.pinning,
      publishedAt: dayResult.value.publishedAt,
      moderation: dayResult.value.moderation ?? null,
      cover: dayResult.value.cover ?? null,
      description: dayResult.value.description ?? null,
      tags: dayResult.value.tags ?? [],
      namedTags: dayResult.value.namedTags ?? [],
      linkedTags: dayResult.value.linkedTags ?? [],
    },
  };
}

// Visibility and the adds count are what somebody else can move under a
// reader — the day's stops are a snapshot and never change after it is saved.
// At module level, not in a `useCallback`: `useLibraryRead` tells "the question
// the server already answered" from a new one by this function's identity.
// Not the cover: only its author changes it, and from this page.
const signature = (value: SharedDayView) => `${value.day.visibility}:${value.day.adds}`;

/**
 * Focus `target` on the next frame, unless the reader has since put focus
 * somewhere of their own: a slow save must not pull them back. What was focused
 * and is now gone leaves it on `<body>`, and `within` covers what still stands.
 */
function focusUnlessMovedOn(target: React.RefObject<HTMLElement | null>, within?: React.RefObject<HTMLElement | null>) {
  requestAnimationFrame(() => {
    const at = document.activeElement;
    if (at === null || at === document.body || within?.current?.contains(at)) target.current?.focus();
  });
}

// The page's own width, which the cover band alone breaks out of (M37 part 5):
// the day page's `<main>` no longer sets it, so the band can run edge to edge
// without a `100vw` that a scrollbar would turn into a sideways scroll.
const COLUMN = "mx-auto w-full max-w-6xl px-6";

/** The shared-day screen: the title block, the stops, the author strip, the map and the rail. */
export function SharedDayScreen({
  savedDayId,
  backHref,
  backLabel,
  initial,
}: {
  savedDayId: string;
  backHref: string;
  backLabel: string;
  /** The server's read of this day. With it the first paint is the day, not a skeleton. */
  initial?: SharedDayView;
}) {
  const clock = useTimeFormat();
  // Whether the last failed read was the server's 404. `feed.error` keeps only
  // the message, and the not-shared copy may claim only what a 404 says.
  const [notShared, setNotShared] = useState(false);
  // Only the latest read may say which, as only it may write `feed`
  // (`useLibraryRead`'s generation): an older 404 landing after a newer 500
  // would otherwise word the 500 as "not shared" (KI-2026-10-19-j).
  const latestRead = useRef(0);
  const read = useCallback(async () => {
    const mine = ++latestRead.current;
    const result = await readDay(savedDayId);
    if (mine === latestRead.current) setNotShared(!result.ok && result.error.status === 404);
    return result;
  }, [savedDayId]);
  const feed = useLibraryRead(read, signature, initial);
  const user = useSessionUser();
  const signedOut = user === null;
  // `null` (unknown, or the read failed) offers the form: the server's 402 is
  // the gate, and this only spares a free account a form it cannot post.
  const reviewEntitled = useEntitled("playbook.review", user != null);

  const [adding, setAdding] = useState(false);
  // The return from signing up, while it makes the trip, and what it hands
  // the dialog if that fails.
  const [makingTrip, setMakingTrip] = useState(false);
  // Before that, while it reads whether the account has trips. Holds the Add
  // button but announces nothing: the answer may be the dialog, not a trip.
  const [checkingTrips, setCheckingTrips] = useState(false);
  const [retrying, setRetrying] = useState<{ tripId: string | null; error: string } | null>(null);
  // The return from signing up found the account already had trips, so it asks,
  // starting where the press pointed.
  const [startOnNewTrip, setStartOnNewTrip] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [withdrawn, setWithdrawn] = useState(false);
  // The return from signing up had made a trip before the insert found the day
  // gone, so the reader has an empty trip they never chose (M50 PR 497 review).
  const [leftEmptyTrip, setLeftEmptyTrip] = useState(false);
  // §33.1: **`All days` is the default and opening any Playbook resets to it.**
  // Keyed on `savedDayId` rather than reset in an effect: a key change
  // re-initialises the state for free, where an effect would run after a render
  // that had already shown the previous Playbook's Day 3.
  const [dayScope, setDayScope] = useState<"all" | number>("all");
  const [scopeFor, setScopeFor] = useState(savedDayId);
  if (scopeFor !== savedDayId) {
    setScopeFor(savedDayId);
    setDayScope("all");
  }
  const [busy, setBusy] = useState(false);
  // A refused publish used to clear `busy` and say nothing, so the button
  // simply did not move and the author had no way to tell a failure from a
  // no-op. Raised by review on pull request 102.
  const [visibilityError, setVisibilityError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // The cover picker (M37 part 5): the trip settings picker, pointed at this
  // day's cover routes. Only its author ever opens it.
  const [choosingCover, setChoosingCover] = useState(false);
  const [coverError, setCoverError] = useState(false);
  const [coverGone, setCoverGone] = useState(false);
  // *Add cover* or the cover's own *Edit cover*, whichever the page has now. A
  // pick or a removal swaps one for the other under the open dialog, so the
  // one that opened it is gone when it closes, and focus would fall to `<body>`.
  const coverControl = useRef<HTMLButtonElement>(null);
  const descriptionId = useId();
  // The page's cover, with the writes still on their way to it applied.
  const cover = useCachedValue(coverKeys.savedDay(savedDayId), feed.data?.cover) ?? null;
  const coverApi = useMemo<CoverApi>(
    () => ({
      read: () => fetchSavedDayCover(savedDayId),
      search: (q, page) => searchSavedDayCovers(savedDayId, q, page),
      set: (candidate) => setSavedDayCover(savedDayId, candidate),
      setUrl: (input) => setSavedDayCoverFromUrl(savedDayId, input),
      clear: () => clearSavedDayCover(savedDayId),
    }),
    [savedDayId],
  );
  const router = useRouter();
  const unit = useDistanceUnit();
  // The day's `publishedAt` as this page read it: a review held offline sends
  // it back as `seenPublishedAt`, so a republish in between becomes §15's
  // conflict banner. `undefined` until the day has been read ("do not check").
  // A review held on this device is loaded and sent only for a CONFIRMED
  // reader, not merely one not yet known to be signed out: an expired cookie
  // reads `undefined` first, and flushing then would be a PUT that can only
  // 401 (Copilot, PR #293). And only once the plan read has said the account
  // may review (M42): a free account's flush could only 402, under a Queued row
  // its note offers no way to discard. Strict here, unlike the form, because
  // waiting costs nothing: the review stays stored. A failed plan read is
  // asked again when the browser comes back online (`useEntitled`), so a
  // paying account's review still goes in the same visit once the read lands.
  const reviews = useDayReviews(
    savedDayId,
    feed.data?.publishedAt,
    Boolean(user) && reviewEntitled === true,
  );

  // **Back from signing in, having pressed Add while signed out**
  // (`SignInToAddDialog` banked it). From sign-up, makes a new trip named for
  // the day, undated, holding it, and goes there — no dialog (M50 decision 5):
  // a reader who had no account had no trip to pick, so the press was the
  // choice. From sign-in, opens the add dialog: that account may have the trip.
  //
  // Which link was pressed is not which kind of account came back: the sign-up
  // page links to Sign in (decision 15). So sign-up's return makes the trip only
  // for an account with no trips, and otherwise opens the dialog on a new one.
  //
  // Single-use, because a second pass would be a second trip: the marker is
  // read-and-cleared before anything is sent, so a remount finds nothing, and
  // the ref keeps StrictMode's double effect to one read. Waits for the day
  // (`dayName` names the trip) and for a signed-in reader; the author is left
  // out, since a day of their own is not what they went to sign in for.
  const redeemedFor = useRef<string | null>(null);
  // Whether a reader who followed a link away while the trip was being made is
  // still here to be sent to it. Set in its own mount-only effect, not in the
  // redemption's cleanup: under StrictMode that cleanup would cancel the one
  // run `redeemedFor` allows.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const dayName = feed.data?.day.name ?? null;
  const readerIsAuthor = feed.data?.isAuthor === true;
  useEffect(() => {
    if (dayName === null || !user || redeemedFor.current === savedDayId) return;
    redeemedFor.current = savedDayId;
    // Taken (and so cleared) for the author too — it is spent either way.
    const intent = takePlaybookAdd(savedDayId);
    if (intent === null || readerIsAuthor) return;
    if (intent === "choose-trip") {
      setAdding(true);
      return;
    }
    const latch: { current: NewTripLatch | null } = { current: null };
    void (async () => {
      setCheckingTrips(true);
      const trips = await fetchTrips().finally(() => setCheckingTrips(false));
      // Gone before the check came back: nothing was made, and nothing should be.
      if (!mounted.current) return;
      // A failed read is not proof of no trips, so it asks rather than writes.
      if (!trips.ok || trips.value.length > 0) {
        setStartOnNewTrip(true);
        setAdding(true);
        return;
      }
      // Only now: announced before the check, an account with trips would be
      // told a trip was being made and then asked which one.
      setMakingTrip(true);
      const result = await addDayToNewTrip({ savedDayId, dayName }, latch);
      if (!mounted.current) return;
      setMakingTrip(false);
      if (result.ok) router.push(`/trips/${result.value.tripId}`);
      // Withdrawn while they were signing up: the page's own banner says so,
      // and names the trip already made rather than deleting it, which would
      // be a second write that could fail too.
      else if (result.error.status === 404) {
        setWithdrawn(true);
        setLeftEmptyTrip(latch.current !== null);
      }
      // Anything else, and the dialog they would otherwise have had to find
      // is the way to try again — on the trip already made, if one was.
      else {
        const made = latch.current;
        setRetrying({
          tripId: made?.tripId ?? null,
          error: made
            ? `We made the trip but could not add the day to it: ${result.error.message}`
            : `We could not make the trip: ${result.error.message}`,
        });
        setAdding(true);
      }
    })();
  }, [dayName, user, readerIsAuthor, savedDayId, router]);

  // Read again while the server is still pinning — silently, because the
  // stops gaining coordinates is not "the library moved" (the signature above
  // does not look at stops, and this is not somebody else's edit either).
  const [pinReads, setPinReads] = useState(0);
  const pinning = feed.data?.pinning === true && pinReads < MAX_PIN_REREADS;
  const { refreshWithoutComparing } = feed;
  useEffect(() => {
    if (!pinning) return;
    const timer = setTimeout(() => {
      setPinReads((n) => n + 1);
      refreshWithoutComparing();
    }, PIN_REREAD_MS);
    return () => clearTimeout(timer);
    // `feed.data` rather than the callback: a new answer is what restarts the
    // wait, and `refreshWithoutComparing` is a fresh closure on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinning, feed.data]);

  async function setVisibility(next: "public" | "private") {
    setBusy(true);
    setVisibilityError(null);
    // **Optimistic, as the rest of the app is** (Mitchell, 2026-12-09: "you
    // click then it takes like 5s to actually change", so people pressed
    // twice). The button, the Private badge and the delete rail move at once;
    // a refusal puts them back and says so below.
    const was = next === "public" ? "private" : "public";
    const toVisibility = (visibility: "public" | "private") =>
      feed.patch((value) => ({ ...value, day: { ...value.day, visibility } }));
    toVisibility(next);
    const result = next === "public" ? await publishSavedDay(savedDayId) : await unpublishSavedDay(savedDayId);
    setBusy(false);
    if (!result.ok) toVisibility(was);
    // Then re-read, beyond the patch: the author strip's numbers are computed
    // server-side and a publish moves one of them.
    //
    // `refreshWithoutComparing`, not `reload` (KI-20260831). `visibility` is
    // half this screen's signature, so a plain reload answered a successful
    // publish with the external-change banner — "its author published, withdrew
    // or someone took it" — about the button the author had just pressed. This
    // read is the only one on the page whose difference the reader already
    // knows about, because they caused it.
    if (result.ok) {
      feed.refreshWithoutComparing();
      return;
    }
    setVisibilityError(
      next === "public" ? "That day could not be published." : "That day could not be withdrawn.",
    );
  }

  /**
   * Delete this day (Mitchell, 2026-09-01). Owner-only and unpublished-only,
   * both of which the server decides — this is the same shape `SettingsSheet`'s
   * delete-trip flow takes: call the API directly, not through any queue, and
   * leave the page on success.
   *
   * The dialog is closed on BOTH outcomes, and the failure is reported in the
   * rail rather than inside a dialog that has gone: a refusal here is almost
   * always "you published this since the page loaded", and the answer to it is
   * the Unpublish button four rows up, which the dialog was covering.
   *
   * `feed.reload()` on failure, so the rail catches up with whatever moved
   * underneath it — the same reason `setVisibility` re-reads instead of
   * patching local state.
   *
   * The comparing `reload()` here, where `setVisibility` uses the silent one:
   * a refused delete means the day is published and this page believed it was
   * private, which is somebody else's edit arriving — exactly what the banner
   * is for. `setVisibility`'s re-read is the author's own edit coming back.
   */
  async function handleDelete() {
    setBusy(true);
    setDeleteError(null);
    const result = await deleteSavedDay(savedDayId);
    setBusy(false);
    setConfirmingDelete(false);
    if (result.ok) {
      // Back to Discover, not to `backHref`: this day is what the previous page
      // was showing, and returning to a profile or a Discover result set that
      // still lists it would show the reader the thing they just deleted.
      router.push("/playbooks");
      return;
    }
    setDeleteError(
      result.error.code === "published"
        ? "That day is published. Unpublish it first, then delete it."
        : "That day could not be deleted.",
    );
    feed.reload();
  }

  // The day is gone — never yours, withdrawn by its author, or deleted. All
  // three are the same 404 by design (`saved-day-access.ts`: a private day and
  // a nonexistent one must be indistinguishable, so ids cannot be enumerated),
  // so the copy cannot claim to know which. Any other failure (offline, a 5xx)
  // says nothing about the day, and gets the app's did-not-load line.
  if (feed.data === null && feed.error !== null && !feed.loading) {
    return (
      <div className={cn(COLUMN, "flex flex-col gap-4 pt-8")}>
        <BackLink href={backHref} label={backLabel} />
        <EmptyState
          {...(notShared
            ? {
                title: "This day is not shared",
                body: "Its author may have made it private again, or the link may be wrong.",
              }
            : { title: "This day did not load", body: "Try again, or look through the shared days on Discover." })}
          action={
            <div className="flex gap-2">
              <Button variant="secondary" onClick={feed.reload}>
                Try again
              </Button>
              <Link href="/playbooks">
                <Button variant="primary">Back to Discover</Button>
              </Link>
            </div>
          }
        />
      </div>
    );
  }

  if (feed.data === null) {
    return (
      <div className={cn(COLUMN, "flex flex-col gap-4 pt-8")}>
        <BackLink href={backHref} label={backLabel} />
        <SharedDaySkeleton />
      </div>
    );
  }

  const { day, isAuthor, author, moderation, description, tags, linkedTags } = feed.data;
  // The title's description to a screen reader, as on a Discover card.
  const describedBy = description === null ? undefined : descriptionId;
  const facts = savedDayFacts(day.stops, day.dayCount);
  const length = dayLength(facts.window);
  const groups = playbookDays(day);
  const visibleGroups = dayScope === "all" ? groups : groups.filter((g) => g.dayIndex === dayScope);
  // The leg lines under each stop, from the very geometry the map draws — so
  // "12 min walk" under stop 3 is the leg the map joins 3 to 4 with.
  const panel = mapPanel(scopedGeometry(groups, dayScope), unit);
  const scopedGroup = dayScope === "all" ? null : (visibleGroups[0] ?? null);

  // Where, each city a way to that city's page (SEO pass, D6) — and so the
  // link a crawler follows from a day to the place it belongs to. A private
  // day, or one an operator hid, is in no city's list, so its author sees the
  // names without the links. Under the title, or over it on a cover.
  const cityLinks = day.cities.map((city, i) => (
    <Fragment key={city}>
      {i > 0 && (cover === null ? ", " : " · ")}
      {day.visibility === "public" && moderation === null ? <CityLink city={city} overPhoto={cover !== null} /> : city}
    </Fragment>
  ));
  // §33.1: **the title block always speaks for the whole Playbook**, so no
  // number below it is stated twice. This line is why the rail no longer
  // carries Days, Stops or Kept in — it owned three facts the title should
  // have.
  //
  // The clock range rides this line too, as the artboard's `meta` does
  // (`dc.html:6872`) — and it is NOT gated on the day count. `facts.window` is
  // null for a Playbook over one day (ADR-048 decision 4: no single window
  // spans a night), so the one line reads right for both without a branch of
  // its own. It used to be a rail row shown only when `dayCount === 1`, which
  // made the two kinds of Playbook lay out differently for no reason a reader
  // could see (Mitchell, M27 link 10: "Multiday and single day playbooks
  // should mostly look the same").
  const metaLine = [
    day.dayCount > 1 ? `${day.dayCount} days` : null,
    `${day.stops.length} stop${day.stops.length === 1 ? "" : "s"}`,
    facts.window !== null ? toClockRange(facts.window.start, facts.window.end, clock) : null,
    `kept in ${keptInLine(day.createdAt)}`,
  ]
    .filter((part) => part !== null)
    .join(" · ");
  const share = <ShareDayButton path={dayPath(day)} title={day.name} overPhoto={cover !== null} />;
  // The author's way into the picker: a faint *Add cover* beside Share on a
  // day with none, the photo's own menu on a day with one (`CoverMenu`).
  // Nobody else is offered either; the routes refuse them regardless.
  const openPicker = () => {
    setCoverGone(false);
    setChoosingCover(true);
  };
  // A saved position is patched into the page's cover, as a pick is, so the
  // band, and nothing else, keeps it without a read. A day another tab took
  // the cover from answers `no-cover`: nothing to move, so the band says it is
  // gone rather than offering a retry that cannot work.
  const saveCoverPosition = async (position: number) => {
    const result = await setSavedDayCoverPosition(savedDayId, position);
    if (!result.ok) {
      if (result.error.message === "no-cover") {
        setCoverGone(true);
        feed.patch((view) => ({ ...view, cover: null }));
        // The band went with the cover, as in `removeCover`.
        focusUnlessMovedOn(coverControl);
      }
      return false;
    }
    feed.patch((view) => ({ ...view, cover: result.value }));
    return true;
  };
  const removeCover = async () => {
    setCoverError(false);
    // The band goes as this is sent (`send()` applied it) and *Add cover* is drawn in its place, so
    // focus moves now; a refusal brings the band back, and focus with it unless the reader has moved on.
    const removing = clearSavedDayCover(savedDayId);
    requestAnimationFrame(() => coverControl.current?.focus());
    const result = await removing;
    if (!result.ok) {
      setCoverError(true);
      return focusUnlessMovedOn(coverControl);
    }
    feed.patch((view) => ({ ...view, cover: null }));
  };

  return (
    <div className={cn("flex flex-col gap-4", cover === null && cn(COLUMN, "pt-8"))}>
      {cover === null ? (
        <BackLink href={backHref} label={backLabel} />
      ) : (
        <CoverBand
          cover={cover}
          back={{ href: backHref, label: backLabel }}
          onCoverAction={isAuthor ? (action) => (action === "change" ? openPicker() : void removeCover()) : null}
          onSavePosition={saveCoverPosition}
          controlRef={coverControl}
          cities={day.cities.length > 0 ? cityLinks : null}
          title={day.name}
          badge={day.visibility === "private" ? <Badge variant="neutral">Private</Badge> : null}
          meta={metaLine}
          share={share}
          describedBy={describedBy}
        />
      )}

      <div className={cn("flex flex-col gap-4", cover !== null && COLUMN)}>
        <SyncFailure read={feed} what="this day" />
        {coverError && cover !== null && <Banner variant="warning">Couldn’t remove the cover. Try again.</Banner>}
        {coverGone && <Banner variant="warning">This cover was removed, so its position was not saved.</Banner>}
        <LibraryMoved read={feed}>
          This day has changed since you opened it — its author published, withdrew or someone took it.
        </LibraryMoved>
        <ReviewConflictBanner reviews={reviews} />
        {withdrawn && (
          <Banner variant="warning" data-testid="day-withdrawn">
            That day is no longer in the library, so it could not be added. Its author took it back
            out while this page was open.
            {leftEmptyTrip && " We had already made a trip for it, named for the day; it is empty, in Your trips."}
          </Banner>
        )}
        {/* Here, not only on the rail's button: on a phone the rail stacks
            after the whole day, and a disabled button's label is not announced. */}
        {makingTrip && <Banner variant="info">Making your trip from this day…</Banner>}
        {/* KI-2026-09-23-i. Author-only here as well as on the route: the note
            is addressed to them. "Publishing it again" is named because it is
            the obvious next move and it does nothing — moderation and visibility
            are independent (the schema's `moderatedAt` note). */}
        {isAuthor && moderation !== null && (
          <Banner variant="warning" data-testid="day-hidden">
            A moderator hid this day from the library. It is still yours, but nobody else can find or
            open it, and publishing it again will not bring it back.
            {moderation.moderationNote !== null && (
              <>
                {" "}
                Their note to you: “{moderation.moderationNote}”
              </>
            )}
          </Banner>
        )}

        <div className="flex flex-col gap-6 lg:flex-row">
          <div className="min-w-0 flex-1 flex flex-col gap-4">
            <div>
              {/* With a cover the title, the cities, the meta line and Share
                  stand on its fade (`CoverBand`); without one, here, as always. */}
              {cover === null && (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Heading level={1} aria-describedby={describedBy}>
                      {day.name}
                    </Heading>
                    {day.visibility === "private" && <Badge variant="neutral">Private</Badge>}
                    {isAuthor ? (
                      <span className="ml-auto flex items-center gap-2">
                        <AddCoverLine ref={coverControl} onClick={openPicker} />
                        {share}
                      </span>
                    ) : (
                      share
                    )}
                  </div>
                  {day.cities.length > 0 && (
                    <Text variant="secondary" className="mt-1">
                      {cityLinks}
                    </Text>
                  )}
                  <DataText size="xs" className="mt-1.5 block text-slate" data-testid="playbook-meta">
                    {metaLine}
                  </DataText>
                </>
              )}
              {/* What kind of day it is, and the tags that say so (M42 D9), under
                  the title block with or without a cover. Each chip is the
                  way to its tag's page (M42 D10). */}
              {(description !== null || tags.length > 0) && (
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  {description !== null && (
                    <Text as="span" id={descriptionId} className="font-semibold">
                      {description}
                    </Text>
                  )}
                  <StopTagChips activityId={day.savedDayId} tags={tags} focusedTag={null} hrefOf={linkedTagPath(linkedTags)} />
                </div>
              )}
              {/* The author's own paragraph (`saved_days.summary`). It is also
                  the page's meta description, so what a search result prints is
                  on the page it leads to. A blank one is no paragraph at all,
                  as it is no description (`dayDescription`). */}
              {day.summary !== null && day.summary.trim() !== "" && (
                <Text className="mt-2 max-w-prose" data-testid="playbook-summary">
                  {day.summary.trim()}
                </Text>
              )}
            </div>

            {/* §33.1: **`All days · Day 1 · Day 2 …`, under the title block.**
                `All days` first and default; **no tab row at all for a one-day
                Playbook**, because a single tab is a label pretending to be a
                control (project rule 2).

                A `TabStrip` — the moss pill — and not link 2's `UnderlineTabs`.
                The distinction is §33.2's own: an underline says "you are on a
                different page of this thing", and these are views of ONE
                Playbook, which is what the pill is for. The design agrees; its
                artboard mounts `TabStrip` here. */}
            {day.dayCount > 1 && (
              <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2.5 border-t border-hairline pt-3.5">
                <TabStrip<string>
                  aria-label="Which day of this Playbook"
                  value={dayScope === "all" ? "all" : String(dayScope)}
                  options={[
                    { value: "all", label: "All days" },
                    ...groups.map((g) => ({ value: String(g.dayIndex), label: `Day ${g.dayIndex + 1}` })),
                  ]}
                  onValueChange={(value) => setDayScope(value === "all" ? "all" : Number(value))}
                />
                {/* The scoped day's own range beside the tab that chose it
                    (`dc.html` `dayLine`). Nothing under `All days`: the title
                    line already speaks for the whole Playbook. */}
                {scopedGroup !== null && (
                  <DataText size="xs" data-testid="day-scope-line">
                    {dayDividerLine(scopedGroup, clock)}
                  </DataText>
                )}
              </div>
            )}

            {/* SPEC §16 — **a shared day is a map plus a list.** It was only ever
                the list until now; `sharedDayGeometry.ts` had been written for
                this and had no production consumer (Mitchell, preview walk,
                2026-09-20).

                It sits ABOVE the list and BELOW the day tabs on purpose: the
                tabs scope both surfaces at once, and a reader who taps `Day 2`
                expects the map to follow the list rather than the two to
                disagree. And above the author strip, where the artboard puts it
                (`dc.html:2718`): the route is what somebody opens a Playbook to
                judge, and who wrote it is the second question.

                **Mounted for every Playbook, one day or ten** — never behind a
                day-count check (Mitchell, M27 link 10: "Every playbook should
                have maps for instance, not just the multi day ones"; the
                SharedDayScreen test pins it). And its frame is always there,
                whatever it holds — a route, the cities, a loading ground while
                the server pins the stops, or "Nothing to map yet" — so nothing
                below it moves when the map arrives. */}
            <SharedDayMap savedDayId={savedDayId} days={groups} scope={dayScope} pinning={pinning} />

            {/* The author strip. The name and the two numbers beside it are the
                profile endpoint's own, so the strip cannot disagree with the
                profile it links to. */}
            <Card className="flex flex-wrap items-center justify-between gap-3 p-3" data-testid="author-strip">
              <div className="min-w-0">
                {/* "You" on your own day, rather than your own account id sitting
                    next to the Publish button (Mitchell, 2026-09-01: "Dont show
                    the UUID in the header bar where publish button is"). Somebody
                    ELSE's name is the server's — `publicNameFor`, "Dana R." or
                    their handle (Mitchell, 2026-10-02) — never derived here from
                    the id. This branch is the better answer for the one reader
                    who does not need to be told their own name. */}
                <Link
                  href={`/playbooks/profile/${encodeURIComponent(author.userId)}${backQuery({ from: "day", day: daySegment(day) })}`}
                  className="font-semibold text-ink hover:underline"
                >
                  {isAuthor ? "You" : author.displayName}
                </Link>
                <Text variant="secondary">
                  {author.playbooksShared} playbook{author.playbooksShared === 1 ? "" : "s"} shared · added to{" "}
                  {author.adds} trip{author.adds === 1 ? "" : "s"}
                </Text>
              </div>
              {isAuthor && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => void setVisibility(day.visibility === "public" ? "private" : "public")}
                >
                  {day.visibility === "public" ? "Unpublish" : "Publish"}
                </Button>
              )}
            </Card>

            {visibilityError !== null && (
              <Banner variant="danger" data-testid="visibility-failed">
                {visibilityError} Nothing changed — try again.
              </Banner>
            )}

            {day.stops.length === 0 ? (
              <EmptyState
                title="This day is empty now"
                body="Its author took every stop off after keeping it."
              />
            ) : (
              <div>
                {/* The ledger's label (`dc.html:6875`). The one string here that
                    reads the day count, because it names what is being listed. */}
                <DataText size="xs" className="block pb-2.5 tracking-widest uppercase" data-testid="ledger-label">
                  {ledgerLabel(day.dayCount, dayScope)}
                </DataText>
                <ol className="flex flex-col" data-testid="stop-list">
                  {/* Scoped by the tab above: every day when `All days`, one day
                      otherwise. **`All days` MERGES rather than concatenating** —
                      one list, one running stop number — which is what the divider
                      rows and `PlaybookDay.number` are between them for. */}
                  {visibleGroups.map((group) => (
                    <Fragment key={group.dayIndex}>
                      {/* A divider only in the rollup: scoped to one day the tab
                          already names it, and repeating that under it is project
                          rule 4. A one-day Playbook has no rollup to divide — the
                          divider is part of the day picker, the one thing a
                          one-day Playbook does not have. */}
                      {dayScope === "all" && day.dayCount > 1 && (
                        <li className="flex items-center gap-3 pt-4.5 pb-1 first:pt-0">
                          <Text as="span" className="font-display font-semibold text-ink">
                            Day {group.dayIndex + 1}
                          </Text>
                          <DataText size="xs" className="text-slate" data-testid="day-divider-line">
                            {dayDividerLine(group, clock)}
                          </DataText>
                          <span aria-hidden className="h-px flex-1 bg-hairline" />
                        </li>
                      )}
                      {group.stops.length === 0 && (
                        <li className="py-2">
                          <Text variant="secondary" className="text-sm">
                            Nothing planned — kept as a rest day.
                          </Text>
                        </li>
                      )}
                      {group.stops.map((stop, i) => {
                        const shown = dayScope === "all" ? stop.number : i + 1;
                        const gap = panel.gaps.get(shown);
                        return (
                          <li key={`${group.dayIndex}:${stop.number}`}>
                            {/* `dc.html:2751`: time | 24px pin | body. The pin is
                                the map's own numbered pin, so a row and its pin
                                read as the same thing. */}
                            <div className="flex gap-2.5 pt-2.5 pb-0.5 md:gap-3">
                              <DataText size="xs" className="w-15.5 shrink-0 pt-0.5 md:w-21.5">
                                {/* The START, as the artboard's column shows it:
                                    a full range wraps to two lines in 86px, and
                                    the next row's start already says when this
                                    one gives way. The trailing space is the
                                    crawler's separator: the flex gap leaves no
                                    character between time and title, so an
                                    extracted snippet ran them together. It
                                    collapses visually, so the row looks unchanged. */}
                                {stop.timeWindow !== null ? `${toClockLabel(stop.timeWindow.start, clock)} ` : ""}
                              </DataText>
                              {/* §33.1's continuous numbering. Scoped to one day
                                  it restarts at 1 — see `playbookDays`. */}
                              <span
                                className="grid size-6 shrink-0 place-items-center rounded-full bg-brand font-mono text-xs font-semibold text-surface"
                                data-testid="stop-number"
                              >
                                {shown}
                              </span>
                              <div className="flex min-w-0 flex-1 flex-col gap-1.5 pt-px">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-semibold text-ink">{stop.title}</span>
                                  {stop.location?.city !== undefined && (
                                    <span className="rounded-full bg-moss px-2.5 py-0.5 text-xs text-slate">
                                      {stop.location.city}
                                    </span>
                                  )}
                                </div>
                                {stop.notes !== null && stop.notes !== "" && (
                                  <Text variant="secondary" className="text-sm text-pretty">
                                    {stop.notes}
                                  </Text>
                                )}
                              </div>
                            </div>
                            {/* The leg to the next stop, from the same geometry
                                the map draws (`panel.gaps` was computed for this
                                line and never had a reader until now). */}
                            {gap !== undefined && (
                              <div
                                className="flex items-center gap-2.5 py-0.5 md:gap-3"
                                data-testid="stop-gap"
                              >
                                <span className="w-15.5 shrink-0 md:w-21.5" />
                                <span className="grid h-6 w-6 shrink-0 place-items-center">
                                  <span className="h-6 border-l-2 border-hairline" />
                                </span>
                                <DataText size="xs">
                                  {gap}
                                </DataText>
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </Fragment>
                  ))}
                </ol>
              </div>
            )}

            <ReviewsSection
              reviews={reviews}
              savedDayId={day.savedDayId}
              offer={isAuthor || signedOut ? "none" : reviewEntitled === false ? "needs-plan" : "form"}
              canReport={!signedOut}
            />
          </div>

          {/* The sticky rail: the facts, and the one action. */}
          <aside className="lg:w-72 lg:shrink-0">
            <Card raised className="flex flex-col gap-3 p-4 lg:sticky lg:top-6" data-testid="day-facts">
              {/* The rating heads the rail, above the facts (`dc.html:2872`).
                  Nothing until the reviews are read: "Unrated so far" before the
                  answer arrives would be a claim the answer might contradict. */}
              {reviews.data !== null && (
                <div className="border-b border-hairline pb-3">
                  <ReviewRail summary={reviews.data.summary} />
                </div>
              )}
              {/* **Days and Stops left this rail** (M26 link 3, §33.1): the
                  title block states both for the whole Playbook, and stating them
                  twice on one screen is project rule 4. M23 link 4's requirement
                  — that this route say how many days it is about to move — is
                  met by that line rather than dropped. */}
              {/* **No Window row, for any Playbook** (M27 link 10). It was here
                  only when `dayCount === 1`, on the argument that a one-day
                  Playbook had nowhere else to say its range. The title line now
                  does, for every Playbook that HAS one range — the artboard's own
                  `meta` (`dc.html:6872`) — so the rail no longer lays a one-day
                  Playbook out differently from a three-day one.

                  Length stays: its own row rather than appended to the range
                  (Mitchell, 2026-09-01: "also add length, with a tag short medium
                  long if the duration is <4h, 4-12h, 12h+"), because at the
                  rail's `lg:w-72` a range plus a tag wraps and stops reading as
                  one thing. It is withheld, not shown as "—", whenever
                  `dayLength` has nothing to measure — a day with no times, or a
                  sequence with no single window (ADR-048 decision 4) — because a
                  day that says nothing about when it runs must not be labelled
                  "Short". That is a fact about the data, not a day-count branch. */}
              {length !== null && <Fact label="Length" value={DAY_LENGTH_LABELS[length]} />}
              {/* SPEC §15's "budget each". A saved stop's price is per person
                  and a saved day carries no people, so `facts.totalCost`, the
                  plain sum of its priced stops, is what the day costs one
                  person (ADR-060 decision 7). The "each" goes on the value, as
                  it does on the Discover card, and the label stays "Budget":
                  that was Mitchell's own wording (2026-09-01, *"Budget each →
                  Should just say Budget"*), so it is not up for a tidy-up into
                  "Cost" or "Total". The word "each" came off the number that day
                  because nothing yet said what a price meant. M19 settled it. */}
              <Fact
                label="Budget"
                value={
                  facts.totalCost === null
                    ? "Not priced"
                    : `${formatMoney(facts.totalCost.amountMinor, facts.totalCost.currency)} each`
                }
              />
              {/* **Kept in left this rail too** — it is the third part of the
                  title block's line (`3 days · 12 stops · kept in August 2026`).
                  `keptInLine` still owns the wording; only the mount point moved.
                  The season bucket that used to lead it went with Discover's
                  season filter (M26 link 2). */}
              <Fact label="Added to" value={`${day.adds} trip${day.adds === 1 ? "" : "s"}`} />

              <Button
                variant="primary"
                className="mt-1 w-full justify-center"
                // A press now would be a second trip beside the one being made:
                // `pending` refuses it, and the label holds its box (M54).
                disabled={!makingTrip && checkingTrips}
                pending={makingTrip}
                pendingLabel="Making your trip…"
                onClick={() => {
                  // Shown to a reader with no account too, and it asks them to
                  // sign in rather than vanishing (ADR-061, the share page's shape).
                  if (signedOut) {
                    setSigningIn(true);
                    return;
                  }
                  setWithdrawn(false);
                  setLeftEmptyTrip(false);
                  setRetrying(null);
                  setAdding(true);
                }}
              >
                {/* §33.1: **`Add all N days to a trip`** — the count only
                    surfaced inside the dialog before, so the button that moves
                    three days said the same thing as the one that moves one.
                    A reader with no account has no trip to add to: theirs
                    makes one (M50 decision 5). */}
                {signedOut
                  ? "Make this your trip"
                  : day.dayCount > 1
                    ? `Add all ${day.dayCount} days to a trip`
                    : "Add to a trip"}
              </Button>
              {/* The page's assistant (M45 D9), which can press that button
                  for you on a trip and day you name. Drawn for every
                  signed-in reader, a free one opening it onto the call to
                  upgrade (PR 655); a phone's is the tab bar's. */}
              <PlaybookAskButton />

              {/* Delete, owner-only (Mitchell, 2026-09-01: "add a button to
                  delete a notebook activity you own"). The `Dialog` +
                  `variant="destructive"` pair is the repo's one idiom for this —
                  `SettingsSheet`'s delete-trip flow — rather than a second
                  confirmation shape.

                  **DISABLED with a reason for a published day, not withheld —
                  and that is a deliberate departure from ADR-031's "hidden, not
                  greyed".** ADR-031's rule is about a control the actor may
                  never use: a viewer's "Add stop" is greyed forever, so it only
                  ever says "there is something here for you" untruthfully, and
                  hiding it is the honest answer. This is the opposite case.
                  Delete IS this person's to use — the only thing standing
                  between them and it is one click on the Unpublish button four
                  rows up, in the same viewport. A control that vanished when
                  they published would read as the feature being gone, and would
                  say nothing about how to get it back; greyed with the reason
                  attached is exactly the "says what promotion would buy them"
                  reading ADR-031's closing section left open, with the argument
                  against it (that `readOnly` cannot tell two audiences apart —
                  TripHeader.tsx's KI-64 note) not applying here, because
                  `isAuthor` and `visibility` say precisely who this reader is
                  and what is blocking them.

                  The reason is on `title` AND in a visible line below, because a
                  `title` tooltip needs a hover and Mitchell filed this walking a
                  411px phone, where there is none. */}
              {isAuthor && (
                <>
                  <Button
                    variant="destructive"
                    className="w-full justify-center"
                    disabled={busy || day.visibility === "public"}
                    title={
                      day.visibility === "public" ? "Unpublish it first" : undefined
                    }
                    onClick={() => {
                      setDeleteError(null);
                      setConfirmingDelete(true);
                    }}
                  >
                    Delete this day
                  </Button>
                  {day.visibility === "public" && (
                    <Text variant="muted" className="text-xs">
                      Unpublish it first — a day in the library cannot be deleted from here.
                    </Text>
                  )}
                  {deleteError !== null && (
                    <Banner variant="danger" data-testid="delete-failed">
                      {deleteError}
                    </Banner>
                  )}
                </>
              )}
              {/* Not for the author: reporting your own day is refused (403
                  `own-content`), so the control could only fail. Not for a reader
                  with no account either — the report answers 401 (ADR-061). */}
              {!isAuthor && !signedOut && (
                <div className="flex justify-end">
                  <ReportAction target={{ kind: "saved_day", savedDayId: day.savedDayId }} name="this day" />
                </div>
              )}
            </Card>
          </aside>
        </div>
      </div>

      {/* The confirmation. Its copy says the two things the request itself
          settled — the copies already taken stay taken ("it doesn't remove it
          from anyone, it just removes it here"), and this is not the undoable
          delete a trip gets, because there is no restore surface yet, only the
          column that makes one possible. Saying "you can undo this" here, the
          way SettingsSheet's dialog does, would be a promise nothing keeps. */}
      <Dialog open={confirmingDelete} onOpenChange={setConfirmingDelete} title="Delete this day">
        <Text variant="secondary">
          Delete &quot;{day.name}&quot; from your library? Anyone who already added it to a trip
          keeps their copy. This cannot be undone from here.
        </Text>
        <DialogFooter>
          <Button variant="secondary" onClick={() => setConfirmingDelete(false)}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void handleDelete()}>
            Delete
          </Button>
        </DialogFooter>
      </Dialog>

      {/* The trip settings picker in a dialog, with its own title left to the
          dialog's. It stays open after a pick so the choice shows as pressed;
          the page behind it re-reads, so the band is there when it closes. */}
      {isAuthor && (
        <Dialog
          open={choosingCover}
          onOpenChange={setChoosingCover}
          title="Cover photo"
          onCloseAutoFocus={(event) => {
            const control = coverControl.current;
            // Prevented already: focus was moved on during the exit (KI-2026-10-26-t).
            if (event.defaultPrevented || control === null || !control.isConnected) return;
            event.preventDefault();
            control.focus();
          }}
        >
          {/* The cover the page holds, and the one a pick or removal answers,
              patched in: the route answers it in full, so neither the day nor
              its author's numbers need reading again. */}
          <CoverPicker
            api={coverApi}
            canEdit
            heading={false}
            initial={cover}
            onChange={(next) => feed.patch((view) => ({ ...view, cover: next }))}
          />
        </Dialog>
      )}

      <SignInToAddDialog open={signingIn} onOpenChange={setSigningIn} day={day} />

      <AddToTripDialog
        open={adding}
        onOpenChange={(open) => {
          setAdding(open);
          if (!open) {
            setRetrying(null);
            setStartOnNewTrip(false);
          }
        }}
        retrying={retrying}
        startOnNewTrip={startOnNewTrip}
        savedDayId={day.savedDayId}
        dayName={day.name}
        dayCount={day.dayCount}
        onConflict={() => {
          setWithdrawn(true);
          feed.reload();
        }}
      />

      <PlaybookAssistant page={{ kind: "day", savedDayId: day.savedDayId }} contextLine={`Looking at ${day.name}`} />
    </div>
  );
}

/**
 * **The page's own shape while its one read is in flight** (Mitchell, PR #269
 * preview: "no progressive loading … it just pops in when done loading").
 *
 * This was a single 256px filled block, so the whole page — title, map,
 * author strip, stops, rail — arrived at once in place of a shape it did not
 * resemble. These are `ui/skeleton.tsx`'s outlines laid out the way the loaded
 * page is: the title and its meta line, the map frame at its real height
 * (`SharedDayMap`: `h-86` on a desktop, the 48px route panel on a phone, which
 * is the same `md` line `useIsPhone` draws), the author strip, a few stop rows
 * in the list's time | pin | title columns, and the `lg:w-72` rail.
 */
function SharedDaySkeleton() {
  return (
    <SkeletonRegion label="Loading this day" className="flex flex-col gap-6 lg:flex-row">
      <div className="flex min-w-0 flex-1 flex-col gap-4" data-testid="shared-day-skeleton">
        <div className="flex flex-col gap-2.5">
          <Skeleton className="h-8 w-2/3" />
          <Skeleton className="h-3 w-1/2" />
        </div>
        <Skeleton className="h-12 w-full rounded-xl md:h-86" delay={2} data-testid="shared-day-skeleton-map" />
        <div className="flex items-center justify-between gap-3 rounded-lg border border-hairline p-3">
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className="h-3.5 w-24" delay={2} />
            <Skeleton className="h-2.5 w-44" delay={2} />
          </div>
        </div>
        <div className="flex flex-col gap-3">
          {["w-1/2", "w-2/5", "w-3/5", "w-1/3"].map((titleWidth, row) => (
            <div key={row} className="flex items-center gap-2.5 md:gap-3" data-testid="shared-day-skeleton-stop">
              <Skeleton className="h-3 w-15.5 shrink-0 md:w-21.5" delay={3} />
              <Skeleton circle className="size-6 shrink-0" delay={3} />
              <Skeleton className={`h-3.5 ${titleWidth}`} delay={3} />
            </div>
          ))}
        </div>
      </div>
      <div className="lg:w-72 lg:shrink-0">
        <Skeleton className="h-48 w-full rounded-lg" delay={2} />
      </div>
    </SkeletonRegion>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <Text as="span" variant="muted" className="text-xs uppercase tracking-wide">
        {label}
      </Text>
      <DataText size="xs">{value}</DataText>
    </div>
  );
}

/** A city's name as a link to its page, or as text when its name has no slug. */
function CityLink({ city, overPhoto }: { city: string; overPhoto: boolean }) {
  const href = cityPath(city);
  return href === null ? (
    <>{city}</>
  ) : (
    // Over a cover, the band's small caps measured 15px tall at 390px (PR
    // #354's preview walk): the 44px phone floor, as `CoverCredit` takes it.
    <Link href={href} className={cn("hover:underline", overPhoto && "inline-flex min-h-11 items-center fine:min-h-0")}>
      {city}
    </Link>
  );
}

/**
 * The contextual back link (§15: "the profile returns to day, board or Discover
 * depending on where you came from, because the same page is reachable three
 * ways"). The same argument applies to a shared day, which is reachable from
 * Discover and from a profile.
 */
function BackLink({ href, label }: { href: string; label: string }) {
  return (
    <Link href={href} className="w-fit text-sm text-slate hover:underline">
      ← {label}
    </Link>
  );
}

/**
 * *Share* (ADR-061, spec 2026-10-02 decision 6) — for every reader, because a
 * reader with no account can pass a link on too.
 *
 * The clean `/playbooks/day/<slug>-<id>`, never the address bar: that carries `?from=`
 * (`backLink.ts`), which would hand the next reader a back link to wherever
 * THIS reader came from. The system share sheet where there is one (phones,
 * mostly), else a copy with a moment of "Link copied" on the button. Dismissing
 * the share sheet rejects with `AbortError`, which is the reader saying no and
 * gets no answer; any other refusal falls through to copying.
 */
function ShareDayButton({ path, title, overPhoto = false }: { path: string; title: string; overPhoto?: boolean }) {
  const [outcome, setOutcome] = useState<"idle" | "copied" | "failed">("idle");

  // The label goes back after a moment; the cleanup is what keeps a timer from
  // setting state on a page somebody has already left.
  useEffect(() => {
    if (outcome === "idle") return;
    const timer = setTimeout(() => setOutcome("idle"), 2_000);
    return () => clearTimeout(timer);
  }, [outcome]);

  async function share() {
    const url = `${window.location.origin}${path}`;
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ title, url });
        return;
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      setOutcome("copied");
    } catch {
      setOutcome("failed");
    }
  }

  return (
    <Button
      variant="secondary"
      size="sm"
      // Over a cover, a phone gets it as a translucent pill in the band's top
      // corner (`CoverBand`); a desktop keeps the button, at the title's right.
      className={overPhoto ? cn(PILL, "px-0 md:rounded-md md:border md:bg-surface md:px-2.5") : "ml-auto"}
      onClick={() => void share()}
      data-testid="share-day"
    >
      {/* A 44px icon in the phone's corner, the artboard's; its words are
          still its name, and a copy still says so with a tick. */}
      {overPhoto && (
        <span aria-hidden className="md:hidden">
          {outcome === "copied" ? <Check className="size-4" /> : <Share className="size-4" />}
        </span>
      )}
      <span className={overPhoto ? "sr-only md:not-sr-only" : undefined}>
        {outcome === "copied" ? "Link copied" : outcome === "failed" ? "Could not copy" : "Share"}
      </span>
    </Button>
  );
}

/** A control laid over the photo: translucent paper, a full pill, 44px on a phone. */
const PILL = "rounded-full border-0 bg-surface/90 px-3.5 text-sm font-medium text-ink hover:bg-surface";

/**
 * **A day with a cover** (M37 part 5, the approved `PlaybookDay` and
 * `PlaybookPhone` artboards; Mitchell, 2026-10-06: *"something similiar to
 * homepage where it has a fade through to context below it"*). The photo runs
 * edge to edge — 440px, 360px on a phone — and the paper rises through its
 * foot (`.cover-veil-paper`, the front door's veil turned to rise), so the
 * title block stands on the fade rather than in a box: the cities, the `h1`,
 * the meta line and Share. The way back is a pill over the top of it. For the
 * author the photo itself is the cover's control (`CoverMenu`, M49 decision
 * 10): laid under the words, which a click passes through to it, while the
 * links and buttons on it stay their own targets.
 *
 * The credit sits wherever the photo is (Unsplash's guidelines): at the
 * title's right on a desktop, under the band on a phone, where the right of
 * the title has no room. Eager and fetched first: it is the page's largest
 * image, and it is above the fold.
 */
function CoverBand({
  cover,
  back,
  onCoverAction,
  onSavePosition,
  controlRef,
  cities,
  title,
  badge,
  meta,
  share,
  describedBy,
}: {
  cover: TripCover;
  back: { href: string; label: string };
  /** What the author chose from the photo's menu, or null for every other reader, who gets no menu. */
  onCoverAction: ((action: CoverAction) => void) | null;
  /** Stores a position from *Reposition*; answers whether it was stored, which keeps the slider open when not. */
  onSavePosition: (position: number) => Promise<boolean>;
  /** Given a menu, its trigger: where the picker's dialog hands focus back. */
  controlRef: React.RefObject<HTMLButtonElement | null>;
  cities: React.ReactNode | null;
  title: string;
  badge: React.ReactNode | null;
  meta: string;
  share: React.ReactNode;
  /** The id of what kind of day it is, which describes the title; none when the day cannot say. */
  describedBy: string | undefined;
}) {
  // The position being tried while repositioning; `null` when not. The
  // author's *Reposition* is the trip band's (M69 D8), and is not offered on a
  // phone, where the band only overflows sideways so a move changes nothing on
  // screen (Mitchell, 2026-12-22).
  const isPhone = useIsPhone();
  const [draft, setDraft] = useState<number | null>(null);
  const band = useRef<HTMLDivElement>(null);
  const done = () => {
    setDraft(null);
    // The menu's trigger is gone while the slider is open: back to it, not <body>.
    focusUnlessMovedOn(controlRef, band);
  };
  const save = async (position: number) => {
    const saved = await onSavePosition(position);
    if (saved) done();
    return saved;
  };
  return (
    <div ref={band} data-testid="day-cover">
      <CoverImage photo={draft === null ? cover : { ...cover, position: draft }} veil="paper" priority sizes="100vw" className="h-90 md:h-110">
        {onCoverAction !== null && draft === null && (
          <CoverMenu
            actions={isPhone ? ["change", "remove"] : ["change", "reposition", "remove"]}
            onAction={(action) => (action === "reposition" ? setDraft(cover.position) : onCoverAction(action))}
            triggerRef={controlRef}
            caption="top-right"
            className="inset-0 size-full"
          />
        )}
        {/* Positioned, so the phone's Share pill is placed against the band. */}
        <div
          className={cn(
            "absolute inset-0 flex flex-col",
            onCoverAction !== null && "pointer-events-none [&_a]:pointer-events-auto [&_button]:pointer-events-auto",
          )}
        >
          <div className={cn(COLUMN, "flex items-center justify-between gap-3 px-2.5 pt-2.5 md:px-6 md:pt-4.5")}>
            {/* The back link as a pill: an arrow alone on a phone, named for
                where it goes to a screen reader at every width. */}
            <Link
              href={back.href}
              aria-label={`Back to ${back.label}`}
              className={cn(PILL, PHONE_TOUCH, "inline-flex items-center gap-1.5 md:py-2")}
            >
              <span aria-hidden>←</span>
              <span aria-hidden className="hidden md:inline">
                {back.label}
              </span>
            </Link>
          </div>
          <div className={cn(COLUMN, "mt-auto flex items-end justify-between gap-6 px-4 pb-3.5 md:px-6 md:pb-5.5")}>
            <div className="min-w-0 max-w-170">
              {cities !== null && (
                <Text as="p" className="text-xs font-semibold tracking-widest text-brand-pressed uppercase">
                  {cities}
                </Text>
              )}
              <div className="mt-1 flex flex-wrap items-center gap-2 md:mt-1.5">
                <Heading level={1} className="text-balance lg:text-4xl" aria-describedby={describedBy}>
                  {title}
                </Heading>
                {badge}
              </div>
              <DataText size="xs" className="mt-2 block text-slate md:mt-2.5" data-testid="playbook-meta">
                {meta}
              </DataText>
            </div>
            <div className="flex shrink-0 flex-col items-end gap-2.5">
              <div className="absolute top-2.5 right-2.5 md:static">{share}</div>
              <CoverCredit photo={cover} className="hidden md:block" />
            </div>
          </div>
        </div>
        {draft !== null && (
          <RepositionCover
            initial={cover.position}
            onChange={setDraft}
            onSave={save}
            onCancel={done}
            className="inset-y-0 z-10"
          />
        )}
      </CoverImage>
      <CoverCredit photo={cover} className="px-4 pt-1.5 md:hidden" />
    </div>
  );
}
