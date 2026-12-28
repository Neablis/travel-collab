import { publicLibraryReader } from "@/server/library/publicLibraryLimit";
import { withDeprecatedDiscoverAlias } from "@/server/library/playbookWireAliases";
import {
  BudgetBand,
  LengthBand,
  normalizeCities,
  DiscoverResponse,
  DiscoverScope,
  DiscoverSort,
  RatingFloor,
  TagFilter,
  YoursVisibility,
} from "@/lib/playbooks";
import { discoverFor } from "@/server/library/playbooks";

export const runtime = "nodejs";

// Discover's day search (M11b link 5). The endpoint that "fell between PR2 and
// PR3": PR2's task list did not include it and PR3 was scoped UI-only, so
// nothing served Discover. `published_at` and the `cities` GIN index were
// already in place for it; this is the containment query they were shipped for.
//
// Open to a reader with no account (ADR-061), who sees published, unmoderated
// days only and is charged per IP (`publicLibraryLimit.ts`). It was signed-in
// only through M11b, whose gate read "findable by another SIGNED-IN account";
// `access/saved-day-access.ts` records why the reads opened and the writes did
// not.
//
// **Every parameter is parsed, and an unparseable one falls back rather than
// 400s.** A search box's query string is the most reachable untrusted input in
// the product — it is in the URL, and people share URLs. An unknown `?sort=` is
// not a client bug to report, it is a stale link or a link from the future;
// answering it with the default sort shows results, and answering it with a
// 400 shows a broken page. (`highest-rated` was the example here until M12 made
// it a real sort — the promise this comment recorded, kept.) The one thing that must not
// happen is an unrecognised value reaching a query, which the enum parse is
// what prevents.
export async function GET(request: Request) {
  const reader = await publicLibraryReader(request);
  if ("refused" in reader) return reader.refused;
  const { readerId } = reader;
  const params = new URL(request.url).searchParams;

  // Repeated `?city=` rather than one comma-joined value: a city name may
  // contain a comma and splitting on one would invent a city called " Japan".
  const cities = normalizeCities(params.getAll("city"));
  // Repeated `?country=` beside it (M12 link 7), as ISO alpha-2 codes —
  // uppercased, because the column stores them uppercase and containment is
  // exact. A value that is not two letters is DROPPED rather than 400'd, the
  // fallback rule above: a stale or hand-typed `?country=Japan` stops narrowing
  // by country, and the page still shows results.
  const countries = [
    ...new Set(
      params
        .getAll("country")
        .map((c) => c.trim().toUpperCase())
        .filter((c) => /^[A-Z]{2}$/.test(c)),
    ),
  ];

  const result = await discoverFor(
    {
      cities,
      countries,
      scope: DiscoverScope.catch("everyone").parse(params.get("scope")),
      sort: DiscoverSort.catch("top").parse(params.get("sort")),
      budget: BudgetBand.catch("any").parse(params.get("budget")),
      // `.catch("any")` for the reason every parameter here falls back rather
      // than 400ing: an unrecognised or stale `?length=` stops narrowing instead
      // of breaking the page.
      length: LengthBand.catch("any").parse(params.get("length")),
      rating: RatingFloor.catch("any").parse(params.get("rating")),
      // Ticketed and Lodging are no value of it (ADR-070 §2, §4), so they ask nothing.
      tag: TagFilter.catch("any").parse(params.get("tag")),
      // *Yours*' public / private question; under any other scope the query ignores it.
      visibility: YoursVisibility.catch("all").parse(params.get("visibility")),
      // The last card of the page before; one that names no row is page one (`discoverPage`).
      after: params.get("after"),
    },
    readerId,
  );
  return Response.json(withDeprecatedDiscoverAlias(DiscoverResponse.parse(result)));
}
