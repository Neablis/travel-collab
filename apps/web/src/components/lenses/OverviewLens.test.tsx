import { OVERVIEW_KIND } from "@tc/contracts";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tripDetailFactory, tripDetailFixture } from "@tc/factories";

const TRIP_ID = "6e9a2c9e-3f7a-4b6e-9d3f-2b1a5c8d7e6f";

// `fetchPages` is mocked rather than served through MSW because these tests are
// about what this LENS does across two attempts — the outcome has to differ
// between the first call and the second, which is the whole claim.
const fetchPagesMock = vi.fn();
// `fetchPage` (the DOCUMENT, singular) is mocked too, and only the re-read
// suite at the bottom gives it behaviour — every other test here fails or
// hangs at `fetchPages` and never reaches it.
//
// It earns its own mock because it is the field that actually goes stale when
// a co-traveller edits: the summary list can be byte-identical while the
// CONTENT changed, so asserting on `fetchPages` alone leaves the thing
// Mitchell reported uncovered.
const fetchPageMock = vi.fn();
vi.mock("@/lib/pagesClient", async (orig) => {
  const actual = await orig<typeof import("@/lib/pagesClient")>();
  return {
    ...actual,
    fetchPages: (...args: unknown[]) => fetchPagesMock(...args),
    fetchPage: (...args: unknown[]) => fetchPageMock(...args),
  };
});

// Failing by default; the local-command suite gives it an answer to cache.
const fetchTripGlobalsMock = vi.fn();
// The reader's preferences, for the one suite that mounts `PreferencesProvider`.
const fetchPreferencesMock = vi.fn();
// `PeopleProvider` reads the trip's guests beside the members (guests spec
// P4); this lens names none, so the list is empty here.
const fetchGuestsMock = vi.fn();
vi.mock("@/lib/apiClient", async (orig) => {
  const actual = await orig<typeof import("@/lib/apiClient")>();
  return {
    ...actual,
    fetchTripGlobals: (...args: unknown[]) => fetchTripGlobalsMock(...args),
    fetchPreferences: (...args: unknown[]) => fetchPreferencesMock(...args),
    fetchGuests: (...args: unknown[]) => fetchGuestsMock(...args),
    // `PeopleProvider`'s members read. Unmocked it went to the page's own
    // origin, which has no server here (KI-2026-10-28-d); this is the answer
    // it got in CI, where nothing listens there.
    fetchTripAccess: vi.fn(async () => ({ ok: false as const, error: { status: 0, message: "Network error" } })),
  };
});

import { invalidate } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";
import { PreferencesProvider } from "@/components/account/PreferencesProvider";
import { OverviewLens } from "./OverviewLens";
import { TripSeedContext } from "@/components/trip/context/tripSeed";
import { primeTripSeed, seedFrom } from "@/lib/tripFirstData";
import { tripFirstDataFixture } from "@/test-support/tripFirstData";

afterEach(cleanup);
beforeEach(() => {
  fetchPagesMock.mockReset();
  fetchPageMock.mockReset();
  fetchTripGlobalsMock.mockReset();
  fetchTripGlobalsMock.mockResolvedValue({ ok: false, error: { status: 0, message: "no" } });
  fetchGuestsMock.mockReset();
  fetchGuestsMock.mockResolvedValue({ ok: true, value: [] });
});

const failed = { ok: false as const, error: { status: 500, message: "boom" } };

// A real, cacheable answer. `cachedRead` stores only `ok: true`, so the
// re-read suite at the bottom of this file needs one or its cache stays empty
// and its claim evaporates.
const OVERVIEW_PAGE_ID = "3f5a1c22-9b4e-4d77-8a21-5c6d7e8f9a01";
const okPages = {
  ok: true as const,
  value: {
    pages: [
      {
        id: OVERVIEW_PAGE_ID,
        tripId: TRIP_ID,
        title: "Trip Overview",
        context: { tripId: TRIP_ID },
        kind: OVERVIEW_KIND,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        actorId: "system",
      },
    ],
    viewerId: "u1",
  },
};

const okPageDoc = (text: string) => ({
  ok: true as const,
  value: {
    id: OVERVIEW_PAGE_ID,
    tripId: TRIP_ID,
    title: "Trip Overview",
    context: { tripId: TRIP_ID },
    kind: OVERVIEW_KIND,
    content: { v: 1, type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    actorId: "system",
  },
});

// The letter's widgets read places and zones from the globals, which are read
// apart from the document. Mounted before them, those widgets drew twice, the
// second time at another height — part of the layout shift a probe measured
// on /demo and the Overview tab.
describe("OverviewLens — the letter waits for the globals", () => {
  it("holds the skeleton until the first globals read answers, then shows the letter", async () => {
    let answer: (value: unknown) => void = () => {};
    fetchTripGlobalsMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    fetchPagesMock.mockResolvedValue(okPages);
    fetchPageMock.mockResolvedValue(okPageDoc("Dear crew"));
    render(<OverviewLens detail={tripDetailFixture()} tripId={TRIP_ID} />);

    await waitFor(() => expect(fetchPageMock).toHaveBeenCalled());
    // A few turns for the document read to land and be set.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("Dear crew")).toBeNull();
    expect(screen.getByRole("status", { name: "Loading the Overview" })).toBeTruthy();

    // A failed read settles it too: the letter is not held hostage.
    answer(failed);
    expect(await screen.findByText("Dear crew")).toBeTruthy();
  });
});

// M26 link 7, §3b: **a failed region retries in place.** This had the message
// and no control at all, so a reader whose Overview failed could only leave the
// tab — the dead end §3b forbids.
describe("OverviewLens — a failed load", () => {
  it("offers a retry rather than leaving the reader stuck", async () => {
    fetchPagesMock.mockResolvedValue(failed);
    render(<OverviewLens detail={tripDetailFixture()} tripId={TRIP_ID} />);

    expect(await screen.findByText(/Couldn't load this trip's Overview/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    // The failure reads as a region's, not the page's — §3b's whole point.
    expect(screen.getByText(/the trip itself is fine/i)).toBeTruthy();
  });

  // The assertion that makes this more than a button: the retry must re-run
  // the SAME read. `cachedRead` never stores a failure (queryCache.ts:189
  // says so in as many words), so the second attempt really does reach the
  // network rather than replaying the cached error.
  it("re-runs the read, and recovers when the second attempt succeeds", async () => {
    fetchPagesMock.mockResolvedValueOnce(failed);
    render(<OverviewLens detail={tripDetailFixture()} tripId={TRIP_ID} />);
    await screen.findByTestId("overview-error");
    expect(fetchPagesMock).toHaveBeenCalledTimes(1);

    // The second attempt finds no Overview page, which is a DIFFERENT and
    // real terminal state — enough to prove the read ran again without
    // dragging a whole page document into this test.
    fetchPagesMock.mockResolvedValue({ ok: true as const, value: { pages: [] } });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(fetchPagesMock).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/This trip has no Overview page/i)).toBeTruthy();
  });
});

// §3b's first rule: "a page's chrome and primary actions are real from the
// first frame and never placeholdered". Overview's one primary action was
// built inside the `ready` branch, so it was missing from exactly the two
// states a reader most needs a way out of.
describe("OverviewLens — the chrome does not wait for the data", () => {
  it("offers Edit while the page is still arriving", () => {
    fetchPagesMock.mockReturnValue(new Promise(() => {}));
    render(<OverviewLens detail={tripDetailFixture()} tripId={TRIP_ID} />);

    // Before the summary lands there is no page id, so it points at the
    // Notebook index — which lists this page. One click further, never wrong.
    const link = screen.getByRole("link", { name: "Edit" });
    expect(link.getAttribute("href")).toBe(`/trips/${TRIP_ID}/pages`);
    // And the body is a placeholder, not a sentence: the region's own label.
    expect(screen.getByRole("status", { name: "Loading the Overview" })).toBeTruthy();
  });

  it("still offers it after the read fails", async () => {
    fetchPagesMock.mockResolvedValue(failed);
    render(<OverviewLens detail={tripDetailFixture()} tripId={TRIP_ID} />);

    await screen.findByTestId("overview-error");
    expect(screen.getByRole("link", { name: "Edit" })).toBeTruthy();
  });
});

// M27 D6. A trip of its own, because `cachedRead` keeps an ok answer and the
// re-read suite below counts reads against `TRIP_ID`'s cache.
describe("OverviewLens — Edit, once the page is known", () => {
  const OWN_TRIP = "0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b";
  const ownPages = {
    ...okPages,
    value: { ...okPages.value, pages: okPages.value.pages.map((p) => ({ ...p, tripId: OWN_TRIP })) },
  };

  // The page opens in Editing and its first crumb comes back here by name —
  // both read `?from=overview` (PageScreen). Without it the Edit button would
  // land the reader in Reading, one more click from what they asked for.
  it("opens the page for editing, saying it came from Overview", async () => {
    fetchPagesMock.mockResolvedValue(ownPages);
    fetchPageMock.mockResolvedValue(okPageDoc("Dear crew"));
    render(<OverviewLens detail={tripDetailFixture()} tripId={OWN_TRIP} />);

    expect(await screen.findByText("Dear crew")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Edit" }).getAttribute("href")).toBe(
      `/trips/${OWN_TRIP}/pages/${OVERVIEW_PAGE_ID}?from=overview`,
    );
  });

  // Before M27 a viewer saw Edit too, and it led to a page they could only
  // read. The letter is still theirs to read; only the action goes.
  it("offers no Edit to a viewer", async () => {
    fetchPagesMock.mockResolvedValue(ownPages);
    fetchPageMock.mockResolvedValue(okPageDoc("Dear crew"));
    render(<OverviewLens detail={tripDetailFixture()} tripId={OWN_TRIP} readOnly />);

    expect(await screen.findByText("Dear crew")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
    expect(screen.getByText("Overview")).toBeTruthy();
  });
});

// Mitchell, 2026-09-27: the demo's "Also in this trip" cards went nowhere. The
// demo has no notebook route to send them to, so a link card there arrives as
// `?page=<id>` and this tab reads that notebook in the Overview's place.
describe("OverviewLens — another notebook, linked from a card", () => {
  const LINK_TRIP = "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d";
  const MONEY_ID = "7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0f";
  const pages = {
    ok: true as const,
    value: {
      ...okPages.value,
      pages: [
        ...okPages.value.pages.map((p) => ({ ...p, tripId: LINK_TRIP })),
        { ...okPages.value.pages[0]!, id: MONEY_ID, tripId: LINK_TRIP, title: "Money", context: { tripId: LINK_TRIP } },
      ],
    },
  };

  it("reads the linked notebook, under its own name, with a way back to the Overview", async () => {
    fetchPagesMock.mockResolvedValue(pages);
    fetchPageMock.mockImplementation((_trip: string, id: string) =>
      Promise.resolve(okPageDoc(id === MONEY_ID ? "What it costs" : "Dear crew")),
    );
    render(<OverviewLens detail={tripDetailFixture()} tripId={LINK_TRIP} pageId={MONEY_ID} readOnly />);

    expect(await screen.findByText("What it costs")).toBeTruthy();
    expect(fetchPageMock).toHaveBeenCalledWith(LINK_TRIP, MONEY_ID);
    expect(screen.queryByText("Dear crew")).toBeNull();
    expect(screen.getByText("Money")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Overview" }).getAttribute("href")).toBe("?view=Overview");
  });

  it("says so when the linked notebook is not in the trip", async () => {
    fetchPagesMock.mockResolvedValue(pages);
    render(
      <OverviewLens detail={tripDetailFixture()} tripId={LINK_TRIP} pageId="00000000-0000-4000-8000-000000000bad" readOnly />,
    );

    expect(await screen.findByText(/This notebook is not in this trip/i)).toBeTruthy();
  });
});

// M52 decision 11, as amended: from three days before the trip through its
// last day the tab shows Today, with a quiet way to the whole trip's Overview.
describe("OverviewLens — Today, around and during the trip", () => {
  const TODAY_ID = "8d9e0f1a-2b3c-4d4e-8f5a-6b7c8d9e0f1a";
  const NOW = Date.parse("2026-06-10T12:00:00Z");
  const pagesOf = (tripId: string) => ({
    ok: true as const,
    value: {
      ...okPages.value,
      pages: [
        { ...okPages.value.pages[0]!, tripId, seedKey: "overview" },
        { ...okPages.value.pages[0]!, id: TODAY_ID, tripId, title: "Today", context: { tripId, dateScope: "today" as const }, seedKey: "today", kind: undefined },
      ],
    },
  });
  // Three consecutive days from `startDate` (the factory dates every day alike).
  const tripFrom = (startDate: string) => {
    const built = tripDetailFactory.build({ startDate }, { transient: { dayCount: 3, startDate } });
    const dayOf = (i: number) => new Date(Date.parse(startDate) + i * 86_400_000).toISOString().slice(0, 10);
    return { ...built, days: built.days.map((day, i) => ({ ...day, date: dayOf(i) })) };
  };
  function mount(tripId: string, startDate: string) {
    fetchPagesMock.mockResolvedValue(pagesOf(tripId));
    fetchPageMock.mockImplementation((_trip: string, id: string) => Promise.resolve(okPageDoc(id === TODAY_ID ? "Now and next" : "Dear crew")));
    render(<OverviewLens detail={tripFrom(startDate)} tripId={tripId} />);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("shows Today while the trip is under way, with a link to the whole trip's Overview", async () => {
    mount("1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9", "2026-06-09");
    expect(await screen.findByText("Now and next")).toBeTruthy();
    expect(screen.queryByText("Dear crew")).toBeNull();
    expect(screen.getByRole("link", { name: "Whole trip" }).getAttribute("href")).toBe(`?view=Overview&page=${OVERVIEW_PAGE_ID}`);
  });

  it("shows Today three days before the start", async () => {
    mount("2c3d4e5f-6071-4829-93a4-b5c6d7e8f90a", "2026-06-13");
    expect(await screen.findByText("Now and next")).toBeTruthy();
  });

  it("shows the Overview, and no link, a month out", async () => {
    mount("3d4e5f60-7182-493a-a4b5-c6d7e8f90a1b", "2026-07-10");
    expect(await screen.findByText("Dear crew")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Whole trip" })).toBeNull();
  });
});

// **The reported bug's last mile.** Mitchell, 2026-09-22: two devices, one
// editing the Overview notebook, the other sat on this tab and never seeing it
// until a refresh. Three things were wrong; the first two were server-side
// (page writes did not reach the event log, so the poll had nothing to notice)
// and this is the third — the lens read its page once on mount and never
// looked again.
describe("OverviewLens — a co-traveller's edit arrives without a reload", () => {
  // **A SUCCESSFUL first read, and that is what makes this test mean anything.**
  // `cachedRead` only ever stores `ok: true`, so a failing mock leaves the
  // cache empty and the second read reaches the loader whether or not anything
  // was invalidated — which made an earlier version of this test pass with the
  // invalidation deleted. With a cached first answer, the re-read happens only
  // because the lens drops the entry first.
  it("re-reads when the poll reports the trip moved, past a warm cache", async () => {
    fetchPagesMock.mockResolvedValue(okPages);
    fetchPageMock.mockResolvedValue(okPageDoc("before"));
    const detail = tripDetailFixture();
    const { rerender } = render(<OverviewLens detail={detail} tripId={TRIP_ID} remoteRevision={0} />);
    await waitFor(() => expect(fetchPagesMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(fetchPageMock).toHaveBeenCalledTimes(1));

    fetchPageMock.mockResolvedValue(okPageDoc("after"));
    rerender(<OverviewLens detail={detail} tripId={TRIP_ID} remoteRevision={1} />);
    await waitFor(() => expect(fetchPagesMock).toHaveBeenCalledTimes(2));
    // **The document, not just the list.** A co-traveller's edit changes the
    // content while the summary can stay identical, so this is the assertion
    // that covers what was actually reported.
    await waitFor(() => expect(fetchPageMock).toHaveBeenCalledTimes(2));
  });

  // The other half, and the one that stops this being a re-read on every
  // render: the effect is keyed on the COUNTER changing, not on the provider
  // handing down a new object. `TripProvider` re-renders this tree on every
  // poll tick whether or not anything moved.
  it("does not re-read when nothing moved", async () => {
    fetchPagesMock.mockResolvedValue(okPages);
    const detail = tripDetailFixture();
    const { rerender } = render(<OverviewLens detail={detail} tripId={TRIP_ID} remoteRevision={3} />);
    await waitFor(() => expect(fetchPagesMock).toHaveBeenCalledTimes(1));

    rerender(<OverviewLens detail={{ ...detail }} tripId={TRIP_ID} remoteRevision={3} />);
    rerender(<OverviewLens detail={{ ...detail }} tripId={TRIP_ID} remoteRevision={3} />);
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchPagesMock).toHaveBeenCalledTimes(1);
  });
});

// The trip page's first data (`server/planning/tripFirstData.ts`). In the browser
// `TripProvider` has primed the cache with it before this lens renders, and the
// lens's reads are answered there; on the server there is no cache, and the
// seed itself is what the first render draws from. Either way the first render
// is the letter, not its skeleton.
describe("OverviewLens — the trip page's first data", () => {
  const renderSeeded = (seed: ReturnType<typeof seedFrom>) =>
    render(
      <TripSeedContext.Provider value={seed}>
        <OverviewLens detail={seed.detail} tripId={TRIP_ID} />
      </TripSeedContext.Provider>,
    );
  const loading = () => screen.queryByRole("status", { name: "Loading the Overview" });

  it("draws the letter from the primed cache with no skeleton and no request", async () => {
    const seed = seedFrom(tripFirstDataFixture({ overviewText: "Seeded crew" }));
    primeTripSeed(TRIP_ID, seed);
    renderSeeded(seed);
    expect(loading()).toBeNull();
    expect(await screen.findByText("Seeded crew")).toBeTruthy();
    expect(fetchPagesMock).not.toHaveBeenCalled();
    expect(fetchPageMock).not.toHaveBeenCalled();
    expect(fetchTripGlobalsMock).not.toHaveBeenCalled();
  });

  // Without a seed the cache is not painted from: its entries can be minutes
  // old (`peekCached` ignores the windows), and the lens waits for its reads,
  // as it did before first data existed.
  it("paints nothing from the cache without a seed", () => {
    primeTripSeed(TRIP_ID, seedFrom(tripFirstDataFixture()));
    fetchPagesMock.mockReturnValue(new Promise(() => {}));
    fetchTripGlobalsMock.mockReturnValue(new Promise(() => {}));
    render(<OverviewLens detail={tripDetailFixture()} tripId={TRIP_ID} />);
    expect(loading()).not.toBeNull();
  });

  it("draws from the seed alone where nothing is cached, as on the server", () => {
    // Reads that never answer: only the first render is under test.
    fetchPagesMock.mockReturnValue(new Promise(() => {}));
    fetchTripGlobalsMock.mockReturnValue(new Promise(() => {}));
    renderSeeded(seedFrom(tripFirstDataFixture()));
    expect(loading()).toBeNull();
  });
});

// #223 review: `day.sun` and `day.fromHome` read a day's place and zone off the
// globals, and this lens read them only on mount and on a REMOTE change. Your
// own command moving a day's first stop landed in `detail` and never in the
// globals, so the widgets paired the new day with the old place until a remount.
describe("OverviewLens — your own command re-reads the globals", () => {
  const okGlobals = (homeTimeZone: string) => ({
    ok: true as const,
    value: { days: [], cities: [], tags: [], description: null, homeTimeZone },
  });

  it("re-reads them when a local command is confirmed, without re-reading the page", async () => {
    invalidate(tripKeys.all(TRIP_ID));
    fetchPagesMock.mockResolvedValue(okPages);
    fetchPageMock.mockResolvedValue(okPageDoc("page"));
    fetchTripGlobalsMock.mockResolvedValue(okGlobals("Asia/Tokyo"));
    const detail = tripDetailFixture();
    const { rerender } = render(<OverviewLens detail={detail} tripId={TRIP_ID} confirmedSeq={5} />);
    await waitFor(() => expect(fetchPageMock).toHaveBeenCalledTimes(1));
    expect(fetchTripGlobalsMock).toHaveBeenCalledTimes(1);

    // What `sendTripCommand`'s write scope does before the outcome confirms.
    invalidate(tripKeys.all(TRIP_ID));
    rerender(<OverviewLens detail={{ ...detail }} tripId={TRIP_ID} confirmedSeq={6} />);
    await waitFor(() => expect(fetchTripGlobalsMock).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchPageMock).toHaveBeenCalledTimes(1);
  });
});

// The Overview is the notebook's widgets on a trip tab, and they read for the
// person looking at them — their clock included. It mounted `PageEditor` with
// no `user`, so a reader who chose 24-hour still got "9 am – 5 pm" here while
// the Notebook tab, which passes one, said "09:00 – 17:00".
describe("OverviewLens — the reader's preferences", () => {
  it("prints a widget's times on the reader's 24-hour clock", async () => {
    fetchPreferencesMock.mockResolvedValue({
      ok: true,
      value: { preferences: { displayName: null, homeAirport: null, distanceUnit: "km", timeFormat: "24h" }, isAdmin: false },
    });
    fetchPagesMock.mockResolvedValue(okPages);
    const hours = okPageDoc("");
    hours.value.content.content = [
      { type: "paragraph", content: [{ type: "macro", attrs: { name: "hours", params: {} } } as never] },
    ];
    fetchPageMock.mockResolvedValue(hours);
    // One day, one stop, one known window — the fixture above has no days.
    const detail = tripDetailFactory.build({ tripId: TRIP_ID }, { transient: { dayCount: 1, activitiesPerDay: 1 } });
    const timed = detail.days[0]!.activityIds[0]!;
    detail.activities[timed] = { ...detail.activities[timed]!, timeWindow: { start: "09:00", end: "17:00" } };
    render(
      <PreferencesProvider>
        <OverviewLens detail={detail} tripId={TRIP_ID} />
      </PreferencesProvider>,
    );

    expect(await screen.findByText("09:00 – 17:00")).toBeTruthy();
    expect(screen.queryByText("9 am – 5 pm")).toBeNull();
  });
});

// axe on `/demo`: the Overview's document is a textbox, and it had no name.
describe("OverviewLens — the document's name", () => {
  it("names the read-only document Trip overview", async () => {
    const tripId = "0b7c3d2e-1f4a-4c5b-9e6d-7a8b9c0d1e2f";
    fetchPagesMock.mockResolvedValue({
      ok: true as const,
      value: { ...okPages.value, pages: okPages.value.pages.map((p) => ({ ...p, tripId })) },
    });
    fetchPageMock.mockResolvedValue(okPageDoc("Dear crew"));
    render(<OverviewLens detail={tripDetailFixture()} tripId={tripId} readOnly />);
    expect(await screen.findByRole("textbox", { name: "Trip overview" })).toBeTruthy();
  });
});
