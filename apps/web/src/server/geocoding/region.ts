// Pure geometry for deciding whether a geocode result is believable (KI-15).
// No I/O and no vendor knowledge — `geocoding/` stays the vendor seam, this is
// AI-pipeline policy. Everything here is plain arithmetic so it can be tested
// exhaustively without mocks.

// The geo vocabulary lives on the geocoder seam (it appears in
// `Geocoder.forward`'s options), and is re-exported here so callers of these
// predicates need only one import.
//
// **From `geocoding/geocoder` rather than the `geocoding` barrel, and that is
// not tidiness.** The barrel's `index.ts` constructs the vendor adapter and
// reads `serverConfig`, so importing it — even `import type` — puts the whole
// vendor edge in this module's import graph. `geocoder.ts` imports NOTHING: it
// is the interface file, and the ADR-007 seam itself. The distinction became
// load-bearing when M9's grounding put this module on the assistant kernel's
// import allowlist (eslint.config.mjs), whose stated criterion is the whole
// closure and not the direct imports.
import type { Location, TripDetail } from "@tc/contracts";
import type { BoundingBox, GeocodeOptions, LatLng } from "@/server/geocoding/geocoder";
export type { BoundingBox, LatLng };

// Half a degree around 0,0 — roughly 55 km of open water in the Gulf of Guinea.
// Nothing we plan a trip to is in there, and "lat 0, lng 0" is precisely what
// the model emits when it does not know a coordinate. Treating that band as
// "no answer" is what lets a real model-supplied coordinate be trusted as a
// hint further down.
const NULL_ISLAND_DEGREES = 0.5;

// Returns the pair only if BOTH halves are present, finite, and not the
// model's "I don't know" sentinel. Narrowing to `LatLng | null` (rather than a
// boolean predicate) means callers cannot forget to check.
/**
 * Padding on the box drawn around a trip's existing activities, in km.
 *
 * Lives here because more than one caller needs the same number:
 * `writeTools.commitProposal` (the approval path) and `geocodeEnrichment`'s own
 * fallback today, and the command endpoint before ADR-033 Decision 4 deleted
 * it. KI-15 parity — "an approved batch is enriched on exactly the command
 * path's terms" — was a claim about this value being identical in all of them,
 * so all of them import it.
 *
 * They used to declare their own `= 150` and the agreement was checked by a
 * regex over their source text, on the reading that ADR-022 §4 ("the command
 * path is not modified") forbade the import. It does not: adding an import for
 * a number that is already the same number changes no behaviour. Mitchell
 * authorised it explicitly on 2026-08-29, and the regex test went with the
 * duplication it was covering for.
 *
 * Loose on purpose: a trip legibly spans a region. The per-place hint margin is
 * much tighter, because it describes one place.
 */
export const TRIP_REGION_MARGIN_KM = 150;

/** The value's coordinates when they are finite numbers away from Null Island (0, 0), else `null`. */
export function plausibleCoords(value: { lat?: number | null; lng?: number | null }): LatLng | null {
  const { lat, lng } = value;
  if (typeof lat !== "number" || typeof lng !== "number") return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) < NULL_ISLAND_DEGREES && Math.abs(lng) < NULL_ISLAND_DEGREES) return null;
  return { lat, lng };
}

const EARTH_RADIUS_KM = 6371;
const KM_PER_DEGREE_LAT = 111;

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

// Great-circle distance. Precision well beyond what an acceptance threshold
// measured in tens of km needs — the point is only ever "same place or not".
/** Great-circle distance between two points, in kilometres. */
export function distanceKm(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Smallest lat/lng box containing every point, padded by `marginKm`.
//
// KNOWN LIMITATION: this does not handle the antimeridian — a trip spanning
// ±180° longitude (Fiji, NZ-to-Hawaii) produces a box covering the whole globe
// the long way round. That degrades to "no useful bias", which is the current
// behavior for every trip anyway, so it fails safe rather than wrong. Left
// unfixed deliberately; revisit with M9's grounding work.
/** The box around `points` widened by `marginKm` on every side, or `null` for no points. */
export function boundingBoxAround(points: readonly LatLng[], marginKm: number): BoundingBox | null {
  if (points.length === 0) return null;

  let minLat = 90;
  let maxLat = -90;
  let minLng = 180;
  let maxLng = -180;
  for (const p of points) {
    minLat = Math.min(minLat, p.lat);
    maxLat = Math.max(maxLat, p.lat);
    minLng = Math.min(minLng, p.lng);
    maxLng = Math.max(maxLng, p.lng);
  }

  const latMargin = marginKm / KM_PER_DEGREE_LAT;
  // A degree of longitude shrinks toward the poles; the floor keeps the
  // division from exploding at very high latitudes.
  const midLat = (minLat + maxLat) / 2;
  const kmPerDegreeLng = Math.max(1, KM_PER_DEGREE_LAT * Math.cos(toRadians(midLat)));
  const lngMargin = marginKm / kmPerDegreeLng;

  return {
    minLat: clamp(minLat - latMargin, -90, 90),
    maxLat: clamp(maxLat + latMargin, -90, 90),
    minLng: clamp(minLng - lngMargin, -180, 180),
    maxLng: clamp(maxLng + lngMargin, -180, 180),
  };
}

/** Whether `point` lies inside `box`, edges included. */
export function withinBox(box: BoundingBox, point: LatLng): boolean {
  return (
    point.lat >= box.minLat &&
    point.lat <= box.maxLat &&
    point.lng >= box.minLng &&
    point.lng <= box.maxLng
  );
}

/**
 * The places among `places` that say where a trip is: those with believable
 * coordinates, less an assistant's guess no geocoder confirmed (`verified:
 * false`), which if wrong would admit wrong answers near it (KI-2026-11-04).
 *
 * When every one is such a guess they all count: a trip planned while the
 * vendor was down has no other evidence of where it is, and with none a lookup
 * takes the same name on another continent (KI-2026-11-03).
 */
function evidence(places: readonly (Location | null | undefined)[]): Location[] {
  const located = places.filter((place): place is Location => place != null && plausibleCoords(place) !== null);
  const confirmed = located.filter((place) => place.verified !== false);
  return confirmed.length > 0 ? confirmed : located;
}

/** The places `tripRegionOf` draws its box around: each activity's `location`, not a leg's far end. */
export function regionPlacesOf(detail: TripDetail): Location[] {
  return evidence(Object.values(detail.activities).map((activity) => activity.location));
}

/**
 * The region a trip already occupies: the padded box around the places
 * `regionPlacesOf` finds, or `null` when there are none.
 *
 * The trip's own already-geocoded activities are the only region signal that
 * does not come from the model. A brand-new trip planned in one prompt has
 * none — that is expected, and enrichment falls back to per-place hints and its
 * own within-batch bootstrapping.
 *
 * Here rather than at a call site because the command path and
 * `writeTools.commitProposal` (the approval path) had a verbatim copy each,
 * which is the same KI-15 parity claim as the margin above and drifts the same
 * way. One of those two callers is gone (ADR-033 Decision 4); this stays shared,
 * because `geocodeEnrichment`'s fallback still reads it.
 */
export function tripRegionOf(detail: TripDetail): BoundingBox | null {
  const points = regionPlacesOf(detail)
    .map(plausibleCoords)
    .filter((p): p is LatLng => p !== null);
  return boundingBoxAround(points, TRIP_REGION_MARGIN_KM);
}

const COUNTRY_CODE = /^[A-Z]{2}$/;

/**
 * The countries a trip already occupies: the distinct ISO alpha-2 codes on its
 * located places, sorted, or `[]` when none carries one. Mitchell, 2026-09-30
 * (option A): a trip-scoped lookup the caller gave no country is hinted with
 * these — LocationIQ's `countrycodes` first, unrestricted on a miss
 * (`locationiq.ts`, `forward`).
 *
 * "Located" means what it means to `tripRegionOf` (`evidence`), so a stop the
 * caller only named hints nothing. A transit leg's `endLocation` counts as well as its `location`: a flight's far end is a country the trip
 * goes to, and the next stop there is exactly the one a hint must not filter
 * out.
 *
 * **A brand-new trip has none, and so gets no hint** — the same gap as the
 * region. `TripDetail` has no destination field that could seed it.
 */
export function tripCountriesOf(detail: TripDetail): string[] {
  const codes = new Set<string>();
  const places = evidence(Object.values(detail.activities).flatMap((a) => [a.location, a.endLocation]));
  // The region's own places too: a confirmed far end must not leave the hint
  // naming only a country the region would refuse.
  for (const place of [...regionPlacesOf(detail), ...places]) {
    const code = place.countryCode?.toUpperCase();
    if (code && COUNTRY_CODE.test(code)) codes.add(code);
  }
  return [...codes].sort();
}

/**
 * The country filter one lookup sends: the caller's own `countryCode` when it
 * gave one — never overridden — else the trip's countries, else nothing.
 * Options to spread, so "no filter" is an absent key rather than an empty one.
 */
export function countryFilterFor(
  explicit: string | undefined,
  tripCountries: readonly string[],
): Pick<GeocodeOptions, "countryCode" | "countryCodes"> {
  if (explicit) return { countryCode: explicit };
  return tripCountries.length > 0 ? { countryCodes: tripCountries } : {};
}
