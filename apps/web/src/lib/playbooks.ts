import { z } from "zod";
import { ActivityTag, ActivityTagDescribed, Money, SavedDayAuthorKind, TimeWindow, TripCover } from "@tc/contracts";
import { CityMatch } from "@/lib/cities";

// The wire shapes of the public library's three read endpoints (M11b PR3):
// `GET /api/playbooks` (Discover), `GET /api/playbooks/board` (leaderboard)
// and `GET /api/playbooks/profile/:userId`. Defined ONCE and read from both
// sides — the routes validate what they are about to send, `apiClient` parses
// what it received.
//
// **Where these really belong is `packages/contracts`**, and this file is here
// for exactly the reason `lib/cities.ts` gives for `CityMatch`: M11b's
// contracts step was its own reviewed PR (AGENTS.md: "a contract change is its
// own reviewed step before dependent feature work continues") and it has
// already landed, so adding schemas to it from the ROUTE PR is the drift that
// rule exists to stop. Flagged here rather than done quietly, and the two
// files should be promoted together — the shapes below are deliberately plain
// so that promotion is a cut and paste.

/**
 * §15's four sorts. M11b shipped the first and last; `highest-rated` and
 * `most-reviewed` waited for M12's reviews table, because a sort over data that
 * does not exist is a control that does nothing (project rule 2).
 *
 * `highest-rated` orders on `saved_days.rating` descending with unrated days
 * LAST and `review_count` breaking ties — a 5.0 from one review should not sit
 * above a 4.9 from forty only by accident of the tie-break. `most-reviewed` is
 * `review_count` descending. Both after the matched-city count, like the others.
 */
export const DiscoverSort = z.enum(["top", "most-added", "highest-rated", "most-reviewed", "newest"]);
export type DiscoverSort = z.infer<typeof DiscoverSort>;

/**
 * `Everyone / Yours / Saved` — a SCOPE on this one page, never a second page
 * (§15's R5, and the milestone's "your own library is a filter on this page").
 *
 *   * `everyone` — a superset: every published day, PLUS every day of your own,
 *     published or not. Mitchell, 2026-09-01: *"Everyone tab for playbooks
 *     should also include my trips, it's an 'Everyone' superset"*. Before that
 *     it was public-only, so `Yours` could show a private day that `Everyone`
 *     did not — a segment whose widest option was not the widest set.
 *   * `yours` — days you authored, **published or not**. This is the only place
 *     a private day of yours appears in Discover, and it is what makes the
 *     scope segment a replacement for a separate library page rather than a
 *     narrowing of the public one.
 *   * `saved` — days you have TAKEN: the adds ledger, keyed on `added_by`.
 *     There is no bookmark table and inventing one is M12-shaped, so "saved"
 *     is answered from the record of what you actually did with a day. The UI
 *     labels it in those words rather than as a wishlist it is not.
 */
export const DiscoverScope = z.enum(["everyone", "yours", "saved"]);
export type DiscoverScope = z.infer<typeof DiscoverScope>;

/**
 * *Yours*, narrowed to the days you have published or the ones you have not
 * (Mitchell, 2026-11-16: *"there's no way to filter on private vs public
 * notebooks. There should be a filter when on yours tab to filter on
 * public/private/all"*).
 *
 * **A question about *Yours* only.** Under *Everyone* every day but your own is
 * public, and under *Saved* every day is someone's you took, so "private"
 * there would mean a sliver nobody asked for. The server ignores it under any
 * other scope (`visibilityPredicate`), and Discover offers it on *Yours* alone.
 * `all` asks nothing.
 */
export const YoursVisibility = z.enum(["all", "public", "private"]);
export type YoursVisibility = z.infer<typeof YoursVisibility>;

/**
 * The season a day belongs to — Discover's coarse "when is this good for"
 * filter, replacing the month dropdown that stood here.
 *
 * **Derived from a month, never stored.** Mitchell, 2026-09-01: *"Search should
 * also be season (Spring, Summer, Winter, Fall) and automatically bucket that
 * from the month it was first cloned from (no db just do a lookup for now)"* —
 * so this is a pure lookup over the one month a saved day actually carries
 * (`created_at`, the month it was lifted out of its source trip), and no column
 * is added to hold it. When a saved day gains a real "the month the source trip
 * ran" field, `seasonOfMonth` is the only thing that has to be re-pointed.
 *
 * Meteorological buckets, northern hemisphere: the library is invite-only and
 * its whole demo corpus is Japan, so a single hemisphere is the honest reading
 * rather than a fake-global one. Spelled "fall" rather than "autumn" because
 * that is the word the request used and the rest of the product's copy is
 * en-US.
 */
export const Season = z.enum(["spring", "summer", "fall", "winter"]);
export type Season = z.infer<typeof Season>;

/** 1-12, the way `extract(month from ...)` and `Date#getUTCMonth() + 1` count. */
export const SEASON_MONTHS: Record<Season, readonly number[]> = {
  spring: [3, 4, 5],
  summer: [6, 7, 8],
  fall: [9, 10, 11],
  winter: [12, 1, 2],
};

export const SEASON_LABELS: Record<Season, string> = {
  spring: "Spring",
  summer: "Summer",
  fall: "Fall",
  winter: "Winter",
};

/**
 * Which season a 1-12 month falls in, or null for anything that is not a month.
 *
 * Total over the twelve real months by construction — the lookup is built from
 * `SEASON_MONTHS`, so a bucket edit cannot leave a month homeless the way a
 * hand-written switch could.
 */
const MONTH_TO_SEASON: ReadonlyMap<number, Season> = new Map(
  (Object.entries(SEASON_MONTHS) as [Season, readonly number[]][]).flatMap(([season, months]) =>
    months.map((month) => [month, season] as const),
  ),
);

export function seasonOfMonth(month: number | null | undefined): Season | null {
  if (month === null || month === undefined) return null;
  return MONTH_TO_SEASON.get(month) ?? null;
}

/** The season an instant (a saved day's `createdAt`) falls in, read in UTC. */
export function seasonOfInstant(iso: string): Season | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  return seasonOfMonth(at.getUTCMonth() + 1);
}

/**
 * What a day costs each person, in bands rather than a slider — four ranges
 * over the sum of its priced stops (SPEC §15's "budget per person").
 *
 * The sum is per person because every price in it is and a saved day carries
 * no people to multiply by (ADR-060 decision 7). Between 2026-09-01 and M19
 * this docstring said "TOTAL", because nothing yet said what a price meant.
 * The control never changed: same edges, same `?budget=` values.
 *
 * Four bands, not three: Mitchell, Vercel toolbar comment on `/playbooks` at
 * 411px with the budget `<select>` selected (2026-09-01): *"the default
 * budget options are pretty unrealistic, let's make them sub 200, sub 500,
 * sub 1000 and above 1000."* His four numbers are EDGES, not four independent
 * "cheaper than N" thresholds — a `<select>`'s options have to be mutually
 * exclusive or a day could match two of them at once, so this reads the
 * request as: under $200; $200-$500; $500-$1,000; over $1,000. Flagged here
 * rather than assumed silently — if he actually meant four overlapping
 * "at most N" toggles, that is a different control (checkboxes, not a
 * `<select>`) and this needs to be redone, not just relabeled.
 *
 * Named for the range each one covers, not its position. `under`/`mid`/`over`
 * cannot hold a fourth member without one of the three names starting to mean
 * something else depending on how many bands exist that day — and a `mid`
 * that silently became "$500-$1,000" instead of the old "$50-$150" is exactly
 * the kind of link rot a saved/shared `?budget=mid` URL should not suffer
 * quietly. Because these are new strings, an old link's `mid` no longer
 * parses as anything: `BudgetBand.catch("any")` in
 * `app/api/playbooks/route.ts` turns it into `any`, which is the right
 * fallback for a stale value — the widest scope, not a wrong answer.
 *
 * The thresholds are minor units and are compared WITHIN one currency: a
 * response carries `budgetCurrency`, the single currency every matched day
 * agrees on, or null when they do not. ADR-008 makes currency trip-level and a
 * saved day is lifted out of one trip, so in practice a result set is
 * single-currency; when it is not, the filter hides rather than comparing two
 * numbers that are not comparable.
 */
/**
 * **How long a Playbook is, in bands** — Discover's length filter (M23).
 *
 * Mitchell, 2026-09-19: *"We also need to be able to search and filter by
 * length, 1, 3, 5 or 7+ days"*, read as EDGES of mutually exclusive bands
 * rather than four independent "at most N" thresholds — a `<select>`'s options
 * have to be mutually exclusive or a Playbook matches two at once, which is the
 * same reading `BudgetBand` below took of his four budget numbers and the same
 * flag is worth raising: if he meant overlapping toggles, that is a different
 * control (checkboxes) and this needs redoing rather than relabelling.
 *
 * Confirmed with him on 2026-09-19 as **1 / 2-3 / 4-6 / 7+**, which keeps "7+"
 * literal and lets 5 fall inside 4-6. Every length from 1 upwards lands in
 * exactly one band, so nothing is unfindable by length — the failure the
 * literal "exactly 1, 3, 5 or 7+" reading would have had, where a 2-day
 * Playbook matched no option at all.
 *
 * Named for the range each covers rather than its position, for the reason
 * `BudgetBand` spells out at length: a `mid` that silently changes meaning when
 * a fifth band appears is exactly the link rot a saved `?length=` URL should
 * not suffer quietly.
 *
 * **This is the one Discover filter that is a real SQL predicate over a
 * column.** The budget band cannot be — a total is a sum over `stops`, the
 * jsonb ADR-029 says is never queried into, so it is applied in application
 * code to an already-truncated candidate window. `day_count` is a column, so
 * length filters in SQL beside the city containment, and its chip counts and
 * its page can never come apart (KI-2026-08-31).
 */
export const LengthBand = z.enum(["any", "one", "two-three", "four-six", "seven-plus"]);
export type LengthBand = z.infer<typeof LengthBand>;

/**
 * The inclusive `[min, max]` day range each band covers, or null for "any".
 *
 * One table, read by the SQL predicate and by the control's labels alike, so
 * neither can drift from the other. `null` as an upper edge means unbounded.
 */
export const LENGTH_BAND_RANGE: Record<Exclude<LengthBand, "any">, [number, number | null]> = {
  one: [1, 1],
  "two-three": [2, 3],
  "four-six": [4, 6],
  "seven-plus": [7, null],
};

/** The rendered words, spelled once so no caller hand-cases them. */
export const LENGTH_BAND_LABELS: Record<LengthBand, string> = {
  any: "Any length",
  one: "1 day",
  "two-three": "2-3 days",
  "four-six": "4-6 days",
  "seven-plus": "7+ days",
};

/** A band that names a length, every one but `any`: what a length page is about. */
export type NamedLengthBand = Exclude<LengthBand, "any">;

/** The named bands in the filter's own order, shortest first. */
export const NAMED_LENGTH_BANDS: readonly NamedLengthBand[] = ["one", "two-three", "four-six", "seven-plus"];

/**
 * The band a stored `day_count` falls in, read off `LENGTH_BAND_RANGE` so the
 * length pages count exactly the set `lengthPredicate` lists; null below 1,
 * which no row holds (`day_count` defaults to 1) but which no band covers.
 */
export function lengthBandOf(dayCount: number): NamedLengthBand | null {
  return (
    NAMED_LENGTH_BANDS.find((band) => {
      const [min, max] = LENGTH_BAND_RANGE[band];
      return dayCount >= min && (max === null || dayCount <= max);
    }) ?? null
  );
}

/**
 * §15's fourth filter: a minimum average rating (M12 D9).
 *
 * A real SQL predicate (`d.rating >= X`), like the length band, so it narrows
 * before the candidate window truncates. Any floor above `any` excludes unrated
 * days — "4+ stars" is a claim about ratings a day does not have. The values
 * are the strings that travel in `?rating=`.
 */
export const RATING_FLOORS = ["any", "3", "4", "4.5"] as const;
// The order above is the order the filter offers them in. Read it from here,
// not from `RatingFloor.options`: zod 4 keeps an enum's values as the keys of
// an object, and JavaScript lists integer-like keys first — so `.options`
// reads `["3", "4", "any", "4.5"]`.
export const RatingFloor = z.enum(RATING_FLOORS);
export type RatingFloor = z.infer<typeof RatingFloor>;

/** The minimum each floor admits, inclusive. One table for the predicate and the labels. */
export const RATING_FLOOR_MIN: Record<Exclude<RatingFloor, "any">, number> = {
  "3": 3,
  "4": 4,
  "4.5": 4.5,
};

export const RATING_FLOOR_LABELS: Record<RatingFloor, string> = {
  any: "Any rating",
  "3": "3+ stars",
  "4": "4+ stars",
  "4.5": "4.5+ stars",
};

export const BudgetBand = z.enum(["any", "under200", "200to500", "500to1000", "over1000"]);
export type BudgetBand = z.infer<typeof BudgetBand>;

/** The three band edges, in minor units. $200 / $500 / $1,000 at 2-decimal currencies. */
export const BUDGET_BAND_EDGES = { twoHundred: 20_000, fiveHundred: 50_000, oneThousand: 100_000 } as const;

/**
 * `any` accepts a day with no priced stops at all; the other four do not.
 *
 * `amountMinor` is what a day costs each (`SavedDayFacts.totalCost`) — see
 * `BudgetBand` above.
 *
 * Each band's lower edge is inclusive and its upper edge is exclusive, and
 * the top band is open-ended — the ordinary "$X+" reading a price filter
 * gets (an Amazon-style price-range control, not a mathematician's closed
 * interval): a day priced at exactly $200 lands in `200to500`, not
 * `under200`, and a day at exactly $1,000 lands in `over1000`, not
 * `500to1000`. That makes the label on the top option ("Over $1,000") a hair
 * loose at the boundary itself — an exactly-$1,000 day is not literally
 * "over" — which is the same trade every "$1,000+" filter anywhere makes.
 * Pinned by tests at all three edges so which side a boundary falls on is a
 * decision on record, not an accident of `<`/`<=` in one line.
 */
export function inBudgetBand(band: BudgetBand, amountMinor: number | null): boolean {
  if (band === "any") return true;
  if (amountMinor === null) return false;
  if (band === "under200") return amountMinor < BUDGET_BAND_EDGES.twoHundred;
  if (band === "200to500") {
    return amountMinor >= BUDGET_BAND_EDGES.twoHundred && amountMinor < BUDGET_BAND_EDGES.fiveHundred;
  }
  if (band === "500to1000") {
    return amountMinor >= BUDGET_BAND_EDGES.fiveHundred && amountMinor < BUDGET_BAND_EDGES.oneThousand;
  }
  return amountMinor >= BUDGET_BAND_EDGES.oneThousand; // over1000, the only band left standing
}

/**
 * How many of day one's stops a Discover card is sent. The card draws the
 * rows that fit, whole (Mitchell, 2026-10-21: not just the design's
 * `dc.html:5795` `slice(0, 3)`): on the landing sea, the room its cell leaves;
 * anywhere else, the room its grid row leaves, never fewer than three, and
 * the rows never make a card taller (`DiscoverCard`). This is a bound on the
 * payload rather than the row count.
 * Twelve is more than any card has room for (no public library day has more
 * than eight stops), while a page of 24 cards stays ~20 KB at typical title
 * lengths, and a 200-item public-API page at most ~0.5 MB with every title at
 * its 200-character limit.
 */
export const DISCOVER_PREVIEW_STOPS = 12;

/**
 * One Discover card. Deliberately NOT a `SavedDay`.
 *
 * A card shows derived facts — how many stops, the window they span, what the
 * whole day costs, which of its cities the query matched — and never the stops
 * themselves, which are the heavy half of a `SavedDay` and are what the shared
 * day route exists to show. Sending 30 days' stop arrays to render 30 summary
 * cards would be sending the whole library on every keystroke. The one
 * exception is `preview`: at most `DISCOVER_PREVIEW_STOPS` stops, each cut
 * down to the two strings the card draws.
 */
export const DiscoverDay = z.object({
  savedDayId: z.string().guid(),
  ownerId: z.string().min(1),
  /**
   * What the card calls the owner: first name and last initial, or their
   * handle (`publicNameFor`; Mitchell, 2026-10-02). Resolved by the server,
   * which reads `users`; the card prints it and never derives one from
   * `ownerId`. **Not on the public API** — `public-api/discover.ts` drops it.
   */
  ownerDisplayName: z.string().min(1),
  name: z.string().min(1),
  /** Every city the day touches, in the day's own time order (`citiesOfStops`). */
  cities: z.array(z.string().min(1)),
  /**
   * The subset of `cities` the query asked for — what the card fills in rather
   * than outlining, and what the per-card line ("Kyoto matched · also Osaka")
   * is built from. Empty on an unfiltered browse, where nothing was asked for.
   */
  matchedCities: z.array(z.string().min(1)),
  stopCount: z.number().int().nonnegative(),
  /**
   * How many days this Playbook spans (M23). `1` for every Playbook saved
   * before that milestone, and still the ordinary case.
   *
   * On the CARD because Discover is where somebody decides which of thirty
   * Playbooks to open, and "this is three days, not one" changes that decision
   * more than anything else on the card does — it is also the number "Add to
   * trip" is about to act on, and link 4's rule is that a surface states that
   * before it acts.
   */
  dayCount: z.number().int().min(1),
  /** First stop's start to last stop's end; null when no stop carries a time, and null for any Playbook over one day (ADR-048). */
  window: TimeWindow.nullable(),
  /**
   * The card's stop rows (M27 link 10; `dc.html:2645`, built at `dc.html:5795`):
   * the first `DISCOVER_PREVIEW_STOPS` stops of the Playbook's FIRST day, each
   * as its start time and title — nothing else, because nothing else is drawn.
   * The card shows the rows that fit, whole, without growing; three were sent
   * until M51 part 9, which widened the public API's `maxItems` with it
   * (`docs/contracts/CHANGELOG.md`).
   *
   * Day one for every Playbook, one day or several — the design's own rule
   * (*"Previews everywhere else show one day — for a multi-day Playbook that is
   * day one"*) and Mitchell's for link 10: the two kinds look the same. The
   * card already says "3 days" on its facts line; the rows do not re-say it.
   * No "+N more" line either: the design draws none, and `stopCount` is on
   * the line above.
   *
   * `start` is the stored 24-hour `HH:MM`, formatted at render
   * (`toClockLabel`); null for a stop with no time, which renders an empty
   * time cell as the shared-day list does.
   */
  preview: z
    .array(z.object({ title: z.string(), start: z.string().nullable() }))
    .max(DISCOVER_PREVIEW_STOPS),
  /**
   * Sum of the day's priced stops; null when nothing is priced or currencies
   * disagree. What the day costs EACH: the prices are per person and a saved
   * day has no people (ADR-060 decision 7), so the card prints it with "each".
   *
   * **This wire field was `budgetPerPerson` and renamed here on pull request
   * 104** (Mitchell, 2026-09-01: *"just show total cost there"*). `DiscoverDay`
   * is a local response shape, not `packages/contracts`, so invariant 5's
   * contract protocol does not apply and there is no changelog entry to write —
   * but the rename is still a wire break, so: an old client would find no
   * `budgetPerPerson` on the response and simply render no money line, because
   * `DiscoverCard` guards on the field being non-null. Nothing persists a
   * `DiscoverDay` — no storage, no cache, no fixture, no external reader; the
   * only producer is `server/library/playbooks.ts` and the only consumer is
   * `DiscoverCard`, both shipped together — so no stored row carries the old
   * key and there is no reader to keep an alias for.
   */
  totalCost: Money.nullable(),
  adds: z.number().int().nonnegative(),
  /**
   * The average of the day's visible reviews, or null when it has none — the
   * denormalised `saved_days.rating` (M12 link 2), read as stored.
   */
  rating: z.number().min(1).max(5).nullable(),
  reviewCount: z.number().int().nonnegative(),
  visibility: z.enum(["private", "public"]),
  /**
   * Who wrote the day (see `SavedDayAuthorKind` in `@tc/contracts`). Carried
   * as data; no screen renders it (ADR-041 decision 5, amended 2026-10-03).
   */
  authorKind: SavedDayAuthorKind,
  sourceTripName: z.string().min(1),
  createdAt: z.string(),
  publishedAt: z.string().nullable(),
  /** Whether the signed-in reader authored it — decides the "Yours" badge. */
  isMine: z.boolean(),
  /**
   * The cover its author picked (M37 part 5), or null. The stored choice and
   * its credit, LEFT JOINed into the same read; a card never asks Unsplash
   * anything. Defaulted, so a card from before it parses as "no cover".
   */
  cover: TripCover.nullable().default(null),
  /**
   * What kind of day it is, by ADR-070's rule (`describeByTags`, M42 D8), or
   * null when too few of its stops are tagged to say. Worked out by the server
   * from the stops on every read, never stored. Defaulted, as `cover` is.
   */
  description: z.string().nullable().default(null),
  /** The categories its stops carry, most used first (`describedTags`): the card's tag chips. */
  tags: z.array(ActivityTag).default([]),
  /**
   * The tags its description names (`describeByTags`), which are the tag
   * pages it is on (ADR-070 §4; Discover's tag filter reads `tags`): the chips that link to a
   * page. A chip outside this would lead to a page without the day on it,
   * or to none. **Not on the public API** — `public-api/discover.ts` drops it.
   */
  namedTags: z.array(ActivityTagDescribed).default([]),
  /**
   * The day's tags with a global tag page (`/playbooks/tag/<tag>`): the chips
   * that link. Derived from the published lattice, not from what the
   * description names — a day of meals with one bar links its Drinks chip
   * when some published day names Drinks, even though this day is on no
   * Drinks page. A tag with no page (today Lodging, Ticketed, Sports) stays
   * text, so a chip never leads to a 404. Public days only, as `namedTags`:
   * a private day's chips stay text. **Not on the public API** either —
   * `public-api/discover.ts` drops it with `namedTags`.
   */
  linkedTags: z.array(ActivityTagDescribed).default([]),
});
export type DiscoverDay = z.infer<typeof DiscoverDay>;

export const DiscoverResponse = z.object({
  days: z.array(DiscoverDay),
  /**
   * Cities present in the RESULT SET but absent from the query, with counts —
   * §15's sibling chips, "one tap to add".
   *
   * The count is **"days in these results that also touch this city"**, and
   * deliberately not "days this chip would add". It used to claim the latter,
   * which was wrong twice over: city matching is containment, so adding a city
   * WIDENS the match rather than narrowing it; and the count came from a SQL
   * `group by` that could not carry the budget band, so with a band on it
   * counted a strictly larger set than the page showed (KI-2026-08-31). It is
   * now derived from the same in-band days `days` is sliced out of.
   *
   * Counted over every day that matched and fell in the band, not just the ones
   * that fit on the page — bounded, like the band itself, by the ranked
   * candidate window `truncated` reports on.
   *
   * On an empty query this is the "busy right now" row instead: the busiest
   * cities among those results, which is the same question with no subtraction
   * to do.
   */
  siblings: z.array(CityMatch),
  /** The single currency every matched day agrees on, or null (see `BudgetBand`). */
  budgetCurrency: z.string().nullable(),
  /**
   * True when the ranked candidate window was full, so the budget/season filters
   * ran over a prefix of the matches rather than all of them. Surfaced rather
   * than hidden: a filtered count that silently means "of the first 200" is a
   * number the page cannot stand behind.
   */
  truncated: z.boolean(),
  /**
   * How many days THIS query matches — every filter applied — as opposed to
   * how many fit on the page (`days.length`, at most 24). The results sentence
   * states this number (§33.2, `128 shared days`); it read `days.length` until
   * KI-2026-09-23-h, so a library of 148 said "24 shared days".
   *
   * Exact whenever `matchCountExact` is true. It is false in exactly one case:
   * the candidate window was full AND a budget band or a tag is on. Both are
   * applied in application code over that window (a day's total and its
   * description are both read off jsonb stops, ADR-029), so the matching days
   * past it cannot be counted, and this is then a floor — the matching days
   * within the window — not a total.
   */
  //
  // OPTIONAL, like `TripSummary.startDate`'s `.default(null)`: a body from a
  // server one deploy behind has neither field, and a required one would turn
  // Discover into its error state for the length of a rollout. Absent, the
  // screen falls back to the page size it stated before (`resultsSentence`).
  matchCount: z.number().int().nonnegative().optional(),
  /** False when `matchCount` is a floor rather than a total — see above. */
  matchCountExact: z.boolean().optional(),
  /**
   * How many Playbooks are published across the WHOLE library, ignoring every
   * filter on this query. Playbooks, not days: since M23 a Playbook is a
   * sequence, and a three-day one counts once (KI-2026-09-25-a).
   *
   * It exists for one control: the leaderboard link. *"Who shares the most"*
   * over a library nobody has shared anything into ranks an empty column, so
   * the link is withheld until there is something to rank (Mitchell,
   * 2026-09-01). Deliberately not derived from `days` — that list is filtered,
   * and a Hakone query returning nothing does not mean nobody shares.
   */
  sharedPlaybookCount: z.number().int().nonnegative(),
  /**
   * The `?after=` of the next page — the last card's id — or null on the last
   * page (M42 part 5). Defaulted, as `cover` is, for a body from a server one
   * deploy behind, which had no next page.
   */
  nextCursor: z.string().nullable().default(null),
});
export type DiscoverResponse = z.infer<typeof DiscoverResponse>;

/**
 * Discover's length filter from a query's repeated `?length=`: the bands
 * asked for, a day in ANY of them matching (a day has one length). None is no
 * filter, which is also what an unknown value, and the `any` older links
 * carry, reads as.
 *
 * Always in one fixed order with repeats dropped, as `parseTags` is, so one
 * search has one spelling: it is a cache key and a URL.
 */
export function parseLengths(values: readonly string[]): NamedLengthBand[] {
  return NAMED_LENGTH_BANDS.filter((band) => values.includes(band));
}

/**
 * Discover's tag filter (M42 D10) from a query's repeated `?tag=`: a day
 * matches when its card shows ALL of them (Mitchell, 2026-12-31), so each one
 * narrows the list. Never Ticketed or Lodging, which no card counts (ADR-070 §2).
 */
export function parseTags(values: readonly string[]): ActivityTagDescribed[] {
  return ActivityTagDescribed.options.filter((tag) => values.includes(tag));
}

/**
 * One person, as the leaderboard and the author strip see them.
 *
 * **Derived, never authored** (§15's public profiles). Every number here is
 * computed from that person's days and the adds ledger, so a profile cannot
 * disagree with Discover — there is no public user record to fall out of sync
 * with, and adding one is explicitly not needed.
 */
export const PublicAuthor = z.object({
  userId: z.string().min(1),
  /**
   * What to call them: first name and last initial from the name they chose or
   * signed in with, else their handle — never the address (`publicNameFor`;
   * Mitchell, 2026-10-02, which retired the handle-only rule). "A traveler"
   * for a profile with nothing on it (`publicAuthor`).
   */
  displayName: z.string().min(1),
  /**
   * How many PLAYBOOKS this author has published — **not how many days**. A
   * private Playbook is not "shared".
   *
   * Called `daysShared` until KI-2026-09-19-c. The old name predated M23, when a
   * Playbook was exactly one day and the two counts were the same number; once
   * a Playbook became a sequence, a three-day Playbook still added one, and
   * every surface rendering it read "1 day shared" over a Playbook three days
   * long — the `budgetPerPerson` defect class, a name asserting a semantic the
   * computation does not have. The name now says what the SQL counts
   * (published `saved_days` rows), so the noun is no longer decided by each
   * renderer.
   */
  playbooksShared: z.number().int().nonnegative(),
  /**
   * Ledger rows against this person's days — "how often their days were added".
   * Counted from `saved_day_adds`, never from the denormalised counter, so the
   * board ranks on the ledger and nothing else.
   */
  adds: z.number().int().nonnegative(),
  /**
   * Visible reviews across this person's published days (M12 link 5) — the sum
   * of those days' `review_count`.
   */
  reviewsReceived: z.number().int().nonnegative(),
  /**
   * The average over every one of those reviews, or null with none: weighted
   * by each day's `review_count`, so it is the mean of the reviews and not a
   * mean of per-day means that a one-review day would skew.
   */
  averageRating: z.number().min(1).max(5).nullable(),
});
export type PublicAuthor = z.infer<typeof PublicAuthor>;

export const LeaderboardResponse = z.object({
  /** Ranked by `adds` descending. Your own row is in place, never lifted. */
  authors: z.array(PublicAuthor),
  /**
   * Which row is yours, so the page can tint it without knowing your id. `null`
   * for a reader with no account (ADR-061), who has no row.
   */
  meUserId: z.string().min(1).nullable(),
});
export type LeaderboardResponse = z.infer<typeof LeaderboardResponse>;

export const PublicProfileResponse = z.object({
  author: PublicAuthor,
  /** Cities this person's published days touch, with how many of their days each. */
  knows: z.array(CityMatch),
  /** Their published days, newest first — the same card shape Discover renders. */
  days: z.array(DiscoverDay),
});
export type PublicProfileResponse = z.infer<typeof PublicProfileResponse>;

/**
 * The cities a search names: trimmed, blanks dropped, duplicates collapsed.
 * One rule for `GET /api/playbooks` and the Discover page, so the server's
 * first paint is the answer the API would give for the same URL.
 */
export function normalizeCities(raw: readonly string[]): string[] {
  return [...new Set(raw.map((c) => c.trim()).filter((c) => c !== ""))];
}
