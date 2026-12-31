import { ActivityTagDescribed } from "@tc/contracts";
import { TAG_GROUPS, TAG_LABEL } from "@/lib/activityTags";
import { formatMoney } from "@/lib/formatMoney";
import {
  BUDGET_BAND_EDGES,
  LENGTH_BAND_LABELS,
  NAMED_LENGTH_BANDS,
  parseLengths,
  parseTags,
  RATING_FLOOR_LABELS,
  RATING_FLOORS,
  RatingFloor,
  YoursVisibility,
  type BudgetBand,
  type DiscoverScope,
  type NamedLengthBand,
} from "@/lib/playbooks";

// SPEC §33.2 — **a place is a tab, a question is a chip, a property of the list
// rides the sentence about the list.** This module holds the questions.
//
// One list, because four things have to agree about it and did not before: the
// set-filter chips, the *Filters* menu, the active-filter count, and what
// *Clear filters* resets. Keeping them as four hand-written places is how the phone
// badge came to count "sorted by newest" as a filter — sort is a property of
// the list, not a question, and it is deliberately NOT in here.
//
// **Scope is not in here either.** `Everyone / Yours / Saved` is a PLACE: it
// never counts toward the filter badge and *Clear filters* must not reset it
// (§33.2, and `DiscoverScreen`'s *Search everywhere* used to reset it).
//
// **These ids name what the group MEANS, not a domain enum member**
// (`docs/guidelines/building-from-the-design.md`). `budget` and `length` are
// filter groups; `BudgetBand` and `LengthBand` are the value types they carry.
// A filter id that spelled a plan id or an entitlement is the trap
// `planVersions.fourthPlan.test.ts` exists to catch.

export type DiscoverFilterId = "visibility" | "rating" | "budget" | "length" | "tag";

export type FilterOption = {
  value: string;
  /** What its chip reads, and its accessible name. */
  label: string;
  /** What its control prints under the group's heading, where the whole label repeats it. */
  short?: string;
};

/** Just the question half of Discover's state — no scope, no sort, no cities. */
export type FilterState = {
  visibility: YoursVisibility;
  rating: RatingFloor;
  budget: BudgetBand;
  /** Any of these; none asks nothing. */
  lengths: readonly NamedLengthBand[];
  /** All of these; none asks nothing. */
  tags: readonly ActivityTagDescribed[];
};

// The picker's categories in its order, Food first, less the one a
// description never names.
const FILTER_TAGS = TAG_GROUPS[0]!.tags.filter((tag) => ActivityTagDescribed.safeParse(tag).success);

export type FilterContext = {
  /**
   * The currency every result shares, or null when the library holds nothing
   * priced. Budget cannot be offered at all in that case — see below.
   */
  budgetCurrency: string | null;
  /**
   * The tab the list is on. Not a filter itself (a place is a tab), but what
   * a question can mean depends on it: public or private is a question about
   * *Yours* only.
   */
  scope: DiscoverScope;
};

export type FilterDef = {
  id: DiscoverFilterId;
  /** The group's heading. */
  label: string;
  /** How several picks combine, beside the heading. Only a filter that takes several has one. */
  hint?: string;
  /** Segments of one row, or tiles in a grid for options too many or too long for a row. */
  layout: "row" | "tiles";
  /** `null` when the filter cannot honestly be offered right now. */
  options: (ctx: FilterContext) => FilterOption[] | null;
  /** The options that are on, the *Any* of a one-answer filter included. */
  on: (state: FilterState) => readonly string[];
  /** The values being asked for: what the bar draws a chip for. Empty is "not asked". */
  asked: (state: FilterState) => readonly string[];
  /** The state after `value`'s control is pressed. */
  press: (state: FilterState, value: string) => FilterState;
  /** The state after `value`'s chip is removed. */
  drop: (state: FilterState, value: string) => FilterState;
};

/** A filter with one answer, whose first option means "not asked". */
function oneOf<K extends "visibility" | "rating" | "budget">(key: K, none: FilterState[K]) {
  return {
    on: (state: FilterState) => [state[key]],
    asked: (state: FilterState) => (state[key] === none ? [] : [state[key]]),
    press: (state: FilterState, value: string): FilterState => ({ ...state, [key]: value }),
    drop: (state: FilterState): FilterState => ({ ...state, [key]: none }),
  };
}

/** A filter that takes several answers, each pressed on and off by itself; none is "not asked". */
function manyOf<K extends "lengths" | "tags">(key: K, parse: (values: readonly string[]) => FilterState[K]) {
  const toggle = (state: FilterState, value: string): FilterState => {
    const picked: readonly string[] = state[key];
    // Through the parser, so the picks stay in the one order a URL is written in.
    return { ...state, [key]: parse(picked.includes(value) ? picked.filter((v) => v !== value) : [...picked, value]) };
  };
  const picked = (state: FilterState): readonly string[] => state[key];
  return { on: picked, asked: picked, press: toggle, drop: toggle };
}

/** What *Yours*' public / private question reads, in the menu and on its chip. */
const VISIBILITY_LABELS: Record<YoursVisibility, string> = { all: "All", public: "Public", private: "Private" };

export const FILTER_DEFS: readonly FilterDef[] = [
  {
    // *Yours* narrowed to the days you have published, or the ones you have
    // not (Mitchell, 2026-11-16: "There should be a filter when on yours tab
    // to filter on public/private/all"). A question and not a tab: *Yours* is
    // still the place, and this narrows it, so it counts toward the badge and
    // *Clear filters* drops it.
    //
    // **Offered on *Yours* only**, which is the one place both kinds of day
    // are listed. Under *Everyone* every day but yours is public, and under
    // *Saved* every day is someone else's you took, so the question has no
    // honest answer there; `null` keeps it off every control, and
    // `DiscoverScreen` clears it from state when the tab changes (the
    // server ignores it there too). First in the menu, because on *Yours* it
    // is the question most likely asked.
    id: "visibility",
    label: "Visibility",
    layout: "row",
    options: ({ scope }) =>
      scope === "yours"
        ? YoursVisibility.options.map((value) => ({ value, label: VISIBILITY_LABELS[value] }))
        : null,
    ...oneOf("visibility", "all"),
  },
  {
    // Rating, Length, Budget, Tags: §35.5 has Budget second, and Length moved up
    // beside Rating so the two short rows share a line (Mitchell, 2026-12-31).
    // It waited for M12 (link 5) because until `saved_days.rating` existed it
    // would have been a control over data that did not (project rule 2).
    //
    // Always offerable, unlike Budget: a floor over a library with few ratings
    // is still an honest question, and the answer — fewer days, since any floor
    // excludes the unrated — is the true one.
    id: "rating",
    label: "Rating",
    layout: "row",
    options: () =>
      RATING_FLOORS.map((value) => ({
        value,
        label: RATING_FLOOR_LABELS[value],
        short: value === "any" ? "Any" : `${value}+`,
      })),
    ...oneOf("rating", "any"),
  },
  {
    id: "length",
    label: "Length",
    hint: "pick any",
    layout: "row",
    options: () =>
      NAMED_LENGTH_BANDS.map((value) => ({ value, label: LENGTH_BAND_LABELS[value] })),
    ...manyOf("lengths", parseLengths),
  },
  {
    id: "budget",
    label: "Budget",
    layout: "tiles",
    options: ({ budgetCurrency }) => {
      // The bands hide rather than compare numbers that are not comparable.
      // ADR-008 makes currency trip-level, so a mixed result set is not
      // reachable through the product's own write path, but a control that
      // silently compared JPY to USD would be worse than an absent one.
      if (budgetCurrency === null) return null;
      const twoHundred = formatMoney(BUDGET_BAND_EDGES.twoHundred, budgetCurrency);
      const fiveHundred = formatMoney(BUDGET_BAND_EDGES.fiveHundred, budgetCurrency);
      const oneThousand = formatMoney(BUDGET_BAND_EDGES.oneThousand, budgetCurrency);
      // "each" on the options and not on the control's label, which once
      // carried it too and said the same thing twice (Mitchell, 2026-09-01).
      // The bands are SPEC §15's "budget per person": a saved stop's price is
      // per person and a saved day carries no people, so the sum they compare
      // (`SavedDayFacts.totalCost`) is what the day costs each (ADR-060
      // decision 7). The design draws the options the same way, "$N each".
      //
      // Four bands over three edges, and mutually exclusive so a Playbook
      // cannot match two at once (Mitchell, 2026-09-01: "sub 200, sub 500,
      // sub 1000 and above 1000").
      return [
        { value: "any", label: "Any budget" },
        { value: "under200", label: `Under ${twoHundred} each` },
        { value: "200to500", label: `${twoHundred} – ${fiveHundred} each` },
        { value: "500to1000", label: `${fiveHundred} – ${oneThousand} each` },
        { value: "over1000", label: `Over ${oneThousand} each` },
      ];
    },
    ...oneOf("budget", "any"),
  },
  {
    // M42 D10: a day matches when its card shows every tag picked (ADR-070 §4
    // as amended), so what is asked for is what the chips under it say.
    id: "tag",
    label: "Tags",
    hint: "days with all of these",
    layout: "tiles",
    options: () => FILTER_TAGS.map((tag) => ({ value: tag, label: TAG_LABEL[tag] })),
    ...manyOf("tags", parseTags),
  },
];

/**
 * How many answers are being asked for, each pick counted by itself: the
 * number is how many chips stand in the bar.
 *
 * **Scope and sort are excluded**, which is the whole of §33.2's correction:
 * the phone badge used to count "sorted by newest" as a filter, and a place is
 * never a filter at all.
 */
export function activeFilterCount(state: FilterState): number {
  return FILTER_DEFS.reduce((count, def) => count + def.asked(state).length, 0);
}

/** Every one of `defs`' answers dropped, and nothing else touched. */
export function clearedFilters(state: FilterState, defs: readonly FilterDef[] = FILTER_DEFS): FilterState {
  return defs.reduce((acc, def) => def.asked(acc).reduce((left, value) => def.drop(left, value), acc), state);
}

/** One removable chip in the bar. */
export type FilterChip = { def: FilterDef; value: string; label: string };

/**
 * The bar's chips: one per answer, so three tags are three chips and each can
 * be read and dropped by itself (Mitchell, 2026-12-31). In the panel's own
 * order. A filter the context cannot offer has none, and a value with no
 * option reads as its filter's name.
 */
export function filterChips(state: FilterState, ctx: FilterContext): FilterChip[] {
  return FILTER_DEFS.flatMap((def) => {
    const options = def.options(ctx);
    if (options === null) return [];
    const asked = def.asked(state);
    const known = options.filter((option) => asked.includes(option.value));
    const unknown = asked.filter((value) => !options.some((option) => option.value === value));
    return [
      ...known.map(({ value, label }) => ({ def, value, label })),
      ...unknown.map((value) => ({ def, value, label: def.label })),
    ];
  });
}

/** The *Filters* trigger: `Filters`, or `Filters · N` once N answers are asked for (§35.5). */
export function filtersLabel(state: FilterState): string {
  const count = activeFilterCount(state);
  return count > 0 ? `Filters · ${count}` : "Filters";
}
