"use client";

import { type PointerEvent as ReactPointerEvent, type ReactElement, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { draggable } from "@atlaskit/pragmatic-drag-and-drop/element/adapter";
import { AlertTriangle, Lightbulb, X } from "lucide-react";
import type { ActivityTag, ActivityView, TimeWindow } from "@tc/contracts";
import { KIND_LABEL } from "@tc/pages/enumLabels";
import { useTimeFormat } from "@/components/account/preferencesContext";
import type { Overlap } from "@/components/lenses/overlapData";
import { AvatarStack } from "@/components/ui/avatar-stack";
import { Badge } from "@/components/ui/badge";
import { useGuests, usePersonas } from "@/components/pages/peopleCore";
import { Button } from "@/components/ui/button";
import { DataText } from "@/components/ui/data-text";
import { TAG_LABEL, tagFocusOpacity } from "@/lib/activityTags";
import { cn } from "@/lib/cn";
import type { AccentFamily } from "@/lib/dayAccent";
import { displayNameFor } from "@/lib/displayName";
import { formatMoney } from "@/lib/formatMoney";
import { displayPlace, legRoute } from "@/lib/place";
import { PENDING_REASON_LABEL } from "@/lib/pendingReason";
import { MODE_LABEL } from "@/lib/travelMode";
import { useIsCoarsePointer } from "@/lib/useIsPhone";
import { formatDuration, toClockRange, toMinutes } from "@/lib/time";
import { BookingChip } from "./BookingChip";
import { minuteToPx, type RiverPlacement } from "./riverLayout";
import { StopTagChips } from "./StopTagChips";

/**
 * How a block is drawn — SPEC §36.9b's table, where *how dark a block is says
 * how locked in it is*. `booked` is absent on purpose: a booking is a chip on
 * any block (`BookingChip`, M44), not a tone of its own.
 */
type RiverTone = "planned" | "book" | "maybe" | "pending" | "transit";

// The day's city colour as a block edge. A static map for the same reason
// Column's TINT_BG is one: Tailwind only emits a class it can read literally.
// `neutral` has no solid, so a day with no city takes slate.
const PLANNED_EDGE: Record<AccentFamily, string> = {
  brand: "border-brand",
  info: "border-info",
  success: "border-success",
  warning: "border-warning",
  danger: "border-danger",
  neutral: "border-slate",
};

// `tc-river-edge` is the 1.5px the design draws, which Tailwind's integer
// border widths cannot spell (globals.css). Nothing here lowers opacity: a
// Maybe is hatched, never faded (SPEC §36.9: "never faded").
const TONE_CLASS: Record<Exclude<RiverTone, "planned">, string> = {
  book: "tc-river-edge border-dashed border-warning-ink bg-surface",
  pending: "tc-river-edge border-dashed border-warning-ink bg-surface",
  maybe: "tc-river-hatch border border-dashed border-border-strong bg-surface",
  transit: "border-2 border-dotted border-info-ink bg-info-tint",
};

// Remove and Dismiss: a 16px mark with a 24px reach. The `after:` box is the
// hit area, four pixels out on every side, so the title row keeps its density
// and the target still meets WCAG 2.5.8's 24px minimum.
//
// **Under a finger the reach is SPEC §13.1's 44px** (M29 phone; M39 D3 for a
// touch tablet), the way a tag chip gets it: the button keeps `buttonVariants`'
// floor (`min-h-11 min-w-11`, released by `fine:`) and `-m-3.5` hands back the
// 28px it adds, so the row still lays the mark out at 16px. Released by the
// same `fine:` as the floor, never by width: a width-gated margin left a touch
// tablet with the 44px button and nothing absorbing it, and a short block's
// title fell below its clipped edge (PR #365). The block's box stops clipping
// under a finger for the same reason (below): a reach cut off by the block's
// edge is not a reach.
const CONTROL_CLASS = "relative size-4 hover:bg-transparent after:absolute after:-inset-1 -m-3.5 fine:m-0";

const TAG_INK: Record<RiverTone, string> = {
  planned: "text-slate",
  book: "text-warning-ink",
  pending: "text-warning-ink",
  maybe: "text-slate",
  transit: "text-info-ink",
};

type RiverLook = {
  tone: RiverTone;
  /** The block's title line — a transit leg leads with how it travels. */
  title: string;
  /** The mono word in the corner, or null for a planned stop, which needs none. */
  tag: string | null;
  /** The kind as a screen reader hears it. */
  kindWord: string;
};

function durationLabel(window: TimeWindow): string {
  return formatDuration(toMinutes(window.end) - toMinutes(window.start), "").trim();
}

/** What a stop looks like on the river — the table at the top of this file. */
function riverLook(stop: Pick<ActivityView, "kind" | "mode" | "pendingReason" | "flightNumber" | "title">, window: TimeWindow): RiverLook {
  if (stop.kind === "transit") {
    const mode = stop.mode === null ? KIND_LABEL.transit : MODE_LABEL[stop.mode];
    const duration = durationLabel(window);
    // M52: "Flight TP 1234", the line a traveller matches to the departures board.
    const travel = stop.mode === "flight" && stop.flightNumber !== null ? `${mode} ${stop.flightNumber}` : mode;
    return { tone: "transit", title: `${travel} · ${stop.title}`, tag: duration, kindWord: `${mode}, ${duration}` };
  }
  if (stop.kind === "pending") {
    // A pending stop written before ADR-055 has no reason; it reads the way the
    // card's badge does — the kind's own word — on the To book styling, since
    // "not settled" is what pending meant before there was a why.
    if (stop.pendingReason === null) return { tone: "pending", title: stop.title, tag: "Pending", kindWord: "Pending" };
    const label = PENDING_REASON_LABEL[stop.pendingReason];
    return { tone: stop.pendingReason, title: stop.title, tag: label, kindWord: label };
  }
  return { tone: "planned", title: stop.title, tag: null, kindWord: KIND_LABEL.planned };
}

/**
 * What a stop calls a person: their name on the trip, a guest's name, or —
 * for someone who has left, or before the people land — the id's handle,
 * never the id. `participants` can hold guest ids, so guests are asked too.
 */
function useNameOf(): (id: string) => string {
  const personas = usePersonas();
  const guests = useGuests();
  return (id) => personas?.[id]?.name ?? guests?.find((g) => g.guestId === id)?.name ?? displayNameFor({ userId: id });
}

// The people line's 20px chips under a tall block's title and time rows, and
// the 22px tag footer below them, need 81px; a block shorter than this with
// tags keeps the footer and leaves its people to the accessible name.
const PEOPLE_WITH_FOOTER_PX = 82;

/**
 * A block's lane on its river: `(100% + gap) / lanes` per lane, less the gap,
 * puts the last lane flush with the right edge and every gap the same 4px
 * however many lanes there are. Shared with the river's suggested stops.
 */
export function laneStyle(placement: Pick<RiverPlacement, "lane" | "lanes">): { left: string; width: string } {
  return placement.lanes === 1
    ? { left: "0px", width: "100%" }
    : { left: `calc(${placement.lane} * (100% + 4px) / ${placement.lanes})`, width: `calc((100% + 4px) / ${placement.lanes} - 4px)` };
}

/** `laneStyle`'s `left`, in pixels, on a river `width` wide. */
function laneLeftPx(placement: Pick<RiverPlacement, "lane" | "lanes">, width: number): number {
  return placement.lanes === 1 ? 0 : (placement.lane * (width + 4)) / placement.lanes;
}

/**
 * One timed stop, drawn to scale on its day's river (SPEC §36.9b).
 *
 * The whole block is the edit target: a button laid under the block's content
 * carries the click, the focus ring and the accessible name — title, time,
 * kind, and any overlap — while the few controls that do something else (the
 * tag chips, remove, dismiss) sit above it and take their own clicks. That is
 * what lets a 24px block be one click to open without nesting buttons.
 *
 * It is a drag source exactly as the card is, and deliberately NOT a drop
 * target: "insert above/below this card" means nothing on a to-scale axis,
 * where position is the stop's time. A drop over a block falls through to its
 * day's river, which lands the stop at the time under the pointer (DayRiver).
 */
export function RiverBlock({
  activity,
  window,
  placement,
  pxPerHour,
  accent,
  hasConflict,
  overlap,
  overlapPartners,
  onEdit,
  onRemove,
  onDismissOverlap,
  focusedTag = null,
  onToggleTag,
  readOnly = false,
  onResizeStart,
  onTouchPress,
  lifted = false,
  suggestion,
  proposed,
  movingTo,
  movingToProposal = false,
  draft,
}: {
  activity: ActivityView;
  /** The stop's own window, already known non-null by the caller. */
  window: TimeWindow;
  placement: RiverPlacement;
  /** The axis's scale (`RiverAxis.pxPerHour`), which a settle turns a change of time into pixels at. */
  pxPerHour?: number;
  /** The day's city colour — a planned block's edge. */
  accent: AccentFamily;
  hasConflict: boolean;
  /** The overlap this stop is the later half of, which it can dismiss. */
  overlap: Overlap | null;
  /** Every stop this one overlaps (undismissed), by title — empty when none. */
  overlapPartners: readonly string[];
  onEdit: () => void;
  onRemove: () => void;
  onDismissOverlap: (conflictId: string) => void;
  focusedTag?: ActivityTag | null;
  onToggleTag?: (tag: ActivityTag) => void;
  readOnly?: boolean;
  /**
   * Pressed on the block's bottom-edge grip (M29 part 3): the river takes the
   * pointer from here and the stop's end follows it. Absent, there is no grip
   * — a read-only river's blocks have none.
   *
   * `release` hands the block's drag back: the river calls it when the resize
   * ends, however it ends — a pointerup, but also Escape, a lost window focus,
   * a move with no button down, or the river unmounting. Only the river sees
   * all of those, so only it can say when the grip stops being held.
   */
  onResizeStart?: (release: () => void, press: { pointerType: string; clientY: number }, edge: "start" | "end") => void;
  /**
   * A finger pressed the block (M29 phone). The river decides whether it is
   * held long enough to lift the stop (`DayRiver`'s `startLift`); a tap goes
   * on to the edit button as a click does.
   */
  onTouchPress?: (event: ReactPointerEvent<HTMLLIElement>) => void;
  /** Held up by a finger and being carried: drawn as a mouse drag draws it. */
  lifted?: boolean;
  /**
   * A pending suggestion would change this stop (spec §2.4): wraps the
   * "Suggested change" marker in its review popover. Absent, no marker.
   */
  suggestion?: (trigger: ReactElement) => ReactNode;
  /**
   * The assistant's waiting proposal changes this stop (M68 decision 4): the
   * change ids its card's sentences find the stop by, and whether it removes
   * it, which strikes the title through. It is on the confirmed plan still.
   */
  proposed?: { changeIds: readonly string[]; removing: boolean; alsoSuggested: boolean };
  /**
   * A pending change moves this stop to another day, where it is drawn as a
   * dashed block: that day's name. This block stays solid, because it is still
   * on the confirmed plan, and its pill says "Moving to Day 16" rather than
   * "Suggested" (Mitchell's preview comment, 2026-10-10).
   */
  movingTo?: string;
  /** The move in `movingTo` is the assistant's proposal's; false where a collaborator's suggestion makes it. */
  movingToProposal?: boolean;
  /**
   * A suggester's unsent draft adds this stop, or changes it (W76). An added
   * stop is drawn as a placeholder, as a suggestion's ghost is; a changed one
   * keeps its look, because it IS on the trip, and only carries the pill.
   */
  draft?: "added" | "changed";
}) {
  const clock = useTimeFormat();
  const ref = useRef<HTMLLIElement>(null);
  const [dragging, setDragging] = useState(false);
  // True from a press on the grip until the resize it started ends. The grip
  // sits inside the block, and the block is a native HTML5 draggable, so
  // moving the pointer after pressing the grip would ALSO start a drag of the
  // whole stop; `canDrag` refuses it for as long as this holds.
  //
  // Cleared by the river's `release`, not by a pointerup of our own: the
  // resize also ends on Escape, blur and a buttonless move (DayRiver's
  // `follow`), and a flag waiting for a pointerup that never came refused
  // every later drag of this stop (CodeRabbit, PR #245).
  const gripHeld = useRef(false);
  // What last pressed the block. A finger moves a stop with the river's own
  // hold-and-carry, so a native drag it would also start (Android and iPadOS
  // both begin one from a long-press on a draggable) is refused, and only one
  // of the two ever runs.
  const lastPointer = useRef<string>("mouse");
  const dimOpacity = tagFocusOpacity(activity.tags, focusedTag);
  const coarse = useIsCoarsePointer();

  useEffect(() => {
    const el = ref.current;
    // A reader must not pick a stop up only for the provider to refuse the
    // move and snap it back (ADR-031) — the rack's cards hold the same rule.
    if (!el || readOnly) return;
    return draggable({
      element: el,
      canDrag: () => !gripHeld.current && lastPointer.current !== "touch",
      // Where down the block it was picked up, so the river can land its top
      // where the outline shows it (riverGestures.ts `dropWindow`).
      getInitialData: ({ input, element }) => ({
        activityId: activity.activityId,
        grabOffsetPx: input.clientY - element.getBoundingClientRect().top,
      }),
      onDragStart: () => setDragging(true),
      onDrop: () => setDragging(false),
    });
  }, [activity.activityId, readOnly]);

  // **A moved block settles into its place** (M54, FLIP). Where the block was
  // drawn last is kept; when its place on the axis or its lane changes, it is
  // put back there by a transform and eased to its new place
  // (`[data-settling]` in globals.css). Transform only, so nothing around it
  // reflows. Not while its grip is held: a resize redraws the block on every
  // move, and it has to follow the pointer, not trail it.
  //
  // Nor when this reader has just carried it there. The outline already drew
  // where it lands, so a glide from the old slot read as a snap-back; the
  // move is applied in the same handler that ends the carry, so it is the
  // commit where `carried` falls.
  //
  // The lane is kept rather than a pixel left, and turned into one at the
  // river's width now: a column narrowed since (the assistant rail opened)
  // would otherwise start the settle from a left never drawn at this width.
  // The start minute is kept rather than a pixel top for the same reason: the
  // trip's one axis starts at its earliest stop, so moving that stop moves
  // every block's top, and a block whose time did not change has not moved.
  const carried = dragging || lifted;
  const drawnAt = useRef<{ start: number; lane: number; lanes: number; carried: boolean } | null>(null);
  const start = toMinutes(window.start);
  const { lane, lanes } = placement;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const was = drawnAt.current;
    drawnAt.current = { start, lane, lanes, carried };
    if (was === null || was.carried || gripHeld.current) return;
    const width = el.parentElement?.clientWidth ?? 0;
    const dx = laneLeftPx(was, width) - laneLeftPx({ lane, lanes }, width);
    // A block clamped at the axis bottom may glide up to ~22px when another reader shifts its start by <33min: accepted, rare.
    const dy = minuteToPx({ t0: 0, pxPerHour }, was.start - start);
    if (dx === 0 && dy === 0) return;
    el.style.setProperty("--settle-x", `${dx}px`);
    el.style.setProperty("--settle-y", `${dy}px`);
    // Off and on again, with a layout between, so a second move during the
    // first settle starts its own rather than continuing the old one.
    delete el.dataset.settling;
    void el.offsetWidth;
    el.dataset.settling = "";
  }, [start, lane, lanes, carried, pxPerHour]);

  function pressGrip(e: ReactPointerEvent, edge: "start" | "end") {
    if (e.button !== 0 || !onResizeStart) return;
    // Not the river's sketch, not a touch lift of the block, and not the edit
    // button under the grip.
    e.preventDefault();
    e.stopPropagation();
    gripHeld.current = true;
    onResizeStart(
      () => {
        gripHeld.current = false;
      },
      { pointerType: e.pointerType, clientY: e.clientY },
      edge,
    );
  }

  const look = riverLook(activity, window);
  const overlapping = overlapPartners.length > 0;
  // Whose words the block speaks in. Where a collaborator's suggestion moves the
  // stop, the day named is theirs, so the block stays "suggested" and the
  // proposal's part is the "and" (removal is the proposal's alone, and wins).
  const proposalLeads = proposed !== undefined && (proposed.removing || movingTo === undefined || movingToProposal);
  const range = toClockRange(window.start, window.end, clock);
  // A leg's place is both its ends (Mitchell, 2026-09-30, option "B"): "Taipei
  // → Tainan" in the slot a stop's own place takes, where the map's line was
  // the only thing that said where a leg went.
  const route = legRoute(activity);
  const place = route ?? (activity.location ? displayPlace(activity.location) : null);
  // `Location.verified: false`: the Map lens's "Not confirmed", said on the card too.
  const guessed = activity.location?.verified === false || activity.endLocation?.verified === false;
  const where = place !== null && guessed ? `${place} (location not confirmed)` : place;
  const cost = activity.cost ? formatMoney(activity.cost.amountMinor, activity.cost.currency) : null;
  // M51 decision 8a. Nobody picked means everyone is going (ADR-060), which
  // is no news on a stop, so only a pick is drawn.
  const nameOf = useNameOf();
  const personas = usePersonas();
  const going = activity.participants.map((id) => ({ id, name: nameOf(id) }));
  const bookedBy = activity.bookedBy === null ? null : nameOf(activity.bookedBy);
  const addedBy = activity.addedBy === null ? null : nameOf(activity.addedBy);
  // Everything the drawn block says is aria-hidden (the block is one button's
  // worth of picture), so the name carries what the card it replaced let a
  // screen reader read: the place and the cost, which a narrow or short block
  // does not draw at all, and the tags, which only a tall one does.
  const description = [
    activity.title,
    range,
    look.kindWord,
    where,
    cost,
    activity.tags.length > 0 ? `tagged ${activity.tags.map((t) => TAG_LABEL[t]).join(" and ")}` : null,
    overlapping ? `overlaps ${overlapPartners.join(" and ")}` : null,
    going.length > 0 ? `going ${going.map((p) => p.name).join(" and ")}` : null,
    bookedBy !== null ? `booked by ${bookedBy}` : null,
    addedBy !== null ? `added by ${addedBy}` : null,
    hasConflict ? "has conflicts" : null,
    suggestion
      ? proposalLeads
        ? [
            proposed.removing ? "proposed to be removed" : movingTo === undefined ? "has a proposed change" : `proposed to move to ${movingTo}`,
            proposed.alsoSuggested ? "and a suggested change" : null,
          ]
            .filter((part) => part !== null)
            .join(" ")
        : movingTo === undefined
          ? "has a suggested change"
          : `suggested to move to ${movingTo}${proposed !== undefined ? " and a proposed change" : ""}`
      : null,
    draft ? "not sent" : null,
  ]
    .filter((part): part is string => part !== null)
    .join(", ");
  // W76: what is not on the confirmed trip says so in words. "Not sent" wins
  // over "Suggested": the author's own unsent edit is the newer fact.
  const provisional = draft
    ? { hook: draft === "added" ? "draft" : "draft-change", word: "Not sent" }
    : suggestion
      ? {
          hook: proposalLeads ? "proposed" : "suggested",
          word: proposed?.removing ? "Removing" : movingTo !== undefined ? `Moving to ${movingTo}` : proposed ? "Proposed" : "Suggested",
        }
      : null;
  const placeholder = draft === "added";
  // Beside the title, or — in a shared lane, where it would leave the title no
  // room — on the time line, as the tag mark is (below).
  const provisionalPill = provisional && (
    <Badge aria-hidden variant={draft ? "warning" : "brand"} className="shrink-0 px-1.5 py-0">
      {provisional.word}
    </Badge>
  );
  const tag = overlapping ? "Overlap" : look.tag;
  const tagInk = overlapping ? "text-warning-ink" : TAG_INK[look.tone];
  // **A lane is narrow.** Half of a 268px column leaves ~100px, and a title
  // row carrying OVERLAP and two controls as well had room for one letter of
  // title. So a block sharing its row moves its tag down to the time line,
  // where it replaces the place; a compact one (no second line) keeps only a
  // warning mark, and the word stays in its accessible name.
  const narrow = placement.lanes > 1;
  const roomy = placement.tier !== "compact";
  // SPEC §36.9b: tags from 70px. The cost rides on the same row — the design
  // draws no cost on a block, but the card it replaces always showed one, and
  // a tall block that has the width has the room.
  const showCost = !narrow && Boolean(activity.cost);
  const showFooter = placement.tier === "tall" && (activity.tags.length > 0 || showCost);
  // A third line only a tall block, with its row to itself, has room for.
  const said = [bookedBy !== null ? `Booked by ${bookedBy}` : null, addedBy !== null ? `${addedBy} added this` : null]
    .filter((part): part is string => part !== null)
    .join(" · ");
  const showPeople =
    placement.tier === "tall" &&
    !narrow &&
    (going.length > 0 || said !== "") &&
    (!showFooter || placement.heightPx >= PEOPLE_WITH_FOOTER_PX);
  // **A shorter block still lets its tags be focused.** SPEC §36.9b draws a
  // block under 70px without them, and at rest it stays that way — but every
  // lodging stop in the demo is a 30-minute check-in, so without this nothing
  // on a desktop Plan could focus `lodging`. The chips come up just below the
  // block while it is hovered or holds focus (the edit button is the first
  // Tab stop, the chips the next), the same reveal the narrow-lane controls
  // use.
  const revealTags = placement.tier !== "tall" && activity.tags.length > 0 && onToggleTag !== undefined;
  // **Under a finger, a block with its row to itself puts those chips on its
  // title row instead** (Mitchell, phone Plan: the "Outdoors" tag "overlaps
  // with the text below in a weird way"). The reveal is a hover surface, and a
  // touch screen has no hover to bring it up or put it away, so it sat there
  // at rest hanging over the next stop's title. A phone column is full width,
  // so beside the title there is room. A narrow lane has none, and keeps the
  // reveal so its tags stay reachable.
  const tagsInTitleRow = revealTags && coarse && !narrow;
  const tagMark = tag && (
    <DataText
      aria-hidden
      size="xs"
      // A word tag is a mono capital label, as drawn; a transit leg's
      // duration is a number and keeps its case ("2 h 15 m").
      className={cn("shrink-0 font-semibold", !(look.tone === "transit" && !overlapping) && "uppercase tracking-wide", tagInk)}
    >
      {tag}
    </DataText>
  );


  return (
    <li
      ref={ref}
      data-river-block
      data-testid={`activity-card-${activity.activityId}`}
      // Where ⌘K's *Go to › Stop* finds the block, and how focus in it counts as near (TripBoardScreen).
      data-activity-id={activity.activityId}
      data-off-tag={dimOpacity !== 1 ? true : undefined}
      // `z-10` while hovered or focused: the tag reveal below hangs out of
      // the block, over whichever block comes next in the DOM. The hover
      // shadow is `[data-river-block]::before`, which fades in (M54).
      data-lifted={lifted ? true : undefined}
      data-provisional={provisional?.hook}
      data-proposal-ghost={proposed === undefined || proposed.changeIds.length === 0 ? undefined : proposed.changeIds.join(" ")}
      className={cn("group absolute hover:z-10 focus-within:z-10", !readOnly && "cursor-grab", lifted && "z-10")}
      onAnimationEnd={(e) => {
        if (e.target === e.currentTarget) delete e.currentTarget.dataset.settling;
      }}
      onPointerDown={(e) => {
        lastPointer.current = e.pointerType;
        if (e.pointerType === "touch") onTouchPress?.(e);
      }}
      // eslint-disable-next-line no-restricted-syntax -- the block's top, height and lane are computed from its time on the shared axis (riverLayout.ts), and the drag/tag-focus opacity is per-frame state; none is expressible as a token class
      style={{
        top: placement.topPx,
        height: placement.heightPx,
        ...laneStyle(placement),
        opacity: dragging || lifted ? 0.5 : dimOpacity,
        transition: "opacity 150ms",
      }}
    >
      <div
        className={cn(
          // `fine:` — see CONTROL_CLASS: under a finger the controls' reach gets out.
          "relative flex h-full flex-col gap-px rounded-md px-2 py-0.5 fine:overflow-hidden",
          overlapping
            ? cn("border-2 border-solid border-warning-ink", look.tone === "transit" ? "bg-info-tint" : "bg-surface", (look.tone === "maybe" || placeholder) && "tc-river-hatch")
            : placeholder
              ? // A stop only the draft adds is drawn as a suggestion's ghost is
                // (DayRiver): dashed brand edge, hatched (W76).
                "tc-river-hatch border-2 border-dashed border-brand bg-surface"
              : look.tone === "planned"
              ? cn("tc-river-edge border-solid bg-surface", PLANNED_EDGE[accent])
              : TONE_CLASS[look.tone],
        )}
      >
        {readOnly ? (
          <span className="sr-only">{description}</span>
        ) : (
          // **On a phone the block's tap target is never under 44px** (SPEC
          // §13.1), though the block is drawn to scale: `buttonVariants`' phone
          // floor is kept (no `min-h-0` below `md`), so a block shorter than
          // 44px reaches down into the time below it. Measured on the river's
          // first phone build: an hour's block was a 40px target (44px an hour
          // less the 4px between blocks). The reach is under any later block
          // (a later `li` paints above), so it only ever takes empty time.
          <Button
            variant="ghost"
            onClick={onEdit}
            // Delete or Backspace on a focused stop removes it (M41 D7), the
            // keyboard's half of its ✕; undone like any removal. Focus goes
            // to a neighbour first (PR 396 review): the button that held it
            // is about to leave the page, and focus would fall to <body>.
            onKeyDown={(e) => {
              if (e.key !== "Delete" && e.key !== "Backspace") return;
              e.preventDefault();
              if (ref.current) focusAfterRemoval(ref.current);
              onRemove();
            }}
            data-river-edit
            aria-label={`Edit ${description}`}
            className="absolute inset-0 h-auto min-w-0 rounded-md p-0 hover:bg-transparent focus-visible:outline-offset-0 fine:min-h-0"
          />
        )}
        {/* Content paints above the button (later in the DOM, positioned) and
            lets clicks through to it; the controls opt back in. */}
        <div className="pointer-events-none relative flex min-w-0 items-center gap-1.5">
          <span aria-hidden className={cn("min-w-0 flex-1 truncate text-xs font-semibold text-ink", proposed?.removing && "line-through")}>
            {/* A compact block has no second line for the route to ride on,
                and a leg under an hour is compact (the demo's Kyoto → Osaka),
                so it joins the title and truncates with it. */}
            {route !== null && !roomy ? `${look.title} · ${route}` : look.title}
          </span>
          {(hasConflict || (narrow && !roomy && overlapping)) && (
            <AlertTriangle aria-hidden className="size-3 shrink-0 text-warning-ink" />
          )}
          {!narrow && provisionalPill}
          {!narrow && tagMark}
          {/* Hidden in a narrow lane with the tag and the pill: the controls
              overlay there leaves the title no room to give up. */}
          {!narrow && activity.booking && <BookingChip booking={activity.booking} />}
          {tagsInTitleRow && (
            <span className="pointer-events-auto shrink-0">
              <StopTagChips activityId={activity.activityId} tags={activity.tags} focusedTag={focusedTag} onToggleTag={onToggleTag} />
            </span>
          )}
          {/* In a narrow lane the two controls would leave the title no room at
              all, so under a mouse they float over its end only while the
              block is hovered or holds focus — the edit button is the first
              thing a Tab reaches, and focusing it brings them up for the next
              Tab. Hidden means untappable too: an invisible Remove is still a
              Remove. **`pointer-fine`, not `md`, decides "under a mouse"** —
              Tailwind's `hover:` only exists under `(hover: hover)`, so a
              touch tablet past 768px could never bring them up; it shows them
              always, as a phone does. */}
          <span
            className={cn(
              // `gap-7` under a finger: two 44px reaches, each 14px past its
              // mark, would overlap at `gap-1`, and the one on top would take
              // a tap meant for the other (Remove taking Dismiss's).
              "pointer-events-auto flex shrink-0 items-center gap-7 fine:gap-1",
              narrow &&
                "absolute top-0 right-0 rounded-sm bg-surface pointer-fine:pointer-events-none pointer-fine:opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100",
            )}
          >
            {!readOnly && overlap && (
              <Button
                variant="ghost"
                size="icon"
                aria-label="Dismiss overlap warning"
                title={`Overlaps ${overlap.otherTitle}`}
                onClick={() => onDismissOverlap(overlap.conflictId)}
                className={cn(CONTROL_CLASS, "text-warning-ink")}
              >
                <X className="size-3" aria-hidden />
              </Button>
            )}
            {!readOnly && (
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Remove ${activity.title}`}
                onClick={onRemove}
                className={CONTROL_CLASS}
              >
                <X className="size-3" aria-hidden />
              </Button>
            )}
          </span>
        </div>
        {roomy && (
          <span
            aria-hidden
            className={cn(
              "pointer-events-none relative flex min-w-0 items-baseline gap-1.5 text-xs",
              look.tone === "transit" ? "text-info-ink" : "text-slate",
            )}
          >
            {narrow && provisionalPill}
            {narrow && tagMark}
            <span className="truncate">{where && !narrow ? `${range} · ${where}` : range}</span>
          </span>
        )}
        {showPeople && (
          <span aria-hidden className="pointer-events-none relative flex min-w-0 items-center gap-1.5 text-xs text-slate">
            {going.length > 0 && (
              <AvatarStack
                className="shrink-0"
                size="xs"
                interactive={false}
                people={going.map(({ id, name }) => ({ id, name, avatar: personas?.[id]?.avatar ?? null, color: personas?.[id]?.color ?? null }))}
              />
            )}
            {said !== "" && <span className="truncate">{said}</span>}
          </span>
        )}
        {showFooter && (
          <div className="relative mt-auto flex items-end justify-between gap-1.5 pb-0.5">
            <span className="pointer-events-auto min-w-0">
              <StopTagChips activityId={activity.activityId} tags={activity.tags} focusedTag={focusedTag} onToggleTag={onToggleTag} />
            </span>
            {showCost && activity.cost && (
              <DataText aria-hidden size="xs" className="pointer-events-none shrink-0 font-semibold text-ink">
                {formatMoney(activity.cost.amountMinor, activity.cost.currency)}
              </DataText>
            )}
          </div>
        )}
      </div>
      {/* On the corner, outside the clipped box, so a narrow lane's hidden
          controls never take it with them: a reviewer has to find it at rest.
          `size-6` under a mouse, not the `size-5` it was: WCAG 2.5.8's floor is
          24px, and the spacing exception that lets a tag chip stay smaller
          does not apply here — the badge overlaps the block, itself a target.
          The offset grew by the same 2px so its centre stays on the corner. */}
      {suggestion?.(
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Suggested change to ${activity.title}`}
          className="absolute -top-2 -left-2 z-10 size-6 rounded-full border border-brand bg-brand-tint p-0 text-brand-pressed hover:bg-brand-tint fine:min-h-0"
        >
          <Lightbulb className="size-3" aria-hidden />
        </Button>,
      )}
      {/* The bottom-edge grip (SPEC §36.9b: "a faint grip marks it"), the
          design's band on the edge with a 22×3 bar in it. Outside the clipped
          box so it can hang 2px below it — across the gap to the next block
          and no further (PR 396 review: a reach into the next block lies on
          that block's top-edge band, and one of the two edges then takes the
          other's press). Pointer-only and hidden
          from assistive technology: the keyboard's way to change when a stop
          ends is the editor's End time, one Enter away on the block itself.

          **Under a finger it is a 44px square** (`pointer-coarse:`, so a touch
          tablet gets it too, not only a phone), centred on the block and
          reaching 10px below its edge — mostly INSIDE the block, because a tap
          there is a tap on the block (DayRiver opens the editor for a grip
          tap), while a reach into the next block would take that one's taps.
          The bar stays 22×3 and sits on the edge. `touch-none` because a
          press on the grip is always a resize, never the start of a scroll. */}
      {/* The top edge, M41 D7: the mirror of the grip below, for when a stop
          starts. A mouse's alone (`pointer-coarse:hidden`): a finger has the
          bottom grip and the editor, and a second 44px reach at the top of a
          short block would cover the block's own tap.

          **Inside the block, never above it** (PR 396 review): back-to-back
          stops are only RIVER_BLOCK_GAP_PX apart, and a band reaching up over
          that gap lay on the bottom grip of the stop before — a later block
          paints on top — so pulling one stop's end moved the next one's start.
          **And short of the title row's controls** (`right-7`, `right-12`
          with the overlap's ✕ beside Remove: each 16px with its 4px reach,
          past the 8px padding), so a press on a ✕'s top edge is the ✕'s. */}
      {onResizeStart && (
        <span
          aria-hidden
          data-testid="river-resize-start"
          title="Drag to change when it starts"
          onPointerDown={(e) => pressGrip(e, "start")}
          className={cn(
            "absolute top-0 left-0 z-10 flex h-1.5 cursor-ns-resize touch-none items-center justify-center pointer-coarse:hidden",
            overlap && !readOnly ? "right-12" : "right-7",
          )}
        />
      )}
      {onResizeStart && (
        <span
          aria-hidden
          data-testid="river-resize"
          title="Drag to change when it ends"
          onPointerDown={(e) => pressGrip(e, "end")}
          className="absolute inset-x-0 -bottom-0.5 z-10 flex h-2 cursor-ns-resize touch-none items-center justify-center pointer-coarse:inset-x-auto pointer-coarse:-bottom-2.5 pointer-coarse:left-1/2 pointer-coarse:size-11 pointer-coarse:-translate-x-1/2 pointer-coarse:items-end pointer-coarse:pb-2"
        >
          <span className="h-0.75 w-5.5 rounded-full bg-ink opacity-30" />
        </span>
      )}
      {revealTags && !tagsInTitleRow && (
        // Below the block, not inside it: a 24px block has no room, and its
        // box clips. `pt-0.5` rather than a margin, so there is no gap for the
        // pointer to fall through on its way down and lose the hover. Hidden at
        // rest only under a mouse (`pointer-fine`, as the narrow-lane controls
        // above): a touch screen has no hover to bring it up, so it shows it —
        // which is why, under a finger, only a narrow lane still uses it and
        // every other block puts its chips on the title row (`tagsInTitleRow`).
        <div data-testid="river-tag-reveal" className="absolute top-full left-0 pt-0.5 pointer-fine:pointer-events-none pointer-fine:opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
          <span className="flex rounded-md bg-surface p-1 shadow-overlay">
            <StopTagChips activityId={activity.activityId} tags={activity.tags} focusedTag={focusedTag} onToggleTag={onToggleTag} />
          </span>
        </div>
      )}
    </li>
  );
}

/**
 * Where focus goes when a block's stop is removed from the keyboard (PR 396
 * review): the next stop on the same river, else the one before it, else the
 * day's header — never <body>, where a keyboard reader would have to Tab back
 * in from the top of the page.
 */
function focusAfterRemoval(block: HTMLElement) {
  const editOf = (el: Element | null) => (el?.matches("[data-river-block]") ? el.querySelector<HTMLElement>("[data-river-edit]") : null);
  const sibling = (step: (el: Element) => Element | null) => {
    for (let el = step(block); el !== null; el = step(el)) {
      const edit = editOf(el);
      if (edit) return edit;
    }
    return null;
  };
  const target =
    sibling((el) => el.nextElementSibling) ??
    sibling((el) => el.previousElementSibling) ??
    block.closest("[data-day-column]")?.querySelector<HTMLElement>("[data-day-header] button");
  target?.focus();
}
