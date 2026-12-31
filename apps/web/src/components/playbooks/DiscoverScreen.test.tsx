import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tripCoverFactory } from "@tc/factories";
import { DiscoverResponse } from "@/lib/playbooks";
import type { DiscoverDay } from "@/lib/playbooks";
import { followHistory } from "@/test-support/nextHistory";

const searchPlaybooksMock = vi.fn();
const searchPlacesMock = vi.fn();
vi.mock("@/lib/apiClient", () => ({
  searchPlaybooks: (...args: unknown[]) => searchPlaybooksMock(...args),
  searchPlaces: (...args: unknown[]) => searchPlacesMock(...args),
}));
const trackMock = vi.fn();
vi.mock("@/lib/analytics", () => ({ track: (...args: unknown[]) => trackMock(...args) }));
// Who is reading. `undefined` (not known yet) unless a test says otherwise —
// the state in which the screen renders as it did before ADR-061.
let session: { id: string } | null | undefined = undefined;
vi.mock("@/components/account/useSessionUser", () => ({
  useSessionUser: () => session,
  useKnownSessionUser: () => session,
}));
// A signed-in reader is offered the page's assistant, whose button holds a
// router; nothing here presses it.
vi.mock("next/navigation", async (actual) => ({
  ...(await actual<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn(), back: vi.fn(), forward: vi.fn() }),
}));

import { DiscoverScreen } from "./DiscoverScreen";
import { matchLine } from "./DiscoverCard";
import { DISCOVER_URL_DEFAULTS, discoverQueryString, type DiscoverUrlState } from "./discoverUrl";

function day(over: Partial<DiscoverDay> = {}): DiscoverDay {
  return {
    savedDayId: "aa000000-0000-4000-8000-000000000001",
    ownerId: "dev-alice",
    ownerDisplayName: "Alice C.",
    name: "Kyoto temples on foot",
    cities: ["Kyoto"],
    matchedCities: [],
    stopCount: 4,
    dayCount: 1,
    window: { start: "07:30", end: "18:30" },
    preview: [],
    totalCost: { amountMinor: 2_700, currency: "USD" },
    adds: 2,
    rating: null,
    reviewCount: 0,
    visibility: "public",
    authorKind: "human",
    sourceTripName: "Japan",
    createdAt: "2026-08-01T00:00:00.000Z",
    publishedAt: "2026-08-02T00:00:00.000Z",
    isMine: false,
    cover: null,
    description: null,
    tags: [],
    namedTags: [],
    linkedTags: [],
    ...over,
  };
}

function response(over: Partial<DiscoverResponse> = {}): DiscoverResponse {
  const days = over.days ?? [day()];
  return {
    days,
    siblings: [],
    budgetCurrency: "USD",
    truncated: false,
    // A complete answer unless a test says otherwise: the match IS the page.
    matchCount: days.length,
    matchCountExact: true,
    sharedPlaybookCount: 1,
    nextCursor: null,
    ...over,
  };
}

const ok = <T,>(value: T) => ({ ok: true as const, value });

/** A filter chip's words, as a reader sees them. */
const chipText = (el: HTMLElement) => el.textContent;

beforeEach(() => {
  // Plan and referral reads a screen makes on the side (`useAiEntitled`, `useReferralLink`) go through
  // `send()` to the page's own origin, which the unit lane refuses; answer them with a refusal.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
  vi.useFakeTimers({ shouldAdvanceTime: true });
  searchPlaybooksMock.mockReset().mockResolvedValue(ok(response()));
  searchPlacesMock.mockReset().mockResolvedValue(ok([{ kind: "city", city: "Kyoto", days: 3 }]));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  cleanup();
  session = undefined;
  // The screen writes its state into the URL; a test that set `?rating=4`
  // must not hand it to the next one.
  window.history.replaceState(null, "", "/");
});

/**
 * The screen as the page renders it: under the URL its `initial` was read
 * from, which the screen reads again on mount (back from a day).
 */
function at(initial: Partial<DiscoverUrlState>) {
  const query = discoverQueryString({ ...DISCOVER_URL_DEFAULTS, ...initial });
  window.history.replaceState(window.history.state, "", `/playbooks${query === "" ? "" : `?${query}`}`);
  return <DiscoverScreen initial={initial} />;
}

/** The debounce is 250ms; nothing reaches the endpoint before it elapses. */
async function typeCity(text: string): Promise<void> {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  await user.type(screen.getByLabelText("Search cities and countries"), text);
  await vi.advanceTimersByTimeAsync(300);
}

// M65 decision 7: a search the reader makes is counted, never what they typed.
describe("Discover reporting", () => {
  it("reports discover-search, with no payload, when the reader changes the search, and not on arrival", async () => {
    trackMock.mockReset();
    render(<DiscoverScreen />);
    await waitFor(() => expect(searchPlaybooksMock).toHaveBeenCalled());
    expect(trackMock).not.toHaveBeenCalled();
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole("tab", { name: "Yours" }));
    await waitFor(() => expect(trackMock).toHaveBeenCalledTimes(1));
    expect(trackMock).toHaveBeenCalledWith("discover-search");
  });
});

describe("Discover", () => {
  it("asks the endpoint once the page mounts, and shows the cards", async () => {
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());
    expect(screen.getByText("Kyoto temples on foot")).toBeTruthy();
  });

  // ADR-041 decision 5, as amended 2026-10-03: `authorKind` is a fact the
  // database keeps, not one a card advertises. A generated day and a kept one
  // read the same on Discover.
  it("says nothing on a card about whether a day was generated", async () => {
    searchPlaybooksMock.mockResolvedValue(
      ok(
        response({
          days: [
            day({ savedDayId: "aa000000-0000-4000-8000-000000000009", name: "Railay at first light", authorKind: "ai" }),
            day({ name: "Kyoto temples on foot", authorKind: "human" }),
          ],
        }),
      ),
    );
    render(<DiscoverScreen />);
    expect(await screen.findByText("Railay at first light")).toBeTruthy();
    expect(screen.queryByText(/\bAI\b/)).toBeNull();
  });

  it("shows a skeleton grid before the first answer arrives, and never after", async () => {
    let release: (value: unknown) => void = () => {};
    searchPlaybooksMock.mockReturnValueOnce(new Promise((r) => (release = r)));
    render(<DiscoverScreen />);
    expect(screen.getByRole("status", { name: "Loading days" })).toBeTruthy();
    release(ok(response()));
    await waitFor(() => expect(screen.queryByRole("status", { name: "Loading days" })).toBeNull());
  });

  // The exit-gate line: matched filled, the rest outlined, and the per-card
  // line present.
  it("fills the matched city, outlines the rest, and prints the per-card line", async () => {
    searchPlaybooksMock.mockResolvedValue(
      ok(response({ days: [day({ cities: ["Kyoto", "Uji"], matchedCities: ["Kyoto"] })] })),
    );
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("match-line")).toBeTruthy());

    expect(screen.getByTestId("match-line").textContent).toBe("Kyoto matched · also Uji");
    const chips = screen.getByTestId("city-chips");
    expect(within(chips).getByText("Kyoto").getAttribute("data-matched")).toBe("true");
    expect(within(chips).getByText("Uji").getAttribute("data-matched")).toBe("false");
  });

  // The card's money line is what the day costs EACH (ADR-060 decision 7). A
  // saved stop's price is per person and a saved day carries no people, so
  // the sum `savedDayFacts` builds is already one person's, and the card says
  // so as the design's "$N each" does. The word was removed once (2026-09-01,
  // when nothing yet said a price was per person); a claim that lives only in
  // a template literal is the KI-1/KI-14 shape, so it is pinned here.
  it("prints the day's price as what it costs each", async () => {
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());
    const line = screen.getByText(/\$27\.00/);
    expect(line.textContent).toMatch(/ · \$27\.00 each$/);
  });

  it("says nothing about matching on an unfiltered browse", () => {
    expect(matchLine({ cities: ["Kyoto"], matchedCities: [] })).toBeNull();
    expect(matchLine({ cities: ["Kyoto"], matchedCities: ["Kyoto"] })).toBe("Kyoto matched");
  });

  // **A TAB since M26 link 2** (SPEC §33.2), not a `SegmentedControl` pill —
  // scope is a PLACE, and a pill is what a filter looks like on this page. It
  // is still not a second route, which is the half of this claim that survives
  // the change of control.
  it("sends the scope as a tab, and it is still a place on this page rather than a link", async () => {
    render(<DiscoverScreen />);
    await waitFor(() => expect(searchPlaybooksMock).toHaveBeenCalled());
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(
      screen.getByRole("tab", { name: "Yours" }),
    );
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ scope: "yours" })),
    );
    // Not a second page: no navigation, and the results list is still the one
    // this component owns.
    expect(screen.queryByRole("link", { name: /yours/i })).toBeNull();
  });

  // ADR-061: a reader with no account owns nothing, so *Yours* and *Saved* are
  // not places they can be. Seeded from a pasted `?scope=saved` on purpose — the
  // link a signed-in reader copies is the link a stranger opens.
  // M50 part 6: the grid has a title a person would write, chosen by what the
  // list is (the sort, or whose days).
  it.each([
    ["everyone", "top", "Worth borrowing right now"],
    ["everyone", "most-added", "The days people keep adding to their trips"],
    ["everyone", "highest-rated", "Rated best by the people who went"],
    ["everyone", "most-reviewed", "The days with the most said about them"],
    ["everyone", "newest", "Just shared"],
    ["yours", "newest", "Days you kept from your trips"],
    ["saved", "highest-rated", "Days you have taken into a trip"],
  ] as const)("titles a %s list sorted %s %j", async (scope, sort, title) => {
    render(at({ scope, sort }));
    expect(await screen.findByRole("heading", { level: 2, name: title })).toBeTruthy();
  });

  // Its cards come in sizes the days decide, and their titles sit one level
  // under it. Test-pruning: two cards — this page test's contribution is that
  // the page applies `discoverSizes` and titles cards under the results
  // heading; the rules themselves are proven at the unit layer in
  // DiscoverCard.test.tsx.
  it("sizes the results from the days, each card titled under the results' heading", async () => {
    const two = [
      day({ savedDayId: "aa000000-0000-4000-8000-000000000000", name: "Day 0", cover: tripCoverFactory.build(), adds: 9 }),
      day({ savedDayId: "aa000000-0000-4000-8000-000000000001", name: "Day 1" }),
    ];
    searchPlaybooksMock.mockResolvedValue(ok(response({ days: two })));
    render(<DiscoverScreen />);
    const results = await screen.findByRole("list", { name: "Results" });
    expect(within(results).getAllByTestId("discover-card").map((card) => card.getAttribute("data-size"))).toEqual([
      "feature", "standard",
    ]);
    expect(within(results).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(
      two.map((d) => d.name),
    );
  });

  // The cards on screen are the last answer until a new one lands, and for
  // good when the read fails; the title has to name that answer, not the tab
  // just clicked.
  it("keeps the results' title on the answer shown while a new scope loads or fails", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<DiscoverScreen />);
    expect(
      await screen.findByRole("heading", { level: 2, name: "Worth borrowing right now" }),
    ).toBeTruthy();

    searchPlaybooksMock.mockResolvedValue({ ok: false, error: { status: 500, message: "boom" } });
    await user.click(screen.getByRole("tab", { name: "Saved" }));
    expect(await screen.findByTestId("library-sync-failure")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Worth borrowing right now" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Days you have taken into a trip" })).toBeNull();
  });

  // The empty state says why it is empty: a read that failed, a place with
  // nothing in it yet, or questions nothing answers. Only the last has filters
  // to drop.
  it("says the library did not load when the first read fails, and offers no filters to drop", async () => {
    searchPlaybooksMock.mockResolvedValue({ ok: false, error: { status: 0, message: "offline" } });
    render(<DiscoverScreen />);
    expect(await screen.findByRole("heading", { level: 2, name: "The library did not load" })).toBeTruthy();
    expect(screen.getByText("Retry above, and the search you set up is still here.")).toBeTruthy();
    expect(screen.queryByText(/Try fewer filters/)).toBeNull();
    expect(screen.queryByTestId("discover-search-everywhere")).toBeNull();
  });

  it("tells a new account with nothing of its own that it has kept nothing, not that it filtered too much", async () => {
    searchPlaybooksMock.mockResolvedValue(ok(response({ days: [] })));
    render(at({ scope: "yours" }));
    expect(await screen.findByRole("heading", { level: 2, name: "You have not kept a day yet" })).toBeTruthy();
    expect(screen.queryByText(/Try fewer filters/)).toBeNull();
    expect(screen.queryByTestId("discover-search-everywhere")).toBeNull();
  });

  it("tells a reader with nothing saved how a day gets there", async () => {
    searchPlaybooksMock.mockResolvedValue(ok(response({ days: [] })));
    render(at({ scope: "saved" }));
    expect(
      await screen.findByRole("heading", { level: 2, name: "You have not taken a day into a trip yet" }),
    ).toBeTruthy();
    expect(screen.getByText("Add a day from the library to one of your trips and it shows up here.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Days you have taken into a trip" })).toBeNull();
  });

  it("offers a reader with no account no scope tabs, and reads Everyone whatever the URL says", async () => {
    session = null;
    searchPlaybooksMock.mockResolvedValue(ok(response({ days: [] })));
    render(at({ scope: "saved" }));

    // One level under the screen's h1 (axe heading-order on /playbooks).
    expect(await screen.findByRole("heading", { level: 2, name: "Nothing has been shared yet" })).toBeTruthy();
    expect(screen.queryByRole("tablist", { name: "Whose days" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Saved" })).toBeNull();
    expect(searchPlaybooksMock).toHaveBeenCalled();
    for (const [query] of searchPlaybooksMock.mock.calls) expect(query).toMatchObject({ scope: "everyone" });
    // *Saved*'s empty copy is about the reader's own trips, which they have none of.
    expect(screen.queryByText(/to one of your trips and it shows up here/)).toBeNull();
  });

  // Only on a CONFIRMED signed-out session: while it is being read, the tabs
  // and the URL's scope stand, so a signed-in reader never sees either move.
  it("keeps the tabs and the URL's scope while the session is not known", async () => {
    session = undefined;
    render(at({ scope: "saved" }));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ scope: "saved" })),
    );
    expect(screen.getByRole("tab", { name: "Saved" })).toBeTruthy();
  });

  // §15's four sorts, restored by M12 link 5 now that `saved_days` carries a
  // rating and a review count. Each one has to REACH the endpoint — a menu
  // offering "Highest rated" that sent `most-added` would look right and order
  // wrong — and the trigger on the results sentence reads back the choice.
  it("offers all five sorts on the results sentence, and each one reaches the endpoint", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<DiscoverScreen />);
    await screen.findByTestId("discover-results");

    const sorts = [
      ["highest-rated", "Highest rated"],
      ["most-reviewed", "Most reviewed"],
      ["newest", "Newest"],
      ["most-added", "Most added"],
      // Last: Top is the default, so choosing it first would change nothing.
      ["top", "Top"],
    ] as const;
    for (const [value, label] of sorts) {
      await user.click(screen.getByTestId("discover-sort"));
      await user.click(screen.getByRole("button", { name: label }));
      await waitFor(() =>
        expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ sort: value })),
      );
      expect(screen.getByTestId("discover-sort").textContent).toBe(`${label} ▾`);
      // The order shown is in its name too (WCAG 2.5.3, axe `label-content-name-mismatch`).
      expect(screen.getByRole("button", { name: `Sort: ${label}` })).toBe(screen.getByTestId("discover-sort"));
    }
  });

  // M61 decision 12: Top is the one default, on every scope, and Newest is
  // always one choice away — "my latest first" on Yours is the Newest answer.
  it.each(["everyone", "yours", "saved"] as const)(
    "offers Newest on the %s scope, starting on Top, and it reaches the endpoint",
    async (scope) => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(at({ scope }));
      await screen.findByTestId("discover-results");
      expect(screen.getByTestId("discover-sort").textContent).toBe("Top ▾");

      await user.click(screen.getByTestId("discover-sort"));
      await user.click(screen.getByTestId("discover-sort-newest"));
      await waitFor(() =>
        expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ scope, sort: "newest" })),
      );
      expect(screen.getByTestId("discover-sort").textContent).toBe("Newest ▾");
    },
  );

  // §35.5: Rating is the first group in the one *Filters* menu. Set, it is a
  // question like any other — it reaches the endpoint, counts toward the
  // badge, surfaces as a chip reading its value, and *Clear all* drops it.
  it("reaches the rating floor through the Filters menu, counts it, chips it and clears it", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<DiscoverScreen />);
    await screen.findByTestId("discover-results");
    expect(screen.queryByTestId(/^filter-chip-rating-/)).toBeNull();

    await user.click(screen.getByTestId("filter-more"));
    await user.click(screen.getByTestId("filter-more-rating-4"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ rating: "4" })),
    );
    expect(chipText(screen.getByTestId("filter-more"))).toBe("Filters · 1");
    expect(chipText(screen.getByTestId("filter-chip-rating-4"))).toBe("4+ stars");
    await user.keyboard("{Escape}");

    await user.click(screen.getByTestId("discover-clear-filters"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ rating: "any" })),
    );
    expect(screen.queryByTestId(/^filter-chip-rating-/)).toBeNull();
  });

  // Four bands over three edges (Mitchell, Vercel toolbar comment on
  // `/playbooks` at 411px, 2026-09-01: "the default budget options are pretty
  // unrealistic, let's make them sub 200, sub 500, sub 1000 and above 1000"),
  // read as mutually exclusive ranges rather than four overlapping "sub N"s —
  // see `BudgetBand` in lib/playbooks.ts. This is the assertion that pins the
  // labels (and therefore the edges: $200 / $500 / $1,000) so a future change
  // to `BUDGET_BAND_EDGES` cannot drift from what the control actually shows.
  it("offers four budget bands over $200/$500/$1,000, not the old three", async () => {
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(
      screen.getByTestId("filter-more"),
    );
    for (const label of [
      "Any budget",
      "Under $200.00 each",
      "$200.00 – $500.00 each",
      "$500.00 – $1,000.00 each",
      "Over $1,000.00 each",
    ]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
  });

  // §35.5: one *Filters* menu holds every filter, and there are no face chips.
  // A set filter surfaces as its own chip reading **its value** — one still
  // reading "Budget" once a budget is chosen makes the reader open it to find
  // out what they asked for — and that chip clears it in place.
  it("reaches Budget through the Filters menu, then shows it as a chip that clears in place", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());
    expect(screen.queryByTestId(/^filter-chip-budget-/)).toBeNull();

    await user.click(screen.getByTestId("filter-more"));
    await user.click(screen.getByTestId("filter-more-budget-under200"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ budget: "under200" }),
      ),
    );
    expect(chipText(screen.getByTestId("filter-chip-budget-under200"))).toBe("Under $200.00 each");

    await user.keyboard("{Escape}");
    await user.click(screen.getByTestId("filter-chip-budget-under200"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ budget: "any" })),
    );
    expect(screen.queryByTestId(/^filter-chip-budget-/)).toBeNull();
  });

  // §35.5: the trigger says how many questions are being asked — never the
  // scope or the sort — and wears the brand tint once it is more than none.
  it("labels the trigger Filters, then Filters · N as questions are asked", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());
    expect(chipText(screen.getByTestId("filter-more"))).toBe("Filters");

    await user.click(screen.getByTestId("discover-sort"));
    await user.click(screen.getByTestId("discover-sort-newest"));
    expect(chipText(screen.getByTestId("filter-more"))).toBe("Filters");

    await user.click(screen.getByTestId("filter-more"));
    await user.click(screen.getByTestId("filter-more-budget-under200"));
    await user.click(screen.getByTestId("filter-more-length-one"));
    expect(chipText(screen.getByTestId("filter-more"))).toBe("Filters · 2");
  });

  // Length appears in the row only once it carries a value, and lives in the
  // *Filters* menu until then.
  it("keeps Length out of the row until it is asked, then shows it as a chip", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());
    expect(screen.queryByTestId(/^filter-chip-length-/)).toBeNull();

    await user.click(screen.getByTestId("filter-more"));
    await user.click(screen.getByTestId("filter-more-length-two-three"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ lengths: ["two-three"] }),
      ),
    );
    expect(chipText(screen.getByTestId("filter-chip-length-two-three"))).toBe("2-3 days");
  });

  // Mitchell, 2026-12-31: tags and lengths take several picks, and each pick
  // is its own chip rather than one for the lot, dropped by itself.
  it("takes several tags and lengths, each its own chip that drops only itself", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<DiscoverScreen />);
    await screen.findByTestId("discover-results");
    await user.click(screen.getByTestId("filter-more"));
    for (const id of ["tag-meal", "tag-beach", "length-one", "length-four-six"]) {
      await user.click(screen.getByTestId(`filter-more-${id}`));
    }
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ tags: ["meal", "beach"], lengths: ["one", "four-six"] }),
      ),
    );
    expect(chipText(screen.getByTestId("filter-more"))).toBe("Filters · 4");
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Remove Food" }));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ tags: ["beach"], lengths: ["one", "four-six"] }),
      ),
    );
    expect(screen.queryByRole("button", { name: "Remove Food" })).toBeNull();
    expect(screen.getByRole("button", { name: "Remove Beach" })).toBeTruthy();
    expect(screen.getByTestId("discover-filters").matches(":focus")).toBe(true);
    expect(new URLSearchParams(window.location.search).getAll("length")).toEqual(["one", "four-six"]);
  });

  // **The season filter is cut** (§33.2 — it filtered on the month a day was
  // run and nobody used it). This test used to drive it; it now holds the cut,
  // because a filter removed with nothing asserting its absence is one that
  // quietly comes back.
  //
  // **The concept is not cut.** `seasonOfMonth` and `SEASON_MONTHS` stay —
  // `pnpm content:verify` prints season occupancy and is a separate consumer.
  it("no longer filters by season, and never sends one", async () => {
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());

    expect(screen.queryByLabelText(/season/i)).toBeNull();
    expect(screen.queryByText(/any season/i)).toBeNull();
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(
      screen.getByTestId("filter-more"),
    );
    expect(screen.queryByText(/season/i)).toBeNull();

    for (const call of searchPlaybooksMock.mock.calls) {
      expect(call[0]).not.toHaveProperty("season");
    }
  });

  // The budget bands compare minor units, so they only mean something inside
  // one currency. A mixed result set hides the control rather than comparing
  // numbers that are not comparable.
  it("hides the budget filter when the results do not share a currency", async () => {
    searchPlaybooksMock.mockResolvedValue(ok(response({ budgetCurrency: null })));
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByTestId("filter-more"));
    expect(screen.queryByText("Budget")).toBeNull();
    expect(screen.queryByTestId("filter-more-budget-any")).toBeNull();
    expect(screen.getByTestId("filter-more-length-one")).toBeTruthy();
  });

  // ONE way out of the empty state, not two. "Drop the filters" and "Search
  // everywhere" both reset to the same no-filters state, and the first was
  // disabled in exactly the case the empty state was unreachable — a dead
  // control beside a live one (Mitchell, 2026-09-01).
  it("offers only Search everywhere when nothing matches, and it really clears the filters", async () => {
    searchPlaybooksMock.mockResolvedValue(ok(response({ days: [] })));
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByText("Nothing has been shared yet")).toBeTruthy());

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByTestId("filter-more"));
    await user.click(screen.getByTestId("filter-more-length-four-six"));
    await user.keyboard("{Escape}");
    expect(await screen.findByRole("heading", { level: 2, name: "No day fits all of that" })).toBeTruthy();
    expect(screen.getByText("Try fewer filters, or search everywhere below.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Drop the filters" })).toBeNull();
    await user.click(screen.getByTestId("discover-search-everywhere"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ cities: [], budget: "any", lengths: [], tags: [] }),
      ),
    );
  });

  // **A place is never reset by a control about questions** (§33.2). *Search
  // everywhere* used to spread `NO_FILTERS`, which put `scope` back to
  // `everyone` — so somebody looking at *Saved*, finding nothing and asking to
  // widen the search was moved to a different place without asking.
  it("keeps the scope when Search everywhere drops the questions", async () => {
    searchPlaybooksMock.mockResolvedValue(ok(response({ days: [] })));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByRole("tab", { name: "Saved" })).toBeTruthy());

    await user.click(screen.getByRole("tab", { name: "Saved" }));
    await user.click(screen.getByTestId("filter-more"));
    await user.click(screen.getByTestId("filter-more-length-four-six"));
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ scope: "saved", lengths: ["four-six"] }),
      ),
    );

    await user.click(await screen.findByTestId("discover-search-everywhere"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ scope: "saved", cities: [], lengths: [], tags: [] }),
      ),
    );
  });

  // §33.2: the count excludes scope and sort. The phone badge used to count
  // "sorted by newest" as a filter, which it is not.
  it("counts only the questions, never the place or the ordering", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());
    // Nothing asked yet: no Clear all at all.
    expect(screen.queryByTestId("discover-clear-filters")).toBeNull();

    // A place and an ordering are not questions.
    await user.click(screen.getByRole("tab", { name: "Yours" }));
    await user.click(screen.getByTestId("discover-sort"));
    await user.click(screen.getByTestId("discover-sort-newest"));
    expect(screen.queryByTestId("discover-clear-filters")).toBeNull();

    // A question is.
    await user.click(screen.getByTestId("filter-more"));
    await user.click(screen.getByTestId("filter-more-budget-over1000"));
    await user.keyboard("{Escape}");
    expect(chipText(screen.getByTestId("filter-more"))).toBe("Filters · 1");

    // And clearing them leaves the place and the ordering where they were.
    await user.click(screen.getByTestId("discover-clear-filters"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ scope: "yours", sort: "newest", budget: "any" }),
      ),
    );
  });

  // Mitchell, 2026-11-16: "There should be a filter when on yours tab to
  // filter on public/private/all". A question, so it lives in the Filters menu
  // with the others, and only on Yours, the one tab that lists both kinds.
  it("offers Yours a public / private filter, sends it, and drops it with the tab", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(at({ scope: "yours" }));
    await screen.findByTestId("discover-results");

    await user.click(screen.getByTestId("filter-more"));
    expect(screen.getByTestId("filter-more-visibility-all").getAttribute("aria-pressed")).toBe("true");
    await user.click(screen.getByTestId("filter-more-visibility-private"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ scope: "yours", visibility: "private" }),
      ),
    );
    await user.keyboard("{Escape}");
    expect(chipText(screen.getByTestId("filter-chip-visibility-private"))).toBe("Private");
    expect(chipText(screen.getByTestId("filter-more"))).toBe("Filters · 1");
    expect(new URLSearchParams(window.location.search).get("visibility")).toBe("private");
    // Yours holds private days too, so it counts days, not shared ones.
    await waitFor(() => expect(screen.getByTestId("discover-results-line").textContent).toBe("1 day"));

    // Everyone has no private half to ask about: the question goes with the tab.
    await user.click(screen.getByRole("tab", { name: "Everyone" }));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ scope: "everyone", visibility: "all" }),
      ),
    );
    expect(screen.queryByTestId(/^filter-chip-visibility-/)).toBeNull();
    expect(new URLSearchParams(window.location.search).get("visibility")).toBeNull();
    await user.click(screen.getByTestId("filter-more"));
    expect(screen.queryByTestId("filter-more-visibility-all")).toBeNull();
    expect(screen.getByTestId("filter-more-rating-any")).toBeTruthy();
  });

  // §33.2: the sentence states the COUNT only. It used to end ", most added
  // first" — beside a live Sort control that both duplicated it and could
  // contradict it.
  it("states the count and nothing about the ordering", async () => {
    searchPlaybooksMock.mockResolvedValue(
      ok(response({ days: [day(), day({ savedDayId: "aa000000-0000-4000-8000-000000000002" })] })),
    );
    render(<DiscoverScreen />);
    const line = await screen.findByTestId("discover-results-line");
    expect(line.textContent).toBe("2 shared days");
    expect(line.textContent).not.toMatch(/most added|newest|first/i);
  });

  // §33.2 spells the sentence `N shared days · <sort> ▾`, and the `·` was
  // missing: the count and the sort sat side by side with only a `gap-x-3.5`
  // between them, which reads as two controls rather than one sentence. Found
  // by looking at the preview, 2026-09-20 — no assertion in this file was
  // wrong, because none of them named the separator.
  //
  // It is asserted as a SIBLING of the count rather than inside it: the sort
  // control is hidden on a phone (it lives in the filter sheet there) and the
  // separator is hidden with it, so folding the `·` into
  // `discover-results-line` would leave a middot trailing the count alone.
  it("separates the count from the sort with a middot", async () => {
    render(<DiscoverScreen />);
    const sep = await screen.findByTestId("discover-results-sep");
    expect(sep.textContent).toBe("·");
    // Decorative punctuation between two elements — a screen reader that read
    // "middot" here would be reading the layout out loud.
    expect(sep.getAttribute("aria-hidden")).toBe("true");
    expect((await screen.findByTestId("discover-results-line")).textContent).not.toContain("·");
  });

  // KI-2026-09-23-h: the sentence read `days.length`, so with 148 published
  // days and no place chosen it said "24 shared days" — the page, not the
  // match. A truncated answer states both numbers.
  it("states how many days match, not how many fit on the page", async () => {
    const page = Array.from({ length: 24 }, (_, i) =>
      day({ savedDayId: `aa000000-0000-4000-8000-${String(i).padStart(12, "0")}` }),
    );
    searchPlaybooksMock.mockResolvedValue(ok(response({ days: page, truncated: true, matchCount: 148 })));
    render(<DiscoverScreen />);
    expect((await screen.findByTestId("discover-results-line")).textContent).toBe("24 of 148 shared days");
  });

  // M42 part 5: Discover pages. The next page is a link, so a crawler reaches
  // it, under the same search and after the last card's cursor; a later page
  // links back to the first.
  it("links to the next page of the same search, and back to the first", async () => {
    const last = "aa000000-0000-4000-8000-000000000024";
    searchPlaybooksMock.mockResolvedValue(ok(response({ nextCursor: last })));
    render(at({ cities: ["Kyoto"], tags: ["nightlife"] }));
    expect((await screen.findByRole("link", { name: "Next page" })).getAttribute("href")).toBe(
      `/playbooks?city=Kyoto&tag=nightlife&after=${last}`,
    );
    expect(screen.queryByRole("link", { name: "First page" })).toBeNull();
    cleanup();

    searchPlaybooksMock.mockResolvedValue(ok(response()));
    render(at({ cities: ["Kyoto"], tags: ["nightlife"], after: last }));
    expect((await screen.findByRole("link", { name: "First page" })).getAttribute("href")).toBe(
      "/playbooks?city=Kyoto&tag=nightlife",
    );
    expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ tags: ["nightlife"], after: last }));
    expect(screen.queryByRole("link", { name: "Next page" })).toBeNull();
  });

  // A cursor belongs to the search it was read under: page two of Kyoto is
  // not a place to start a search for Kyoto rated four stars.
  it("starts from the first page when the search changes", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const last = "aa000000-0000-4000-8000-000000000024";
    render(at({ after: last }));
    await screen.findByTestId("discover-results");
    await user.click(screen.getByTestId("filter-more"));
    await user.click(screen.getByTestId("filter-more-tag-beach"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ tags: ["beach"], after: null })),
    );
  });

  // The budget band is not in the URL, so a link to page two would read a
  // different list: every day after the cursor at any price. With a band on,
  // Next page turns the page in place, under the band.
  it("pages under a budget band without leaving it", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const last = "aa000000-0000-4000-8000-000000000024";
    searchPlaybooksMock.mockResolvedValue(ok(response({ nextCursor: last })));
    render(at({ cities: ["Kyoto"] }));
    await screen.findByTestId("discover-results");
    await user.click(screen.getByTestId("filter-more"));
    await user.click(screen.getByTestId("filter-more-budget-under200"));
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ budget: "under200" })),
    );
    await user.click(await screen.findByRole("button", { name: "Next page" }));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ cities: ["Kyoto"], budget: "under200", after: last }),
      ),
    );
    expect(screen.queryByRole("link", { name: "Next page" })).toBeNull();
  });

  // The button pressed is gone while the page it turned to loads; focus
  // lands on the list, not on the document.
  it("keeps focus on the list when a page turns in place", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const last = "aa000000-0000-4000-8000-000000000024";
    searchPlaybooksMock.mockResolvedValue(ok(response({ nextCursor: last })));
    render(at({ cities: ["Kyoto"] }));
    await screen.findByTestId("discover-results");
    await user.click(screen.getByTestId("filter-more"));
    await user.click(screen.getByTestId("filter-more-budget-under200"));
    await user.keyboard("{Escape}");
    const next = await screen.findByRole("button", { name: "Next page" });
    searchPlaybooksMock.mockReturnValue(new Promise(() => {}));
    next.focus();
    await user.keyboard("{Enter}");
    // Found by its name: focus lands on a list a screen reader can announce.
    expect(screen.getByRole("list", { name: "Results" }).matches(":focus")).toBe(true);
  });

  // The cursor on screen while a new search loads is the last search's, and
  // no next page of this one.
  it("offers no next page while a new search is still loading", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const last = "aa000000-0000-4000-8000-000000000024";
    searchPlaybooksMock.mockResolvedValue(ok(response({ nextCursor: last })));
    render(<DiscoverScreen />);
    expect(await screen.findByRole("link", { name: "Next page" })).toBeTruthy();
    searchPlaybooksMock.mockReturnValue(new Promise(() => {}));
    await user.click(screen.getByTestId("filter-more"));
    await user.click(screen.getByTestId("filter-more-tag-beach"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ tags: ["beach"] })),
    );
    expect(screen.queryByRole("link", { name: "Next page" })).toBeNull();
  });

  // Past the candidate window with a budget band on, the count is a floor and
  // the sentence must not state it as a total.
  it("marks a count that is only a floor", async () => {
    searchPlaybooksMock.mockResolvedValue(
      ok(response({ days: [day()], truncated: true, matchCount: 1, matchCountExact: false })),
    );
    render(<DiscoverScreen />);
    expect((await screen.findByTestId("discover-results-line")).textContent).toBe("1+ shared days");
  });

  // A server one deploy behind sends neither count field. The body must still
  // PARSE (a required field would put Discover into its error state for a
  // rollout), and the sentence falls back to the page it states was shown.
  it("reads a body from a server that predates the match count", async () => {
    const older: Record<string, unknown> = {
      ...response({ days: [day(), day({ savedDayId: "aa000000-0000-4000-8000-000000000099" })] }),
    };
    delete older.matchCount;
    delete older.matchCountExact;
    searchPlaybooksMock.mockResolvedValue(ok(DiscoverResponse.parse(older)));
    render(<DiscoverScreen />);
    expect((await screen.findByTestId("discover-results-line")).textContent).toBe("2 shared days");
  });

  it("says one shared day rather than 1 shared days", async () => {
    render(<DiscoverScreen />);
    expect((await screen.findByTestId("discover-results-line")).textContent).toBe("1 shared day");
  });

  // "Who shares the most" over a library nobody has shared into ranks an empty
  // column. `sharedPlaybookCount` ignores every filter on the query, so a search
  // that matches nothing does not take the link away — only an empty library
  // does.
  it("shows the leaderboard link only when something is published", async () => {
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());
    // Discover is the board's only entrance (project rule 1: not in the top
    // bar), so where the link goes is part of the same claim as whether it is
    // here at all.
    expect(screen.getByRole("link", { name: /Who shares the most/ }).getAttribute("href")).toBe(
      "/playbooks/board",
    );

    cleanup();
    searchPlaybooksMock.mockResolvedValue(ok(response({ days: [], sharedPlaybookCount: 0 })));
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByText("Nothing has been shared yet")).toBeTruthy());
    expect(screen.queryByRole("link", { name: /Who shares the most/ })).toBeNull();
  });

  // A filtered-to-nothing search is not an empty library: the link stays.
  it("keeps the leaderboard link when the query matches nothing but the library is not empty", async () => {
    searchPlaybooksMock.mockResolvedValue(ok(response({ days: [], sharedPlaybookCount: 7 })));
    render(at({ cities: ["Kyoto"] }));
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByText("No day fits all of that")).toBeTruthy());
    expect(screen.getByRole("link", { name: /Who shares the most/ })).toBeTruthy();
  });

  it("labels the chip row Busy right now with no query, and Also in these results with one", async () => {
    searchPlaybooksMock.mockResolvedValue(ok(response({ siblings: [{ city: "Osaka", days: 4 }] })));
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("sibling-cities")).toBeTruthy());
    expect(screen.getByText("Busy right now")).toBeTruthy();

    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(
      screen.getByRole("button", { name: "Add Osaka" }),
    );
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByText("Also in these results")).toBeTruthy());
    expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ cities: ["Osaka"] }),
    );
  });

  // A country is a query too: "busy right now" would claim the row is the
  // whole library's busiest when it is the rest of Japan's results.
  it("labels the chip row Also in these results when only a country is asked for", async () => {
    searchPlaybooksMock.mockResolvedValue(ok(response({ siblings: [{ city: "Osaka", days: 4 }] })));
    render(at({ countries: ["JP"] }));
    await screen.findByTestId("sibling-cities");
    expect(screen.getByText("Also in these results")).toBeTruthy();
    expect(screen.queryByText("Busy right now")).toBeNull();
  });

  it("seeds its cities from the URL, so a profile chip lands on a scoped search", async () => {
    render(at({ cities: ["Hakone"] }));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenCalledWith(expect.objectContaining({ cities: ["Hakone"] })),
    );
  });

  // The other direction: a changed sort or floor is written back, so a reload
  // or a copied link lands on the same search rather than on the defaults.
  it("seeds the sort and the floor from the URL, and writes a change back to it", async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(at({ sort: "most-reviewed", rating: "3", countries: ["JP"] }));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ sort: "most-reviewed", rating: "3", countries: ["JP"] }),
      ),
    );
    expect(chipText(screen.getByTestId("filter-chip-rating-3"))).toBe("3+ stars");

    await user.click(screen.getByTestId("filter-more"));
    await user.click(screen.getByTestId("filter-more-rating-4.5"));
    await waitFor(() =>
      expect(new URLSearchParams(window.location.search).get("rating")).toBe("4.5"),
    );
    const url = new URLSearchParams(window.location.search);
    expect(url.get("sort")).toBe("most-reviewed");
    expect(url.getAll("country")).toEqual(["JP"]);
  });

  // Back from a day restores this page from Next's router cache with the props
  // it was first rendered with, under the URL the screen wrote since: opened
  // on Everyone, switched to Yours page two, a day, Back — and the screen came
  // back on Everyone page one (Mitchell, 2026-10-28). The URL wins.
  it("comes back to the tab and the page its URL names, not the ones it was first rendered with", async () => {
    session = { id: "dev-alice" };
    const last = "6f1f8c2e-0000-4000-8000-000000000001";
    window.history.replaceState(null, "", `/playbooks?scope=yours&after=${last}`);
    render(<DiscoverScreen initial={{}} />);
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ scope: "yours", after: last })),
    );
    expect(screen.getByRole("tab", { name: "Yours" }).getAttribute("aria-selected")).toBe("true");
    expect(window.location.search).toBe(`?scope=yours&after=${last}`);
  });

  // The same Back, with *Yours* narrowed to Private: the URL read put *Yours,
  // Private* back, and in the same commit the clearing of unofferable filters,
  // judged against the props' *Everyone*, took Private off again (Mitchell,
  // 2026-12-09: "filter by unpublished, click published, hit back and add the
  // filter by unpublished again").
  it("comes back to Yours narrowed to Private when its URL says so", async () => {
    session = { id: "dev-alice" };
    window.history.replaceState(null, "", "/playbooks?scope=yours&visibility=private");
    render(<DiscoverScreen initial={{}} />);
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ scope: "yours", visibility: "private" }),
      ),
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ visibility: "private" }));
    expect(window.location.search).toBe("?scope=yours&visibility=private");
  });

  // Back restores the server's answer it was first rendered with: a day the
  // reader has just published still sat under Private. The second mount of
  // the same answer reads again.
  it("reads again when Back restores an answer it has already shown", async () => {
    session = { id: "dev-alice" };
    const served = response();
    window.history.replaceState(null, "", "/playbooks");
    const first = render(<DiscoverScreen initial={{}} initialData={served} />);
    await vi.advanceTimersByTimeAsync(500);
    expect(searchPlaybooksMock).not.toHaveBeenCalled();
    first.unmount();

    render(<DiscoverScreen initial={{}} initialData={served} />);
    await waitFor(() => expect(searchPlaybooksMock).toHaveBeenCalledTimes(1));
  });

  // The server seeds a stranger with Everyone whatever the URL says, and hands
  // over its list; the URL read must agree with that seed, or it sets the
  // state again and sends the first search the list exists to save
  // (`seo.spec.ts`, "makes no first search").
  it("sends no first search for a stranger whose URL names a scope they cannot have", async () => {
    session = null;
    window.history.replaceState(null, "", "/playbooks?scope=saved&city=Kyoto");
    render(<DiscoverScreen initial={{ scope: "everyone", cities: ["Kyoto"] }} initialData={response()} />);
    expect(await screen.findByTestId("discover-results")).toBeTruthy();
    await vi.advanceTimersByTimeAsync(500);
    expect(searchPlaybooksMock).not.toHaveBeenCalled();
  });

  // The address bar is not the only reader: Next's router keeps its own idea
  // of the URL, which a later router navigation or refresh starts from. Next
  // syncs a native write into it unless the state carries Next's own `__NA`,
  // which `window.history.state` always does on an app-router page — the
  // trap KI-2026-10-19-a found in the trip header, and this screen had too.
  it("writes a change where Next's router hears it, not only to the address bar", async () => {
    const heard: string[] = [];
    window.history.replaceState({ __NA: true }, "", "/playbooks");
    const restore = followHistory((url) => heard.push(url));
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      render(at({ rating: "3" }));
      await user.click(await screen.findByTestId("filter-more"));
      await user.click(screen.getByTestId("filter-more-rating-4.5"));
      await waitFor(() => expect(new URLSearchParams(window.location.search).get("rating")).toBe("4.5"));
      expect(heard.at(-1)).toBe(`/playbooks${window.location.search}`);
    } finally {
      restore();
    }
  });

  // Project rule 6, the sync-fail half. The previous results stay on screen —
  // a dropped connection is not a reason to blank a page that was true a second
  // ago — and Retry is a real control.
  it("keeps the results under a failure banner, and retries for real", async () => {
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());

    searchPlaybooksMock.mockResolvedValueOnce({
      ok: false,
      error: { status: 0, message: "Network error" },
    });
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(
      screen.getByRole("tab", { name: "Yours" }),
    );
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("library-sync-failure")).toBeTruthy());
    expect(screen.getByText("Kyoto temples on foot")).toBeTruthy();

    const callsBeforeRetry = searchPlaybooksMock.mock.calls.length;
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(
      within(screen.getByTestId("library-sync-failure")).getByRole("button", { name: "Retry" }),
    );
    await waitFor(() => expect(screen.queryByTestId("library-sync-failure")).toBeNull());
    // "retries for real" means a SECOND read happened. The banner clearing on
    // the click alone would satisfy the assertion above, because the base mock
    // already resolves and only the first call was made to fail.
    expect(searchPlaybooksMock.mock.calls.length).toBeGreaterThan(callsBeforeRetry);
  });

  // Project rule 6, the conflict half — and the half of it Discover gets WRONG
  // if the banner is not scoped to one query. Changing a filter re-asks a
  // different question, and a different answer to a different question is not
  // the library moving; this used to raise the banner on every filter change,
  // which is the "retrain everyone to ignore the line" failure the hook's own
  // doc comment warns about (CodeRabbit, PR 102).
  //
  // The banner's real behaviour — a reload of the SAME query answering
  // differently — is `useLibraryRead.test.tsx`'s, because on this screen every
  // re-read is a new query and there is nothing here that can produce the
  // genuine case.
  it("does not call a filter change the library moving", async () => {
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());
    expect(screen.queryByTestId("library-moved")).toBeNull();

    // A wholly different result set, which is the ordinary outcome of narrowing
    // a filter rather than evidence that anything moved.
    searchPlaybooksMock.mockResolvedValue(
      ok(response({ days: [day({ savedDayId: "aa000000-0000-4000-8000-000000000009", adds: 9 })] })),
    );
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(
      screen.getByRole("tab", { name: "Yours" }),
    );
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ scope: "yours" })),
    );
    expect(screen.getByTestId("discover-results")).toBeTruthy();
    expect(screen.queryByTestId("library-moved")).toBeNull();
  });

});

// M23. The card's multi-day branch and the length filter's wiring both shipped
// with the fixture pinned at `dayCount: 1`, so neither was ever exercised here
// — the single-day path asserts nothing about them. Raised by CodeRabbit on
// PR #192, and correctly: a default that never varies is not coverage.
describe("Discover, for a Playbook that is more than one day", () => {
  it("leads the card with the day count", async () => {
    searchPlaybooksMock.mockResolvedValue(ok(response({ days: [day({ dayCount: 3 })] })));
    render(<DiscoverScreen />);
    expect(await screen.findByText(/3 days · 4 stops/)).toBeTruthy();
  });

  // Suppressed at one day on purpose: "1 day ·" on every card is noise that
  // teaches a reader to stop reading the line.
  it("says nothing about days when there is only one", async () => {
    render(<DiscoverScreen />);
    expect(await screen.findByText(/4 stops/)).toBeTruthy();
    expect(screen.queryByText(/1 day ·/)).toBeNull();
  });

  it("sends the chosen length band to the endpoint", async () => {
    render(<DiscoverScreen />);
    await screen.findByText(/4 stops/);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    // Length lives in the *Filters* panel (§33.2) — it is not a face chip.
    await user.click(screen.getByTestId("filter-more"));
    await user.click(screen.getByTestId("filter-more-length-two-three"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ lengths: ["two-three"] })),
    );
  });

  // A button that disabled itself would drop a keyboard's focus out of the panel.
  it("keeps focus on the panel's Clear all once it has nothing left to clear", async () => {
    render(<DiscoverScreen />);
    await screen.findByText(/4 stops/);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByTestId("filter-more"));
    await user.click(screen.getByTestId("filter-more-length-two-three"));
    await user.click(screen.getByTestId("filter-more-clear"));
    const clear = screen.getByTestId("filter-more-clear");
    expect(clear.getAttribute("aria-disabled")).toBe("true");
    expect(clear.hasAttribute("disabled")).toBe(false);
    expect(clear.matches(":focus")).toBe(true);
  });

  it("starts unfiltered by length", async () => {
    render(<DiscoverScreen />);
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ lengths: [] })),
    );
  });
});

// The exit gate names four states for the search box and asks that all four be
// reachable against the real endpoint. These prove the component renders each
// one distinctly; `api/places/route.int.test.ts` proves the endpoint produces
// them, and the e2e spec walks the pair.
describe("Discover place search", () => {
  it("shows loading, then the matches, and adds one as a chip", async () => {
    render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.type(screen.getByLabelText("Search cities and countries"), "Kyo");
    // Nothing has been asked yet — the debounce has not elapsed.
    expect(searchPlacesMock).not.toHaveBeenCalled();

    let release: (value: unknown) => void = () => {};
    searchPlacesMock.mockReturnValueOnce(new Promise((r) => (release = r)));
    await vi.advanceTimersByTimeAsync(300);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("city-search-loading")).toBeTruthy());

    release(ok([{ kind: "city", city: "Kyoto", days: 3 }]));
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("city-search-results")).toBeTruthy());

    await user.click(screen.getByRole("button", { name: /Kyoto · 3/ }));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ cities: ["Kyoto"] })),
    );
    expect(
      within(screen.getByTestId("selected-cities")).getByRole("button", { name: "Remove Kyoto (city)" }),
    ).toBeTruthy();
  });

  // CodeRabbit on #212: the list on screen during the debounce still belongs to
  // the PREVIOUS query. Enter must not add from it — `Mex` listed the country
  // first, so `Mex` + `ico City` + Enter before the next search added Mexico.
  it("does not add a match from an earlier query when Enter beats the debounce", async () => {
    searchPlacesMock.mockResolvedValue(
      ok([
        { kind: "country", countryCode: "MX", name: "Mexico", days: 6 },
        { kind: "city", city: "Mexico City", days: 4 },
      ]),
    );
    render(<DiscoverScreen />);
    await screen.findByTestId("discover-results");
    await typeCity("Mex");
    await screen.findByTestId("city-search-results");

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.type(screen.getByLabelText("Search cities and countries"), "ico City{Enter}");
    expect(screen.queryByTestId("selected-cities")).toBeNull();
    expect(searchPlaybooksMock).not.toHaveBeenCalledWith(expect.objectContaining({ countries: ["MX"] }));
  });

  // M12 link 7's collision, and the reason every row says its kind: the
  // library holds the country Mexico and the city Mexico City, and `Mexic` must
  // offer them as two things a click can tell apart. Picking each has to send
  // its own parameter — a country picked as a city would search for a city
  // called "Mexico" and find nothing.
  it("offers Mexico the country and Mexico City the city as two things, and sends each as itself", async () => {
    searchPlacesMock.mockResolvedValue(
      ok([
        { kind: "country", countryCode: "MX", name: "Mexico", days: 6 },
        { kind: "city", city: "Mexico City", days: 4 },
      ]),
    );
    render(<DiscoverScreen />);
    await screen.findByTestId("discover-results");
    await typeCity("Mexic");
    await screen.findByTestId("city-search-results");

    const results = within(screen.getByTestId("city-search-results"));
    const country = results.getByRole("button", { name: "Mexico · 6 (country)" });
    const city = results.getByRole("button", { name: "Mexico City · 4 (city)" });
    // Distinguishable by SIGHT too, not only to a screen reader: each row leads
    // with its kind in words.
    expect(within(country).getByTestId("place-kind").textContent).toBe("Country");
    expect(within(city).getByTestId("place-kind").textContent).toBe("City");

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(country);
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ countries: ["MX"], cities: [] }),
      ),
    );

    await typeCity("Mexic");
    await user.click(
      await within(await screen.findByTestId("city-search-results")).findByRole("button", {
        name: "Mexico City · 4 (city)",
      }),
    );
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ countries: ["MX"], cities: ["Mexico City"] }),
      ),
    );

    // Two chips, each saying what it is, and removing the country leaves the city.
    const chips = within(screen.getByTestId("selected-cities"));
    await user.click(chips.getByRole("button", { name: "Remove Mexico (country)" }));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ countries: [], cities: ["Mexico City"] }),
      ),
    );
    expect(chips.getByRole("button", { name: "Remove Mexico City (city)" })).toBeTruthy();
  });

  it("says no place matches — a real answer, not a failure", async () => {
    render(<DiscoverScreen />);
    searchPlacesMock.mockResolvedValue(ok([]));
    await typeCity("Zzz");
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("city-search-empty")).toBeTruthy());
    expect(screen.queryByTestId("city-search-failed")).toBeNull();
  });

  it("offers a Retry that re-runs the same query, not a cleared box", async () => {
    render(<DiscoverScreen />);
    searchPlacesMock.mockResolvedValue({ ok: false, error: { status: 0, message: "Network error" } });
    await typeCity("Kyo");
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("city-search-failed")).toBeTruthy());

    searchPlacesMock.mockResolvedValue(ok([{ kind: "city", city: "Kyoto", days: 3 }]));
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(
      within(screen.getByTestId("city-search-failed")).getByRole("button", { name: "Retry" }),
    );
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("city-search-results")).toBeTruthy());
    // The same query, not a fresh one — a person who typed "Kyo" and lost their
    // connection wants "Kyo" back.
    expect(searchPlacesMock).toHaveBeenLastCalledWith("Kyo");
  });

  it("has no <option> city list — the dropdown is gone and must not come back", async () => {
    const { container } = render(<DiscoverScreen />);
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());
    expect(screen.queryByLabelText("City")).toBeNull();
    // The two selects that DO exist are the sort and the two filters; none of
    // them lists cities.
    // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    for (const select of container.querySelectorAll("select")) {
      expect([...select.options].map((o) => o.textContent)).not.toContain("Kyoto");
    }
  });
});

// M26 Wave 2, link 12 — §16 asks for full phone parity, and project rule 3
// forbids the desktop's shape outright: a popover opening from a row of
// popovers, on a screen where each one covers the list it is filtering.
describe("the phone's one filter sheet", () => {
  const openSheet = async (initial?: Partial<DiscoverUrlState>) => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(initial === undefined ? <DiscoverScreen /> : at(initial));
    // eslint-disable-next-line testing-library/prefer-find-by -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    await waitFor(() => expect(screen.getByTestId("discover-results")).toBeTruthy());
    await user.click(screen.getByTestId("discover-phone-filters"));
    await screen.findByTestId("discover-filter-sheet");
    return user;
  };

  it("holds every filter in one place", async () => {
    await openSheet();
    const sheet = screen.getByTestId("discover-filter-sheet");
    expect(within(sheet).getByTestId("sheet-budget-under200")).toBeTruthy();
    expect(within(sheet).getByTestId("sheet-length-two-three")).toBeTruthy();
  });

  // M61 decision 12: Newest is offered on every scope, and the sheet is where a
  // phone reader picks a sort; the desktop menu's test cannot see this list.
  it.each(["yours", "saved"] as const)("offers Newest on the %s scope too", async (scope) => {
    const user = await openSheet({ scope });
    await user.click(screen.getByTestId("sheet-sort-newest"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ scope, sort: "newest" })),
    );
  });

  // Sort is a property of the list, and with only one place to put the
  // questions it belongs with them — but it is still not one of them.
  it("holds sort as well, and still does not count it as a filter", async () => {
    const user = await openSheet();
    await user.click(screen.getByTestId("sheet-sort-newest"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(expect.objectContaining({ sort: "newest" })),
    );
    // The badge on the button counts questions only. The phone badge used to
    // count "sorted by newest" as a filter, which is the defect §33.2 names.
    expect(screen.getByTestId("discover-phone-filters").textContent).toBe("Filters");
  });

  it("counts the questions on the button once they are asked", async () => {
    const user = await openSheet();
    await user.click(screen.getByTestId("sheet-budget-under200"));
    // The desktop trigger's words (§35.5), so one state is not spelt two ways.
    expect(screen.getByTestId("discover-phone-filters").textContent).toBe("Filters · 1");
    await user.click(screen.getByTestId("sheet-length-one"));
    expect(screen.getByTestId("discover-phone-filters").textContent).toBe("Filters · 2");
  });

  // **Scope is deliberately outside the sheet.** A place is not a sheet
  // setting: it stays as the tabs above the search, where it is visible without
  // opening anything.
  it("keeps scope out of the sheet entirely", async () => {
    const user = await openSheet();
    const sheet = screen.getByTestId("discover-filter-sheet");
    for (const label of ["Everyone", "Yours", "Saved"]) {
      expect(within(sheet).queryByText(label)).toBeNull();
    }

    // And scope is still a tab once the sheet is out of the way. It has to be
    // checked AFTER closing: the sheet is a real modal, so Radix `aria-hidden`s
    // the page behind it and nothing back there is reachable by role while it
    // is open — which is itself the right behaviour for a bottom sheet.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("discover-filter-sheet")).toBeNull());
    expect(screen.getByRole("tab", { name: "Saved" })).toBeTruthy();
  });

  it("clears the questions from inside the sheet, leaving the ordering alone", async () => {
    const user = await openSheet();
    await user.click(screen.getByTestId("sheet-sort-newest"));
    await user.click(screen.getByTestId("sheet-budget-over1000"));
    await user.click(screen.getByTestId("sheet-clear-filters"));
    await waitFor(() =>
      expect(searchPlaybooksMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ budget: "any", sort: "newest" }),
      ),
    );
  });

  // Both shapes render and CSS hides one, so they must not disagree: the sheet
  // and the desktop chips are two sets of controls over ONE state.
  it("shares its state with the desktop chips rather than keeping a second copy", async () => {
    const user = await openSheet();
    await user.click(screen.getByTestId("sheet-budget-under200"));
    expect(chipText(screen.getByTestId("filter-chip-budget-under200"))).toBe("Under $200.00 each");
  });
});
