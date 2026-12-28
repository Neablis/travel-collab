import type { Metadata } from "next";
import { DiscoverScreen } from "@/components/playbooks/DiscoverScreen";
import { JsonLd } from "@/components/JsonLd";
import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { placeItemListJsonLd } from "@/lib/jsonLd";
import {
  DISCOVER_URL_DEFAULTS,
  discoverQueryString,
  parseDiscoverUrl,
  type DiscoverUrlState,
} from "@/components/playbooks/discoverUrl";
import { linkPreviewMetadata } from "@/lib/linkPreview";
import { countrySlug, placeIndexable, placePath, slugify, tagPath } from "@/lib/playbookUrls";
import { playbooksPageMetadata } from "@/lib/playbooksPreview";
import { NOINDEX_FOLLOW } from "@/lib/siteMetadata";
import { readerOf, queryFor } from "@/lib/playbooksPageReader";
import { auth } from "@/server/identity/auth";
import { discoverFor, placeFor, tagPageFor } from "@/server/library/publicLibrary";

// One city or one country and nothing else is the list that place's page
// shows, so the page is the canonical (SEO pass, D6). Only an indexed one: a
// canonical naming a `noindex` page leaves neither URL in the index. Any other
// search — a sort, a rating, a second place — is Discover's own. A tag alone,
// or a tag and one city, is that tag page's list the same way (M42 D10).
async function placeCanonical({ cities, countries, tag, ...rest }: DiscoverUrlState): Promise<string | null> {
  const asked = (Object.keys(rest) as (keyof typeof rest)[]).some((key) => rest[key] !== DISCOVER_URL_DEFAULTS[key]);
  if (asked) return null;
  if (tag !== "any") {
    if (countries.length > 0 || cities.length > 1) return null;
    const citySlug = cities.length === 1 ? slugify(cities[0]!) : null;
    if (citySlug === "") return null;
    const page = await tagPageFor(tag, citySlug);
    return page !== null && placeIndexable(page) ? tagPath(tag, citySlug) : null;
  }
  const wanted =
    cities.length === 1 && countries.length === 0
      ? { kind: "city" as const, slug: slugify(cities[0]!) }
      : countries.length === 1 && cities.length === 0
        ? { kind: "country" as const, slug: countrySlug(countries[0]!) ?? "" }
        : null;
  if (wanted === null || wanted.slug === "") return null;
  const place = await placeFor(wanted.kind, wanted.slug);
  return place !== null && placeIndexable(place) ? placePath(place) : null;
}

type DiscoverRouteProps = {
  params: Promise<{ copy?: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

// M53 static-copy PROPOSAL for `/playbooks` (decision 5): the build proposes
// the words and Mitchell approves them before merge, so this card is a
// proposal, not approved copy. It replaces the short generic "Playbooks"
// tab title; the shared Playbooks card (`PLAYBOOKS_GENERIC`) still covers
// day, profile and city misses, which are not this page's words.
const PLAYBOOKS_PROPOSAL = {
  title: "Days from real trips, ready to borrow",
  description: "Days other travelers planned and rated. Find one for your city and borrow it for your trip.",
} as const;

// Spec 2026-10-02 §2.7. A Discover link for exactly one city, and no country,
// gets that city's card ("Kyoto playbooks"); any other search is not one
// place a card can name, and gets the static Playbooks card. Parsed by the
// same function the page seeds its search from, so the card names the city
// the page searches for.
/**
 * Metadata for `/playbooks`: one city's card for `?city=<one>`, the proposed
 * Playbooks card otherwise; canonical to a place's page for a search that is
 * that place alone, and to `/playbooks` otherwise, with `og:url` matching
 * that canonical (M53: the page had a canonical but no `og:url`).
 */
export async function generateMetadata({ params, searchParams }: DiscoverRouteProps): Promise<Metadata> {
  const state = parseDiscoverUrl(await queryFor(await readerOf(params), searchParams));
  const { cities, countries } = state;
  const fallback = playbooksPageMetadata(PLAYBOOKS_PROPOSAL.title, PLAYBOOKS_PROPOSAL);
  const [meta, place] = await Promise.all([
    cities.length !== 1 || countries.length > 0
      ? fallback
      : linkPreviewMetadata(`/api/og/playbooks/city/${encodeURIComponent(cities[0]!)}`, fallback),
    placeCanonical(state),
  ]);
  // A page after the first (M42 part 5) is `noindex, follow`, with no
  // canonical. Its cursor is a card, and the ranking moves as days are added
  // and rated, so `?after=` holds different days from week to week: not a
  // page to index, nor one to fold into page one. Crawlers still follow it to
  // the days, which the sitemap lists anyway.
  if (state.after !== null) return { ...meta, robots: NOINDEX_FOLLOW };
  const canonical = place ?? "/playbooks";
  return { ...meta, alternates: { canonical }, openGraph: { ...meta.openGraph, url: canonical } };
}

// `/playbooks` — Discover (M11b link 5). This route used to be an 18-line shell
// rendering mock cards inside `<Preview id="playbooks-route">`; that shell is
// deleted, not re-pointed.
//
// Nested routes (`day`, `board`, `profile`, the place and tag pages) sit under
// this path. All are public since ADR-061: a shared link opens for somebody
// with no account, and the screens hide what only an account can do. A reader
// with no session and no query gets the cached copy (`lib/playbooksReader.ts`),
// which asks nobody who they are: the signed-out Everyone list, the same
// answer `discoverFor` caches for them.
//
// The query string seeds the search — `?city=` (a profile's "Knows" chip
// for a city with no page),
// `?country=`, `?sort=`, `?rating=`, `?tag=`, the page's `?after=` and the rest. `discoverUrl.ts` owns the
// spelling, and `DiscoverScreen` writes it back as the state changes. The
// page also reads that search on the server (SEO pass, D5), so the HTML lists
// the days rather than a skeleton.
/** `/playbooks`: Discover, seeded on the server with the search the URL names, or the plain list for the cached copy. */
export default async function PlaybooksPage({ params, searchParams }: DiscoverRouteProps) {
  const reader = await readerOf(params);
  const session = reader === "live" ? await auth() : null;
  // A reader with no account reads Everyone whatever the URL says, so the
  // screen is seeded with that too: the first render, the server's HTML and
  // the hook then agree, and no Saved tab is drawn over an Everyone list.
  const parsed = parseDiscoverUrl(await queryFor(reader, searchParams));
  const initial = session?.user?.id ? parsed : { ...parsed, scope: "everyone" as const };
  // The call `GET /api/playbooks` makes, with the URL's own filters and the
  // budget band off (it is not in the URL), so this is exactly the answer the
  // screen's first search would have fetched. A signed-out reader's scope is
  // forced to Everyone inside `discoverFor`, as the screen does for itself,
  // and their answer is cached for a day (ADR-063); a signed-in one is live.
  const initialData = await discoverFor({ ...initial, budget: "any" }, session?.user?.id ?? null);
  return (
    <main className="mx-auto max-w-6xl px-6 py-8">
      {/* The list the page itself shows, as structured data, and only on the
          plain list: a filtered, sorted or cursor page shows a different
          list from the one `/playbooks` names, and a `?after=` page is
          `noindex, follow` with a slice that moves. An untouched search
          writes an empty query string, so that is the plain list. */}
      {discoverQueryString(parsed) === "" && <JsonLd data={placeItemListJsonLd(initialData.days, deploymentOrigin())} />}
      {/* Keyed by the search, so following a page link, which keeps this
          route mounted, seeds a new screen rather than keeping the old one's
          state over the new page's data. */}
      <DiscoverScreen key={discoverQueryString(initial)} initial={initial} initialData={initialData} />
    </main>
  );
}
