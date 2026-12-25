import Link from "next/link";
import { useId, useLayoutEffect, useState, type ReactNode } from "react";
import { travellerIds, type TripSummary, type TripStatus } from "@tc/contracts";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { SavedStatus } from "@/components/offline/SavedStatus";
import { useChosenTrip } from "@/lib/offline/chosenTrip";
import { Heading } from "@/components/ui/heading";
import { Text } from "@/components/ui/text";
import { DataText } from "@/components/ui/data-text";
import { dayAccents, type AccentFamily } from "@/lib/dayAccent";
import { displayNameFor } from "@/lib/displayName";
import { memberRoleLabel } from "@/lib/tripRole";
import { AvatarStack } from "@/components/ui/avatar-stack";
import { cn } from "@/lib/cn";
import { formatTripDateLong } from "@/lib/formatDate";
import { PHONE_TOUCH } from "@/components/ui/button";
import { CoverCredit } from "@/components/cover/CoverCredit";
import { CoverImage } from "@/components/cover/CoverImage";
import { UnplannedTripSteps, isUnplanned, tripDateRange, tripMetaLine } from "./UnplannedTrip";
import { useCreatedLabel } from "@/lib/useCreatedLabel";
import { PublishTripOffer, viewerKeepsDays } from "@/components/trip/PublishTripOffer";
import { useExitPresence } from "@/lib/useExitPresence";

export type TripCardProps = {
  trip: TripSummary;
  // The Duplicate/Delete Popover menu, fully built and owned by the caller
  // (page.tsx keeps every bit of open/duplicate/delete state and their
  // handlers unchanged) — this component only renders whatever slot it's
  // given, so behavior is identical to the pre-restyle row.
  menuSlot?: ReactNode;
  // Already-formatted "{planned} planned of {budget}" (or "No budget yet")
  // line. The caller is page.tsx, which formats it from the list's
  // `ListedTripSummary.spend` figures with the same plannedOfBudgetLine
  // helper (lib/cost.ts) NextTripHero uses for its single trip, so this card
  // takes the finished string and derives nothing. An absent prop renders nothing
  // rather than a fabricated line (Task 4.1, M10 Phase 4).
  plannedOfBudget?: string;
  // Who is reading, so an unplanned trip offers its owner next steps and a
  // reader it was shared with only a line (M37 D6). The caller already knows
  // it for the menu (`useSessionUser`). `undefined` while that probe is in
  // flight: the steps slot then holds the owner-alone rows' height, hidden,
  // so the card does not grow when the answer lands (`UnplannedTripSteps`).
  // `null` is a resolved nobody.
  viewerId?: string | null;
  // How many of the trip's chat messages the reader has not read (M46 D5),
  // as of Home's load: Home does not poll.
  unreadChat?: number;
  /**
   * Drawn into a list that was already on screen, so it rises in (M54). Read
   * once, as the card mounts: a card that loaded with the page holds still.
   */
  arriving?: boolean;
  /**
   * Deleted or left: the card sinks out, inert, and then `onGone` takes it
   * from the list. Turned false again by a failed delete, it rises back in.
   */
  leaving?: boolean;
  onGone?: () => void;
};

/**
 * 💬 and how many chat messages the reader has not read, on a card and the
 * hero (M46 D5). Nothing at zero: a read trip carries no mark.
 *
 * @param count - Unread messages on the trip
 * @returns The badge, or nothing when the count is zero
 */
export function ChatUnreadBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    // One image to a screen reader, named in words, so it hears "2 unread
    // messages" rather than "speech balloon 2".
    <Badge variant="brand" role="img" aria-label={`${count} unread message${count === 1 ? "" : "s"}`}>
      <span aria-hidden>💬</span>
      {count}
    </Badge>
  );
}

// Same static-map pattern as Sparkline.tsx's BAR_BG / badge.tsx's variant
// map: Tailwind's JIT scanner can't see a template-interpolated `bg-${x}`.
const ACCENT_BAR_BG: Record<AccentFamily, string> = {
  brand: "bg-brand",
  info: "bg-info",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-danger",
  neutral: "bg-slate",
};

const STATUS_BADGE_VARIANT: Record<TripStatus, "success" | "neutral"> = {
  active: "success",
  deleted: "neutral",
};

function statusLabel(status: TripStatus): string {
  return status.charAt(0).toUpperCase() + status.slice(1);
}

// README §1 "All trips" grid: each Card gets a 46x6px accent bar. dayAccents
// was built to key off a day's city (Task 2), but TripSummary — all this grid
// ever fetches — has no city field (that's TripDetail-only, and fetching
// TripDetail per card would turn one list request into an N+1 fan-out, a
// bigger behavioral change than a restyle warrants). Keyed off tripId instead:
// still a real, stable identity per trip, so the same trip always gets the
// same accent across renders/reloads, just not a per-city one. This card
// colors independently of any other card in the grid (Task 8.2, Group B), so
// it resolves as a single-element dayAccents() call rather than batching
/**
 * Renders a trip summary card with traveler information, status, dates (or creation date when undated), length, stops and optional cost details — or, for a trip with nothing planned, a dashed card with its next steps in the cost line's place.
 *
 * @param trip - The trip data displayed by the card
 * @param menuSlot - Optional actions menu content
 * @param plannedOfBudget - Optional preformatted planned-cost and budget text
 * @param viewerId - The reader's user id, which decides an unplanned trip's next steps
 * @param unreadChat - The reader's unread chat messages on the trip
 * @param arriving - Whether the card joins a list already on screen, and so rises in
 * @param leaving - Whether the card is on its way out of the list
 * @param onGone - Called once a leaving card's exit has run
 * @returns The rendered trip summary card
 */
export function TripCard({
  trip,
  menuSlot,
  plannedOfBudget,
  viewerId,
  unreadChat = 0,
  arriving = false,
  leaving = false,
  onGone,
}: TripCardProps) {
  const [risesIn, setRisesIn] = useState(arriving);
  const [wasLeaving, setWasLeaving] = useState(leaving);
  if (leaving !== wasLeaving) {
    setWasLeaving(leaving);
    if (!leaving) setRisesIn(true);
  }
  const { ref, exit, cancel } = useExitPresence<HTMLElement>();
  useLayoutEffect(() => {
    if (leaving) exit(() => onGone?.());
    else cancel();
  }, [leaving, exit, cancel, onGone]);
  const accent = dayAccents([trip.tripId])[0]!;
  // The hero says how its own trip is saved; a card only when this one was chosen by hand.
  const keptByHand = useChosenTrip() === trip.tripId;
  // The stack is who is going (travellers spec §5): an adviser who joined to
  // help plan is not counted, and not drawn — so the label and the avatars it
  // names agree.
  const going = new Set(travellerIds(trip.members));
  const travellers = trip.members.filter((m) => going.has(m.userId));

  // The trip's own start date when it has one (KI-034), WITH the year: the
  // grid lists past trips beside future ones, and "Sat, May 1" cannot tell
  // 2024 from 2027 (the "Created …" label it replaced carried the year). An undated trip falls back to when
  // it was created, labelled as such — never a date it was not given.
  // `createdAt` is an ISO INSTANT, which formatTripDate (a calendar-date
  // parser) would mis-read, so that fallback formats it separately, the way
  // NextTripHero does (Task 6).
  // And in a zone the server and the hydrating client agree on (`useCreatedLabel`).
  const createdLabel = useCreatedLabel(trip.createdAt);
  // M37: an unplanned trip says "No dates yet" rather than when it was made
  // (`tripMetaLine`), and a trip whose last day is known reads as a range.
  const unplanned = isUnplanned(trip);
  const dates =
    trip.startDate !== null
      ? (tripDateRange(trip) ?? formatTripDateLong(trip.startDate))
      : createdLabel !== null && !unplanned
        ? `Created ${createdLabel}`
        : null;
  const meta = tripMetaLine(trip, dates);
  // M37: a trip with a cover leads with it — a strip the photo fades out of,
  // the title standing on the fade, and the credit where the status badge was
  // (the approved canvas). Without one, the card is exactly what it was.
  const { cover } = trip;
  const titleId = useId();
  const descriptionId = useId();

  const body = (
    <>
      <div>
        {/* §13.1's phone floor on the card's ROW ACTION — this title link is
            the way into the trip, so it is the target (M26 link 14's sweep).
            `inline-flex items-center` so the floor makes the link taller rather
            than leaving the heading at the top of an empty 44px. */}
        <Link
          href={`/trips/${trip.tripId}`}
          className={cn("inline-flex items-center hover:underline", PHONE_TOUCH)}
          // On the link, where focus lands, so the kind of trip is heard with its name.
          aria-describedby={trip.description === null ? undefined : descriptionId}
        >
          <Heading level={3} id={titleId}>
            {trip.name}
          </Heading>
        </Link>
        <div className="mt-1">
          <DataText size="sm">{meta}</DataText>
        </div>
        {/* What kind of trip it is (M42 D9). It comes with the list, so it
            never lands late and moves the card the way KI-28's slot below
            guards against; a trip too lightly tagged to say has no line. */}
        {trip.description !== null && (
          <Text variant="secondary" id={descriptionId} className="mt-0.5">
            {trip.description}
          </Text>
        )}
        {/* KI-28: the slot is reserved (mt-1 + min-h-5, exactly one text-sm
            line; leading-5 pins the FILLED line box to that same 20px, which
            takes the residual difference between the two states from ~0.3px
            to ~0.2px) whether or not the line has landed, so a card NEVER
            changes height when its caller's TripDetail fetch resolves. The card is the
            anchor for its own actions menu, and Radix positions that menu with
            `strategy: "fixed"` + `shift({ limiter: limitShift() })` — an open
            menu follows its anchor instead of repositioning, so every pixel a
            row (or a row above it) grows underneath an open menu moves the
            menu's items out from under the pointer. Measured before this:
            24px per card, and up to 75px of cumulative drift at the menu,
            enough to land the point aimed at "Delete" on "Duplicate" instead.
            Reserving the space removes the cause rather than reacting to it
            (candidate (b) in KI-28). Still honest absence, not a fabricated
            line: an unresolved or failed fetch renders empty space, never a
            number.

            KI-56: one reserved line holds only while the string FITS on one
            line, and below ~380px it does not. `plannedOfBudgetLine` emits
            "{planned} planned of {budget}" — two money figures and four words
            — and the slot narrows with the card. Measured in a production
            build at 13px IBM Plex Mono (what DataText size="sm" resolves to),
            as slot height per slot WIDTH; 20px = one line, 40px = two:

              slot width                            180 222 246 260 277 301+
              "$9,085.00 planned of $16,400.00"      40  40  20  20  20  20
              "¥1,234,567 planned of ¥5,000,000"     40  40  40  20  20  20
              "¥12,345,678 planned of ¥50,000,000"   40  40  40  40  20  20

            So a plain USD figure already wraps at a 320px viewport — the hero
            was measured growing 20px there with its real seeded line, no
            exotic currency needed — and a large JPY figure wraps up to a
            ~375px viewport. Two lines are reserved below `sm`, not one.
            Nothing reaches THREE lines: the widest string above still renders
            two at a 180px slot, narrower than any reachable card, so
            `min-h-10` bounds the slot at every real width rather than only at
            the ones measured.

            This is candidate (2) from the KI entry, and its cost is the one
            the entry names: below `sm` the slot keeps 20px of blank space
            even when the line is short or absent. That is the deliberate
            trade. `truncate` (candidate 1) would render "planned of ¥5,00…",
            hiding the budget on the screens with least room to recover it;
            shortening the string (candidate 3) is a `lib/cost.ts` change and
            a product-visible choice about how money reads. Both change what
            the user can see; a fixed height does not.

            The breakpoint is `md` (768px), NOT `sm`, and that is the one
            genuinely counter-intuitive thing here. A card's slot does not
            widen monotonically with the viewport, because this grid is
            `grid-cols-1 sm:grid-cols-2 lg:grid-cols-3` — every column-count
            increase makes each card NARROWER again. Measured slot widths:

              viewport   341  500  640  1024  1440
              slot        246  426  263   290   322
                                    ^ sm: 2 columns
                                          ^ lg: 3 columns

            So the slot is narrower at 640px (263) than at 500px (426), and
            263 is below the 277 the widest figure needs — reserving one line
            at `sm` reintroduced exactly this defect in a ~640-670px band, the
            first measurement of the fix caught it, and `md` is what closes
            it: by 768px the two-column slot is back above 277, and the `lg`
            three-column minimum (290 at 1024) clears it too.

            NextTripHero takes the same reservation at `sm` rather than `md`
            because its own slot IS monotonic below `lg` — 402px already at a
            500px viewport, 542px at 640px — so it has no such band. */}
        {/* M37 D6: an unplanned trip's next steps take this slot. There is
            nothing planned to cost, so the caller's fetch landing never grows
            it — KI-28's reason for the reservation does not arise. The session
            probe landing is the one thing that could, and
            `UnplannedTripSteps` holds the height for that. */}
        {unplanned ? (
          <div className="mt-1">
            <UnplannedTripSteps trip={trip} viewerId={viewerId} describedBy={titleId} />
          </div>
        ) : (
          <div className="mt-1 min-h-10 leading-5 md:min-h-5">
            {plannedOfBudget && <DataText size="sm">{plannedOfBudget}</DataText>}
          </div>
        )}
        {keptByHand && <SavedStatus tripId={trip.tripId} startDate={trip.startDate} />}
      </div>

      {/* M50 decision 7, once the trip is over. */}
      <PublishTripOffer trip={trip} canPublish={viewerKeepsDays(trip.members, viewerId)} />

      <div className="mt-auto flex items-center justify-between pt-1">
        <AvatarStack
          role="group"
          aria-label={`${travellers.length} traveler${travellers.length === 1 ? "" : "s"}`}
          people={travellers.map((member) => ({
            id: member.userId,
            name: displayNameFor(member),
            avatar: member.avatar,
            color: member.color,
            // M54 decision 9: the tip names the role.
            detail: memberRoleLabel(member.role),
          }))}
        />
        <div className="flex min-w-0 items-center gap-2">
          <ChatUnreadBadge count={unreadChat} />
          {cover !== null ? (
            <CoverCredit photo={cover} className="min-w-0 text-right" />
          ) : (
            !unplanned && <Badge variant={STATUS_BADGE_VARIANT[trip.status]}>{statusLabel(trip.status)}</Badge>
          )}
        </div>
      </div>
    </>
  );

  return (
    // data-testid: the card is the anchor for its own actions menu, and the
    // cost line below lands asynchronously (page.tsx's per-card TripDetail
    // fan-out). KI-28 needs a way to wait for *this* card to stop growing
    // before opening that menu, and the trigger's aria-label alone gives no
    // handle on the row it belongs to.
    // An unplanned trip's card is dashed, and its accent neutral: it has no
    // plan yet for the accent to stand for (M37 D6).
    // `trip-card-lift` is the hover lift and the press (globals.css);
    // `data-motion="sink"` its exit, which `useExitPresence` starts.
    <Card
      ref={ref}
      data-testid="trip-card"
      data-motion="sink"
      data-state="open"
      data-rise-in={risesIn ? "" : undefined}
      className={cn(
        "trip-card-lift flex flex-col gap-3",
        cover !== null && "overflow-hidden p-0",
        unplanned && "border-dashed border-border-strong",
      )}
    >
      {cover !== null ? (
        <>
          {/* 112px on a phone, 132px from `sm`: the canvas's two strips. */}
          <CoverImage
            photo={cover}
            veil="strip"
            className="h-28 shrink-0 sm:h-33"
            sizes="(min-width: 1024px) 360px, (min-width: 640px) 50vw, 100vw"
          >
            {/* The menu sits on the photo, on a plate so its dots read. */}
            {menuSlot !== undefined && (
              <div className="absolute top-1 right-1 rounded-lg bg-surface/85 md:top-2 md:right-2">{menuSlot}</div>
            )}
          </CoverImage>
          <div className="relative -mt-4 flex flex-1 flex-col gap-3 px-3 pb-3 sm:-mt-4.5">{body}</div>
        </>
      ) : (
        <>
          <div className="flex items-start justify-between gap-2">
            <div
              data-testid="accent-bar"
              aria-hidden
              className={cn("h-1.5 rounded-full", unplanned ? "bg-border-strong" : ACCENT_BAR_BG[accent.solid])}
              // eslint-disable-next-line no-restricted-syntax -- 46px accent bar width has no token equivalent, matching TimelineLens/MapLens/ActivityCard's computed-geometry pattern
              style={{ width: "46px" }}
            />
            {menuSlot}
          </div>
          {body}
        </>
      )}
    </Card>
  );
}
