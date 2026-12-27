import {
  FilterDimension,
  stopTotals,
  travellerIds,
  type ActivityView,
  type CityRef,
  type DateRangeRef,
  type DatesRef,
  type DayRef,
  type FILTER_VALUE_SCHEMAS,
  type Guest,
  type Money,
  type TripDetail,
  type TripGlobals,
  type TripGlobalsCity,
} from "@tc/contracts";
import type { z } from "zod";
import { formatMoney, formatShortDate } from "./format";
import { ok, unbound, type MacroResult } from "./result";
import type { WidgetScope } from "./registry-types";

// **The selection, in one place.** ADR-039 decision 1 says a widget is a
// selection over one entity plus a shape; every primitive shares the selection
// and differs only in what it does with it, so the selection is written once
// here and eleven resolvers read it.
//
// That is the whole bet of the ADR made concrete: `itinerary.trip`'s bug —
// rendering a list of lists — happened because *"nothing in the model said what
// a block widget does when its selection holds many members, so a widget
// answered it locally, and wrongly"*. A shared `narrow` is the model saying it.

/**
 * A widget's filter bindings, as its params carry them (ADR-039 decision 2).
 *
 * Every member optional, and **absent means every member of the set** — not
 * "unset". The key names are the dimension names, which is what `paramKeyOf`
 * declares and what the spec's preset table writes (`cost{day: N}`).
 *
 * Mapped from `FILTER_VALUE_SCHEMAS` rather than written out, so a dimension
 * added to the contract is a key here the same day (KI-2026-09-05-h).
 */
export type WidgetFilterValues = {
  [K in FilterDimension]?: z.infer<(typeof FILTER_VALUE_SCHEMAS)[K]>;
};

/** One stop that survived the filters, with the day it sits on. */
export interface SelectedStop {
  activityId: string;
  activity: ActivityView;
  /** Index into `trip.days`, or `null` for a backlog (unscheduled) stop. */
  dayIndex: number | null;
}

export interface Narrowed {
  /** The bindings this selection was made with, so a primitive can ask what was set. */
  filters: WidgetFilterValues;
  /** Day indexes that survive the day-selecting dimensions, ascending. */
  days: readonly number[];
  /**
   * Stops that survive every dimension: the selected days' stops in board
   * order, then the backlog. Backlog stops are included ONLY when no
   * day-derived dimension is set — an unscheduled stop is on no day and in no
   * date range, so `cost{day: 3}` must not count it while `cost{}` must.
   */
  stops: readonly SelectedStop[];
  /** Cities that survive the city-selecting dimensions, in arrival order. */
  cities: readonly TripGlobalsCity[];
  /** True when any dimension is bound — "wide" told apart from "narrowed to everything". */
  narrowed: boolean;
  /**
   * True when a dimension that narrows a day's CONTENTS is bound (`city`, `tag`,
   * `kind`). `day.detail{kind: booked}` keeps only days with a booking; unfiltered
   * `day.detail` keeps every day, empty ones included.
   */
  contentNarrowed: boolean;
}

/**
 * Resolve a day binding to an index into `trip.days`, or `null`.
 *
 * `null` covers both shapes of "no day": a ref pointing past the end, and a
 * `dayId` for a day that has been deleted. **A stale binding is never a guessed
 * one** — writing about day 1 because day 100 was removed is a confident wrong
 * answer — and the callers differ in what they do about it, which is why this
 * reports the fact rather than deciding: the named day widgets return
 * `unbound("day")`, and so does `narrow` below.
 */
export function dayIndexOf(trip: TripDetail, ref: DayRef | undefined): number | null {
  if (!ref) return null;
  if (ref.kind === "index") return ref.index < trip.days.length ? ref.index : null;
  const index = trip.days.findIndex((d) => d.dayId === ref.dayId);
  return index === -1 ? null : index;
}

// Whether a day's date is one a `dates` binding holds: inside the range, or on
// the list. ISO dates compare correctly as strings, which is what
// `DateRangeRef` says and what `day.window` already relies on for times: no
// `Date` construction, no timezone, no clock read (Invariant 4).
//
// The list is separate days — Mitchell's *"Yes go ahead"* to picking Day 2 and
// Day 5 together (PR #269 preview) — and every reader of `dates` goes through
// this, so a widget bound to a list shows exactly those days and one bound to
// a range shows what it always did.
/** True when `date` is a day the `dates` binding selects; an undated day is in none. */
export function datesInclude(ref: DatesRef, date: string | null): boolean {
  if (date === null) return false;
  if (Array.isArray(ref)) return ref.includes(date);
  const range: DateRangeRef = ref;
  return date >= range.from && date <= range.through;
}

// Past three, a list of dates stops being read and starts being counted, and
// the places this is written — a filter's button, a chart's title — are one
// short line.
const DATES_LISTED_UP_TO = 3;

/**
 * A `dates` binding as a reader says it: "Jun 1", "Jun 1 – Jun 4",
 * "Jun 2, Jun 5", or "5 days" for a list too long to read at a glance.
 *
 * One wording for the filter's own button and every widget that names what it
 * is narrowed to, so the two cannot describe the same binding differently.
 */
export function datesLabel(ref: DatesRef): string {
  if (Array.isArray(ref)) {
    const list: readonly string[] = ref;
    if (list.length > DATES_LISTED_UP_TO) return `${list.length} days`;
    return list.map((date) => formatShortDate(date) ?? date).join(", ");
  }
  const range: DateRangeRef = ref;
  const from = formatShortDate(range.from) ?? range.from;
  const through = formatShortDate(range.through) ?? range.through;
  return from === through ? from : `${from} – ${through}`;
}

/**
 * What each dimension narrows in `narrow` — **the line a new dimension cannot
 * compile past** (KI-2026-09-05-h).
 *
 * Every other `Record<FilterDimension, …>` (the value schemas, the control
 * types, the labels) goes red when the enum grows, and before this one existed
 * that was the trap: all three were satisfied, the params schema kept the new
 * key, the chrome drew a control, and `narrow` — the one place a dimension gets
 * MEANING — named each dimension by hand and silently ignored it. Answering
 * this row is answering "which predicate below did you write". `select.test.ts`
 * sweeps `FilterDimension.options` for a value that arrives untyped.
 *
 * It is read, not just declared: `contentNarrowed` is derived from it.
 */
const NARROWS: Record<FilterDimension, "days" | "contents" | "days and contents" | "refused"> = {
  day: "days",
  dates: "days",
  city: "days and contents",
  tag: "contents",
  kind: "contents",
  person: "refused",
};

/** A page scoped to today, read on a date that is no trip day (`resolveDateScope`). */
export function isNoDay(item: WidgetScope | undefined): boolean {
  return item?.kind === "no-day" || (item?.kind === "city-in-scope" && item.page.kind === "no-day");
}

/**
 * Narrow the trip to what a widget's filters select, or refuse.
 *
 * Two refusals, and they are the only two:
 *
 * - **`unbound("person")`** whenever a person is bound. ADR-039 decision 7: the
 *   dimension is vocabulary, not a capability — `TripMember` carries no display
 *   name and no stop carries a person at all — so a widget asked to narrow by
 *   one answers ADR-037 decision 7's "needs a field" state rather than
 *   filtering against data that does not exist. It is deliberately NOT "ignore
 *   the filter and show everything": a filter that quietly stops filtering is
 *   the worst of the three answers.
 * - **`unbound("day")`** when a day IS bound and resolves to no day. Absent is
 *   every day (decision 2 retires `unbound` for a filter left alone); a ref
 *   aimed at a deleted day is a binding aimed at nothing, and the chrome row is
 *   where it gets fixed.
 *
 * `globals` is optional for the reason every other resolver takes it that way:
 * it is a separate request, and a widget saying it has nothing to show beats a
 * notebook that will not open. Without it there are no cities, so a bound city
 * matches nothing and an unbound one narrows nothing.
 */
export function narrow(
  trip: TripDetail,
  globals: TripGlobals | null,
  bound: WidgetFilterValues,
  item?: WidgetScope,
): MacroResult<Narrowed> {
  if (bound.person !== undefined) return unbound("person");
  const filters = scoped(bound, item);

  const boundDay = filters.day === undefined ? null : dayIndexOf(trip, filters.day);
  if (filters.day !== undefined && boundDay === null) return unbound("day");
  // A page scoped to today on a date that is no trip day: nothing, so the
  // widget renders its own empty state. Only a day the widget left open, as
  // every scope here: a bound one is read as bound.
  if (isNoDay(item) && filters.day === undefined) {
    return ok({ filters, days: [], stops: [], cities: [], narrowed: true, contentNarrowed: false });
  }

  const citiesOfDay = (index: number): readonly string[] => globals?.days[index]?.cities ?? [];

  // Which days survive. `day`, `dates` and `city` all select days; `tag` and
  // `kind` are about a day's contents and are applied to stops below.
  const days: number[] = [];
  for (let index = 0; index < trip.days.length; index++) {
    if (boundDay !== null && index !== boundDay) continue;
    if (filters.dates && !datesInclude(filters.dates, trip.days[index]!.date)) continue;
    if (filters.city && !citiesOfDay(index).includes(filters.city)) continue;
    days.push(index);
  }
  const daySet = new Set(days);

  // A stop's city is **its own, falling back to its day's**.
  //
  // Neither half alone is right. By the stop's own `location.city` only, an
  // unlocated stop matches no city — so `cost{city: "Tokyo"}` would silently
  // drop the untagged dinner on a Tokyo day and UNDER-REPORT money, which is
  // the one direction a cost widget must not be wrong in. By its day's cities
  // only, the Kyoto hotel booked on the Tokyo→Kyoto travel day counts as Tokyo,
  // because a travel day touches two cities.
  //
  // So: a located stop is where it says it is, and an unlocated one is where its
  // day is. That is also how a person reads the board.
  const stopInCity = (activity: ActivityView, dayIndex: number | null, city: CityRef): boolean => {
    const own = activity.location?.city;
    if (own) return own === city;
    return dayIndex !== null && citiesOfDay(dayIndex).includes(city);
  };

  const stopSelected = (activity: ActivityView, dayIndex: number | null): boolean => {
    if (filters.tag && !activity.tags.includes(filters.tag)) return false;
    if (filters.kind && activity.kind !== filters.kind) return false;
    if (filters.city && !stopInCity(activity, dayIndex, filters.city)) return false;
    return true;
  };

  const stops: SelectedStop[] = [];
  for (const dayIndex of days) {
    for (const activityId of trip.days[dayIndex]!.activityIds) {
      const activity = trip.activities[activityId];
      if (!activity || !stopSelected(activity, dayIndex)) continue;
      stops.push({ activityId, activity, dayIndex });
    }
  }
  // The backlog, and the reason it is conditional is arithmetic rather than
  // taste: ADR-039's table says **`cost` wide equals `cost.trip` exactly**,
  // and `tripCostTotal` is every day plus the unscheduled subtotal. Walking
  // `trip.days` and `trip.backlog` is what `rollupCosts` walks, so a wide
  // selection sums to the board's own number — not a second implementation of
  // it, the same one narrowed. A day or a date range excludes the backlog
  // because an unscheduled stop is on no day and has no date.
  //
  // **A bound city with no projection excludes the backlog too**, and that is
  // the rule above kept rather than an extra one. Without `globals` no day
  // reports a city, so every SCHEDULED stop drops out — and a backlog stop,
  // which needs no day, was still matching on its own `location.city`. The
  // selection then held the one unscheduled Kyoto stop and none of the
  // scheduled ones, which is not a smaller answer, it is a different and wrong
  // one (Copilot and CodeRabbit, PR 141).
  //
  // The alternative was to make a city filter work without the projection by
  // matching stops on their own location only and deriving the days from them.
  // Not taken: it inverts the day → stop dependency for a degraded path that
  // production does not have (the globals request rides with the page), and it
  // would quietly answer a DIFFERENT question — "stops that say Kyoto" rather
  // than "stops in Kyoto" — from the one the same filter answers everywhere
  // else.
  const cityIsUnanswerable = filters.city !== undefined && globals === null;
  if (filters.day === undefined && filters.dates === undefined && !cityIsUnanswerable) {
    for (const activityId of trip.backlog) {
      const activity = trip.activities[activityId];
      if (!activity || !stopSelected(activity, null)) continue;
      stops.push({ activityId, activity, dayIndex: null });
    }
  }

  // Cities. `globals.cities` is already in arrival order — it is accumulated in
  // day order by `buildTripGlobals` — so this filters rather than re-sorts.
  // A city with no days behind it is a backlog-only city, and a day or date
  // filter therefore excludes it.
  const cities = (globals?.cities ?? []).filter((city) => {
    if (filters.city && city.name !== filters.city) return false;
    if (filters.day !== undefined || filters.dates !== undefined) {
      return city.dayIndexes.some((index) => daySet.has(index));
    }
    return true;
  });

  // A stop item is ONE stop. Its day, when it has one, already narrowed `days`
  // through `scoped`; what is left is to keep the stop and, when it says where
  // it is, its own city rather than both of a travel day's. An unscheduled
  // stop is on no day, so it selects none: its date is empty, never the trip's
  // whole range.
  if (item?.kind === "stop") {
    const stop = stops.find((candidate) => candidate.activityId === item.activityId);
    const own = stop?.activity.location?.city;
    return ok({
      filters,
      days: item.dayIndex === null ? [] : days,
      stops: stop ? [stop] : [],
      cities: own ? cities.filter((city) => city.name === own) : item.dayIndex === null ? [] : cities,
      narrowed: true,
      contentNarrowed: true,
    });
  }

  return ok({
    filters,
    days,
    stops,
    cities,
    narrowed: Object.values(filters).some((v) => v !== undefined),
    contentNarrowed: FilterDimension.options.some(
      (dimension) => filters[dimension] !== undefined && NARROWS[dimension].endsWith("contents"),
    ),
  });
}

/**
 * The one city a selection reads a day AT, or `undefined` for all of the day's.
 *
 * A travel day touches two cities, so "the day" and "the city" are different
 * answers there, and a widget that reads a day's place must take the city from
 * the SELECTION — `params.city` is only what the author bound, and misses the
 * city a repeat item filled in (M14 PART 3 review, finding 1). A stop item
 * pins the stop's own city when it has one, which is how `narrow` already
 * narrowed `cities` for it.
 */
export function pinnedCity(selection: Narrowed, item?: WidgetScope): CityRef | undefined {
  if (selection.filters.city !== undefined) return selection.filters.city;
  if (item?.kind === "stop" && selection.cities.length === 1) return selection.cities[0]!.name;
  return undefined;
}

/**
 * A widget's bindings with its repeat item applied (ADR-035 decision 4).
 *
 * The item fills the dimension it names **only when the widget left it
 * unbound**: a template widget the author pointed at Day 1 reads Day 1 on
 * every line, which is what pointing it meant. A stop item fills `day` with
 * the stop's own day, and `narrow` then keeps the one stop.
 */
function scoped(filters: WidgetFilterValues, item: WidgetScope | undefined): WidgetFilterValues {
  if (item === undefined) return filters;
  switch (item.kind) {
    case "no-day":
      return filters;
    case "day":
      return filters.day === undefined ? { ...filters, day: { kind: "index", index: item.index } } : filters;
    case "city":
      return filters.city === undefined ? { ...filters, city: item.name } : filters;
    case "city-in-scope":
      return scoped(scoped(filters, { kind: "city", name: item.name }), item.page);
    case "stop":
      return filters.day === undefined && item.dayIndex !== null
        ? { ...filters, day: { kind: "index", index: item.dayIndex } }
        : filters;
  }
}

/**
 * What a selection of stops costs, in the trip's minor units.
 *
 * The same sum `rollupCosts` performs in `@tc/domain` — `stopTotal` over the
 * stops of the days plus the backlog — which is what makes ADR-039's
 * *"one number, one implementation, no second answer that can drift from the
 * board's"* true rather than aspirational: wide, this equals `tripCostTotal`;
 * narrowed to one day, it equals that day's `costSubtotal`. Both are asserted in
 * `select.test.ts` against a trip whose totals the domain computed.
 *
 * **The trip's currency only**, exactly as the domain's totals are; `costText` says the rest beside it
 * (ADR-008: no rate, so no one number for two currencies).
 *
 * A price is per person (ADR-060), so each stop counts `stopTotal`: its price
 * times who is in it, or times every traveller when nobody is picked
 * (travellers spec D1). Callers pass the trip and the context's guests —
 * the same people the server's overlay was recosted for (guests spec P2) — so
 * the widget and the board multiply by the same people. The lists rather than
 * a count, so the traveller rule is read here once and no widget can hand over
 * the member count instead.
 */
export const costOfStops = (stops: readonly SelectedStop[], trip: CostedTrip, guests: readonly Guest[] = []): number =>
  totalsOf(stops, trip, guests).own;

type CostedTrip = Pick<TripDetail, "members" | "currency">;

const totalsOf = (stops: readonly SelectedStop[], trip: CostedTrip, guests: readonly Guest[]) =>
  stopTotals(stops.map((stop) => stop.activity), travellerIds(trip.members, guests).length, trip.currency);

/** What a selection costs as a reader sees it, a sum per currency: "$20.00 + €50.00". Null when it costs nothing. */
export const costText = (stops: readonly SelectedStop[], trip: CostedTrip, guests: readonly Guest[] = []): string | null => {
  const { own, others } = totalsOf(stops, trip, guests);
  return totalText(own, others, trip.currency);
};

/** Only what a selection costs in currencies other than the trip's, for a widget that counts one currency. */
export const otherCostText = (stops: readonly SelectedStop[], trip: CostedTrip, guests: readonly Guest[] = []): string | null =>
  totalText(0, totalsOf(stops, trip, guests).others, trip.currency);

/** A stored total and what it leaves out, as `costText` prints them. */
export const totalText = (own: number, others: readonly Money[] | undefined, currency: string): string | null =>
  [...(own === 0 ? [] : [{ amountMinor: own, currency }]), ...(others ?? [])]
    .map((money) => formatMoney(money.amountMinor, money.currency))
    .join(" + ") || null;

/**
 * The selected stops attributed to one city — **by the stop's OWN location,
 * never by its day's city list.**
 *
 * That is deliberately a different rule from the one `narrow` filters by, and
 * `buildTripGlobals` already draws the same distinction in the same words:
 * *"stop counts are attributed by the stop's OWN city, not by its day's city
 * list: a travel day touches two cities and its stops are not evenly split
 * between them. Counting per day would double-count every stop on such a day."*
 *
 * So the two questions get two answers, on purpose. **"Is this stop in Rome?"**
 * falls back to the day, because dropping an unlocated stop from a city-filtered
 * cost under-reports money. **"How many stops are in Rome?"** does not, because
 * counting an unlocated travel-day stop under both its cities reports more
 * stops than the trip has. Sharing one rule would have to be wrong at one of
 * them.
 *
 * Because it matches the projection's own attribution, an unfiltered count here
 * equals `TripGlobalsCity.activityCount` — which is what makes it safe to use
 * this in place of that field once a filter narrows the selection.
 */
export const stopsInCity = (stops: readonly SelectedStop[], city: string): SelectedStop[] =>
  stops.filter((stop) => stop.activity.location?.city === city);

/**
 * A city's selected days, as ordinals a person counts from 1.
 *
 * `TripGlobalsCity.dayIndexes` is the whole trip's answer and counts from 0. A
 * date-filtered widget must not print days its own filter excluded, so this
 * intersects the two — and converts, because "Day 0" is the projection's private
 * convention leaking onto the page.
 */
export const cityDayOrdinals = (
  entry: { dayIndexes: readonly number[] },
  selectedDays: readonly number[],
): number[] => {
  const selected = new Set(selectedDays);
  return entry.dayIndexes.filter((index) => selected.has(index)).map((index) => index + 1);
};
