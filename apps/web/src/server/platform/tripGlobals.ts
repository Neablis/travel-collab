import { citiesOfDay, describeByTags, describedTagCounts, stopsInTimeOrder } from "@tc/domain";
import type {
  TripDetail, TripGlobals, TripGlobalsCity, TripGlobalsDay, TripGlobalsDescription, TripGlobalsTag, UserPreferences,
} from "@tc/contracts";
import { timeZoneAt, timeZoneOfAirport } from "./timeZones";

// Builds the trip's addressable collections (ADR-037 open question 4).
//
// **This lives under `src/server/**` because that is the only place allowed to
// import `@tc/domain`** (AGENTS.md's module map), and the city rule it needs —
// `citiesOfDay` — lives there. Computing it here rather than in the browser is
// the whole reason `TripGlobals` is a contract type: see that file's header.
//
// Pure, and deliberately so: it reads a `TripDetail` it is handed and performs
// no I/O, which keeps it testable without a database and rebuildable from
// nothing but a projection that already exists. The reader's home airport is
// handed in for the same reason: reading it is the route's I/O, not this.
export function buildTripGlobals(
  detail: TripDetail,
  reader: Pick<UserPreferences, "homeAirport"> = { homeAirport: null },
): TripGlobals {
  const days = detail.days.map((day, index) => ({
    index,
    date: day.date,
    // Not reimplemented here. `citiesOfDay` is the ONE implementation of this
    // rule (time order, `location.city` only, duplicates collapsed) and its own
    // header explains why a second one is how a profile's numbers come to
    // contradict Discover's.
    cities: citiesOfDay(detail, index),
    activityCount: day.activityIds.length,
    costSubtotal: day.costSubtotal,
    ...(day.otherCosts ? { otherCosts: day.otherCosts } : {}),
    ...placeOfDay(detail, day.activityIds),
    weatherPlace: weatherPlaceOf(detail, index),
  }));

  // A city's days and its stop count, accumulated in one pass over the days
  // above so the two can never disagree about which days a city is on.
  const cityIndex = new Map<string, { dayIndexes: number[]; activityCount: number }>();
  for (const day of days) {
    for (const name of day.cities) {
      const entry = cityIndex.get(name) ?? { dayIndexes: [], activityCount: 0 };
      entry.dayIndexes.push(day.index);
      cityIndex.set(name, entry);
    }
  }
  // Stop counts are attributed by the stop's OWN city, not by its day's city
  // list: a travel day touches two cities and its stops are not evenly split
  // between them. Counting per day would double-count every stop on such a day.
  //
  // A city met here for the first time is CREATED rather than skipped, with no
  // days behind it. That is the backlog: an unscheduled stop is in a city the
  // trip plans to visit, and it belongs in a collection whose field says "how
  // many stops are in this city".
  //
  // Skipping it was not merely an omission, it was inconsistent — the earlier
  // version incremented an existing entry for any activity, so a backlog stop
  // COUNTED when some unrelated day happened to visit its city and vanished
  // when none did. Found by CodeRabbit on #134.
  for (const activity of Object.values(detail.activities)) {
    const name = activity.location?.city;
    if (!name) continue;
    const entry = cityIndex.get(name) ?? { dayIndexes: [], activityCount: 0 };
    entry.activityCount += 1;
    cityIndex.set(name, entry);
  }
  const cities: TripGlobalsCity[] = [...cityIndex.entries()]
    .map(([name, entry]) => ({ name, dayIndexes: entry.dayIndexes, activityCount: entry.activityCount }));

  const tagCounts = new Map<TripGlobalsTag["tag"], number>();
  for (const activity of Object.values(detail.activities)) {
    // DEDUPED per activity. `tags` is `z.array(ActivityTag)` with no uniqueness
    // refinement, so `["meal", "meal"]` is valid stored data — and the field
    // this feeds says "how many STOPS carry this tag", not how many tag entries
    // exist. Counting the raw array reported one stop twice. Found by Copilot
    // on PR 134.
    for (const tag of new Set(activity.tags)) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  }
  const tags: TripGlobalsTag[] = [...tagCounts.entries()].map(([tag, activityCount]) => ({ tag, activityCount }));

  return { days, cities, tags, description: descriptionOf(detail), homeTimeZone: timeZoneOfAirport(reader.homeAirport) };
}

/**
 * What kind of trip this is, for the *Trip description* widget: the home
 * card's words, from the same rule over the same stops — **every activity,
 * the backlog's too** (ADR-070 §3, as amended). From the days alone the Iceland
 * bundle reads "Outdoors & food" where its card says "Outdoorsy".
 *
 * The counts behind the shares are the domain's own tally
 * (`describedTagCounts`), so the widget's shares are of exactly the stops the
 * words were worked out from. This only maps them onto the contract.
 */
function descriptionOf(detail: TripDetail): TripGlobalsDescription | null {
  const stops = Object.values(detail.activities);
  const described = describeByTags(stops);
  if (described === null) return null;
  const { counted, tags } = describedTagCounts(stops);
  return { text: described.text, counted, tags: tags.map(({ tag, count }) => ({ tag, activityCount: count })) };
}

/**
 * Where a day is: its first located stop in TIME order, untimed stops after
 * timed ones in stored order — the walk `citiesOfDay` makes, so a day's place
 * and its first city come from the same ordering rather than two that agree
 * by luck. The first stop because the morning is where a sunrise is asked
 * about, and a travel day's evening is somewhere else.
 *
 * Stored order would be simpler and wrong the same way `citiesOfDay`'s header
 * says it is: `activityIds` is display order, which a person can shuffle
 * without anything happening at a different time.
 */
function placeOfDay(detail: TripDetail, activityIds: readonly string[]): Pick<TripGlobalsDay, "place" | "timeZone"> {
  let best: { lat: number; lng: number; city: string | null; start: string | null } | null = null;
  for (const id of activityIds) {
    const activity = detail.activities[id];
    const lat = activity?.location?.lat;
    const lng = activity?.location?.lng;
    if (lat === undefined || lng === undefined) continue;
    const start = activity!.timeWindow?.start ?? null;
    // An untimed stop never displaces a candidate; a timed one displaces an
    // untimed candidate or a later one. `HH:mm` compares as strings.
    if (best === null || (start !== null && (best.start === null || start < best.start))) {
      best = { lat, lng, city: activity!.location?.city ?? null, start };
    }
  }
  if (best === null) return { place: null, timeZone: null };
  // The city travels with the coordinates: `cities[0]` can be an earlier stop
  // that has a city and no coordinates (CodeRabbit on PR 223).
  return { place: { lat: best.lat, lng: best.lng, city: best.city }, timeZone: timeZoneAt(best.lat, best.lng) };
}

type Located = { lat: number; lng: number; city: string | null };

/**
 * Where a day's sky is read, for its weather and its sun: for each of its
 * cities in `citiesOfDay` order, that city's first located stop in time order
 * (`stopsInTimeOrder`, the walk `citiesOfDay` makes); a day whose located
 * stops name no city is at its first. The first is `weatherPlace`; the
 * weather has a point at each.
 *
 * By city, not `placeOfDay`'s first located stop: a stop naming no city (a
 * flight out of the home airport) put a Today page's sunrise at home while its
 * weather was at the day's first city (PR 542's preview). The clock stays on
 * `placeOfDay`, where the morning is, because it decides which day is today.
 */
export function placesOfDay(detail: TripDetail, dayIndex: number): Located[] {
  const day = detail.days[dayIndex];
  if (!day) return [];
  const stops = stopsInTimeOrder(day.activityIds.flatMap((id) => (detail.activities[id] ? [detail.activities[id]] : []))).flatMap(
    ({ location }) => (location?.lat === undefined || location.lng === undefined ? [] : [{ lat: location.lat, lng: location.lng, city: location.city ?? null }]),
  );
  const byCity = citiesOfDay(detail, dayIndex).flatMap((city) => stops.find((stop) => stop.city === city) ?? []);
  return byCity.length > 0 ? byCity : stops.slice(0, 1);
}

function weatherPlaceOf(detail: TripDetail, dayIndex: number): TripGlobalsDay["weatherPlace"] {
  const [place] = placesOfDay(detail, dayIndex);
  const timeZone = place === undefined ? null : timeZoneAt(place.lat, place.lng);
  // No zone, no sun to read on it: the same day `place` keeps with `timeZone: null`.
  return place === undefined || timeZone === null ? null : { ...place, timeZone };
}
