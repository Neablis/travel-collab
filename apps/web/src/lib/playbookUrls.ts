// The public library's URLs, built and read in one place (SEO pass, D7). Pure,
// so the server pages, the client link builders and the sitemap share it.
//
// A day's URL is `/playbooks/day/<slug>-<uuid>`. The slug is DERIVED from the
// day's name on every build and stored nowhere; the uuid alone resolves the
// day. A link whose slug is missing or stale still opens: the page redirects
// it to the current URL.

import type { ActivityTag, ActivityTagDescribed } from "@tc/contracts";
// The country table directly, not the `@tc/pages` barrel: the barrel also
// re-exports the macro registry, and the registry pulls zod and every macro
// definition into any bundle that imports this module — including the
// homepage's first load, where only this table lookup is used. The table
// itself is dependency-free data (`data/countries.ts`), so the subpath import
// keeps the lookup without the registry.
import { countryFacts } from "@tc/pages/data/countries";
import { countryName } from "./place";
import type { NamedLengthBand } from "./playbooks";

const MAX_SLUG_LENGTH = 60;
const UUID_AT_END = /(?:^|-)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

// Latin letters NFKD does not decompose, spelled the way the place spells
// them in ASCII. Without this "Wrocław" slugged to "wroc-aw", and a city's
// URL has no redirect behind it to survive a later fix (review of #299).
const LATIN_LETTERS: Record<string, string> = {
  ł: "l", ø: "o", đ: "d", ð: "d", ß: "ss", þ: "th", æ: "ae", œ: "oe", ı: "i", ħ: "h", ŧ: "t", ŋ: "ng",
};
const LATIN_LETTER = new RegExp(`[${Object.keys(LATIN_LETTERS).join("")}]`, "g");

/**
 * `slugify` without the length cut. For matching free text (the public API's
 * `q`), where cutting a long name at 60 would hide a word past it.
 */
export function foldToSlug(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(LATIN_LETTER, (letter) => LATIN_LETTERS[letter]!)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Lowercase ASCII words joined by hyphens, at most 60 characters; empty when the text has none. */
export function slugify(text: string): string {
  return foldToSlug(text).slice(0, MAX_SLUG_LENGTH).replace(/-+$/, "");
}

/**
 * The key Discover matches a city by (KI-2026-10-05-d): its slug, so "Kyoto"
 * and "kyoto", "São Paulo" and "Sao Paulo" are one city, as the city pages
 * already merge them; or the city itself when it has no slug ("東京"), which
 * keeps it findable by its exact spelling rather than by nothing. A slug never
 * equals such a fallback: it always holds an ASCII letter or digit, and the
 * fallback holds none once folded.
 *
 * `saved_days.cities_folded` is this rule in SQL (`tc_city_key`, migration
 * 0077); `cityKey.int.test.ts` holds the two equal.
 */
export function cityKey(city: string): string {
  const slug = slugify(city);
  return slug === "" ? city : slug;
}

/** A day's route segment: `<slug>-<uuid>`, or the bare uuid when its name has no slug. */
export function daySegment(day: { savedDayId: string; name: string }): string {
  const slug = slugify(day.name);
  return slug === "" ? day.savedDayId : `${slug}-${day.savedDayId}`;
}

/** A day's canonical path, `/playbooks/day/<slug>-<uuid>`. */
export function dayPath(day: { savedDayId: string; name: string }): string {
  return `/playbooks/day/${daySegment(day)}`;
}

/** The uuid at the end of a day segment (lowercased), or null; and whatever slug came before it. */
export function parseDaySegment(segment: string): { id: string | null; slug: string } {
  const match = UUID_AT_END.exec(segment);
  if (match === null) return { id: null, slug: "" };
  const id = match[1]!.toLowerCase();
  return { id, slug: segment.slice(0, segment.length - id.length).replace(/-$/, "") };
}

/**
 * How many published days a city or country page needs before it is indexed
 * and listed in the sitemap. Below it the page still opens and is
 * `noindex, follow`. Production on 2026-10-02: 318 cities over 155 days, 293 of
 * them with one day — a one-day list is a thin page that duplicates its day.
 */
export const MIN_INDEXED_PLACE_DAYS = 3;

// The sitemap and the page's robots tag both ask this, about the same
// `PlacePage.days`: two thresholds, or one threshold over two counts, would let
// a place be listed in the sitemap and `noindex` on arrival.
/** Whether a city, country or tag page is indexed and listed in the sitemap (M42 D10 holds tags to it too). */
export function placeIndexable(place: { days: number }): boolean {
  return place.days >= MIN_INDEXED_PLACE_DAYS;
}

/** How many cards one Discover page shows — and a city or country page, which is `PLACE_PAGE_SIZE`. */
export const DISCOVER_PAGE_SIZE = 24;

/** Days per city or country page — Discover's own page size, not a second 24. */
export const PLACE_PAGE_SIZE = DISCOVER_PAGE_SIZE;

/** A city or country page's path, page one: `/playbooks/<kind>/<slug>`. */
export function placePath(place: { kind: "city" | "country"; slug: string }): string {
  return `/playbooks/${place.kind}/${place.slug}`;
}

/** `/playbooks/city/<slug>`, or null for a city whose name has no slug (link to Discover's `?city=` instead). */
export function cityPath(city: string): string | null {
  const slug = slugify(city);
  return slug === "" ? null : `/playbooks/city/${slug}`;
}

// The assigned ISO codes `@tc/pages`' country table leaves out on purpose: it
// holds travel facts, and these have no one to state them for. They are still
// countries a day can stop in, so they still get a page.
const UNINHABITED_ISO_CODES: ReadonlySet<string> = new Set(["AQ", "BV", "GS", "HM", "IO", "TF"]);

/**
 * A country's slug, from the English name of its ISO alpha-2 code; null when
 * the code is not a country. `countryName` hands an unmappable code back
 * unchanged ("??", "XX"), and `Intl` also names regions that are not countries
 * ("ZZ" is "Unknown Region", "EU", "UN") and retired codes ("UK", "SU"), so a
 * code must be an assigned one: the country table, which keeps "XK" (Kosovo),
 * or one of the uninhabited codes it omits.
 */
export function countrySlug(code: string): string | null {
  if (countryFacts(code) === undefined && !UNINHABITED_ISO_CODES.has(code.toUpperCase())) return null;
  const name = countryName(code);
  if (name === null || name === code) return null;
  const slug = slugify(name);
  return slug === "" ? null : slug;
}

// The tag's key, never its label: ADR-070 never renames a key and may relabel
// one (`meal` reads Food), and a URL has no redirect behind it to survive that.
/**
 * A tag page's path, page one: `/playbooks/tag/<tag>` for the whole library,
 * `/playbooks/city/<slug>/<tag>` for that tag in one city's page, and the
 * country forms — `/playbooks/country/<slug>/tag/<tag>`, and
 * `/playbooks/country/<country>/city/<city>/tag/<tag>` for a city inside its
 * country. One convention throughout: singular `tag`, with a `/tag/` segment
 * wherever the tag follows a place — except the legacy city form, whose bare
 * tag (`/playbooks/city/<slug>/<tag>`) predates this rule and stays exactly
 * as is, since it is already indexed. A `/city/` segment only where the
 * country scope needs it to tell a city slug from a tag. A new dimension
 * after this one takes its own literal segment the same way (`/cost/`, ...),
 * never a bare position: tag is the last bare dimension.
 */
export function tagPath(
  tag: ActivityTagDescribed,
  citySlug: string | null = null,
  countryPageSlug: string | null = null,
): string {
  if (countryPageSlug !== null && citySlug !== null)
    return `/playbooks/country/${countryPageSlug}/city/${citySlug}/tag/${tag}`;
  if (countryPageSlug !== null) return `/playbooks/country/${countryPageSlug}/tag/${tag}`;
  return citySlug === null ? `/playbooks/tag/${tag}` : `/playbooks/city/${citySlug}/${tag}`;
}

// Named for the range each covers, like the band keys, but spelled as the
// filter reads them ("4-6 days"), since a URL's words are what a searcher sees
// in a result. A URL has no redirect behind it, so a band that gains a
// neighbour keeps its slug; a new band takes a new one.
/** Each length band's URL segment. */
export const LENGTH_PAGE_SLUG: Record<NamedLengthBand, string> = {
  one: "1-day",
  "two-three": "2-3-days",
  "four-six": "4-6-days",
  "seven-plus": "7-plus-days",
};

/** The band a length segment names, or null for any other segment (a 404). */
export function lengthBandOfSlug(slug: string): NamedLengthBand | null {
  return (Object.keys(LENGTH_PAGE_SLUG) as NamedLengthBand[]).find((band) => LENGTH_PAGE_SLUG[band] === slug) ?? null;
}

/**
 * A length page's path, page one, with its own literal `/length/` segment as
 * `tagPath` asks of every dimension after tag: `/playbooks/length/<band>`,
 * `/playbooks/city/<slug>/length/<band>`, `/playbooks/country/<slug>/length/<band>`
 * and `/playbooks/country/<country>/city/<city>/length/<band>`.
 */
export function lengthPath(
  band: NamedLengthBand,
  citySlug: string | null = null,
  countryPageSlug: string | null = null,
): string {
  const segment = `length/${LENGTH_PAGE_SLUG[band]}`;
  if (countryPageSlug !== null && citySlug !== null) return `/playbooks/country/${countryPageSlug}/city/${citySlug}/${segment}`;
  if (countryPageSlug !== null) return `/playbooks/country/${countryPageSlug}/${segment}`;
  return citySlug === null ? `/playbooks/${segment}` : `/playbooks/city/${citySlug}/${segment}`;
}

/** A country×city page's path, page one: `/playbooks/country/<country>/city/<city>`. */
export function countryCityPath(countryPageSlug: string, citySlug: string): string {
  return `/playbooks/country/${countryPageSlug}/city/${citySlug}`;
}

/**
 * Where a day's tag chip leads: its tag's global page when the tag has one
 * (the day's `linkedTags`, from the published lattice), so a chip is never
 * text for a page that exists nor a link to one that does not. A day of
 * meals with one bar links its Drinks chip when Drinks has a page, even
 * though the day is on no Drinks page — the chip names the page, not the
 * day's membership of it.
 */
export function linkedTagPath(linked: readonly ActivityTagDescribed[]): (tag: ActivityTag) => string | null {
  return (tag) => {
    const page = linked.find((name) => name === tag);
    return page === undefined ? null : tagPath(page);
  };
}

/** A place page's URL for page `page`; page one is the bare path, so it is self-canonical. */
export function placePagePath(path: string, page: number): string {
  return page <= 1 ? path : `${path}?page=${page}`;
}
