import { cache } from "react";
import { notFound, permanentRedirect } from "next/navigation";
import { JsonLd } from "@/components/JsonLd";
import { RELATED_DAYS, RelatedDays } from "@/components/playbooks/RelatedDays";
import { SharedDayScreen } from "@/components/playbooks/SharedDayScreen";
import { backTarget } from "@/components/playbooks/backLink";
import { DAY_FALLBACK_TITLE, dayDescription, dayIndexable, dayTitle, playbooksPageMetadata } from "@/lib/playbooksPreview";
import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { dayJsonLd } from "@/lib/jsonLd";
import { cityPath, countryCityPath, dayPath, daySegment, parseDaySegment, placePath, slugify } from "@/lib/playbookUrls";
import { NOINDEX, pageMetadata } from "@/lib/siteMetadata";
import type { SharedDayView } from "@/lib/sharedDayView";
import { type PlaybooksReader } from "@/lib/playbooksReader";
import { queryFor, readerOf } from "@/lib/playbooksPageReader";
import { auth } from "@/server/identity/auth";
import { CITIES_SHOWN } from "@/server/og/playbooks";
import { dayPageView, publishedCountryCityPages, publishedDaysInCity, publishedDaysPage } from "@/server/library/publicLibrary";

type Params = { params: Promise<{ copy?: string; savedDayId: string }> };

// Read once per request: `generateMetadata` and the page both need the day.
// Read as whoever is asking, so an author still opens their own private day;
// a stranger's read is cached for a day (ADR-063, `dayPageView`). The cached
// copy asks nobody: only a reader with no session is sent there, and a day
// they may not read is the same 404 the live page would give them.
// Only the id is taken from the segment; the slug in it is never trusted, and
// a segment with no id in it is the same miss as an id nobody may read.
const loadDay = cache(async (segment: string, reader: PlaybooksReader) => {
  const { id } = parseDaySegment(segment);
  if (id === null) return null;
  const session = reader === "live" ? await auth() : null;
  return dayPageView(id, session?.user?.id ?? null);
});

// One sentence for the meta description and the structured data's, so a
// search engine is never told two things about the same day.
const describe = ({ day, author }: SharedDayView) =>
  dayDescription(
    day.summary,
    {
      cities: day.cities.slice(0, CITIES_SHOWN),
      dayCount: day.dayCount,
      stopCount: day.stops.length,
      author: author.displayName,
      rating: null,
      reviewCount: 0,
    },
    // The arc fallback reads the stops' times: a summary-less day describes
    // itself as its morning, midday and evening, not as its facts line.
    day.stops,
  );

/** Metadata for a shared day: its name and first city, its summary or arc sentence, its own card. */
export async function generateMetadata({ params }: Params) {
  const [reader, { savedDayId }] = await Promise.all([readerOf(params), params]);
  const loaded = await loadDay(savedDayId, reader);
  // The page below answers 404 for this; the fallback only fills the <head>,
  // with the one generic card every miss gets.
  if (loaded === null) return playbooksPageMetadata(DAY_FALLBACK_TITLE);
  const { view } = loaded;
  const { day } = view;
  return pageMetadata({
    // D3, as M53 decision 3 amends it: the tab says the day and where,
    // unless the day's own name already says where. The card keeps the
    // bare name (spec §1): its facts line already names the cities.
    title: dayTitle(day.name, day.cities[0] ?? null),
    cardTitle: day.name,
    description: describe(view),
    image: { url: `/api/og/playbooks/day/${day.savedDayId}`, alt: day.name },
    canonical: dayPath(day),
    // An author's private day, or one an operator hid, renders for them and
    // stays out of every index.
    ...(dayIndexable(view) ? {} : { robots: NOINDEX }),
  });
}

// A shared day (M11b link 6), rendered on the server (SEO pass, D5) so the
// HTML holds the day. Reachable from Discover and from a public profile, so
// the way back is contextual — see `backLink.ts`.
//
// **The order below is load-bearing.** The read comes first and a miss is a
// 404; only a day this reader may open is ever redirected. A redirect issued
// before the read would answer differently for a private day than for an
// unknown one, which is the distinction ADR-061 forbids. The target is built
// from the day that was read, never from the segment that was asked for.
/** `/playbooks/day/<slug>-<id>`: the day, a 404, or a 308 to its current URL. */
export default async function SharedDayPage({
  params,
  searchParams,
}: Params & { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const reader = await readerOf(params);
  const [{ savedDayId: segment }, query] = await Promise.all([params, queryFor(reader, searchParams)]);
  const loaded = await loadDay(segment, reader);
  if (loaded === null) notFound();
  const { view } = loaded;

  // The whole segment against the canonical one, so a missing slug, an old
  // name, a doubled hyphen and an upper-cased id all end at one URL.
  if (segment !== daySegment(view.day)) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      for (const one of Array.isArray(value) ? value : value === undefined ? [] : [value]) search.append(key, one);
    }
    const qs = search.toString();
    permanentRedirect(`${dayPath(view.day)}${qs === "" ? "" : `?${qs}`}`);
  }

  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  const back = backTarget({ from: first(query.from), profile: first(query.profile), discover: first(query.discover) });
  // Only a day the library shows describes itself, or points on to others: an
  // author's private day, or one an operator hid, is noindex and says nothing
  // to a crawler.
  const indexable = dayIndexable(view);
  const firstCity = view.day.cities[0] ?? null;
  const cityHref = firstCity === null ? null : cityPath(firstCity);
  // One more than is shown: either list may hold this day, which is dropped.
  const page = { limit: RELATED_DAYS + 1, offset: 0 };
  // The day's country crumb, when its first city sits in exactly one country
  // in the published lattice: the breadcrumb then walks country → city →
  // day, through the country×city page for that pair. A city in several
  // countries keeps the Playbooks → city → day trail, which names no country
  // it cannot prove. Only for an indexable day: a private day says nothing
  // to a crawler, and spends no lattice read.
  const firstCitySlug = firstCity === null ? null : slugify(firstCity);
  const pairs = indexable && firstCitySlug !== null ? await publishedCountryCityPages() : [];
  const countries = new Map(
    pairs.filter((pair) => pair.city.slug === firstCitySlug).map((pair) => [pair.country.slug, pair.country]),
  );
  const country = countries.size === 1 ? [...countries.values()][0]! : null;
  const structured = indexable
    ? dayJsonLd({
        origin: deploymentOrigin(),
        path: dayPath(view.day),
        name: view.day.name,
        description: describe(view),
        author: view.author.displayName,
        stops: view.day.stops.map((stop) => stop.title),
        // The breadcrumb runs through the country and the city when the city has a page.
        ...(country === null
          ? {}
          : { country: { name: country.name, path: placePath({ kind: "country", slug: country.slug }) } }),
        ...(firstCity !== null && cityHref !== null
          ? {
              city: {
                name: firstCity,
                path: country === null ? cityHref : countryCityPath(country.slug, firstCitySlug!),
              },
            }
          : {}),
      })
    : null;
  const [sameCity, sameAuthor] = indexable
    ? await Promise.all([
        firstCity === null
          ? Promise.resolve([])
          : publishedDaysInCity(firstCity, page).then(({ days }) => days),
        publishedDaysPage({ authorId: view.day.ownerId }, page).then(({ days }) => days),
      ])
    : [[], []];
  // The screen sets its own width and top (M37 part 5): a day with a cover
  // runs its photo edge to edge under the header, so `<main>` holds no column.
  return (
    <main className="pb-8">
      {structured !== null && <JsonLd data={structured} />}
      <SharedDayScreen savedDayId={view.day.savedDayId} backHref={back.href} backLabel={back.label} initial={view} />
      <div className="mx-auto max-w-6xl px-6">
        <RelatedDays
          savedDayId={view.day.savedDayId}
          cityName={firstCity}
          authorName={view.author.displayName}
          sameCity={sameCity}
          sameAuthor={sameAuthor}
        />
      </div>
    </main>
  );
}
