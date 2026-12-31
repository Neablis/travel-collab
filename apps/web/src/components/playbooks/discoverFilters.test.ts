import { describe, expect, it } from "vitest";
import {
  FILTER_DEFS,
  activeFilterCount,
  clearedFilters,
  filterChips,
  filtersLabel,
  type FilterState,
} from "./discoverFilters";

const NONE: FilterState = { visibility: "all", rating: "any", budget: "any", lengths: [], tags: [] };
// On *Yours*, the one tab where every filter is offered.
const USD = { budgetCurrency: "USD", scope: "yours" } as const;

/** The bar's chips as `[filter, what the chip reads]`. */
const chips = (state: FilterState, ctx: Parameters<typeof filterChips>[1] = USD) =>
  filterChips(state, ctx).map((chip) => [chip.def.id, chip.label]);

const def = (id: string) => FILTER_DEFS.find((d) => d.id === id)!;

describe("SPEC §33.2's rule, as a data structure", () => {
  // The rule the whole link implements: a place is a tab, a question is a chip,
  // a property of the list rides the sentence about the list. Only the middle
  // one belongs here.
  it("holds the questions, and neither the place nor the ordering", () => {
    const ids = FILTER_DEFS.map((d) => d.id);
    // The panel's order: Length sits beside Rating, so the two short rows share a line.
    expect(ids).toEqual(["visibility", "rating", "length", "budget", "tag"]);
    expect(ids).not.toContain("scope");
    expect(ids).not.toContain("sort");
  });

  it("counts only what is being asked", () => {
    expect(activeFilterCount(NONE)).toBe(0);
    expect(activeFilterCount({ ...NONE, budget: "under200" })).toBe(1);
    expect(activeFilterCount({ ...NONE, budget: "under200", lengths: ["one"] })).toBe(2);
    expect(
      activeFilterCount({ visibility: "private", rating: "4", budget: "under200", lengths: ["one"], tags: ["beach"] }),
    ).toBe(5);
  });

  it("clears every question and invents none", () => {
    expect(
      clearedFilters({ visibility: "public", rating: "4.5", budget: "over1000", lengths: ["seven-plus"], tags: ["beach"] }),
    ).toEqual(NONE);
    expect(
      activeFilterCount(clearedFilters({ visibility: "all", rating: "3", budget: "over1000", lengths: ["one"], tags: [] })),
    ).toBe(0);
  });
});

describe("what appears in the row", () => {
  // §35.5: no face chips. Every filter lives in the one menu, and a chip
  // appears only for a filter that is asking something, so it can be cleared
  // in place.
  it("shows a chip only for an answer that is set, reading its value", () => {
    expect(chips(NONE)).toEqual([]);
    expect(chips({ ...NONE, rating: "4", budget: "under200" })).toEqual([
      ["rating", "4+ stars"],
      ["budget", "Under $200.00 each"],
    ]);
  });

  // Mitchell, 2026-12-31: one chip per pick, "not one dropdown for all of them".
  it("shows each picked tag and length as its own chip, counted by itself", () => {
    const picked: FilterState = { ...NONE, lengths: ["one", "four-six"], tags: ["meal", "beach"] };
    expect(chips(picked)).toEqual([["length", "1 day"], ["length", "4-6 days"], ["tag", "Food"], ["tag", "Beach"]]);
    expect(filtersLabel(picked)).toBe("Filters · 4");
    const food = filterChips(picked, USD).find((chip) => chip.value === "meal")!;
    expect(food.def.drop(picked, food.value)).toEqual({ ...picked, tags: ["beach"] });
  });

  // §35.5: the trigger says how many questions are asked, and nothing when none.
  it("labels the menu Filters, with the count once anything is asked", () => {
    expect(filtersLabel(NONE)).toBe("Filters");
    expect(filtersLabel({ ...NONE, lengths: ["one"] })).toBe("Filters · 1");
    expect(filtersLabel({ ...NONE, budget: "under200", lengths: ["one"] })).toBe("Filters · 2");
  });

  // A value with no matching option falls back to the group's name rather
  // than rendering an empty chip.
  it("falls back to the filter's name when the value has no option", () => {
    const unknown = { ...NONE, budget: "renamed" } as unknown as FilterState;
    expect(chips(unknown)).toEqual([["budget", "Budget"]]);
  });
});

describe("what a filter can honestly offer", () => {
  // The bands compare minor units, so they only mean something inside one
  // currency. A mixed result set offers nothing rather than comparing JPY to
  // USD — and `null` means the filter appears nowhere at all, not that it
  // appears empty.
  it("offers no budget bands when the results share no currency", () => {
    expect(def("budget").options({ ...USD, budgetCurrency: null })).toBeNull();
    expect(def("budget").options(USD)).not.toBeNull();
  });

  // Four bands over three edges, mutually exclusive so a Playbook cannot match
  // two at once (Mitchell, 2026-09-01). Each band is a price per person, as
  // SPEC §15's "budget per person" filter is (ADR-060 decision 7).
  it("offers four per-person budget bands over $200/$500/$1,000, plus Any", () => {
    expect(def("budget").options(USD)!.map((o) => o.label)).toEqual([
      "Any budget",
      "Under $200.00 each",
      "$200.00 – $500.00 each",
      "$500.00 – $1,000.00 each",
      "Over $1,000.00 each",
    ]);
  });

  // `RATING_FLOOR_LABELS`, so the chip and the menu read what the server's
  // floor admits. Offered with or without a shared currency — nothing about a
  // rating depends on money, and Budget's `null` must not leak onto it.
  it("offers the rating floors, whatever the currency", () => {
    const labels = (budgetCurrency: string | null) =>
      def("rating").options({ ...USD, budgetCurrency })?.map((o) => o.label);
    expect(labels("USD")).toEqual(["Any rating", "3+ stars", "4+ stars", "4.5+ stars"]);
    expect(labels(null)).toEqual(labels("USD"));
  });

  it("offers the four length bands the design names", () => {
    expect(def("length").options(USD)!.map((o) => o.value)).toEqual([
      "one",
      "two-three",
      "four-six",
      "seven-plus",
    ]);
  });

  // ADR-070 §2 and §4: a tag filters by what a day's description names, which
  // is never Ticketed (a modifier) or Lodging (every trip sleeps), so neither
  // is a value. The rest in the picker's order, Food first.
  it("offers every category a description can name, and not Ticketed or Lodging", () => {
    const tags = def("tag").options(USD)!;
    expect(tags.map((o) => o.value)).toEqual([
      "meal", "drinks", "nightlife", "museum", "sight", "outdoors",
      "beach", "shopping", "show", "tour", "wellness", "sports",
    ]);
  });

  it("asks something once an option past its *Any* is pressed, and nothing before", () => {
    for (const d of FILTER_DEFS) {
      expect(d.asked(NONE)).toEqual([]);
      const pressed = d.press(NONE, d.options(USD)![1]!.value);
      expect(d.asked(pressed)).toHaveLength(1);
      expect(d.drop(pressed, d.asked(pressed)[0]!)).toEqual(NONE);
    }
  });
});

// Mitchell, 2026-11-16: "There should be a filter when on yours tab to filter
// on public/private/all". A question about *Yours*, so it is offered there and
// nowhere else, and it counts and clears like any other question.
describe("Yours' public / private question", () => {
  it("is offered on Yours, as All, Public and Private", () => {
    const options = def("visibility").options(USD)!;
    expect(options.map((o) => o.value)).toEqual(["all", "public", "private"]);
    expect(options.map((o) => o.label)).toEqual(["All", "Public", "Private"]);
  });

  // Under Everyone every day but yours is public, and under Saved every day is
  // someone's you took: the question has no honest answer there, so `null`
  // keeps it off every control and the screen clears it from state.
  it.each(["everyone", "saved"] as const)("is not offered on %s", (scope) => {
    expect(def("visibility").options({ ...USD, scope })).toBeNull();
  });

  it("asks nothing at All, and something at Public or Private", () => {
    expect(chips({ ...NONE, visibility: "public" })).toEqual([["visibility", "Public"]]);
    expect(chips({ ...NONE, visibility: "public" }, { ...USD, scope: "everyone" })).toEqual([]);
    expect(filtersLabel({ ...NONE, visibility: "private" })).toBe("Filters · 1");
  });
});
