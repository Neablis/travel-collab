"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Heading } from "@/components/ui/heading";
import { Popover } from "@/components/ui/popover";
import { Sheet } from "@/components/ui/sheet";
import { Text } from "@/components/ui/text";
import { UnderlineTabs } from "@/components/ui/underline-tabs";
import { cn } from "@/lib/cn";
import { PHONE_TOUCH } from "@/components/ui/button";
import { useSessionUser } from "@/components/account/useSessionUser";
import { searchPlaybooks, type ApiResult } from "@/lib/apiClient";
import type { BudgetBand, DiscoverResponse, DiscoverScope, DiscoverSort } from "@/lib/playbooks";
import {
  FILTER_DEFS,
  activeFilterCount,
  chipLabel,
  clearedFilters,
  filtersLabel,
  rowFilters,
  type FilterDef,
  type FilterOption,
  type FilterState,
} from "./discoverFilters";
import { PlaceSearch, type PlacePick } from "@/components/places/PlaceSearch";
import { track } from "@/lib/analytics";
import { DISCOVER_URL_DEFAULTS, discoverQueryString, parseDiscoverQuery, type DiscoverUrlState } from "./discoverUrl";
import { DiscoverCard, discoverSizes } from "./DiscoverCard";
import { DiscoverDaysSkeleton, DiscoverIntro } from "./DiscoverSkeleton";
import { LibraryMoved, SyncFailure } from "./ReadStates";
import { useLibraryRead } from "./useLibraryRead";
import { PlaybookAskButton, PlaybookAssistant } from "@/components/assistant/BeyondTripAssistant";

// Discover (M11b link 5) — the route that REPLACES the inert `/playbooks`
// shell, not one that re-points it.
//
// §15's four sorts and §35.5's three filters are all here since M12 link 5:
// `highest-rated`, `most-reviewed` and the rating floor waited for
// `saved_days.rating` and `review_count` to exist, because a control over data
// that does not exist is a control that does nothing (project rule 2). §15's
// fourth filter, the month it was run, stays cut (M26 link 2).
//
// **`Everyone / Yours / Saved` is a scope segment, not a second page.** Your
// own library is a filter here (§15's R5).

const SCOPES: readonly { value: DiscoverScope; label: string }[] = [
  { value: "everyone", label: "Everyone" },
  { value: "yours", label: "Yours" },
  { value: "saved", label: "Saved" },
];

// The design's `SORT_DEF` order. The rating-based two rank unrated days last
// rather than dropping them — a sort orders and never hides (§33.2).
const SORTS: readonly { value: DiscoverSort; label: string }[] = [
  { value: "top", label: "Top" },
  { value: "most-added", label: "Most added" },
  { value: "highest-rated", label: "Highest rated" },
  { value: "most-reviewed", label: "Most reviewed" },
  { value: "newest", label: "Newest" },
];

/**
 * **The title over the results, as a person would write it** (M50 part 6).
 * Your own lists are named for whose they are; the library's for what its
 * sort puts first, since that is what the order says about the days.
 */
function collectionTitle(scope: DiscoverScope, sort: DiscoverSort): string {
  if (scope === "yours") return "Days you kept from your trips";
  if (scope === "saved") return "Days you have taken into a trip";
  switch (sort) {
    case "top":
      return "Worth borrowing right now";
    case "most-added":
      return "The days people keep adding to their trips";
    case "highest-rated":
      return "Rated best by the people who went";
    case "most-reviewed":
      return "The days with the most said about them";
    case "newest":
      return "Just shared";
  }
}

/**
 * **Why the list is empty, in the empty state's words** (M50 part 6): a read
 * that failed, a place with nothing in it yet, or questions no day answers.
 * Only the last has filters to drop, and only a failure blames the read.
 */
function emptyCopy(failed: boolean, { scope, narrowed }: AskedFor): { title: string; body: string } {
  if (failed) return { title: "The library did not load", body: "Retry above, and the search you set up is still here." };
  if (narrowed) return { title: "No day fits all of that", body: "Try fewer filters, or search everywhere below." };
  switch (scope) {
    case "everyone":
      return { title: "Nothing has been shared yet", body: "A day someone shares from their trip shows up here." };
    case "yours":
      return { title: "You have not kept a day yet", body: "Keep a day from one of your trips and it shows up here." };
    case "saved":
      return {
        title: "You have not taken a day into a trip yet",
        body: "Add a day from the library to one of your trips and it shows up here.",
      };
  }
}

/** The URL's state, and the budget band, which is not in it (`discoverUrl.ts`). */
type Filters = DiscoverUrlState & { budget: BudgetBand };

const NO_FILTERS: Filters = { ...DISCOVER_URL_DEFAULTS, budget: "any" };

/** Every server answer a Discover has mounted with, so a second mount of one is known as Back restoring it. */
const SERVED_ANSWERS = new WeakSet<DiscoverResponse>();

/** The question half of the state — what `discoverFilters` counts and clears. */
const questionsOf = (f: Filters): FilterState => ({
  visibility: f.visibility,
  rating: f.rating,
  budget: f.budget,
  length: f.length,
  tag: f.tag,
});

/**
 * §35.5's chip: 32px, a full pill, 13px/600, and a trailing caret. Idle is a
 * hairline outline in slate; asking something is brand-tint with a brand edge
 * and `brand-pressed` ink. The *Filters* trigger and every set-filter chip wear
 * it, so the row reads as one kind of control.
 */
const filterChipClass = (on: boolean) =>
  cn(
    "h-8 gap-1.75 rounded-full px-3.25 text-sm font-semibold whitespace-nowrap",
    on
      ? "border-brand bg-brand-tint text-brand-pressed hover:bg-brand-tint"
      : "border-hairline bg-surface text-slate",
  );

/**
 * A set filter's chip menu: one row per option, the current one ticked.
 *
 * A list of buttons rather than a `NativeSelect` inside a popover — project
 * rule 3 bans a select inside a popover that itself opens from a menu, and the
 * artboard draws rows with a tick column.
 */
function FilterMenu({
  def,
  options,
  current,
  onPick,
}: {
  def: FilterDef;
  options: readonly FilterOption[];
  current: string;
  onPick: (value: string) => void;
}) {
  return (
    <div className="flex flex-col">
      {options.map((option) => {
        const on = option.value === current;
        return (
          <Button
            key={option.value}
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={on}
            data-testid={`filter-${def.id}-${option.value}`}
            className="h-auto justify-start gap-2 rounded-md px-2.5 py-2 text-sm font-normal"
            onClick={() => onPick(option.value)}
          >
            <span aria-hidden className="w-3.5 text-brand">
              {on ? "✓" : ""}
            </span>
            <span className={on ? "font-semibold" : undefined}>{option.label}</span>
          </Button>
        );
      })}
    </div>
  );
}

/**
 * What a list on screen was asked for: the place, the order, and whether any
 * question or place narrowed it. The results' title and the empty state are
 * worded from this, so they describe the days shown rather than the tab just
 * clicked.
 */
type AskedFor = { scope: DiscoverScope; sort: DiscoverSort; narrowed: boolean };

/** A Discover answer, which search it answers (`DiscoverScreen`'s `searchKey`), and what that search asked. */
type Answer = DiscoverResponse & { forSearch: string; askedFor: AskedFor };

/**
 * One of the pager's two ways on: a link a crawler can follow, or, with a
 * budget band on, a button that turns the page in place.
 */
function PageTurn({
  href,
  onTurn,
  label,
  next = false,
}: {
  href: string | null;
  onTurn: () => void;
  label: string;
  next?: boolean;
}) {
  const className = cn("inline-flex items-center underline", PHONE_TOUCH);
  if (href !== null) {
    return (
      <Link href={href} rel={next ? "next" : undefined} className={className}>
        {label}
      </Link>
    );
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={cn(className, "h-auto px-0 text-sm font-normal")}
      onClick={onTurn}
    >
      {label}
    </Button>
  );
}

/**
 * §33.2's results sentence — `128 shared days` — stating how many days the
 * query MATCHES, not how many fit on the page (KI-2026-09-23-h: with 148
 * published days it said "24 shared days"). When the page shows fewer than
 * matched it says so, `24 of 148 shared days`; a count that is only a floor
 * (`matchCountExact` false, see `DiscoverResponse`) carries a `+` rather than
 * being stated as a total.
 */
function resultsSentence(data: DiscoverResponse, scope: DiscoverScope): string {
  const shown = data.days.length;
  // A server one deploy behind sends no count; say what the page holds, as
  // this sentence did before KI-2026-09-23-h, rather than failing the read.
  const count = data.matchCount ?? shown;
  const exact = data.matchCount === undefined || data.matchCountExact !== false;
  const total = `${count}${exact ? "" : "+"}`;
  // *Yours* holds your private days as well as the ones you shared, so it
  // counts days, not shared ones: "3 shared days" over the Private filter
  // would say the opposite of the list under it.
  const noun = `${scope === "yours" ? "" : "shared "}${count === 1 && exact ? "day" : "days"}`;
  return shown < count ? `${shown} of ${total} ${noun}` : `${total} ${noun}`;
}

// `initial` comes from the URL (`parseDiscoverUrl`) — a profile's "Knows" chip
// for a city with no page of its own is a link to `/playbooks?city=<city>`,
// because §15 wants a profile to be a way INTO the library rather than a dead
// end. It seeds state once rather than
// controlling it: the controls are editable from here on, and a URL that kept
// overwriting them would fight the person using them. The URL follows the state
// instead (the effect below), so a reload or a copied link lands on the same
// search.
/** Discover: the public library, searched by place and narrowed by question. */
export function DiscoverScreen({
  initial = {},
  initialData,
}: {
  initial?: Partial<DiscoverUrlState>;
  /** The server's answer to the URL's own search. Rendered without a first fetch. */
  initialData?: DiscoverResponse;
}) {
  const [filters, setState] = useState<Filters>({ ...NO_FILTERS, ...initial });
  // Every change is a new search, and a cursor belongs to the search it was
  // read under: page two of Kyoto is no place to start Kyoto at four stars.
  const setFilters = useCallback(
    (update: (prev: Filters) => Filters) =>
      setState((prev) => {
        const next = update(prev);
        return next === prev ? prev : { ...next, after: null };
      }),
    [],
  );
  const { cities, countries, sort, visibility, rating, budget, length, tag, after } = filters;
  // **A reader with no account reads Everyone, whatever the URL says**
  // (ADR-061). *Yours* and *Saved* mean nothing without an account, so their
  // tabs are not drawn — and a pasted `?scope=saved` must not tell a stranger
  // "Days you take into a trip show up here" either. Derived rather than
  // written back into `filters`, so the read, the URL and the empty state all
  // follow one value; the server forces `everyone` for them regardless.
  //
  // Only on a confirmed `null`: while the session is still being read the tabs
  // render as they always have, so a signed-in reader never sees them arrive.
  const sessionUser = useSessionUser();
  const signedOut = sessionUser === null;
  const scope: DiscoverScope = signedOut ? "everyone" : filters.scope;
  // **The URL over the props, when they disagree.** Back from a day restores
  // this page from the router's cache, props and all: the `initial` it was
  // first rendered with, not the search `replaceState` wrote over that entry
  // since. So a reader who opened a day from *Yours*, page three, came back to
  // *Everyone*, page one, under a URL that still said `?scope=yours`
  // (Mitchell, 2026-10-28). Read once, when who is reading is known: the
  // server seeds a reader with no account with *Everyone* whatever the URL
  // says, and so does this, or a stranger's `?scope=saved` would differ from
  // the seed, set the state again, and send the first search the server's
  // list exists to save (`seo.spec.ts`). On a fresh load the two agree and
  // nothing changes.
  const urlRead = useRef(false);
  useEffect(() => {
    if (urlRead.current || sessionUser === undefined) return;
    urlRead.current = true;
    const fromUrl = parseDiscoverQuery(window.location.search);
    const wanted = sessionUser === null ? { ...fromUrl, scope: DISCOVER_URL_DEFAULTS.scope } : fromUrl;
    if (discoverQueryString(wanted) === discoverQueryString({ ...DISCOVER_URL_DEFAULTS, ...initial })) return;
    setState((prev) => ({ ...prev, ...wanted }));
    // Once: after it, the state writes the URL, never the other way.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionUser]);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [phoneFiltersOpen, setPhoneFiltersOpen] = useState(false);

  // Which search an answer is for, carried on the answer: while a new search
  // loads, or after it fails, the answer on screen is the last search's, and
  // its `nextCursor` is no next page of this one.
  const searchKey = JSON.stringify([cities, countries, scope, sort, visibility, budget, length, rating, tag, after]);
  // A reader changing the search is one `discover-search` (M65 decision 7), no
  // payload: what they typed is theirs. Not on arrival, and not for a page turn
  // (`after`), which is the same search.
  const searchWithoutPage = JSON.stringify([cities, countries, scope, sort, visibility, budget, length, rating, tag]);
  const lastSearch = useRef(searchWithoutPage);
  useEffect(() => {
    if (lastSearch.current === searchWithoutPage) return;
    lastSearch.current = searchWithoutPage;
    track("discover-search");
  }, [searchWithoutPage]);
  const narrowed =
    cities.length > 0 || countries.length > 0 || activeFilterCount({ visibility, rating, budget, length, tag }) > 0;
  const [seed] = useState<{ key: string; askedFor: AskedFor }>({ key: searchKey, askedFor: { scope, sort, narrowed } });
  const read = useCallback(async (): Promise<ApiResult<Answer>> => {
    const result = await searchPlaybooks({ cities, countries, scope, sort, visibility, budget, length, rating, tag, after });
    return result.ok
      ? { ok: true, value: { ...result.value, forSearch: searchKey, askedFor: { scope, sort, narrowed } } }
      : result;
  }, [cities, countries, scope, sort, visibility, budget, length, rating, tag, after, searchKey, narrowed]);
  // The search as a query string, for the pager's links: the search, then where in it.
  const search = { cities, countries, scope, sort, length, rating, tag, visibility };
  // The budget band is not in the URL (`discoverUrl.ts`), so a page link would
  // read a different list: with a band on, paging is a change of state.
  const pagesByLink = budget === "any";

  // **State → URL, one direction.** `history.replaceState` rather than
  // `router.replace`: Next syncs the native history API into its router
  // (since 14.1), and a router navigation would re-run this route's server
  // component for a page that already holds everything it needs. Replace, not
  // push — a filter change is not a place the Back button should stop at.
  //
  // Skipped on the first render: the URL is what the state was seeded FROM, and
  // rewriting it before anything changed would only reorder its parameters.
  const seeded = useRef(true);
  useEffect(() => {
    if (seeded.current) {
      seeded.current = false;
      return;
    }
    const query = discoverQueryString({
      ...{ cities, countries, scope, sort, length, rating, tag, visibility },
      // A cursor read under a band the URL cannot carry would reload as a page of another list.
      after: pagesByLink ? after : null,
    });
    const url = `${window.location.pathname}${query === "" ? "" : `?${query}`}`;
    // `null`, never `window.history.state`: that carries Next's own `__NA`,
    // and Next takes a write with it for its own and does not sync it, so
    // its router kept the old URL (`LensRouter.setView`, KI-2026-10-19-a).
    window.history.replaceState(null, "", url);
  }, [cities, countries, scope, sort, length, rating, tag, visibility, after, pagesByLink]);
  // The conflict signal is the DAY LIST plus each day's adds — the two things a
  // reader is looking at that somebody else can move. Deliberately not the
  // whole payload: sibling chip counts shift constantly and a banner that fired
  // on those would be a banner everybody learns to ignore.
  const signature = useCallback(
    (value: DiscoverResponse) => value.days.map((d) => `${d.savedDayId}:${d.adds}`).join(","),
    [],
  );
  const feed = useLibraryRead(
    read,
    signature,
    initialData && { ...initialData, forSearch: seed.key, askedFor: seed.askedFor },
  );
  // **Back restores the server's answer from the router's cache, not a new
  // one.** So a day published or withdrawn on its own page came back still
  // listed under the filter it had just left (*Private*), as if the press had
  // not worked (Mitchell, 2026-12-09). The same `initialData` object mounting
  // a second time is that restore; it reads again, silently, because the
  // difference is the reader's own edit and not somebody else's.
  const { refreshWithoutComparing } = feed;
  const restoreChecked = useRef(false);
  useEffect(() => {
    if (restoreChecked.current || initialData === undefined) return;
    restoreChecked.current = true;
    if (SERVED_ANSWERS.has(initialData)) refreshWithoutComparing();
    else SERVED_ANSWERS.add(initialData);
    // Once per mount: what it asks is whether this mount is a restore.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The answer to the search on screen, or null while it is still the last one's.
  const answer = feed.data?.forSearch === searchKey ? feed.data : null;

  const set = <K extends keyof Filters>(key: K, value: Filters[K]) =>
    setFilters((prev) => ({ ...prev, [key]: value }));
  const pageLink = (from: string | null) => {
    const query = discoverQueryString({ ...search, after: from });
    return `/playbooks${query === "" ? "" : `?${query}`}`;
  };
  // Not `setFilters`, which starts every change from page one. The button
  // pressed is gone while the page loads, so focus goes to the list it turns,
  // not to the document.
  const results = useRef<HTMLUListElement>(null);
  const turnTo = (from: string | null) => {
    setState((prev) => ({ ...prev, after: from }));
    results.current?.focus();
  };

  // Each filter's own options, resolved once against the current context. A
  // `null` means the filter cannot honestly be offered — Budget with no shared
  // currency, or public / private off *Yours* — and it then appears nowhere:
  // not as a chip, not in *More filters*, and not in the count.
  const filterOptions = useMemo(() => {
    const ctx = { budgetCurrency: feed.data?.budgetCurrency ?? null, scope };
    return new Map(FILTER_DEFS.map((def) => [def.id, def.options(ctx)] as const));
  }, [feed.data?.budgetCurrency, scope]);

  const offerable = useCallback(
    (def: FilterDef): readonly FilterOption[] | null => filterOptions.get(def.id) ?? null,
    [filterOptions],
  );

  // **A filter the context cannot offer is cleared from STATE, not merely
  // hidden.** The comment above says an unofferable filter "appears nowhere:
  // not as a chip, not in *More filters*, and not in the count" — but only the
  // controls honoured that. A budget chosen while Kyoto's results shared a
  // currency stayed in `filters` after a scope change removed that shared
  // currency: still counted, still sent to `searchPlaybooks`, and with no
  // control left to see or clear it. Results were narrowed by something the
  // reader could not find (CodeRabbit, PR 196).
  //
  // **Clearing is safe to do from the feed's own answer**, which is the part
  // worth checking before writing this: `budgetCurrency` is computed in
  // `server/library/playbooks.ts` over the CANDIDATES, before the budget predicate is
  // applied. So it does not depend on the budget value, and clearing the budget
  // cannot change the currency that caused the clear. No oscillation.
  //
  // **Offerability is judged against `prev`, not this render's `filterOptions`.**
  // Back from a day restores this screen with the props it was first rendered
  // with (`scope: "everyone"` for a Discover entered as `/playbooks`), and the
  // URL read above queues *Yours, Private* in the same commit as this effect.
  // Judged on the render's closure, the queued update ran against *Everyone*
  // and wiped *Private*, so Back from a day opened under *Yours, Private* came
  // back to *Yours, All* (Mitchell, 2026-12-09).
  const budgetCurrency = feed.data?.budgetCurrency ?? null;
  useEffect(() => {
    setFilters((prev) => {
      const ctx = { budgetCurrency, scope: signedOut ? ("everyone" as const) : prev.scope };
      const cleared = FILTER_DEFS.reduce(
        (acc, def) => (def.options(ctx) == null ? def.apply(acc, def.none) : acc),
        questionsOf(prev),
      );
      // Returning `prev` unchanged is what keeps this effect from looping:
      // `def.apply` always builds a new object, so an identity comparison would
      // re-set state on every render.
      if (FILTER_DEFS.every((def) => def.value(cleared) === def.value(prev))) return prev;
      return { ...prev, ...cleared };
    });
  }, [budgetCurrency, scope, signedOut, setFilters]);

  const questions: FilterState = { visibility, rating, budget, length, tag };
  const activeCount = activeFilterCount(questions);

  const setQuestion = (def: FilterDef, value: string) =>
    setFilters((prev) => ({ ...prev, ...def.apply(questionsOf(prev), value) }));

  const addPlace = (place: PlacePick) =>
    setFilters((prev) =>
      place.kind === "city"
        ? { ...prev, cities: prev.cities.includes(place.city) ? prev.cities : [...prev.cities, place.city] }
        : {
            ...prev,
            countries: prev.countries.includes(place.countryCode)
              ? prev.countries
              : [...prev.countries, place.countryCode],
          },
    );
  const removePlace = (place: PlacePick) =>
    setFilters((prev) =>
      place.kind === "city"
        ? { ...prev, cities: prev.cities.filter((city) => city !== place.city) }
        : { ...prev, countries: prev.countries.filter((code) => code !== place.countryCode) },
    );
  const askedForPlace = cities.length > 0 || countries.length > 0;

  const days = feed.data?.days ?? [];
  // Each card's size, from the page's own days: photo, and how taken-up it is beside the rest.
  const sizes = discoverSizes(days);
  const siblings = feed.data?.siblings ?? [];
  // What the days on screen were asked for. With nothing read yet there are no
  // days, and the empty state speaks for the search as it stands.
  const shown: AskedFor = feed.data?.askedFor ?? { scope, sort, narrowed };
  const sortLabel = SORTS.find((o) => o.value === sort)?.label ?? "";

  return (
    <div className="flex flex-col gap-5">
      {/* Ask, for the page's assistant (M45 D9). Drawn for every signed-in
          reader, a free one opening it onto the call to upgrade (PR 655). */}
      <DiscoverIntro action={<PlaybookAskButton />} />

      <SyncFailure read={feed} what="the library" />
      <LibraryMoved read={feed}>
        These days changed while you were looking — somebody published, withdrew or took one.
      </LibraryMoved>

      {/* §33.2: **a place is a tab, above the search.** It was a
          `SegmentedControl` below it — a pill, which is what a FILTER looks
          like on this page, so the one control that changes which set you are
          looking at wore the clothes of the ones that narrow it.

          **Sticky on a phone** (§16): the tabs and the search card are how you
          change what the list is, and a one-column list of cards is long enough
          that scrolling into it otherwise strands you with no way to change the
          query but to scroll back. `bg-paper` so the list does not show through
          it, and `-mx-6 px-6` to bleed the background to the page edges while
          the content keeps `PageContainer`'s gutter. Not sticky from `md` up,
          where the whole header is on screen at once.

          `below-app-header`, not `top-0` (KI-2026-10-09-c): AppHeader is
          sticky at `top: 0` too, a tier above, so at the same `top` this bar
          pinned underneath it and was hidden exactly when it was needed. The
          trip header pins below AppHeader the same way. */}
      <div className="sticky below-app-header z-10 -mx-6 flex flex-col gap-5 bg-paper px-6 pt-1 pb-1 md:static md:mx-0 md:px-0 md:pt-0 md:pb-0">
      {!signedOut && (
        <UnderlineTabs
          value={scope}
          // Leaving *Yours* drops its public / private question in the same
          // change, rather than one search later from the effect that clears
          // what a tab cannot offer, so the tab change is one read, not two.
          onValueChange={(value) =>
            setFilters((prev) => ({ ...prev, scope: value, visibility: value === "yours" ? prev.visibility : "all" }))
          }
          options={SCOPES}
          idPrefix="discover-scope"
          aria-label="Whose days"
        />
      )}

      <PlaceSearch selected={{ cities, countries }} onAdd={addPlace} onRemove={removePlace} />
      </div>

      {/* §35.5: **the filter row is ONE *Filters* menu**, preceded by a chip
          for each filter that is set, so it can be read and cleared in place.
          No filter has a chip of its own until it is asking something. */}
      {/* **The desktop row.** Hidden below
          `md`, where project rule 3 forbids this shape outright — a popover
          opening from a row of popovers, on a screen where each one covers the
          list it is filtering. The phone gets ONE sheet instead, below.

          Both are rendered and one is hidden by CSS rather than switched on
          `useIsPhone()`: that hook starts `false` on the server and on the
          first client paint by design, so a JS-gated filter row would show the
          desktop shape for one paint on a phone and then swap. They share one
          `filters` state, so there is no second source of truth — only a second
          set of controls over the same one. */}
      <div className="hidden flex-wrap items-center gap-2 md:flex" data-testid="discover-filters">
        {rowFilters(questions).map((def) => {
          const options = offerable(def);
          if (options === null) return null;
          return (
            <Popover
              key={def.id}
              open={openMenu === def.id}
              onOpenChange={(open) => setOpenMenu(open ? def.id : null)}
              align="start"
              contentClassName="w-56 p-1"
              collisionPadding={12}
              trigger={
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  aria-label={def.label}
                  data-testid={`filter-chip-${def.id}`}
                  // §33.2: a set chip **shows its value**. One still reading
                  // "Budget" once a budget is chosen makes the reader open it
                  // to find out what they asked for.
                  className={filterChipClass(true)}
                >
                  {chipLabel(def, questions, options)}
                  <span aria-hidden>▾</span>
                </Button>
              }
            >
              <FilterMenu
                def={def}
                options={options}
                current={def.value(questions)}
                onPick={(value: string) => {
                  setQuestion(def, value);
                  setOpenMenu(null);
                }}
              />
            </Popover>
          );
        })}

        {/* Every filter the context can offer, grouped by label. */}
        <Popover
          open={openMenu === "more"}
          onOpenChange={(open) => setOpenMenu(open ? "more" : null)}
          align="start"
          contentClassName="w-60 p-3"
          collisionPadding={12}
          trigger={
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="filter-more"
              className={filterChipClass(activeCount > 0)}
            >
              {filtersLabel(questions)}
              <span aria-hidden>▾</span>
            </Button>
          }
        >
          <div className="flex flex-col gap-3.5">
            {FILTER_DEFS.map((def) => {
              const options = offerable(def);
              if (options === null) return null;
              return (
                <div key={def.id} className="flex flex-col gap-1.75">
                  <Text as="span" variant="muted" className="font-mono text-xs tracking-wider uppercase">
                    {def.label}
                  </Text>
                  <div className="flex flex-wrap gap-1.5">
                    {options.map((option) => {
                      const on = def.value(questions) === option.value;
                      return (
                        <Button
                          key={option.value}
                          type="button"
                          variant="secondary"
                          size="sm"
                          aria-pressed={on}
                          data-testid={`filter-more-${def.id}-${option.value}`}
                          // §35.5's option pill: hairline edge, ink text, and a
                          // brand tick when on. 12.5px in the artboard; `text-xs`
                          // is the nearer token.
                          className={cn(
                            "h-auto gap-1.25 rounded-full border-hairline px-2.75 py-1.25 text-xs text-ink",
                            on && "bg-brand-tint font-semibold hover:bg-brand-tint",
                          )}
                          onClick={() => setQuestion(def, option.value)}
                        >
                          {on && (
                            <span aria-hidden className="text-brand">
                              ✓
                            </span>
                          )}
                          {option.label}
                        </Button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </Popover>
      </div>

      {/* Sibling chips when a query is on, the "busy right now" row when it is
          not. One row, because it is one question with and without a
          subtraction — see `siblingCities` on the server.

          "Also in these RESULTS" is the load-bearing word, not filler. The
          count is days in the current result set — band included since
          KI-2026-08-31 — that also touch this city. It is NOT how many days
          the tap adds: city matching is containment, so adding a city widens
          the match and a tap can only ever return at least this many. Don't
          "improve" this to "Add N more"; that sentence is false in both
          directions.

          **One row on a phone, never a wrapped block** ("too many options on
          busy right now really pushes down the page so the first trips arent
          even visible. One row max", 375px). Below `md` the row scrolls
          sideways instead of wrapping, so every city stays reachable without
          spending the first screen on chips; at `md` and up there is room and
          it wraps as before. `-mx-1 px-1 pt-1 pb-1` is DayChips' pairing: an
          `overflow-x-auto` box clips on every side, and those four give a
          focused chip's ring its gutter back. */}
      {siblings.length > 0 && (
        <div
          className="-mx-1 flex flex-nowrap items-center gap-1.5 overflow-x-auto px-1 pt-1 pb-1 md:flex-wrap md:overflow-visible"
          data-testid="sibling-cities"
        >
          <Text as="span" variant="muted" className="shrink-0 text-xs whitespace-nowrap">
            {askedForPlace ? "Also in these results" : "Busy right now"}
          </Text>
          {siblings.map((sibling) => (
            <Button
              key={sibling.city}
              type="button"
              variant="secondary"
              size="sm"
              className="shrink-0 rounded-full whitespace-nowrap"
              aria-label={`Add ${sibling.city}`}
              onClick={() => set("cities", [...cities, sibling.city])}
            >
              {sibling.city} · {sibling.days}
            </Button>
          ))}
        </div>
      )}

      {/* §33.2: **the results sentence, which did not exist**, and it is where
          sort lives now. `128 shared days · Most added ▾`.

          **The sentence states the count only.** It used to end ", most added
          first" — beside a live Sort control that both duplicated it and could
          contradict it. */}
      {/* **The phone's whole filter surface: one button, one sheet** (§16,
          project rule 3). It carries filters AND sort — sort is a property of
          the list and belongs with the questions when there is only one place
          to put them — and **deliberately not scope**, which stays as the tabs
          above the search. A place is not a sheet setting.

          The count on the button is `activeFilterCount`, which excludes scope
          and sort: the phone badge used to count "sorted by newest" as a
          filter, which is the defect §33.2 names.

          It reads `Filters · N`, the same words as the desktop's trigger
          (§35.5), so the two surfaces of one state do not spell it two ways. */}
      <div className="md:hidden">
        <Button
          type="button"
          variant="secondary"
          size="touch"
          data-testid="discover-phone-filters"
          onClick={() => setPhoneFiltersOpen(true)}
        >
          {filtersLabel(questions)}
        </Button>
      </div>

      <Sheet
        open={phoneFiltersOpen}
        onOpenChange={setPhoneFiltersOpen}
        title="Filters"
        size="bottom"
      >
        <div className="flex flex-col gap-5 pb-2" data-testid="discover-filter-sheet">
          {FILTER_DEFS.map((def) => {
            const options = offerable(def);
            if (options === null) return null;
            return (
              <div key={def.id} className="flex flex-col gap-2">
                <Text as="span" variant="muted" className="font-mono text-xs tracking-wider uppercase">
                  {def.label}
                </Text>
                <div className="flex flex-wrap gap-2">
                  {options.map((option) => {
                    const on = def.value(questions) === option.value;
                    return (
                      <Button
                        key={option.value}
                        type="button"
                        variant="secondary"
                        size="touch"
                        aria-pressed={on}
                        data-testid={`sheet-${def.id}-${option.value}`}
                        className={cn("rounded-full", on && "border-brand bg-brand-tint text-brand")}
                        onClick={() => setQuestion(def, option.value)}
                      >
                        {option.label}
                      </Button>
                    );
                  })}
                </div>
              </div>
            );
          })}

          {/* Sort, in the sheet with the filters and NOT counted as one. */}
          <div className="flex flex-col gap-2">
            <Text as="span" variant="muted" className="font-mono text-xs tracking-wider uppercase">
              Sort
            </Text>
            <div className="flex flex-wrap gap-2">
              {SORTS.map((option) => (
                <Button
                  key={option.value}
                  type="button"
                  variant="secondary"
                  size="touch"
                  aria-pressed={sort === option.value}
                  data-testid={`sheet-sort-${option.value}`}
                  className={cn("rounded-full", sort === option.value && "border-brand bg-brand-tint text-brand")}
                  onClick={() => set("sort", option.value)}
                >
                  {option.label}
                </Button>
              ))}
            </div>
          </div>

          {activeCount > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="touch"
              data-testid="sheet-clear-filters"
              className="self-start text-brand"
              onClick={() => setFilters((prev) => ({ ...prev, ...clearedFilters(prev) }))}
            >
              Clear filters ({activeCount})
            </Button>
          )}
        </div>
      </Sheet>

      <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-2 border-t border-hairline pt-2">
        {feed.data !== null && (
          <Text as="span" className="text-sm text-ink" data-testid="discover-results-line">
            {resultsSentence(feed.data, feed.data.askedFor.scope)}
          </Text>
        )}
        <div className="hidden md:contents">
        {/* The `·` of `10 shared days · Most added ▾`. It was missing: the
            count and the sort sat side by side separated only by `gap-x-3.5`,
            which reads as two controls rather than as the one sentence §33.2
            asks for. Found by walking the preview, 2026-09-20 — a gap is not a
            separator, and nothing but looking at it says so.

            Inside the `md:contents` wrapper, so it is hidden with the sort
            control it separates: on a phone sort lives in the filter sheet and
            a middot trailing the count alone would point at nothing.
            `aria-hidden` because it is punctuation between two elements, not a
            word anybody needs read out. */}
        {feed.data !== null && (
          <span aria-hidden className="text-sm text-slate" data-testid="discover-results-sep">
            ·
          </span>
        )}
        <Popover
          open={openMenu === "sort"}
          onOpenChange={(open) => setOpenMenu(open ? "sort" : null)}
          align="start"
          contentClassName="w-56 p-1"
          collisionPadding={12}
          trigger={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              // The order it shows is in its name (WCAG 2.5.3; axe 4.14's
              // `label-content-name-mismatch`): a voice-control user says
              // "Most added", and a screen reader hears the current order.
              aria-label={`Sort: ${sortLabel}`}
              data-testid="discover-sort"
              className="h-auto px-1 py-0 text-sm font-normal"
            >
              {sortLabel} ▾
            </Button>
          }
        >
          <div className="flex flex-col">
            {SORTS.map((option) => (
              <Button
                key={option.value}
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={sort === option.value}
                data-testid={`discover-sort-${option.value}`}
                className="h-auto justify-start rounded-md px-2.5 py-2 text-sm font-normal"
                onClick={() => {
                  set("sort", option.value);
                  setOpenMenu(null);
                }}
              >
                {option.label}
              </Button>
            ))}
          </div>
        </Popover>

        <div className="flex-1" />

        {/* **Clear filters drops the questions and nothing else** — not the
            scope, which is a place (§33.2), and not the sort, which is a
            property of the list. */}
        {activeCount > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="discover-clear-filters"
            className="h-auto px-1 py-0 text-sm font-normal text-brand underline"
            onClick={() => setFilters((prev) => ({ ...prev, ...clearedFilters(prev) }))}
          >
            Clear filters ({activeCount})
          </Button>
        )}
        </div>
      </div>

      {/* Skeleton grid while fetching — and only on the FIRST fetch. A later
          read (a filter change, a Retry) leaves the previous results in place
          rather than flashing the page empty, which is what makes changing a
          filter feel like a filter rather than a navigation. */}
      {feed.loading && feed.data === null ? (
        <DiscoverDaysSkeleton />
      ) : days.length === 0 ? (
        /* One way out, not two. "Drop the filters" and "Search everywhere" did
           the identical thing — both reset to `NO_FILTERS` — and the first was
           disabled exactly when this empty state was unreachable anyway, so it
           read as a dead control beside a live one (Mitchell, 2026-09-01:
           "Drop the filters is a bad experience, drop that button all
           together"). */
        <EmptyState
          level={2}
          {...emptyCopy(feed.error !== null, shown)}
          action={
            // Only where something narrowed the list: with nothing asked there
            // is nothing to drop, and a failed read's Retry is the banner's.
            //
            // **Keeps the scope**, which `{ ...NO_FILTERS, sort }` did not:
            // it reset `scope` to `everyone`, so somebody looking at *Saved*
            // and finding nothing was moved to a different place without
            // asking. §33.2 forbids it — a place is never reset by a control
            // about questions. Places go, because they are a question asked in
            // the search card.
            feed.error === null && shown.narrowed ? (
              <Button
                variant="primary"
                onClick={() => setFilters(() => ({ ...NO_FILTERS, scope, sort }))}
                data-testid="discover-search-everywhere"
              >
                Search everywhere
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <Heading level={2}>{collectionTitle(shown.scope, shown.sort)}</Heading>
          <ul
            ref={results}
            // Focusable by script only: where a page turned in place leaves focus.
            // Named, so a screen reader landing here hears where it is.
            tabIndex={-1}
            aria-label="Results"
            // In order, not dense: `discoverSizes` picks sizes that leave no hole,
            // so no later card is pulled above an earlier one (PR 880 review).
            className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3"
            data-testid="discover-results"
          >
            {days.map((day, index) => (
              <DiscoverCard
                key={day.savedDayId}
                day={day}
                // The search on screen rides out with the card, so the day's
                // back link returns to this tab, these filters and this page.
                origin={{ from: "playbooks", discover: discoverQueryString({ ...search, after: pagesByLink ? after : null }) }}
                size={sizes[index]}
                headingLevel={3}
              />
            ))}
          </ul>
        </>
      )}

      {/* The pager (M42 part 5), real links so a crawler follows them. Keyset
          pages go forward from a card, so the way back is to the first page;
          over links the browser's Back steps one page at a time. Under a
          budget band the pages turn in place, and Back leaves Discover. */}
      {(after !== null || (answer?.nextCursor ?? null) !== null) && (
        <nav aria-label="Pages" className="flex items-center gap-4 text-sm">
          {after !== null && (
            <PageTurn href={pagesByLink ? pageLink(null) : null} onTurn={() => turnTo(null)} label="First page" />
          )}
          {answer?.nextCursor != null && (
            <PageTurn
              href={pagesByLink ? pageLink(answer.nextCursor) : null}
              onTurn={() => turnTo(answer.nextCursor)}
              label="Next page"
              next
            />
          )}
        </nav>
      )}

      {/* The leaderboard's ONLY entrance. Not in the top bar: it is
          trip-independent but not account scope, so project rule 1 puts it
          here rather than in the chrome.

          Withheld while the library holds nothing published: "who shares the
          most" over nobody sharing anything is a link to an empty ranking
          (Mitchell, 2026-09-01). Keyed on `sharedPlaybookCount`, which ignores
          every filter on this query — so a Hakone search that matches nothing does
          not take the link away, only an empty library does. Absent until the
          first read lands, rather than flashing in and out: `feed.data` is null
          then, and a link that appears and vanishes is worse than one that
          arrives a beat late. */}
      {(feed.data?.sharedPlaybookCount ?? 0) > 0 && (
        <div className="border-t border-hairline pt-4">
          <Link
            href="/playbooks/board"
            className={cn("inline-flex items-center text-sm font-semibold text-brand hover:underline", PHONE_TOUCH)}
          >
            Who shares the most →
          </Link>
        </div>
      )}

      {/* What it reads is this list as filtered by place and tag. */}
      {/* The search this screen reads, so its assistant reads the same list:
          the tab, the sort, every filter and the page. */}
      <PlaybookAssistant
        page={{
          kind: "discover",
          search: { cities, countries, scope, sort, visibility, budget, length, rating, tag, after },
        }}
        contextLine="Discover"
      />
    </div>
  );
}
