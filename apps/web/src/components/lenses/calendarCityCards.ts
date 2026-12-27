import { splitByCurrency, stopTotal, travellerIds, type ActivityTag, type ActivityView, type Money, type TripDetail } from "@tc/contracts";
import { needsBooking } from "@/lib/needsBooking";
import { toMinutes } from "@/lib/time";

/** 7am–11pm, the fixed track SPEC §12 draws every span bar against. */
export const SPAN_TRACK_START_MIN = 7 * 60;
export const SPAN_TRACK_END_MIN = 23 * 60;

export type CityCard = {
  /** Null only when no stop in the group has a location at all. */
  city: string | null;
  stops: number;
  /**
   * The stops on this card, in the day's order: what a drag of the card moves
   * (M41 D2). The card is the unit at this zoom, so it is the unit that moves.
   */
  activityIds: string[];
  /** Minor units, summed over this group's stops. Null when none carry a cost. */
  /** The stops' whole prices, a sum per currency; null when none is priced. */
  costs: Money[] | null;
  /** This group's earliest start and latest end, or null if nothing is timed. */
  window: { start: string; end: string } | null;
  /**
   * Position of the filled segment on the 7am–11pm track, 0–1. Null when the
   * group has no timed stop to place. Clamped, so a 6am stop starts at 0 and a
   * midnight one ends at 1 rather than overflowing the bar.
   */
  span: { from: number; to: number } | null;
  /** The group's first start time. */
  firstStart: string | null;
  /**
   * How many of this group's stops carry the focused tag (SPEC §11 / §12's
   * `N of M match`), or null when no tag is focused.
   *
   * Null rather than `stops` when nothing is focused, so `CalendarLens` never
   * has to know the focus state a second time to decide whether to render the
   * line — "no focus" and "focus that everything matches" are different
   * sentences and this is the field that tells them apart.
   */
  matches: number | null;
  /**
   * Stops in this group that still need booking — SPEC §12's `N to book`, by
   * the narrower rule in `needsBooking` (hold, idea, and ticketed-but-unbooked;
   * NOT every `planned` stop). Always a number; `CalendarLens` renders the flag
   * only when it is > 0, so "nothing to book" is 0 rather than null.
   */
  toBook: number;
};

/**
 * A day's stops grouped into one card per city it touches, in the order the day
 * moves through them (SPEC §12, "Calendar stopped competing with Day columns").
 *
 * Every group renders as a full card of equal weight, plus a final bucket for
 * stops with no city. There are no strips and no transit rule here — both were
 * built in M18 and removed the same day, by Mitchell's call on 2026-08-29:
 *
 *   > I kinda always pictured the calendar page a zoomed out trip, what cities
 *   > are on what days of the week, it doesn't really concern itself with the
 *   > day of activities, which is what transit is about. Timeline view and map
 *   > view is how I zoom in and see a specific day, how I get around.
 *
 * So `kind` never reaches the grouping. **`N to book` is the one thing here
 * that reads `kind`**, and it is a count rather than a layout decision.
 *
 * Why SPEC §12's travel-day split is gone, recorded because the design still
 * specifies it: it split a day at the last `transit` stop and labelled the
 * departing card from the stops before it. Walked against the canonical
 * fixture it fired on **one** of seven travel days, and got that one wrong —
 * because five travel days open with the train (nothing before it names an
 * origin) and every stop on a travel day is tagged with the DESTINATION city
 * (KI-59). The rule's output therefore depended on how the fixture happened to
 * tag cities, which is the drift Mitchell objected to. The day-to-day
 * transition it was trying to express is now the *day label's* job
 * (`DayChips.cityFor`), derived from yesterday's and today's last placed
 * activity, and needs no `kind` at all.
 *
 * Consecutive grouping, not distinct: a day that returns to a city it left
 * earlier gets three groups, which is what happened rather than a tidier lie.
 */
export function calendarCityCards(
  day: TripDetail["days"][number],
  activities: TripDetail["activities"],
  /**
   * `detail.members`. A stop's price is per person (ADR-060), so a card's cost
   * is each stop's price times who is in it — or times every traveller, when
   * nobody is picked (travellers spec D1) — the same `stopTotal` the board's
   * day total sums. The list rather than a count, so `travellerIds` is read
   * here and a lens cannot hand over the member count by mistake.
   */
  members: TripDetail["members"],
  /**
   * SPEC §11's focused tag, or null. The Calendar's rule is a COUNT, not a
   * per-stop dim: at this zoom a card is the unit, so it reports how many of
   * its stops match and the lens dims the card that matches none. Passing it
   * in here rather than filtering in the lens keeps the count derived from the
   * same grouping that produced the card.
   */
  focusedTag: ActivityTag | null = null,
): CityCard[] {
  // Cities only. `location.name` is a display label — "Gonpachi Nishiazabu" —
  // and it used to stand in for a missing `city`, which meant a restaurant
  // opened a city group and split the day as if you had travelled to it
  // (Mitchell, walking the #71 preview). A name is never an identity here.
  //
  // Everything with no city goes in ONE untitled bucket rather than each
  // opening its own, so a day never fragments into several anonymous places.
  const cityGroups: { city: string; stops: ActivityView[] }[] = [];
  const unplaced: ActivityView[] = [];

  for (const activityId of day.activityIds) {
    const activity = activities[activityId];
    if (activity === undefined) continue;
    const city = activity.location?.city ?? null;
    if (city === null) {
      unplaced.push(activity);
      continue;
    }
    const last = cityGroups[cityGroups.length - 1];
    // Consecutive stops in the same city are one group; a different city opens
    // the next one. Returning to a city later in the day is a new group again,
    // which is right — you went back.
    if (last !== undefined && last.city === city) last.stops.push(activity);
    else cityGroups.push({ city, stops: [activity] });
  }

  // City-less stops get their OWN bucket card, last — Mitchell's standing
  // instruction from the #71 preview, restored 2026-08-29: "Never fall back to
  // name, if you have absolutely no city, then make a new bucket with no city
  // in title."
  //
  // They were folded into the day's last city for a while instead, because
  // CalendarLens used to render every group but the last as a one-line
  // "<city> <time>" strip — so a nameless group showed an empty label above a
  // naked timestamp ("Whats with the time above the card?"). M18 dropped strips
  // and every group is now a full card, which a missing city heading survives.
  //
  // ONE bucket per day, not one per stop, so a day never fragments into several
  // anonymous places — and it does not donate its count, cost or window to a
  // city the stop was never in.
  const groups: { city: string | null; stops: ActivityView[] }[] = [...cityGroups];
  if (unplaced.length > 0) groups.push({ city: null, stops: unplaced });

  return groups.map((g) => summarise(g.city, g.stops, focusedTag, travellerIds(members).length));
}

/** See `needsBooking` — narrower than SPEC §12's literal wording, and why. */
function unbookedCount(stops: ActivityView[]): number {
  return stops.filter((s) => needsBooking(s)).length;
}

/** One group of a day's stops, reduced to the card `CalendarLens` draws. */
function summarise(city: string | null, stops: ActivityView[], focusedTag: ActivityTag | null, travellerCount: number): CityCard {
  const windows = stops
    .map((s) => s.timeWindow)
    .filter((w): w is { start: string; end: string } => w !== null && w !== undefined);

  const costs = stops.flatMap((s) => (s.cost ? [{ amountMinor: stopTotal(s, travellerCount), currency: s.cost.currency }] : []));

  const window =
    windows.length === 0
      ? null
      : {
          start: windows.reduce((a, w) => (toMinutes(w.start) < toMinutes(a) ? w.start : a), windows[0]!.start),
          end: windows.reduce((a, w) => (toMinutes(w.end) > toMinutes(a) ? w.end : a), windows[0]!.end),
        };

  const clamp = (min: number) =>
    Math.min(1, Math.max(0, (min - SPAN_TRACK_START_MIN) / (SPAN_TRACK_END_MIN - SPAN_TRACK_START_MIN)));

  return {
    city,
    stops: stops.length,
    activityIds: stops.map((s) => s.activityId),
    costs: costs.length === 0 ? null : splitByCurrency(costs, "").others,
    window,
    span: window === null ? null : { from: clamp(toMinutes(window.start)), to: clamp(toMinutes(window.end)) },
    firstStart: window?.start ?? null,
    matches: focusedTag === null ? null : stops.filter((s) => s.tags.includes(focusedTag)).length,
    toBook: unbookedCount(stops),
  };
}
