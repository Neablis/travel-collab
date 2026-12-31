import { inArray, sql, type SQL } from "drizzle-orm";
import { describeByTags, type DescribedTag } from "@tc/domain";
import { SavedDayVisibility } from "@tc/contracts";
import type { CityMatch } from "@/lib/cities";
import {
  LENGTH_BAND_RANGE,
  lengthBandOf,
  RATING_FLOOR_MIN,
  type BudgetBand,
  type DiscoverDay,
  type DiscoverResponse,
  type DiscoverScope,
  type DiscoverSort,
  type NamedLengthBand,
  type PublicAuthor,
  type RatingFloor,
  type YoursVisibility,
} from "@/lib/playbooks";
import { countryName } from "@/lib/place";
import { cityKey, countrySlug, DISCOVER_PAGE_SIZE, slugify } from "@/lib/playbookUrls";
import { publicNameFor } from "@/lib/displayName";
import { db, type Queryable } from "../db/client";
import { users } from "../db/schema";
import { isUuid } from "../platform/ids";
import { LIBRARY_TAG, libraryCached } from "../platform/libraryCache";
import { SAVED_DAY_COVER_JOIN, SAVED_DAY_COVER_JSON } from "./savedDayCovers";
import { withProxySrc } from "./coverRows";
import { isoOf, toDiscoverDay, type DiscoverRow, type OwnerNames } from "./discoverDay";
import {
  CANDIDATE_LIMIT,
  keeps,
  pageOfPublishedDays,
  publishedDaysQuery,
  summarizeDiscover,
  type LibraryEntry,
  type PublishedDaysFilter,
} from "./librarySnapshot";
import { parseSavedDayColumns } from "./savedDayRow";

// The public library's three read surfaces (M11b links 5, 7 and 8): Discover's
// day search, the leaderboard, and a public profile.
//
// **This is the containment query link 1's column and GIN index were shipped
// for.** `server/library/cities.ts` answers the other half — *"which city NAMES begin
// with these letters"*, a prefix scan no array index can serve. This one asks
// *"which DAYS contain any of these cities"*, which is `cities_folded &&
// ARRAY[...]` over each city's key (`foldedCities`, KI-2026-10-05-d) and is
// exactly what `saved_days_cities_folded` indexes. The two look interchangeable
// and are not; each names the other so a later reader does not merge them.
//
// **Read off `saved_days.cities` (and its fold), never `saved_days.stops`.** `stops` is jsonb
// because a saved day is a value that is never queried into (ADR-029); every
// predicate below is on a real column, and the only thing done with `stops` is
// to parse it whole and derive the card's facts in application code — which is
// reading a value, not querying into one.

export type DiscoverQuery = {
  /** The cities asked for. Empty is a browse, not a search for nothing. */
  cities: string[];
  /**
   * The countries asked for, as uppercase ISO alpha-2 codes (M12 link 7).
   * Absent or empty adds no constraint.
   *
   * **Places are OR'd, cities and countries alike**: a day matches if it
   * touches ANY selected place — the rule cities already follow ("a day
   * matches on any city it contains"), extended rather than given a second
   * meaning. Optional so the profile and the assistant, which never ask by
   * country, need not say so.
   */
  countries?: string[];
  scope: DiscoverScope;
  sort: DiscoverSort;
  budget: BudgetBand;
  /**
   * How many days a Playbook must span (M23): any one of these bands, and none asks nothing.
   *
   * Unlike `budget`, this one IS a SQL predicate — `day_count` is a column, so
   * it filters before the candidate window is truncated and its chip counts
   * cannot disagree with the page below them.
   */
  lengths?: readonly NamedLengthBand[];
  /**
   * The minimum average rating (M12 D9), a SQL predicate for `length`'s
   * reason. Optional because only Discover's own route offers it: a profile
   * and the assistant's port browse unfloored, and "absent" meaning `any` is
   * the same answer they would otherwise each have to spell.
   */
  rating?: RatingFloor;
  /**
   * Days whose card shows every one of these tags (M42 D10; ADR-070 §4 as
   * amended 2026-12-31); absent or none asks nothing. Applied after the read, as the budget band is: a
   * card's tags are worked out from the stops, and `stops` is a value nothing
   * queries into (ADR-029).
   *
   * Read time rather than a materialised column, because it is cheap at the
   * library's size: every row read here is parsed whole for its card anyway,
   * and `describedTags` is one pass over its stops. Production held 155
   * published days on 2026-10-02, under one `CANDIDATE_LIMIT` window. When
   * the library outgrows the window often enough for a tag search's count
   * to be a floor, a column recomputed on every write becomes worth its
   * migration.
   */
  tags?: readonly DescribedTag[];
  /**
   * *Yours* narrowed to the days you have published, or the ones you have not
   * (`YoursVisibility`). A question about *Yours* only: under any other scope
   * it asks nothing (`visibilityPredicate`). Optional, and absent is `all`,
   * because only Discover's own route offers it.
   */
  visibility?: YoursVisibility;
  /**
   * Narrow to one person's days — what a public profile is.
   *
   * A parameter on this query rather than a query of its own, and that is the
   * agreement property the exit gate checks: the cards on a profile ARE
   * Discover cards, ranked and derived by the same code, so the two cannot
   * disagree about a day's cities, adds or budget. A second query shaped like
   * this one would agree only until somebody edited one of them.
   */
  authorId?: string | null;
  /**
   * Published days only, whatever the scope says.
   *
   * The public profile's rule, and it is NOT the same question the scope
   * segment asks. A profile shows what somebody has published — *"showing its
   * owner a different page than everybody else is how a profile starts
   * disagreeing with itself"* (the profile route's own comment) — and it used
   * to get that for free from `everyone` meaning "public only". Since
   * `everyone` became a superset that includes the reader's own private days
   * (2026-09-01), that freebie is gone and the rule has to be stated: without
   * this flag an author looking at their own profile saw three days where
   * everybody else saw two, which is exactly the disagreement the comment
   * warns about. Caught by the integration suite, not by review.
   */
  publishedOnly?: boolean;
  /**
   * Who is reading, or `null` for somebody with no account (ADR-061). A null
   * reader owns nothing, so every owner clause below has an explicit branch
   * for it rather than binding `owner_id = NULL` — which matches nothing only
   * because SQL's NULL compares unknown, an accident a later `is not distinct
   * from` would quietly undo.
   */
  readerId: string | null;
};

/**
 * The columns `publicNameFor` reads, for the person `ownerId` names — the
 * chosen name and the sign-in name, and deliberately NOT `users.email`, so an
 * address cannot reach a library row even by a later mistake in the resolver.
 *
 * Correlated sub-selects rather than a join, so the queries keep their one
 * `from saved_days d` and every grouped one stays grouped by `d.owner_id`
 * alone. Two primary-key lookups a row. An owner with no `users` row reads as
 * two nulls, which `publicNameFor` answers with the handle.
 *
 * **The chosen name only when its owner opted in** (M38 D2): a name picked
 * for the people on a trip is not published to strangers by default, so
 * `owner_display_name` is null until `public_display_name` is set, and
 * `publicNameFor` falls through to the sign-in name. Gated here, in the read,
 * so no resolver downstream can forget it.
 */
function ownerNames(ownerId: SQL): SQL {
  return sql`(select case when u.public_display_name then u.display_name end from users u where u.id = ${ownerId}) as owner_display_name,
      (select u.name from users u where u.id = ${ownerId}) as owner_name`;
}

/** `users.display_name` when its owner opted in to showing it publicly (M38 D2), else null. */
const optedInDisplayName = sql<string | null>`case when ${users.publicDisplayName} then ${users.displayName} end`;

/**
 * **What the public library calls each of `userIds`** — `publicNameFor` over
 * one batched `users` read (Mitchell, 2026-10-02; ADR-061 decision 4), for the
 * surfaces that hold ids rather than a query to add `ownerNames` to: review
 * bylines and the link-preview cards.
 *
 * Returns a lookup rather than a map so an id the caller did not ask about
 * still gets its handle instead of `undefined`. Takes a transaction for the
 * review write, which reads inside one.
 */
export async function publicNamesOf(
  userIds: readonly string[],
  q: Queryable = db,
): Promise<(userId: string) => string> {
  const unique = [...new Set(userIds)];
  const rows =
    unique.length === 0
      ? []
      : await q
          .select({ id: users.id, displayName: optedInDisplayName, name: users.name })
          .from(users)
          .where(inArray(users.id, unique));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return (userId) =>
    publicNameFor({ userId, displayName: byId.get(userId)?.displayName, name: byId.get(userId)?.name });
}

/**
 * The soft-delete filter, spelled once and pasted into every query in this file.
 *
 * A day its owner deleted is gone from Discover, from the sibling chips, from
 * the shared-day count, from the leaderboard's numbers, from a profile's counts
 * and from its "Knows" chips — because `deleted_at` means the day is not in the
 * library any more, and a surface that still counted it would be reporting a
 * day nobody can open. It leads with `and` so it drops into a predicate the
 * same way at every site; `leaderboard` is the one caller that has to supply
 * its own `where true` to receive it.
 *
 * One constant rather than seven literals: the whole risk of this column is a
 * read that forgets it, and `grep notDeleted` is how the next person checks
 * whether a query they are adding has one. Note that `d` is the alias every
 * query in this file gives `saved_days`.
 */
const notDeleted = sql`and d.deleted_at is null`;

/**
 * The moderation filter (M12 link 6, D5), spelled once on `notDeleted`'s terms
 * and for its reason: the whole risk of `moderated_at` is a read that forgets
 * it, and `grep notModerated` is the check.
 *
 * **Not `notDeleted` again, because the author keeps a moderated day.** A
 * deleted day is gone for everyone; a moderated one leaves every surface
 * somebody ELSE reads — the board, a profile, the shared-day count, the city
 * index — and stays in its owner's own library. So this constant is for the
 * surfaces that are never the owner's own, and `discoverDays`, which is both,
 * uses `notModeratedUnlessMine` instead.
 */
const notModerated = sql`and d.moderated_at is null`;

/**
 * Discover's half of the rule: a moderated day is visible to its owner and to
 * nobody else — `yours`, and `everyone` as the superset of `yours`, keep it for
 * the author, exactly as they keep the author's private days.
 *
 * `publishedOnly` (the profile's rule) takes the owner exception away: a
 * profile is what other people see, so its owner is shown the same page — the
 * reason `publishedOnly` exists at all.
 */
function notModeratedUnlessMine(query: DiscoverQuery): SQL {
  if (query.publishedOnly === true || query.readerId === null) return notModerated;
  return sql`and (d.moderated_at is null or d.owner_id = ${query.readerId})`;
}

/**
 * Which rows this scope may see at all — the one place the segment's meaning
 * lives, shared by the day query and the sibling-chip query so the chips can
 * never describe a set the cards are drawn from a different version of.
 *
 * `saved` carries a visibility guard as well as a ledger test, and that guard
 * is an exit-gate box: *"unpublishing removes it from that account's Discover
 * results."* Having taken a day once does not keep it visible after its author
 * withdraws it — the ledger row is a record of what happened, not a grant.
 */
function scopePredicate(scope: DiscoverScope, readerId: string | null): SQL {
  const isPublic = sql`d.visibility = ${SavedDayVisibility.enum.public}`;
  // A reader with no account (ADR-061) has no days and no ledger rows, so
  // every scope collapses to the public half. The route already forces
  // `everyone` for them; this is the query refusing to depend on that.
  if (readerId === null) return isPublic;
  if (scope === "yours") return sql`d.owner_id = ${readerId}`;
  if (scope === "saved") {
    return sql`exists (
      select 1 from saved_day_adds a
      where a.saved_day_id = d.id and a.added_by = ${readerId}
    ) and (${isPublic} or d.owner_id = ${readerId})`;
  }
  // `everyone` is a SUPERSET of the other two, not "the public half"
  // (Mitchell, 2026-09-01). It was `isPublic` alone, which made the widest
  // option of the segment narrower than `Yours`: a private day of your own
  // showed under `Yours` and vanished under `Everyone`, which reads as the
  // filter losing your day. Nobody else's private day is reachable either way —
  // the owner clause is scoped to the reader, and `saved-day-access.ts` is
  // still the gate on an individual day.
  return sql`(${isPublic} or d.owner_id = ${readerId})`;
}

/**
 * Everything except the ranking and the limit — shared by both queries.
 *
 * Spelled a second time for a stranger in `librarySnapshot.ts`'s `matches`,
 * which works their lists out of one cached copy of the library (ADR-063,
 * 2026-11-22). Change one and change the other: `librarySnapshot.int.test.ts`
 * holds them to one answer.
 */
function matchPredicate(query: DiscoverQuery): SQL {
  // `sql.param`, not a bare `${array}`: drizzle FLATTENS a JS array in a
  // template hole into one placeholder per element, so `['Kyoto']` arrives as
  // the scalar `Kyoto` and Postgres refuses it ("malformed array literal").
  // `sql.param` binds the whole array as a single `text[]` parameter, which is
  // what the containment operator and the GIN index need.
  const cities = foldedCities(query.cities);
  const countries = sql`${sql.param(query.countries ?? [])}::text[]`;
  // **The season predicate is gone** (M26 link 2, SPEC §33.2): it filtered on
  // the month a day was run and nobody used it. `SEASON_MONTHS` and
  // `seasonOfMonth` stay — `pnpm content:verify` prints season occupancy and is
  // a separate consumer. Cutting the filter is not cutting the concept.
  //
  // The UTC pinning that comment used to explain went with it. If a month
  // predicate ever returns here, it needs `at time zone 'UTC'` again:
  // `extract(month from <timestamptz>)` resolves against the SESSION's TimeZone,
  // so the same row answers a different month depending on where the connection
  // thinks it is (review, pull request 102).
  return sql`
    ${scopePredicate(query.scope, query.readerId)}
    ${notDeleted}
    ${notModeratedUnlessMine(query)}
    and (${query.publishedOnly === true} = false or d.visibility = ${SavedDayVisibility.enum.public})
    and (
      (cardinality(${cities}) = 0 and cardinality(${countries}) = 0)
      or d.cities_folded && ${cities}
      or d.countries && ${countries}
    )
    and (${query.authorId ?? null}::text is null or d.owner_id = ${query.authorId ?? null}::text)
    ${lengthPredicate(query.lengths ?? [])}
    ${ratingPredicate(query.rating ?? "any")}
    ${visibilityPredicate(query.scope, query.visibility ?? "all")}
  `;
}

/**
 * *Yours*' public / private question, as SQL — before the candidate window,
 * like the length band, so the sibling chips and the page are one set.
 *
 * **Under *Yours* only.** `scopePredicate` already holds every day of yours,
 * published or not, there; under *Everyone* or *Saved* the question would
 * narrow to a sliver of your own days that nobody asked for, so it asks
 * nothing, whatever a hand-edited URL says. A reader with no account is never
 * on *Yours* (`discoverFor`), so this cannot open a private day to them.
 */
function visibilityPredicate(scope: DiscoverScope, visibility: YoursVisibility): SQL {
  if (scope !== "yours" || visibility === "all") return sql``;
  return sql` and d.visibility = ${SavedDayVisibility.enum[visibility]}`;
}

/**
 * The rating floor, as SQL (M12 D9) — before the candidate window, like the
 * length band, so the chips and the page are counted from one set.
 *
 * An unrated day's `rating` is null and `null >= 4` is not true, so any floor
 * above `any` drops unrated days without a clause of its own — which is the
 * rule `RatingFloor` states.
 */
function ratingPredicate(floor: RatingFloor): SQL {
  if (floor === "any") return sql``;
  return sql` and d.rating >= ${RATING_FLOOR_MIN[floor]}`;
}

/**
 * The length filter, as SQL (M23).
 *
 * A real predicate rather than an application-side filter, and that is the
 * whole reason `day_count` is a column: applied here it narrows before
 * `CANDIDATE_LIMIT` truncates, so the sibling chips and the page they sit above
 * are counted from the same set. The budget band cannot have this and the
 * consequences are on record (KI-2026-08-31).
 *
 * No band contributes nothing at all rather than a `true` term — one fewer thing
 * for the planner to look at on by far the most common query. Several are ORed:
 * a day has one length.
 */
function lengthPredicate(bands: readonly NamedLengthBand[]): SQL {
  if (bands.length === 0) return sql``;
  const inBand = bands.map((band) => {
    const [min, max] = LENGTH_BAND_RANGE[band];
    return max === null ? sql`d.day_count >= ${min}` : sql`d.day_count between ${min} and ${max}`;
  });
  return sql` and (${sql.join(inBand, sql` or `)})`;
}

/**
 * **Matched-city count first, then the chosen sort** — the milestone's ranking
 * rule, spelled in that order and not the other way round. A day that matches
 * two of the two cities you asked for outranks a day that matches one of them
 * however many times it has been added, because the ranking answers "how well
 * does this fit what you asked for" before "how popular is it".
 *
 * With countries in the query (M12 link 7, decision D7) `matched_count` is
 * matched cities PLUS matched countries: each selected place a day touches
 * counts one, whichever kind it is. So with `Kyoto` and `Japan` both selected,
 * a Kyoto day scores two and an Osaka day one — the day that fits more of what
 * was asked for still leads.
 */
function orderBy(sort: DiscoverSort): SQL {
  // Exhaustive by the `Record`: widening `DiscoverSort` without a clause here
  // is a type error, not a sort that silently falls through to "newest".
  const then = {
    "most-added": sql`d.adds desc, d.created_at desc`,
    // A day with no `saved_day_ranks` row ranks after every scored day, by the
    // `most-added` order, so an empty table is that order (decision 6).
    top: sql`r.score desc nulls last, d.adds desc, d.created_at desc`,
    "highest-rated": sql`d.rating desc nulls last, d.review_count desc`,
    "most-reviewed": sql`d.review_count desc, d.rating desc nulls last`,
    newest: sql`coalesce(d.published_at, d.created_at) desc`,
  }[sort];
  // `d.id` last so a page is stable when everything above it ties.
  // `librarySnapshot.ts`'s `compareBy` is this order again, for a stranger's
  // lists; `librarySnapshot.int.test.ts` holds the two to one order.
  return sql`matched_count desc, ${then}, d.id asc`;
}

/**
 * How many Playbooks are published across the whole library, ignoring every
 * filter — a count of `saved_days` rows, so a three-day Playbook is one.
 *
 * One `count(*)` on an indexed-enough predicate, run per Discover read, and
 * that is the whole cost: it exists so the page can withhold the leaderboard
 * link when there is nothing to rank (Mitchell, 2026-09-01 — *"Who shares the
 * most should be hidden when nothing to share"*), and a link that appears and
 * disappears with the city filter would be worse than one that never left.
 */
async function publishedPlaybookCount(): Promise<number> {
  const rows = await db.execute<{ days: number }>(sql`
    select count(*)::int as days
    from saved_days d
    where d.visibility = ${SavedDayVisibility.enum.public}
      ${notDeleted}
      ${notModerated}
  `);
  return Number(rows.rows[0]?.days ?? 0);
}

/** One published day, as the sitemap lists it. */
export type SitemapDay = { savedDayId: string; name: string; publishedAt: string | null };

/**
 * Every day a stranger can open, for `sitemap.ts`: published, not moderated,
 * not deleted. Its own query, and not `discoverDays`: that one answers a
 * screen and stops at `CANDIDATE_LIMIT`, and a sitemap that stopped at 200
 * would silently drop the rest of the library.
 */
export async function sitemapDays(): Promise<SitemapDay[]> {
  const rows = await db.execute<{ id: string; name: string; published_at: unknown }>(sql`
    select d.id, d.name, d.published_at
    from saved_days d
    where d.visibility = ${SavedDayVisibility.enum.public}
      ${notDeleted}
      ${notModerated}
    order by d.published_at desc nulls last, d.id asc
  `);
  return [...rows.rows].map((row) => ({
    savedDayId: String(row.id),
    name: String(row.name),
    publishedAt: isoOf(row.published_at),
  }));
}

/**
 * **Every published day as `librarySnapshot.ts` reads the library**: one row
 * each, with its card and the columns the predicates and the ranking read
 * (ADR-063, amended 2026-11-22). What a stranger's Discover and the place,
 * tag, length and author pages are worked out of, once a day, rather than one
 * query per URL. Published, not deleted, not moderated: the rows a reader
 * with no account could be shown, whatever they asked.
 *
 * Each card is read with no cities asked for and no reader. The two things a
 * query changes on a card, its matched cities and whether it is the reader's,
 * `librarySnapshot.ts` sets per query.
 */
export async function readLibrarySnapshot(): Promise<LibraryEntry[]> {
  const pageTags = await globalPageTags();
  const rows = await db.execute<DiscoverRow & { cities_folded: string[]; countries: string[]; score: unknown }>(sql`
    select ${discoverColumns}, 0 as matched_count, d.cities_folded, d.countries, r.score
    from saved_days d ${SAVED_DAY_COVER_JOIN} ${SAVED_DAY_RANK_JOIN}
    where d.visibility = ${SavedDayVisibility.enum.public}
      ${notDeleted}
      ${notModerated}
  `);
  return rows.rows.map((row) => {
    const publishedAt = isoOf(row.published_at);
    return {
      id: String(row.id),
      card: discoverCard(row, [], null, pageTags),
      ownerId: row.owner_id,
      citiesFolded: [...row.cities_folded],
      countries: [...row.countries],
      dayCount: Number(row.day_count),
      adds: Number(row.adds),
      rating: row.rating === null ? null : Number(row.rating),
      reviewCount: Number(row.review_count),
      score: row.score === null || row.score === undefined ? null : Number(row.score),
      createdAt: Date.parse(isoOf(row.created_at) ?? new Date(0).toISOString()),
      publishedAt: publishedAt === null ? null : Date.parse(publishedAt),
    };
  });
}

/**
 * The asked-for cities as the keys `saved_days.cities_folded` holds — one
 * `text[]` parameter, for `matchPredicate`'s reason (KI-2026-10-05-d).
 *
 * **Folded, and matched against the folded column, never against `cities`.**
 * Exact overlap on `cities` never found a day stored as "kyoto" for a search
 * for "Kyoto", nor "Sao Paulo" for "São Paulo". `lower()` over `unnest(cities)`
 * would have matched them and given up the GIN index; the folded column keeps
 * it (`saved_days_cities_folded`). `cityKey` is the column's own rule.
 */
function foldedCities(cities: readonly string[]): SQL {
  return sql`${sql.param([...new Set(cities.map(cityKey))])}::text[]`;
}

/**
 * How many of the asked-for places a day touches — cities plus countries,
 * `orderBy`'s first key. One spelling for the select below and for
 * `rankKeys`, which cannot name the select's alias.
 */
function matchedCount(query: Pick<DiscoverQuery, "cities" | "countries">): SQL {
  const cities = foldedCities(query.cities);
  const countries = sql`${sql.param(query.countries ?? [])}::text[]`;
  // `intersect` is a set operation, so two spellings of one city — on the day
  // or in the query — are one key and count once.
  return sql`(cardinality(array(
        select unnest(d.cities_folded) intersect select unnest(${cities})
      )) + cardinality(array(
        select unnest(d.countries) intersect select unnest(${countries})
      )))`;
}

/**
 * Each day's stored rank, `top`'s first key. A left join: a day with no row
 * (a fresh database, a cron that has not run) still lists. Every read joins it
 * whatever its sort, so `orderBy` and `rankKeys` can name `r` unconditionally.
 */
const SAVED_DAY_RANK_JOIN = sql`left join saved_day_ranks r on r.saved_day_id = d.id`;

/**
 * The columns a `DiscoverRow` is read from. `cover` needs `SAVED_DAY_COVER_JOIN`
 * after `from saved_days d`: a row the predicates keep brings its cover, and a
 * row they drop — private, moderated, deleted — takes it with it.
 */
const discoverColumns = sql`
      d.id, d.owner_id, d.name, d.stops, d.cities, d.visibility, d.adds, d.rating, d.review_count,
      d.author_kind, d.day_count, d.source_trip_name, d.created_at, d.published_at,
      ${SAVED_DAY_COVER_JSON} as cover,
      ${ownerNames(sql`d.owner_id`)}`;

/**
 * A row read with `discoverColumns` as its Discover card, with a URL cover's
 * `proxySrc` minted. `db.execute` returns the cover's jsonb as Postgres built
 * it — `SAVED_DAY_COVER_JSON`'s `mapWith` never runs on a raw read — so
 * without this a URL cover reached the card with no `proxySrc` and showed as
 * none, while the day's own page, read through `coverOf`, showed it.
 * `toDiscoverDay` stays unsigned because the landing builds its card from a
 * bundle with no signing key (`scripts/landing-demo.ts`).
 */
function discoverCard(...args: Parameters<typeof toDiscoverDay>): DiscoverDay | null {
  const day = toDiscoverDay(...args);
  return day === null || day.cover === null ? day : { ...day, cover: withProxySrc(day.cover) };
}

/**
 * One page of Discover, `after` the card a previous page ended on (null for
 * page one), and what the page says about the whole match: sibling cities,
 * the shared currency, the count.
 *
 * The cards are `discoverPage`'s, so page one and page two are one ranking
 * read one way (M42 part 5). The rest is counted over the ranked candidate
 * window, as before Discover paged.
 */
export async function discoverDays(query: DiscoverQuery, after: string | null = null): Promise<DiscoverResponse> {
  // The lattice first, so the page's cards and the candidates agree on which
  // chips link: one read for the whole list, shared with the tag pages'
  // through the cache (see `globalPageTags`). In production this is a cache
  // hit, so the two reads below still start together in practice.
  const pageTags = await globalPageTags();
  const [rows, page] = await Promise.all([
    db.execute<DiscoverRow>(sql`
      select ${discoverColumns}, ${matchedCount(query)}::int as matched_count,
        count(*) over ()::int as total_count
      from saved_days d ${SAVED_DAY_COVER_JOIN} ${SAVED_DAY_RANK_JOIN}
      where ${matchPredicate(query)}
      order by ${orderBy(query.sort)}
      limit ${CANDIDATE_LIMIT}
    `),
    // One past the page, so the last page knows it is the last.
    discoverPage(query, { limit: DISCOVER_PAGE_SIZE + 1, after }, pageTags),
  ]);
  // `count(*) over ()` is evaluated before `limit`, so every row carries the
  // number of rows the WHERE matched — the whole library's answer to these
  // filters, not the window's. It rides on the query that already runs rather
  // than being a second one: the ranking already has to visit every matching
  // row to sort them, so the count costs no extra round trip and no extra scan.
  return summarizeDiscover({
    query,
    window: rows.rows.map((row) => discoverCard(row, query.cities, query.readerId, pageTags)),
    totalCount: Number(rows.rows[0]?.total_count ?? 0),
    page,
    sharedPlaybookCount: await publishedPlaybookCount(),
  });
}

/** What a Discover request asks for, before the reader is known. */
export type DiscoverInput = Pick<
  DiscoverQuery,
  "cities" | "countries" | "scope" | "sort" | "budget" | "lengths" | "rating" | "tags" | "visibility"
> & {
  /** The page's cursor: the last card of the page before, or absent for page one. */
  after?: string | null;
};

/**
 * Discover for one reader — what `GET /api/playbooks` and the Discover page
 * both call, so the page's first paint and the screen's next search are one
 * implementation.
 *
 * *Yours* and *Saved* mean nothing without an account, so a signed-out
 * reader's scope is `everyone` whatever was asked.
 */
export async function discoverFor(
  { after = null, ...input }: DiscoverInput,
  readerId: string | null,
): Promise<DiscoverResponse> {
  return discoverDays({ ...input, scope: readerId === null ? "everyone" : input.scope, readerId }, after);
}

/**
 * **`orderBy`'s ranking, spelled as keys that all ascend** — so "after this
 * row" is one row comparison, `(keys) > (the cursor row's keys)`, which is what
 * a keyset page needs and a mixed `desc`/`asc` list cannot give.
 *
 * Each `desc` key is negated; `rating desc nulls last` is
 * `-coalesce(rating, 0)`, which puts null last because a rating is never below
 * 1; a timestamp is negated as its epoch (`numeric` since Postgres 14, so the
 * microseconds survive). `d.id` ascends last, as it does in `orderBy`.
 * `public-api/discover.int.test.ts` holds the two to one order, by comparing
 * keyset pages with `publishedDaysPage`, which orders by `orderBy`: the API's
 * for every sort it offers, and `discoverPage`'s own for `top`, which the API
 * does not offer yet. `orderBy` keeps its readable form for the candidate window and
 * the place pages, which do not page by keyset; Discover's cards and the API
 * are both `discoverPage`, so comparing those two would hold `rankKeys` to
 * itself.
 */
function rankKeys(query: DiscoverQuery): SQL {
  const matched = matchedCount(query);
  const then = {
    "most-added": sql`-d.adds, -extract(epoch from d.created_at)`,
    // `r.score is null` first: false sorts before true, so scored days lead,
    // and a null score has no negation to rank by.
    top: sql`(r.score is null), -coalesce(r.score, 0), -d.adds, -extract(epoch from d.created_at)`,
    "highest-rated": sql`-coalesce(d.rating, 0), -d.review_count`,
    "most-reviewed": sql`-d.review_count, -coalesce(d.rating, 0)`,
    newest: sql`-extract(epoch from coalesce(d.published_at, d.created_at))`,
  }[query.sort];
  return sql`-${matched}, ${then}, d.id`;
}

/**
 * **One keyset page of Discover — what `GET /v1/discover/playbooks` serves**
 * (ADR-050, Pass C), and the cards of the app's Discover (M42 part 5).
 *
 * This takes `discoverDays`' predicates (`matchPredicate`) and ranking
 * (`rankKeys`) and the same row → card boundary (`toDiscoverDay`), and pages
 * them by keyset: `after` is the `savedDayId` of the last card, and the next
 * page is the rows ranked strictly after that row's keys **as they are now**.
 *
 * What that promises, honestly: no duplicate and no skip while the ranking
 * holds still. A day whose adds, rating or publish time move between two
 * requests moves in the ranking, and may be seen twice or not at all — true of
 * any page over a live counter, and `newest` is the sort that holds still.
 *
 * **The budget band and the tag are applied after the read** — both are
 * worked out from jsonb stops (ADR-029), so neither can be a predicate — and
 * the page is refilled past the rows they drop, so it never comes back short
 * and reads as the end. The public API offers neither.
 *
 * An `after` that names no row is no cursor — `decodeKeyedCursor`'s rule — and a
 * row this server cannot read is skipped with the page refilled past it, so
 * one unreadable row never ends the listing early.
 */
export async function discoverPage(
  query: Omit<DiscoverQuery, "budget"> & { budget?: BudgetBand },
  page: { limit: number; after: string | null },
  /**
   * The tags with a global tag page, from `discoverDays`' one lattice read.
   * Empty on the public API's direct call, which strips the field anyway —
   * so its cards carry no links to leak.
   */
  pageTags: readonly DescribedTag[] = [],
): Promise<DiscoverDay[]> {
  const full: DiscoverQuery = { budget: "any", ...query };
  const keys = rankKeys(full);
  // A filtered read drops rows, so it reads a window at a time rather than
  // one round trip per handful of survivors.
  const batch = full.budget !== "any" || (full.tags ?? []).length > 0 ? CANDIDATE_LIMIT : 0;
  const out: DiscoverDay[] = [];
  let after = page.after !== null && isUuid(page.after) ? page.after : null;
  for (;;) {
    const want = Math.max(page.limit - out.length, batch);
    const rows = await db.execute<DiscoverRow>(sql`
      select ${discoverColumns}, ${matchedCount(full)}::int as matched_count
      from saved_days d ${SAVED_DAY_COVER_JOIN} ${SAVED_DAY_RANK_JOIN}
      where ${matchPredicate(full)}
        ${
          after === null
            ? sql``
            : sql`and (
                not exists (select 1 from saved_days c where c.id = ${after})
                or (${keys}) > (select ${keys} from saved_days d ${SAVED_DAY_RANK_JOIN} where d.id = ${after})
              )`
        }
      order by ${keys}
      limit ${want}
    `);
    for (const row of rows.rows) {
      const day = discoverCard(row, query.cities, query.readerId, pageTags);
      if (day !== null && keeps(full, day)) out.push(day);
      // Stop at the page: the next one starts after its last card, not after
      // the last row this read happened to fetch.
      if (out.length === page.limit) return out;
    }
    if (out.length >= page.limit || rows.rows.length < want) return out;
    after = rows.rows[rows.rows.length - 1]!.id;
  }
}

/**
 * Per author: the reviews their published days have received, and the mean of
 * those reviews — `PublicAuthor.reviewsReceived` / `averageRating`.
 *
 * Read off the denormalised counters rather than `saved_day_reviews`, because
 * those are what Discover's cards show and a profile must not disagree with
 * them. `sum(rating * review_count) / sum(review_count)` is the mean of the
 * REVIEWS, not a mean of per-day means. Its own CTE rather than two more
 * aggregates in the queries below: those join `saved_day_adds`, which repeats
 * each day once per add and would multiply every sum here by it.
 *
 * Published, not deleted, not moderated — what a stranger can see is what a
 * stranger's numbers are made of.
 */
const reviewTotals = sql`review_totals as (
  select
    d.owner_id,
    sum(d.review_count)::int as reviews_received,
    sum(d.rating * d.review_count) / nullif(sum(d.review_count), 0) as average_rating
  from saved_days d
  where d.visibility = ${SavedDayVisibility.enum.public}
    ${notModerated}
    ${notDeleted}
  group by d.owner_id
)`;

type AuthorRow = {
  owner_id: string;
  adds: number;
  playbooks_shared: number;
  reviews_received: number | null;
  average_rating: number | null;
} & OwnerNames;

/**
 * Everyone who has ever had a day taken, ranked on the ledger.
 *
 * **`count(*)` over `saved_day_adds`, never `sum(saved_days.adds)`.** The
 * counter is denormalised from this table and the milestone's copy promises the
 * board ranks on the ledger; ranking on the copy would make the board agree
 * with the ledger only until the two came apart, which is precisely the bug
 * this shape exists to make impossible to hide. It is also what makes the
 * exit-gate agreement check meaningful — a profile counted from the ledger and
 * a Discover card showing the counter can be compared.
 *
 * A ledger row only ever exists for a day that was readable when it was taken,
 * which is the author's own or a published one, and an author's own add never
 * counts (`addCounts`). So counting every ledger row cannot credit anyone for a
 * private day, and unpublishing afterwards does not retroactively erase a
 * genuine add somebody made.
 *
 * No empty state and no limit: §15 rules the first out by construction (the
 * board cannot be empty while any day is shared) and the population is invited
 * and small, so ranking is over everyone rather than a top-N that would need a
 * "and 40 others" line nobody asked for.
 */
export async function leaderboard(): Promise<PublicAuthor[]> {
  const rows = await db.execute<AuthorRow>(sql`
    with ${reviewTotals}
    select
      d.owner_id,
      count(a.saved_day_id)::int as adds,
      count(distinct d.id) filter (where d.visibility = ${SavedDayVisibility.enum.public})::int as playbooks_shared,
      rt.reviews_received,
      rt.average_rating,
      ${ownerNames(sql`d.owner_id`)}
    from saved_days d
    left join saved_day_adds a on a.saved_day_id = d.id
    left join review_totals rt on rt.owner_id = d.owner_id
    -- "where true" so the shared filter drops in with its leading "and"; this
    -- is the only query here with no predicate of its own. The LEFT JOIN keeps
    -- every ledger row of a day that still exists, which is the point: deleting
    -- a day drops it out of playbooks_shared, and does NOT erase adds somebody
    -- genuinely made against the days that remain.
    --
    -- A moderated day is dropped the same way, adds and all: it is off the
    -- board, and its ledger rows come back with it on restore.
    where true ${notDeleted} ${notModerated}
    group by d.owner_id, rt.reviews_received, rt.average_rating
    having count(a.saved_day_id) > 0
        or count(*) filter (where d.visibility = ${SavedDayVisibility.enum.public}) > 0
    order by adds desc, playbooks_shared desc, d.owner_id asc
  `);
  return [...rows.rows].map(toAuthor);
}

function toAuthor(row: AuthorRow): PublicAuthor {
  return {
    userId: String(row.owner_id),
    // First name and last initial, or the handle (`publicNameFor`; Mitchell,
    // 2026-10-02). `publicAuthor` overrides it for someone with nothing.
    displayName: publicNameFor({
      userId: String(row.owner_id),
      displayName: row.owner_display_name,
      name: row.owner_name,
    }),
    playbooksShared: Number(row.playbooks_shared),
    adds: Number(row.adds),
    reviewsReceived: Number(row.reviews_received ?? 0),
    averageRating: row.average_rating === null ? null : Number(row.average_rating),
  };
}

/**
 * What a profile with nothing on it is called. The same string `publicNameFor`
 * itself falls back to for an id with no readable characters, so the app has
 * one neutral name for a person it cannot name rather than two.
 */
const NO_ONE_IN_PARTICULAR = "A traveler";

/**
 * One person's numbers, computed the same way the board computes everyone's.
 *
 * Shared by the public profile AND by the shared-day route's author strip, so
 * "playbooks shared / how often their days were added" cannot say one thing beside a
 * day and another on the profile that day links to.
 *
 * Returns a zeroed author rather than null for someone with no days: a profile
 * reached from a stale link is an honest empty page, not a 404 that implies the
 * account does not exist — which would be a way to probe for accounts.
 */
export async function publicAuthor(userId: string): Promise<PublicAuthor> {
  const rows = await db.execute<AuthorRow>(sql`
    with ${reviewTotals}
    select
      ${userId}::text as owner_id,
      count(a.saved_day_id)::int as adds,
      count(distinct d.id) filter (where d.visibility = ${SavedDayVisibility.enum.public})::int as playbooks_shared,
      (select rt.reviews_received from review_totals rt where rt.owner_id = ${userId}) as reviews_received,
      (select rt.average_rating from review_totals rt where rt.owner_id = ${userId}) as average_rating,
      ${ownerNames(sql`${userId}`)}
    from saved_days d
    left join saved_day_adds a on a.saved_day_id = d.id
    where d.owner_id = ${userId}
      ${notDeleted}
      ${notModerated}
  `);
  // Exactly one row, always. This is an ungrouped aggregate — no `group by` —
  // and SQL evaluates one of those over the whole (possibly empty) input and
  // returns a single row of zeros. Verified against a real database for a
  // userId with no `saved_days` at all: `rows.rows.length = 1`,
  // `{adds: 0, playbooks_shared: 0}`. What stood here was a `row === undefined`
  // ternary whose branch could not be reached and whose two arms produced the
  // same author anyway (KI-2026-09-05-y / F-G05). The non-null assertion is
  // the claim above, stated where it is relied on.
  const row = rows.rows[0]!;
  const author = toAuthor({ ...row, owner_id: userId });

  // A person with nothing gets NO name — neither their real one nor a derived
  // handle. This is the one call site whose argument is a URL segment a
  // stranger typed, and either would leak:
  //
  //   * The real name (2026-10-02, when the row above began carrying the
  //     `users` name columns): "Dana R." for a real id and a handle for an
  //     invented one answers "does this account exist" for anyone who asks,
  //     and names a person on the strength of a URL alone.
  //   * The handle: `publicNameFor` turns any string into something
  //     person-shaped — `publicAuthor("someuserxyz")` returned
  //     `"Traveler serxyz"` — so a mistyped or invented id rendered as a
  //     plausible individual who had simply shared nothing (KI-2026-09-05-y /
  //     F-G05).
  //
  // Deliberately NOT a 404 when the `users` lookup misses, for the same
  // reason. Zero days and zero adds is the strongest statement that can be
  // made without answering it, and it is true of every nonexistent id — so the
  // neutral name costs nothing on a page with nothing to attribute, while
  // everyone the board ranks (adds or days > 0) is named. `board/route.int.test.ts`
  // holds both halves.
  return author.playbooksShared === 0 && author.adds === 0 ? { ...author, displayName: NO_ONE_IN_PARTICULAR } : author;
}

/**
 * The cities a person's PUBLISHED days touch, with how many of their days each.
 *
 * §15's "Knows" chips, and the reason they are derived rather than authored:
 * every chip is `citiesOfStops` over a day the profile also lists, so tapping
 * one and landing in Discover cannot produce a different set of days than the
 * number on the chip promised.
 */
export async function citiesKnownBy(userId: string): Promise<CityMatch[]> {
  const rows = await db.execute<{ city: string; days: number }>(sql`
    select city, count(*)::int as days
    from saved_days d, unnest(d.cities) as city
    where d.owner_id = ${userId} and d.visibility = ${SavedDayVisibility.enum.public}
      ${notDeleted}
      ${notModerated}
    group by city
    order by days desc, city asc
  `);
  return [...rows.rows].map((row) => ({ city: String(row.city), days: Number(row.days) }));
}

/** A city or country page: its slug, its display name, the stored values it gathers, and how many days. */
export type PlacePage = {
  kind: "city" | "country";
  slug: string;
  /** What the page calls the place: the most-used spelling, or the country's English name. */
  name: string;
  /** The stored city spellings this page gathers, most-used first. Empty for a country. */
  cities: string[];
  /** The ISO codes this page gathers. Empty for a city. */
  countries: string[];
  /**
   * Distinct published days that touch it — the same number `publishedDaysPage`
   * totals for `cities` / `countries`, which is what `placeIndexable` needs.
   */
  days: number;
  /**
   * The newest `published_at` among those days, or null when none carries
   * one: what the sitemap dates the page by (M53 part C). ISO strings order
   * as their instants do, so the newest is the lexicographic max.
   */
  newestPublishedAt: string | null;
};

// Grouped here rather than in SQL because the key is `slugify`'s, and a second
// spelling of it in Postgres would agree only until one of them changed. And
// one row per DAY, not a count per spelling: summing per-spelling counts counts
// a day carrying "Sao Paulo" and "São Paulo" twice, and the sitemap (which
// reads `days`) would then disagree with the page's `total` about whether the
// place clears `MIN_INDEXED_PLACE_DAYS`. Production is 155 published days on
// 2026-10-02, so reading the columns each one needs is cheap.
/**
 * Every place a published day touches, as the pages that list them.
 *
 * `cities` is free text, so spellings that slug alike ("São Paulo", "Sao
 * Paulo") are one page, named by the spelling most days use. Countries are ISO
 * codes and slug by their English name. A value with no slug has no page.
 */
export async function publishedPlaces(): Promise<PlacePage[]> {
  return placesOf(await readablePublishedDays());
}

/** A published day as the place and tag pages count it: its places, and the tags its description names. */
type PublishedDay = {
  id: string;
  cities: string[];
  countries: string[];
  named: readonly DescribedTag[];
  /** When it was published, or null when it carries no date: the sitemap's `lastmod` source. */
  publishedAt: string | null;
  /**
   * The stored `day_count`, as `lengthPredicate` reads it — not the floor
   * `parseSavedDayColumns` repairs it up to — so a length page's count and
   * its listing agree about which band a day is in.
   */
  dayCount: number;
};

/** Every published, unmoderated, undeleted day this server can read. */
async function readablePublishedDays(): Promise<PublishedDay[]> {
  const rows = await db.execute<{
    id: string;
    cities: string[];
    countries: string[];
    stops: unknown;
    visibility: string;
    author_kind: string;
    day_count: number;
    published_at: unknown;
  }>(sql`
    select d.id, d.cities, d.countries, d.stops, d.visibility, d.author_kind, d.day_count, d.published_at
    from saved_days d
    where d.visibility = ${SavedDayVisibility.enum.public}
      ${notDeleted}
      ${notModerated}
  `);
  return rows.rows.flatMap((row) => {
    const id = String(row.id);
    // A day `publishedDaysPage` cannot read is no card on the page, so it is no day here either.
    const readable = parseSavedDayColumns({
      savedDayId: id,
      stops: row.stops,
      visibility: row.visibility,
      authorKind: row.author_kind,
      dayCount: row.day_count,
    });
    if (readable === null) return [];
    return [
      {
        id,
        cities: row.cities,
        countries: row.countries,
        named: describeByTags(readable.stops)?.named ?? [],
        publishedAt: isoOf(row.published_at),
        dayCount: Number(row.day_count),
      },
    ];
  });
}

/** The later of two publish instants, either of which may be undated; undated loses to any date. */
function newerPublishedAt(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null || b <= a) return a;
  return b;
}

function placesOf(published: readonly PublishedDay[]): PlacePage[] {
  const gathered = new Map<
    string,
    { kind: PlacePage["kind"]; slug: string; days: Set<string>; uses: Map<string, number>; newest: string | null }
  >();
  const touch = (kind: PlacePage["kind"], slug: string, value: string, dayId: string, publishedAt: string | null) => {
    const key = `${kind}:${slug}`;
    let place = gathered.get(key);
    if (place === undefined)
      gathered.set(key, (place = { kind, slug, days: new Set(), uses: new Map(), newest: null }));
    place.days.add(dayId);
    place.uses.set(value, (place.uses.get(value) ?? 0) + 1);
    place.newest = newerPublishedAt(place.newest, publishedAt);
  };
  for (const day of published) {
    for (const city of new Set(day.cities)) {
      const slug = slugify(city);
      if (slug !== "") touch("city", slug, city, day.id, day.publishedAt);
    }
    for (const code of new Set(day.countries)) {
      const slug = countrySlug(code);
      if (slug !== null) touch("country", slug, code, day.id, day.publishedAt);
    }
  }

  return [...gathered.values()].map(({ kind, slug, days, uses, newest }) => {
    // Most-used first, ties by code point, so the name does not change between two builds of one library.
    const values = [...uses]
      .sort(([a, aUses], [b, bUses]) => bUses - aUses || (a < b ? -1 : a > b ? 1 : 0))
      .map(([value]) => value);
    return kind === "city"
      ? { kind, slug, name: values[0]!, cities: values, countries: [], days: days.size, newestPublishedAt: newest }
      : {
          kind,
          slug,
          name: countryName(values[0]!)!,
          cities: [],
          countries: values,
          days: days.size,
          newestPublishedAt: newest,
        };
  });
}

/**
 * A tag page (M42 D10): the tag, the city page it is narrowed to or null for
 * the whole library, the country page it is narrowed to or null, and how many
 * days its description names the tag in. A page exists for every combination a
 * published day matches — the lattice the sitemap lists — never for a
 * combination nothing matches.
 */
export type TagPage = {
  tag: DescribedTag;
  city: Pick<PlacePage, "slug" | "name" | "cities"> | null;
  country: Pick<PlacePage, "slug" | "name" | "countries"> | null;
  /** The number `publishedDaysPage` totals for the tag, which `placeIndexable` reads as for a place. */
  days: number;
  /** The newest `published_at` among those days, or null when none carries one: the sitemap's `lastmod`. */
  newestPublishedAt: string | null;
};

/** The city and country pages a set of published days touches, keyed by slug. */
function placeMaps(published: readonly PublishedDay[]): {
  cities: Map<string, NonNullable<TagPage["city"]>>;
  countries: Map<string, NonNullable<TagPage["country"]>>;
} {
  const places = placesOf(published);
  return {
    cities: new Map(
      places
        .filter((place) => place.kind === "city")
        .map(({ slug, name, cities: spellings }) => [slug, { slug, name, cities: spellings }]),
    ),
    countries: new Map(
      places
        .filter((place) => place.kind === "country")
        .map(({ slug, name, countries: codes }) => [slug, { slug, name, countries: codes }]),
    ),
  };
}

/** A day's city slugs and country slugs, each once — the two halves of every lattice node it matches. */
function latticeSlugs(day: PublishedDay): { cities: Set<string>; countries: Set<string> } {
  return {
    // Each slug once, so a day carrying two spellings of a city counts once there.
    cities: new Set(day.cities.map(slugify).filter((slug) => slug !== "")),
    countries: new Set(day.countries.map(countrySlug).filter((slug): slug is string => slug !== null)),
  };
}

/**
 * The tags with a global tag page (`/playbooks/tag/<tag>`): the lattice's
 * unscoped entries, each once. What a card's chips link by — `toDiscoverDay`
 * intersects the day's tags with this, so a chip is never text for a page
 * that exists nor a link to one that does not.
 *
 * Read once per list call, never per card, and under the same cache key as
 * `publicLibrary.ts`'s `publishedTagPages`, so in production every list on
 * one request shares one compute; outside production `libraryCached` runs
 * the read each time, as every other library read does.
 */
export async function globalPageTags(): Promise<readonly DescribedTag[]> {
  const pages = await libraryCached(["tags"], [LIBRARY_TAG], publishedTagPages);
  return [...new Set(pages.filter((page) => page.city === null && page.country === null).map((page) => page.tag))];
}

/**
 * Every tag page with a day on it: one per tag a published day's description
 * names (ADR-070 §4), and one per city page, country page, and country×city
 * pair and such a tag. A city is its page — every spelling that slugs alike —
 * named as its page names it; a country is its page the same way.
 */
export async function publishedTagPages(): Promise<TagPage[]> {
  const published = await readablePublishedDays();
  const { cities, countries } = placeMaps(published);
  const counted = new Map<string, TagPage>();
  const count = (
    tag: DescribedTag,
    city: TagPage["city"],
    country: TagPage["country"],
    publishedAt: string | null,
  ) => {
    const key = `${country?.slug ?? ""}:${city?.slug ?? ""}:${tag}`;
    const page = counted.get(key);
    if (page === undefined) counted.set(key, { tag, city, country, days: 1, newestPublishedAt: publishedAt });
    else {
      page.days += 1;
      page.newestPublishedAt = newerPublishedAt(page.newestPublishedAt, publishedAt);
    }
  };
  for (const day of published) {
    const { cities: slugs, countries: countrySlugs } = latticeSlugs(day);
    for (const tag of day.named) {
      count(tag, null, null, day.publishedAt);
      for (const slug of slugs) count(tag, cities.get(slug)!, null, day.publishedAt);
      for (const slug of countrySlugs) count(tag, null, countries.get(slug)!, day.publishedAt);
      for (const slug of slugs)
        for (const country of countrySlugs) count(tag, cities.get(slug)!, countries.get(country)!, day.publishedAt);
    }
  }
  return [...counted.values()];
}

/**
 * A length page: one band of Discover's length filter, the city page it is
 * narrowed to or null, the country page it is narrowed to or null, and how
 * many days fall in the band there. Like the tag lattice, a page exists for
 * every combination a published day matches and for none it does not.
 */
export type LengthPage = {
  band: NamedLengthBand;
  city: TagPage["city"];
  country: TagPage["country"];
  /** The number `publishedDaysPage` totals for the band, which `placeIndexable` reads as for a place. */
  days: number;
  /** The newest `published_at` among those days, or null when none carries one: the sitemap's `lastmod`. */
  newestPublishedAt: string | null;
};

/**
 * Every length page with a day on it: each published day counts once in its
 * band for the whole library, each city page and country page it touches,
 * and each country×city pair it matches — the tag lattice's four scopes,
 * counted by `publishedTagPages`' membership rules.
 */
export async function publishedLengthPages(): Promise<LengthPage[]> {
  const published = await readablePublishedDays();
  const { cities, countries } = placeMaps(published);
  const counted = new Map<string, LengthPage>();
  const count = (
    band: NamedLengthBand,
    city: LengthPage["city"],
    country: LengthPage["country"],
    publishedAt: string | null,
  ) => {
    const key = `${country?.slug ?? ""}:${city?.slug ?? ""}:${band}`;
    const page = counted.get(key);
    if (page === undefined) counted.set(key, { band, city, country, days: 1, newestPublishedAt: publishedAt });
    else {
      page.days += 1;
      page.newestPublishedAt = newerPublishedAt(page.newestPublishedAt, publishedAt);
    }
  };
  for (const day of published) {
    const band = lengthBandOf(day.dayCount);
    if (band === null) continue;
    const { cities: slugs, countries: countrySlugs } = latticeSlugs(day);
    count(band, null, null, day.publishedAt);
    for (const slug of slugs) count(band, cities.get(slug)!, null, day.publishedAt);
    for (const slug of countrySlugs) count(band, null, countries.get(slug)!, day.publishedAt);
    for (const slug of slugs)
      for (const country of countrySlugs) count(band, cities.get(slug)!, countries.get(country)!, day.publishedAt);
  }
  return [...counted.values()];
}

/**
 * A country×city page: one city's days inside one country — the city page
 * narrowed to the days that also touch the country, so a city name that
 * exists in two countries (Cambridge, Springfield) is two pages, not one.
 */
export type CountryCityPage = {
  country: NonNullable<TagPage["country"]>;
  city: NonNullable<TagPage["city"]>;
  /** The number `publishedDaysPage` totals for the pair, which `placeIndexable` reads as for a place. */
  days: number;
  /** The newest `published_at` among those days, or null when none carries one: the sitemap's `lastmod`. */
  newestPublishedAt: string | null;
};

/**
 * Every country×city pair a published day matches: the day's cities include
 * the city AND its countries include the country. Array-membership on both
 * sides, not a per-stop pairing — the same rule the listing filter applies,
 * so the count and the page cannot disagree; a day touching two countries
 * counts under both, as it is listed under both.
 */
export async function publishedCountryCityPages(): Promise<CountryCityPage[]> {
  const published = await readablePublishedDays();
  const { cities, countries } = placeMaps(published);
  const counted = new Map<string, CountryCityPage>();
  for (const day of published) {
    const { cities: slugs, countries: countrySlugs } = latticeSlugs(day);
    for (const slug of slugs) {
      for (const country of countrySlugs) {
        const key = `${country}:${slug}`;
        const page = counted.get(key);
        if (page === undefined)
          counted.set(key, {
            country: countries.get(country)!,
            city: cities.get(slug)!,
            days: 1,
            newestPublishedAt: day.publishedAt,
          });
        else {
          page.days += 1;
          page.newestPublishedAt = newerPublishedAt(page.newestPublishedAt, day.publishedAt);
        }
      }
    }
  }
  return [...counted.values()];
}

/**
 * Published days for a place or an author, top first, one offset page.
 *
 * `matchPredicate` with a reader who owns nothing and `publishedOnly`, so the
 * rows are exactly what a stranger can open, and `toDiscoverDay`, so each is
 * the card Discover would show. Offset paging, unlike `discoverPage`'s keyset:
 * a place page is addressed by `?page=N`, which a crawler follows as a link.
 * `total` is 0 for a page past the end. A `tag` keeps the days whose
 * description names it: a tag page, or a city's. `sort` is for the test that
 * holds `orderBy` and `rankKeys` to one order; every page is top.
 */
export async function publishedDaysPage(
  filter: PublishedDaysFilter,
  page: { limit: number; offset: number },
): Promise<{ days: DiscoverDay[]; total: number }> {
  const query = publishedDaysQuery(filter);
  // Every match is read and paged here, not by `limit`/`offset`: a row
  // `toDiscoverDay` cannot read, or whose description does not name the tag,
  // is dropped, and counting rows in SQL would then disagree with the cards
  // and leave a page short. A library of a few hundred days is cheap to read
  // whole, which a tag page does.
  const rows = await db.execute<DiscoverRow>(sql`
    select ${discoverColumns}, ${matchedCount(query)}::int as matched_count
    from saved_days d ${SAVED_DAY_COVER_JOIN} ${SAVED_DAY_RANK_JOIN}
    where ${matchPredicate(query)}
    order by ${orderBy(query.sort)}
  `);
  // One lattice read for the whole page, so every card agrees on which chips
  // link — shared with the tag pages' nav through the cache.
  const pageTags = await globalPageTags();
  const cards = rows.rows.map((row) => discoverCard(row, query.cities, null, pageTags));
  return pageOfPublishedDays(cards, query, filter, page);
}
