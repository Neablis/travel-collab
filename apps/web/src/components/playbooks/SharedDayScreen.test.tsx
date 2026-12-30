import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoverCandidate, SavedDay, SavedDayReviewsResponse, SavedStop } from "@tc/contracts";
import { tripCoverFactory, tripDetailFixture } from "@tc/factories";
import type { PublicProfileResponse } from "@/lib/playbooks";

const fetchSavedDayMock = vi.fn();
const fetchPublicProfileMock = vi.fn();
const publishMock = vi.fn();
const unpublishMock = vi.fn();
const fetchTripsMock = vi.fn();
// The add dialog reads the chosen trip's days for its "Which day" picker (M51 part 5).
const fetchTripDetailMock = vi.fn();
const insertSavedDayMock = vi.fn();
const createTripMock = vi.fn();
const sendTripCommandBatchMock = vi.fn();
const deleteSavedDayMock = vi.fn();
const fetchReviewsMock = vi.fn();
const putReviewMock = vi.fn();
const createReportMock = vi.fn();
const pushMock = vi.fn();
const fetchCoverMock = vi.fn();
const searchCoversMock = vi.fn();
const setCoverMock = vi.fn();
const setCoverUrlMock = vi.fn();
const clearCoverMock = vi.fn();
const setPositionMock = vi.fn();

vi.mock("@/lib/apiClient", () => ({
  fetchSavedDay: (...a: unknown[]) => fetchSavedDayMock(...a),
  fetchPublicProfile: (...a: unknown[]) => fetchPublicProfileMock(...a),
  publishSavedDay: (...a: unknown[]) => publishMock(...a),
  unpublishSavedDay: (...a: unknown[]) => unpublishMock(...a),
  fetchTrips: (...a: unknown[]) => fetchTripsMock(...a),
  fetchTripDetail: (...a: unknown[]) => fetchTripDetailMock(...a),
  insertSavedDay: (...a: unknown[]) => insertSavedDayMock(...a),
  createTrip: (...a: unknown[]) => createTripMock(...a),
  sendTripCommandBatch: (...a: unknown[]) => sendTripCommandBatchMock(...a),
  deleteSavedDay: (...a: unknown[]) => deleteSavedDayMock(...a),
  fetchReviews: (...a: unknown[]) => fetchReviewsMock(...a),
  putReview: (...a: unknown[]) => putReviewMock(...a),
  createReport: (...a: unknown[]) => createReportMock(...a),
  fetchSavedDayCover: (...a: unknown[]) => fetchCoverMock(...a),
  searchSavedDayCovers: (...a: unknown[]) => searchCoversMock(...a),
  setSavedDayCover: (...a: unknown[]) => setCoverMock(...a),
  setSavedDayCoverFromUrl: (...a: unknown[]) => setCoverUrlMock(...a),
  clearSavedDayCover: (...a: unknown[]) => clearCoverMock(...a),
  setSavedDayCoverPosition: (...a: unknown[]) => setPositionMock(...a),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: pushMock }) }));
// Who is reading. `undefined` (not known yet) unless a test says otherwise —
// the state in which the screen renders exactly as it did before ADR-061, so
// every test written before it still describes the page it was written for.
let session: { id: string } | null | undefined = undefined;
// The page's assistant (M45 D9) keeps its conversation under the same reader.
vi.mock("@/components/account/useSessionUser", () => ({ useSessionUser: () => session, useKnownSessionUser: () => session }));
// jsdom has no WebGL, so the real MapLibre cannot run. This screen's tests only
// ask whether the map is MOUNTED — what it draws is `SharedDayMap.test.tsx`'s —
// so the fake's style never finishes loading and nothing is ever drawn.
vi.mock("maplibre-gl", () => {
  class NeverLoadedMap {
    on() {}
    once() {}
    isStyleLoaded() {
      return false;
    }
    resize() {}
    remove() {}
  }
  class Unused {}
  return { Map: NeverLoadedMap, Marker: Unused, LngLatBounds: Unused, setWorkerUrl: () => {} };
});

import { SharedDayScreen, ledgerLabel } from "./SharedDayScreen";
import { retryFailedSends } from "@/lib/net";
import { pendingPlaybookAddDay, rememberPlaybookAdd } from "@/lib/pendingPlaybookAdd";
import { holdReview } from "./reviewQueue";

const DAY_ID = "aa000000-0000-4000-8000-000000000001";
const TRIP_ID = "6e9a2c9e-3f7a-4b6e-9d3f-2b1a5c8d7e6f";
const NEW_TRIP_ID = "1d4c7b2a-5e6f-4a3b-8c9d-0e1f2a3b4c5d";

function stop(over: Partial<SavedStop> = {}): SavedStop {
  return {
    title: "Fushimi Inari at opening",
    timeWindow: { start: "07:30", end: "09:30" },
    location: { name: "Fushimi Inari Taisha", city: "Kyoto" },
    notes: "Go before the coach parties.",
    anchors: [],
    kind: "planned",
    tags: [],
    cost: { amountMinor: 500, currency: "USD" },
    dayIndex: 0,
    mode: null,
    endLocation: null,
    pendingReason: null,
    flightNumber: null, booking: null,
    ...over,
  };
}

function savedDay(over: Partial<SavedDay> = {}): SavedDay {
  return {
    savedDayId: DAY_ID,
    ownerId: "dev-alice",
    name: "Kyoto temples on foot",
    stops: [stop(), stop({ title: "Tofuku-ji gardens", timeWindow: { start: "10:15", end: "11:30" }, notes: null, cost: { amountMinor: 1_800, currency: "USD" } })],
    dayCount: 1,
    cities: ["Kyoto"],
    visibility: "public",
    authorKind: "human",
    adds: 2,
    sourceTripId: "00000000-0000-4000-8000-00000000f000",
    sourceTripName: "Japan",
    createdAt: "2026-08-04T00:00:00.000Z",
    version: 1,
    summary: null,
    ...over,
  };
}

function profile(over: Partial<PublicProfileResponse["author"]> = {}): PublicProfileResponse {
  return {
    author: { userId: "dev-alice", displayName: "Alice C.", playbooksShared: 2, adds: 3, reviewsReceived: 0, averageRating: null, ...over },
    knows: [],
    days: [],
  };
}

const ok = <T,>(value: T) => ({ ok: true as const, value });

const noReviews: SavedDayReviewsResponse = {
  summary: { average: null, count: 0, histogram: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } },
  reviews: [],
  mine: null,
};

beforeEach(() => {
  fetchSavedDayMock.mockReset().mockResolvedValue(ok({ savedDay: savedDay(), isAuthor: false }));
  fetchPublicProfileMock.mockReset().mockResolvedValue(ok(profile()));
  publishMock.mockReset().mockResolvedValue(ok(savedDay({ visibility: "public" })));
  unpublishMock.mockReset().mockResolvedValue(ok(savedDay({ visibility: "private" })));
  fetchTripDetailMock.mockReset().mockResolvedValue({ ok: true, value: tripDetailFixture() });
  fetchTripsMock.mockReset().mockResolvedValue(
    ok([{ tripId: TRIP_ID, name: "Japan", status: "active", members: [{ userId: "u", role: "owner", name: null, email: null }], createdAt: "2026-01-01T00:00:00.000Z" }]),
  );
  insertSavedDayMock.mockReset().mockResolvedValue(ok({ detail: {}, history: {} }));
  createTripMock.mockReset().mockResolvedValue(ok({ tripId: NEW_TRIP_ID }));
  sendTripCommandBatchMock.mockReset().mockResolvedValue(ok({ detail: {}, history: {} }));
  deleteSavedDayMock.mockReset().mockResolvedValue(ok({ ok: true }));
  fetchReviewsMock.mockReset().mockResolvedValue(ok(noReviews));
  putReviewMock.mockReset();
  createReportMock.mockReset();
  pushMock.mockReset();
  fetchCoverMock.mockReset().mockResolvedValue(ok(null));
  searchCoversMock.mockReset().mockResolvedValue(ok([]));
  setCoverMock.mockReset();
  setCoverUrlMock.mockReset();
  clearCoverMock.mockReset().mockResolvedValue(ok(null));
  setPositionMock.mockReset();
});

beforeEach(() => {
  // Plan and referral reads a screen makes on the side (`useAiEntitled`, `useReferralLink`) go through
  // `send()` to the page's own origin, which the unit lane refuses; answer them with a refusal.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
  // `createBaseMap` installs one for its 0×0-tile-cover fix; jsdom has none.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  session = undefined;
  window.localStorage.clear();
});

const renderDay = () =>
  render(<SharedDayScreen savedDayId={DAY_ID} backHref="/playbooks" backLabel="Discover" />);

// SEO pass, D6: the title block's cities are the way from a day to its city's
// page — for a day that page lists. A private day is in no city's list, so
// its author's own view names the city without sending them to a page that
// does not have the day (or a 404, when it is the only day there).
describe("the title block's cities", () => {
  it("link to each city's page on a published day", async () => {
    renderDay();
    expect((await screen.findByRole("link", { name: "Kyoto" })).getAttribute("href")).toBe("/playbooks/city/kyoto");
  });

  it("are plain text on a published day an operator hid", async () => {
    fetchSavedDayMock.mockResolvedValue(
      ok({
        savedDay: savedDay(),
        isAuthor: true,
        moderation: { moderatedAt: "2026-09-23T10:00:00.000Z", moderationNote: null },
      }),
    );
    renderDay();
    await screen.findByRole("heading", { level: 1, name: "Kyoto temples on foot" });
    expect(screen.queryByRole("link", { name: "Kyoto" })).toBeNull();
  });

  it("are plain text on a private day", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay({ visibility: "private" }), isAuthor: true }));
    renderDay();
    await screen.findByRole("heading", { level: 1, name: "Kyoto temples on foot" });
    expect(screen.queryByRole("link", { name: "Kyoto" })).toBeNull();
  });
});

// M23 / ADR-048 decision 2. A sequence's days have to be legible on the one
// screen somebody reads before deciding to take it — and the EMPTY day is the
// case that decides whether the reader sees intent or a hole in the data.
describe("a shared day that is a sequence", () => {
  /** Days 1 and 3 hold stops; day 2 is a deliberate rest day (a GAP in `dayIndex`). */
  const withRestDay = () =>
    savedDay({
      dayCount: 3,
      stops: [
        stop({ title: "Fushimi Inari", dayIndex: 0 }),
        stop({ title: "Tram 28", dayIndex: 2, location: { name: "Tram 28", city: "Lisbon" } }),
      ],
    });

  it("heads each day, and numbers an empty one from its own index rather than a running counter", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: withRestDay(), isAuthor: false }));
    renderDay();
    const list = await screen.findByTestId("stop-list");
    // Day 1 → Day 2 → Day 3. A running counter over the days that HAVE stops
    // would render "Day 1, Day 3" and quietly renumber everything after a rest
    // day the moment one appeared earlier in the sequence.
    expect(within(list).getByText("Day 1")).toBeTruthy();
    expect(within(list).getByText("Day 2")).toBeTruthy();
    expect(within(list).getByText("Day 3")).toBeTruthy();
  });

  // The whole point: an empty day is something somebody KEPT, not something
  // missing. Before this it rendered as nothing at all between two headings.
  // §33.1's whole point: the tab row rescopes everything below the title.
  it("scopes the list to one day when a day tab is taken, and back on All days", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: withRestDay(), isAuthor: false }));
    renderDay();
    const list = await screen.findByTestId("stop-list");
    // All days by default, and it MERGES: both days' stops in one list.
    expect(within(list).getByText("Fushimi Inari")).toBeTruthy();
    expect(within(list).getByText("Tram 28")).toBeTruthy();

    await userEvent.click(screen.getByRole("tab", { name: "Day 3" }));
    const scoped = screen.getByTestId("stop-list");
    expect(within(scoped).getByText("Tram 28")).toBeTruthy();
    expect(within(scoped).queryByText("Fushimi Inari")).toBeNull();
    // Scoped to one day the tab already names it — repeating it underneath is
    // project rule 4.
    expect(within(scoped).queryByTestId("day-divider-line")).toBeNull();

    await userEvent.click(screen.getByRole("tab", { name: "All days" }));
    expect(within(screen.getByTestId("stop-list")).getByText("Fushimi Inari")).toBeTruthy();
  });

  // A single tab is a label pretending to be a control (project rule 2).
  it("shows no tab row at all for a one-day Playbook", async () => {
    renderDay();
    await screen.findByTestId("stop-list");
    expect(screen.queryByRole("tab", { name: "All days" })).toBeNull();
    expect(screen.queryByRole("tablist", { name: /which day/i })).toBeNull();
  });

  // §33.1: `All days` merges rather than concatenating — one running number
  // across the whole Playbook, so day 2 does not restart at 1.
  it("numbers stops continuously across All days, and from 1 within one day", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: withRestDay(), isAuthor: false }));
    renderDay();
    await screen.findByTestId("stop-list");
    expect(screen.getAllByTestId("stop-number").map((n) => n.textContent)).toEqual(["1", "2"]);

    await userEvent.click(screen.getByRole("tab", { name: "Day 3" }));
    // Tram 28 is the Playbook's second stop and this day's first. Scoped, the
    // number answers "where am I in what I am looking at".
    expect(screen.getAllByTestId("stop-number").map((n) => n.textContent)).toEqual(["1"]);
  });

  // §33.1: the CTA says how many days it is about to move. The count only
  // surfaced inside the dialog before, so the button that moves three days read
  // exactly like the one that moves one.
  it("says how many days the button is about to add", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: withRestDay(), isAuthor: false }));
    renderDay();
    expect(await screen.findByRole("button", { name: "Add all 3 days to a trip" })).toBeTruthy();
  });

  it("keeps the plain wording for a one-day Playbook", async () => {
    renderDay();
    expect(await screen.findByRole("button", { name: "Add to a trip" })).toBeTruthy();
  });

  it("names the empty day as a rest day instead of leaving a hole", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: withRestDay(), isAuthor: false }));
    renderDay();
    const list = await screen.findByTestId("stop-list");
    expect(within(list).getByText("Nothing planned — kept as a rest day.")).toBeTruthy();
  });

  // **This asserted the rail's "Spans several days", and that row is gone**
  // (M26 link 3, §33.1). A sequence has no single clock window (ADR-048
  // decision 4), so the rail said so — and §33.1's answer is better than a
  // disclaimer: each day's divider now carries that day's real range, which is
  // the thing "Spans several days" was standing in for.
  //
  // What the claim becomes: the rail does not invent a window for a sequence,
  // and the per-day ranges are where the times actually are.
  it("does not claim a single window for a sequence, and puts each day's range on its divider", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: withRestDay(), isAuthor: false }));
    renderDay();
    const facts = await screen.findByTestId("day-facts");
    expect(within(facts).queryByText("Spans several days")).toBeNull();
    expect(within(facts).queryByText("No times set")).toBeNull();
    expect(within(facts).queryByText("Window")).toBeNull();
    // Days and Stops moved to the title block, which speaks for the whole
    // Playbook — no number is stated twice on this screen now.
    expect(within(facts).queryByText("Days")).toBeNull();
    expect(within(facts).queryByText("Stops")).toBeNull();
    expect(screen.getByTestId("playbook-meta").textContent).toContain("3 days");

    const list = await screen.findByTestId("stop-list");
    const dividers = within(list).getAllByTestId("day-divider-line");
    expect(dividers).toHaveLength(3);
    // The rest day says it is one rather than showing an empty range.
    expect(dividers.map((d) => d.textContent)).toContain("Rest day");
  });

  // The one-day case is the ordinary one: no headings, no rest-day line, and
  // the SAME rail a sequence gets. It kept a Window row of its own until M27
  // link 10 (Mitchell: "Multiday and single day playbooks should mostly look the
  // same other than the day picker") — the range now reads in the title line.
  it("leaves a one-day Playbook with no day headings at all", async () => {
    renderDay();
    const list = await screen.findByTestId("stop-list");
    expect(within(list).queryByText("Day 1")).toBeNull();
    const facts = await screen.findByTestId("day-facts");
    expect(within(facts).queryByText("Days")).toBeNull();
    expect(within(facts).queryByText("Spans several days")).toBeNull();
    expect(within(facts).queryByText("Window")).toBeNull();
  });

  // **The positive half of the same claim.** The test above only says what is
  // absent, and a component that rendered nothing at all would pass it.
  // CodeRabbit asked for the witness on PR #192: a one-day Playbook still
  // states its real clock range, and never offers a rest-day line.
  it("still shows a one-day Playbook's own clock range, and no rest-day line", async () => {
    renderDay();
    await screen.findByTestId("day-facts");
    expect(screen.getByTestId("playbook-meta").textContent).toBe("2 stops · 7:30 am – 11:30 am · kept in August 2026");
    const list = await screen.findByTestId("stop-list");
    expect(within(list).queryByText("Nothing planned — kept as a rest day.")).toBeNull();
  });
});

// M27 link 10 — Mitchell: "Every playbook should have maps for instance, not
// just the multi day ones", and "Multiday and single day playbooks should
// mostly look the same other than the day picker". So the SAME fixture is
// rendered as one day and as three, and everything but the picker must match.
describe("one day or several, a Playbook is laid out the same", () => {
  const at = (lat: number, lng: number, over: Partial<SavedStop> = {}) =>
    stop({ ...over, location: { name: "Somewhere", city: "Kyoto", lat, lng } });
  const located = (dayCount: number) =>
    savedDay({
      dayCount,
      stops: [
        at(34.9671, 135.7727, { title: "Fushimi Inari", dayIndex: 0 }),
        at(34.9949, 135.785, { title: "Kiyomizu-dera", dayIndex: 0 }),
        at(35.0116, 135.7681, { title: "Nishiki market", dayIndex: dayCount > 1 ? 1 : 0 }),
        at(35.0394, 135.7292, { title: "Kinkaku-ji", dayIndex: dayCount > 1 ? 2 : 0 }),
      ],
    });

  it.each([1, 3])("mounts the map for a %i-day Playbook with located stops", async (dayCount) => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: located(dayCount), isAuthor: false }));
    renderDay();
    await screen.findByTestId("stop-list");
    // The container, not the canvas: it renders in the same commit as the list,
    // so its absence here is the component having decided not to draw.
    expect(screen.getByTestId("shared-day-map").getAttribute("aria-label")).toBe("Map of 4 located stops");
    expect(within(screen.getByTestId("shared-day-map-panel")).getByText("Kyoto")).toBeTruthy();
  });

  it("differs only by the day picker and the count it states", async () => {
    const shape = async (dayCount: number) => {
      fetchSavedDayMock.mockResolvedValue(ok({ savedDay: located(dayCount), isAuthor: false }));
      const view = renderDay();
      await screen.findByTestId("stop-list");
      const out = {
        map: screen.queryAllByTestId("shared-day-map").length,
        legend: screen.queryAllByTestId("shared-day-map-legend").length,
        rail: within(screen.getByTestId("day-facts"))
          .getAllByText(/^(Window|Length|Budget|Added to)$/)
          .map((el) => el.textContent),
        pins: screen.getAllByTestId("stop-number").length,
        picker: screen.queryAllByRole("tablist").length,
      };
      view.unmount();
      return out;
    };
    const one = await shape(1);
    const three = await shape(3);
    expect(one.map).toBe(1);
    expect(three.map).toBe(1);
    expect(one.legend).toBe(three.legend);
    expect(one.pins).toBe(three.pins);
    // The rail carries the same rows for both. Length is the one row that
    // reads the DATA (a sequence has no single window to measure), so it is
    // compared on what remains once it is set aside.
    expect(one.rail.filter((r) => r !== "Length")).toEqual(three.rail.filter((r) => r !== "Length"));
    expect(one.rail).not.toContain("Window");
    // …and the picker is the difference.
    expect(one.picker).toBe(0);
    expect(three.picker).toBe(1);
  });

  // The frame is there whatever it holds (Mitchell: the page must never
  // reflow), and it holds the same thing for one day or three. The default
  // fixture's stops are `{ name, city }` only — exactly the preview's.
  it.each([1, 3])("holds the map frame for a %i-day Playbook with nothing to place", async (dayCount) => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay({ dayCount }), isAuthor: false }));
    renderDay();
    await screen.findByTestId("stop-list");
    expect(screen.getByTestId("shared-day-map-frame")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Nothing to map yet" })).toBeTruthy();
  });

  // The read that serves this page starts the server placing the stops and
  // says so; the page shows the frame loading and reads again until it is done.
  it("reads again while the server is pinning, and then draws what it placed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const inKyoto = (title: string) =>
        stop({ title, location: { name: title, city: "Kyoto", lat: 35.0116, lng: 135.7681, precision: "city" } });
      fetchSavedDayMock
        .mockResolvedValueOnce(ok({ savedDay: savedDay(), isAuthor: false, pinning: true }))
        .mockResolvedValue(
          ok({ savedDay: savedDay({ stops: [inKyoto("Fushimi Inari"), inKyoto("Tofuku-ji")] }), isAuthor: false, pinning: false }),
        );
      renderDay();
      expect(await screen.findByTestId("shared-day-map-loading")).toBeTruthy();
      expect(fetchSavedDayMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(4_000);
      await waitFor(() => expect(fetchSavedDayMock).toHaveBeenCalledTimes(2));
      expect((await screen.findByTestId("shared-day-map")).getAttribute("aria-label")).toBe("Map of Kyoto");
      // A reader's page gaining coordinates is not "the library moved".
      expect(screen.queryByText(/This day has changed since you opened it/)).toBeNull();

      // Done: no further reads.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(fetchSavedDayMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names what the list is a list of, and the scoped day's own range", async () => {
    expect(ledgerLabel(1, "all")).toBe("The day, as they ran it");
    expect(ledgerLabel(3, "all")).toBe("All 3 days, as they ran them");
    expect(ledgerLabel(3, 1)).toBe("Day 2, as they ran it");

    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: located(3), isAuthor: false }));
    renderDay();
    await screen.findByTestId("stop-list");
    expect(screen.queryByTestId("day-scope-line")).toBeNull();
    await userEvent.click(screen.getByRole("tab", { name: "Day 1" }));
    expect(screen.getByTestId("day-scope-line").textContent).toBe("7:30 am – 9:30 am · 2 stops");
    expect(screen.getByTestId("ledger-label").textContent).toBe("Day 1, as they ran it");
  });
});

describe("a shared day", () => {
  it("lists every stop with its notes and its city chip", async () => {
    renderDay();
    const list = await screen.findByTestId("stop-list");
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).getByText("Go before the coach parties.")).toBeTruthy();
    expect(within(list).getAllByText("Kyoto")).toHaveLength(2);
  });

  it("shows the author's summary under the title block when the day has one", async () => {
    fetchSavedDayMock.mockResolvedValue(
      ok({ savedDay: savedDay({ summary: "Temples before the crowds, then the river." }), isAuthor: false }),
    );
    renderDay();
    const summary = await screen.findByTestId("playbook-summary");
    expect(summary.tagName).toBe("P");
    expect(summary.textContent).toBe("Temples before the crowds, then the river.");
  });

  it.each([
    ["no summary", null],
    ["an empty one", ""],
    ["a blank one", "  \n "],
  ])("renders no summary paragraph at all for %s", async (_case, summary) => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay({ summary }), isAuthor: false }));
    renderDay();
    await screen.findByTestId("playbook-meta");
    expect(screen.queryByTestId("playbook-summary")).toBeNull();
  });

  // The server page's path: the day arrives as a prop, so the first render is
  // the day itself and nothing is fetched to draw it.
  it("renders the server's read at once, with no skeleton and no first fetch", () => {
    render(
      <SharedDayScreen
        savedDayId={DAY_ID}
        backHref="/playbooks"
        backLabel="Discover"
        initial={{ day: savedDay(), isAuthor: false, author: profile().author, pinning: false, publishedAt: null, moderation: null, cover: null, description: null, tags: [], namedTags: [], linkedTags: [] }}
      />,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Kyoto temples on foot" })).toBeTruthy();
    expect(within(screen.getByTestId("stop-list")).getAllByRole("listitem")).toHaveLength(2);
    expect(fetchSavedDayMock).not.toHaveBeenCalled();
  });

  // Mitchell, PR #269 preview: "Just drop this text line, i dont even know what
  // its from". It was the "Kept out of {trip}. Order and gaps kept, no dates"
  // sentence under the meta line; the trip it names is not on this page
  // anywhere else, so nothing replaces it.
  it("does not say which trip the day was kept out of", async () => {
    renderDay();
    await screen.findByTestId("stop-list");
    expect(screen.queryByText(/Kept out of/)).toBeNull();
    expect(screen.queryByText(/Order and gaps kept/)).toBeNull();
  });

  // Mitchell, PR #269 preview: "no progressive loading … it just pops in".
  // Before the first answer the page draws its own shape in outlines — the
  // map frame and the stop rows among them — not one block standing in for
  // all of it; and the placeholder is gone once the day is here.
  it("draws the page's shape in outlines until the day arrives", async () => {
    let answer: (value: unknown) => void = () => {};
    fetchSavedDayMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderDay();

    expect(screen.getByRole("status", { name: "Loading this day" })).toBeTruthy();
    expect(screen.getByTestId("shared-day-skeleton-map")).toBeTruthy();
    expect(screen.getAllByTestId("shared-day-skeleton-stop")).toHaveLength(4);

    await act(async () => answer(ok({ savedDay: savedDay(), isAuthor: false })));
    await screen.findByTestId("stop-list");
    expect(screen.queryByRole("status", { name: "Loading this day" })).toBeNull();
  });

  // The facts §15 names, minus the ones M12 owns.
  // ADR-041 decision 5, as amended 2026-10-03: `authorKind` stays in the
  // database and is not advertised on the screen.
  it("says nothing about whether a day was generated", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay({ authorKind: "ai" }), isAuthor: false }));
    renderDay();
    expect(await screen.findByRole("heading", { name: savedDay().name })).toBeTruthy();
    expect(screen.queryByText(/\bAI\b/)).toBeNull();
  });

  it("states the facts in the rail, derived from the stops", async () => {
    renderDay();
    const rail = await screen.findByTestId("day-facts");
    // **The stop count left the rail for the title block** (M26 link 3, §33.1),
    // so the bare "2" this asserted here is now there instead.
    expect(within(rail).queryByText("Stops")).toBeNull();
    expect(screen.getByTestId("playbook-meta").textContent).toContain("2 stops");
    // A saved day's sum is what it costs EACH (ADR-060 decision 7): its stops
    // carry per-person prices and no people. The value says "each" and the
    // label stays Mitchell's "Budget", so the word is not said twice.
    expect(within(rail).getByText("$23.00 each")).toBeTruthy();
    expect(within(rail).getByText("Budget")).toBeTruthy();
    expect(within(rail).queryByText("Budget each")).toBeNull();
    expect(within(rail).getByText("2 trips")).toBeTruthy();
    // **The month, without the season bucket** (M26 link 2, §33.2). This read
    // "Season: Summer · August 2026", and the bucket was there for one stated
    // reason: Discover filtered on it, so a rail showing only the month would
    // have left the filter unexplainable. §33.2 cut that filter, so the bucket
    // now classifies nothing this product acts on.
    //
    // The month stays, and both halves of that are asserted — Mitchell asked
    // for it by name (2026-09-01: *"should include month the first trip it was
    // cloned from used"*), so dropping the whole fact would have taken a thing
    // he requested along with a thing nobody used.
    //
    // **It reads in the title block rather than the rail since link 3**, which
    // is the same de-duplication as the stop count above: `keptInLine` still
    // owns the wording, only the mount point moved.
    expect(screen.getByTestId("playbook-meta").textContent).toContain("kept in August 2026");
    expect(screen.getByTestId("playbook-meta").textContent).not.toMatch(/Summer/);
    expect(within(rail).queryByText("Kept in")).toBeNull();
    expect(within(rail).queryByText("Season")).toBeNull();
    // Length, from the window the rail already shows: 07:30 to 11:30 is four
    // hours, and exactly four hours is Medium rather than Short — the boundary
    // `dayLength` documents, asserted here so the rail cannot start rounding
    // it the other way (Mitchell, 2026-09-01).
    expect(within(rail).getByText("Length")).toBeTruthy();
    expect(within(rail).getByText("Medium")).toBeTruthy();
  });

  // A day with no times has no window and therefore no length. The title line
  // simply carries no range, and the Length row is not there, rather than
  // claiming a day that says nothing about when it runs is "Short".
  it("shows no Length at all for a day with no times", async () => {
    fetchSavedDayMock.mockResolvedValue(
      ok({
        savedDay: savedDay({ stops: [stop({ timeWindow: null }), stop({ timeWindow: null })] }),
        isAuthor: false,
      }),
    );
    renderDay();
    const rail = await screen.findByTestId("day-facts");
    expect(screen.getByTestId("playbook-meta").textContent).toBe("2 stops · kept in August 2026");
    expect(within(rail).queryByText("Length")).toBeNull();
  });

  // No "tags a day over twelve hours as Long" here. Which window is Long is
  // `dayLength`'s rule, asserted from both sides of both edges in
  // `lib/savedDayFacts.test.ts` — including this screen's own 08:20-20:30
  // example. That the RAIL prints whatever `dayLength` answers is proved once,
  // by the Medium case above; a second band was the same wiring with a second
  // fixture.

  // M12 links 3-4. This pinned the rail's ABSENCE until M12 restored it, so
  // that restoring it was a deliberate act; what it pins now is where the
  // rating lands — heading the rail, over the facts — and that the section
  // under the stops is mounted. What either one draws is ReviewsSection's test.
  it("heads the rail with the day's rating, and lists what people said under the stops", async () => {
    fetchReviewsMock.mockResolvedValue(
      ok({ ...noReviews, summary: { average: 4.5, count: 2, histogram: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 1 } } }),
    );
    renderDay();
    const facts = await screen.findByTestId("day-facts");
    expect((await within(facts).findByTestId("rating-average")).textContent).toBe("4.5");
    expect(fetchReviewsMock).toHaveBeenCalledWith(DAY_ID);
    expect(screen.getByRole("heading", { name: "What people said" })).toBeTruthy();
  });

  // The server refuses the author twice over — 403 `own-day` on a review and
  // 403 `own-content` on a report — so neither control is offered to them.
  // They still see what people said about their day.
  it("gives the author the reviews but no form to rate, and nothing to report", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay(), isAuthor: true }));
    renderDay();
    expect(await screen.findByTestId("reviews-empty")).toBeTruthy();
    expect(screen.queryByTestId("review-form")).toBeNull();
    expect(screen.queryByRole("button", { name: "1 star" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Report this day" })).toBeNull();
  });

  // M42 (ADR-071): leaving a review needs `playbook.review`. A signed-in
  // account without it is told where the form would be, rather than offered
  // one the server answers with 402.
  describe("leaving a review needs Plus or Premium", () => {
    function servePlan(entitlements: string[]) {
      const fetchMock = vi.fn(async (url: string) =>
        String(url).endsWith("/api/account/plan")
          ? new Response(JSON.stringify({ plan: { entitlements } }), { status: 200 })
          : new Response("{}", { status: 404 }),
      );
      vi.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    it("tells a signed-in free account the reviews are for Plus and Premium, with the way to the plans", async () => {
      session = { id: "dev-bob" };
      servePlan([]);
      renderDay();
      const note = await screen.findByTestId("review-needs-plan");
      expect(note.textContent).toContain("Reviews are for Plus and Premium");
      expect(within(note).getByRole("link", { name: "See plans" }).getAttribute("href")).toBe("/plans");
      expect(screen.queryByTestId("review-form")).toBeNull();
      expect(screen.queryByRole("button", { name: "1 star" })).toBeNull();
    });

    // A review held on this device is sent only once the plan read has said
    // yes: an unknown answer keeps it stored rather than spending a PUT that
    // may 402. So this goes red if the read never answers `true`.
    it("sends a review held on this device once the plan says the account can review", async () => {
      session = { id: "dev-bob" };
      servePlan(["ai.ask", "playbook.review"]);
      holdReview(DAY_ID, { stars: 4, note: null, heldAt: "2026-09-10T00:00:00.000Z" });
      putReviewMock.mockResolvedValue(
        ok({
          kind: "saved",
          review: { savedDayId: DAY_ID, reviewerId: "dev-bob", reviewerDisplayName: "Bob", stars: 4, note: null, createdAt: "2026-09-10T00:00:00.000Z", updatedAt: "2026-09-10T00:00:00.000Z", isMine: true },
          summary: { average: 4, count: 1, histogram: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 0 } },
        }),
      );
      renderDay();
      await waitFor(() => expect(putReviewMock).toHaveBeenCalledWith(DAY_ID, { stars: 4, note: null }));
      expect(await screen.findByTestId("review-form")).toBeTruthy();
    });

    // A failed plan read leaves the answer unknown, and the held review waits.
    // Coming back online asks again, so a paying account's review is sent in
    // the same visit rather than waiting for the next one.
    it("asks the plan again on reconnecting, and then sends the held review", async () => {
      session = { id: "dev-bob" };
      let planUp = false;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          String(url).endsWith("/api/account/plan") && planUp
            ? new Response(JSON.stringify({ plan: { entitlements: ["playbook.review"] } }), { status: 200 })
            : new Response("{}", { status: 503 }),
        ),
      );
      holdReview(DAY_ID, { stars: 4, note: null, heldAt: "2026-09-10T00:00:00.000Z" });
      putReviewMock.mockResolvedValue({ ok: false, error: { status: 0, message: "stop here" } });
      renderDay();
      expect(await screen.findByTestId("review-form")).toBeTruthy();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(putReviewMock).not.toHaveBeenCalled();

      const onLine = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
      try {
        await act(async () => {
          window.dispatchEvent(new Event("offline"));
        });
        planUp = true;
        onLine.mockReturnValue(true);
        await act(async () => {
          window.dispatchEvent(new Event("online"));
        });
        await waitFor(() => expect(putReviewMock).toHaveBeenCalledWith(DAY_ID, { stars: 4, note: null }));
      } finally {
        onLine.mockRestore();
      }
    });

    // Sent, it could only 402, and its error would sit inside a form this
    // account is not shown, under a "Queued" row with no way to discard it. It
    // waits in storage instead, as it does for a reader with no account.
    it("neither shows nor sends a held review for an account that cannot review", async () => {
      session = { id: "dev-bob" };
      servePlan([]);
      holdReview(DAY_ID, { stars: 4, note: null, heldAt: "2026-09-10T00:00:00.000Z" });
      putReviewMock.mockResolvedValue({ ok: false, error: { status: 402, message: "Reviews are for Plus and Premium." } });
      renderDay();
      expect(await screen.findByTestId("review-needs-plan")).toBeTruthy();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(putReviewMock).not.toHaveBeenCalled();
      expect(screen.queryByText("Queued")).toBeNull();
    });

    // A reader with no account keeps the header's Sign in as the offer, and
    // costs no plan read: there is no account to ask about.
    it("asks nothing and says nothing about plans to a reader with no account", async () => {
      session = null;
      const fetchMock = servePlan([]);
      renderDay();
      expect(await screen.findByTestId("reviews-empty")).toBeTruthy();
      expect(screen.queryByTestId("review-needs-plan")).toBeNull();
      expect(screen.queryByTestId("review-form")).toBeNull();
      expect(fetchMock.mock.calls.map(([url]) => new URL(String(url), "http://localhost").pathname)).not.toContain("/api/account/plan");
    });
  });

  it("reports the day itself, by id, with the reason picked", async () => {
    createReportMock.mockResolvedValue(ok({}));
    renderDay();
    await userEvent.click(await screen.findByRole("button", { name: "Report this day" }));
    await userEvent.click(screen.getByRole("radio", { name: "Spam or advertising" }));
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Thanks — an operator will look at it.")).toBeTruthy();
    expect(createReportMock).toHaveBeenCalledWith({
      target: { kind: "saved_day", savedDayId: DAY_ID },
      reason: "spam",
      note: null,
    });
  });

  // §15's conflict state hangs on this one value crossing from the day's read
  // into the held review. It was once passed as `undefined` because the read
  // did not carry it, and every hook-level test still passed — the banner was
  // unreachable from the real page. So the screen's own wiring is asserted.
  it("holds an offline review against the publishedAt the day was read at", async () => {
    const PUBLISHED = "2026-09-01T09:00:00.000Z";
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay(), isAuthor: false, publishedAt: PUBLISHED }));
    putReviewMock.mockResolvedValue(
      ok({ kind: "day-changed", changed: { error: "day-changed", changedAt: "2026-09-21T09:00:00.000Z", authorDisplayName: "Mei Tanaka" } }),
    );
    const onLine = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    try {
      window.localStorage.clear();
      renderDay();
      await userEvent.click(await screen.findByRole("button", { name: "4 stars" }));
      await userEvent.click(screen.getByRole("button", { name: "Hold until online" }));
      expect(putReviewMock).not.toHaveBeenCalled();

      onLine.mockReturnValue(true);
      await act(async () => {
        window.dispatchEvent(new Event("online"));
      });
      await waitFor(() =>
        expect(putReviewMock).toHaveBeenCalledWith(DAY_ID, { stars: 4, note: null, seenPublishedAt: PUBLISHED }),
      );
      expect(await screen.findByTestId("review-conflict")).toBeTruthy();
    } finally {
      onLine.mockRestore();
      window.localStorage.clear();
    }
  });

  it("credits the author with the profile's own numbers, and links to it", async () => {
    renderDay();
    const strip = await screen.findByTestId("author-strip");
    expect(within(strip).getByText("2 playbooks shared · added to 3 trips")).toBeTruthy();
    // The name the profile endpoint resolved ("Alice C.", `publicNameFor` on
    // the server), not one re-derived here from the id ("Alice") — and never
    // the raw identifier. The link still CARRIES the id: the name decides what
    // the link says, not where it goes.
    // And the day's own segment, slug and all, so the profile's way back is
    // the day's current URL rather than a redirect to it.
    expect(within(strip).getByRole("link", { name: "Alice C." }).getAttribute("href")).toBe(
      `/playbooks/profile/dev-alice?from=day&day=kyoto-temples-on-foot-${DAY_ID}`,
    );
    expect(within(strip).queryByText("dev-alice")).toBeNull();
    expect(fetchPublicProfileMock).toHaveBeenCalledWith("dev-alice");
  });

  // The report that started it: on your OWN day, the strip beside the Publish
  // button was your own account id. "You" is both shorter and the only thing
  // that reader needs (Mitchell, 2026-09-01).
  it("says You beside the Publish button on your own day", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay(), isAuthor: true }));
    renderDay();
    const strip = await screen.findByTestId("author-strip");
    expect(within(strip).getByRole("link", { name: "You" })).toBeTruthy();
    expect(within(strip).getByRole("button", { name: "Unpublish" })).toBeTruthy();
  });

  it("offers Unpublish only to the author", async () => {
    renderDay();
    await screen.findByTestId("author-strip");
    expect(screen.queryByRole("button", { name: /unpublish/i })).toBeNull();

    cleanup();
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay(), isAuthor: true }));
    renderDay();
    const unpublish = await screen.findByRole("button", { name: "Unpublish" });
    // The baseline has to be taken AFTER the second render. The mock resets in
    // `beforeEach` only, and this test renders twice, so the count was already 2
    // before the click — `toBeGreaterThan(1)` held even if the screen patched
    // `visibility` locally and never re-read at all.
    const readsBeforeClick = fetchSavedDayMock.mock.calls.length;
    await userEvent.click(unpublish);
    await waitFor(() => expect(unpublishMock).toHaveBeenCalledWith(DAY_ID));
    // Re-read rather than patched locally: publishing moves a number the author
    // strip gets from the server.
    await waitFor(() =>
      expect(fetchSavedDayMock.mock.calls.length).toBeGreaterThan(readsBeforeClick),
    );
  });

  // KI-20260831. `visibility` is half this screen's signature and the publish
  // path re-reads, so the author was told "its author published, withdrew or
  // someone took it" about the button they had just pressed.
  //
  // The second half matters as much as the first: the fix moves the baseline
  // forward rather than switching the comparison off, so an add by somebody
  // else arriving afterwards still raises the banner. A test that only asserted
  // the silence would pass just as well against a screen that had lost the
  // conflict state entirely.
  it("does not report your own publish as somebody else changing the day", async () => {
    fetchSavedDayMock.mockResolvedValue(
      ok({ savedDay: savedDay({ visibility: "private" }), isAuthor: true }),
    );
    renderDay();
    const publish = await screen.findByRole("button", { name: "Publish" });
    // The re-read after a successful publish returns the day as it now is.
    publishMock.mockImplementation(async () => {
      fetchSavedDayMock.mockResolvedValue(
        ok({ savedDay: savedDay({ visibility: "public" }), isAuthor: true }),
      );
      return ok(savedDay({ visibility: "public" }));
    });
    await userEvent.click(publish);
    await screen.findByRole("button", { name: "Unpublish" });
    expect(screen.queryByTestId("library-moved")).toBeNull();

    // Now somebody genuinely takes it into a trip. The AddToTripDialog's 404
    // path is the other caller of the comparing `reload()` on this screen.
    fetchSavedDayMock.mockResolvedValue(
      ok({ savedDay: savedDay({ visibility: "public", adds: 3 }), isAuthor: true }),
    );
    insertSavedDayMock.mockResolvedValue({ ok: false, error: { status: 404, message: "gone" } });
    await userEvent.click(screen.getByRole("button", { name: "Add to a trip" }));
    await screen.findByLabelText("Which trip");
    await userEvent.click(screen.getByRole("button", { name: "Add to trip" }));
    expect(await screen.findByTestId("library-moved")).toBeTruthy();
  });

  // Mitchell, 2026-12-09: "you click then it takes like 5s to actually change
  // to unpublished, making a user double click". The press moves the button
  // before the server answers, and a refusal moves it back.
  it("moves Publish to Unpublish at the press, before the server answers, and back on a refusal", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay({ visibility: "private" }), isAuthor: true }));
    renderDay();
    const publish = await screen.findByRole("button", { name: "Publish" });
    let answer: (value: unknown) => void = () => {};
    publishMock.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await userEvent.click(publish);
    expect(await screen.findByRole("button", { name: "Unpublish" })).toBeTruthy();
    expect(screen.queryByText("Private")).toBeNull();

    answer({ ok: false, error: { status: 500, message: "down" } });
    expect(await screen.findByRole("button", { name: "Publish" })).toBeTruthy();
    expect(screen.getByTestId("visibility-failed").textContent).toContain("could not be published");
  });

  it("says Publish on the author's own private day", async () => {
    fetchSavedDayMock.mockResolvedValue(
      ok({ savedDay: savedDay({ visibility: "private" }), isAuthor: true }),
    );
    renderDay();
    expect(await screen.findByRole("button", { name: "Publish" })).toBeTruthy();
    expect(screen.getByText("Private")).toBeTruthy();
  });

  it("adds to a chosen trip through the real insert path, then goes to it", async () => {
    renderDay();
    await userEvent.click(await screen.findByRole("button", { name: "Add to a trip" }));
    await screen.findByLabelText("Which trip");
    await userEvent.click(screen.getByRole("button", { name: "Add to trip" }));
    await waitFor(() => expect(insertSavedDayMock).toHaveBeenCalledWith(TRIP_ID, DAY_ID, {}));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/trips/${TRIP_ID}`));
  });

  // The dialog stays mounted between openings, so the trip it remembers can
  // have been deleted since. It used to keep the id anyway — a select with no
  // matching option, and an Add that posted a dead trip id whose 404 this
  // screen then reported as "the day was withdrawn" (CodeRabbit, PR 102).
  it("drops a remembered trip that is no longer in the list", async () => {
    const OTHER_TRIP = "9c2f1b44-1c9e-4a2c-8c7a-3d5e6f7a8b9c";
    renderDay();
    await userEvent.click(await screen.findByRole("button", { name: "Add to a trip" }));
    await screen.findByLabelText("Which trip");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Japan is gone; only a trip this dialog has never seen remains.
    fetchTripsMock.mockResolvedValue(
      ok([{ tripId: OTHER_TRIP, name: "Peru", status: "active", members: [{ userId: "u", role: "owner", name: null, email: null }], createdAt: "2026-01-01T00:00:00.000Z" }]),
    );
    await userEvent.click(screen.getByRole("button", { name: "Add to a trip" }));
    const select = await screen.findByLabelText("Which trip");
    expect((select as HTMLSelectElement).value).toBe(OTHER_TRIP);

    await userEvent.click(screen.getByRole("button", { name: "Add to trip" }));
    await waitFor(() => expect(insertSavedDayMock).toHaveBeenCalledWith(OTHER_TRIP, DAY_ID, {}));
  });

  // Project rule 6, the conflict half for this route: the author withdrew the
  // day while the dialog was open. Reported in place, never as a modal.
  it("says the day was withdrawn when the insert 404s", async () => {
    insertSavedDayMock.mockResolvedValue({ ok: false, error: { status: 404, message: "gone" } });
    renderDay();
    await userEvent.click(await screen.findByRole("button", { name: "Add to a trip" }));
    await screen.findByLabelText("Which trip");
    await userEvent.click(screen.getByRole("button", { name: "Add to trip" }));
    expect(await screen.findByTestId("day-withdrawn")).toBeTruthy();
    expect(pushMock).not.toHaveBeenCalled();
  });

  // A private day of somebody else's and a day that never existed are the same
  // 404 by design, so the copy cannot claim to know which.
  it("offers a way back rather than an error when the day is not readable", async () => {
    fetchSavedDayMock.mockResolvedValue({ ok: false, error: { status: 404, message: "not-found" } });
    renderDay();
    expect(await screen.findByText("This day is not shared")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to Discover" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  // Only the 404 is the server saying the day is not shared. A read that never
  // got an answer, or a server that failed, says nothing about the day.
  it.each([0, 500])("says the day did not load, not that it is not shared, when the read fails with %i", async (status) => {
    fetchSavedDayMock.mockResolvedValue({ ok: false, error: { status, message: "failed" } });
    renderDay();
    expect(await screen.findByRole("heading", { name: "This day did not load" })).toBeTruthy();
    expect(screen.queryByText("This day is not shared")).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  // KI-2026-10-19-j: two reads in flight, and the older one's 404 lands after
  // the newer one's 500. The page shows the newer read's failure, so its copy
  // must be the newer read's too. StrictMode is what puts two first reads in
  // flight here; a double retry does the same in the field.
  it("words the failure from the latest read when an older one answers last", async () => {
    let older: (value: unknown) => void = () => {};
    let newer: (value: unknown) => void = () => {};
    fetchSavedDayMock
      .mockReset()
      .mockImplementationOnce(() => new Promise((resolve) => (older = resolve)))
      .mockImplementationOnce(() => new Promise((resolve) => (newer = resolve)));
    render(
      <StrictMode>
        <SharedDayScreen savedDayId={DAY_ID} backHref="/playbooks" backLabel="Discover" />
      </StrictMode>,
    );
    await waitFor(() => expect(fetchSavedDayMock).toHaveBeenCalledTimes(2));

    await act(async () => newer({ ok: false, error: { status: 500, message: "failed" } }));
    await act(async () => older({ ok: false, error: { status: 404, message: "not-found" } }));

    expect(await screen.findByRole("heading", { name: "This day did not load" })).toBeTruthy();
    expect(screen.queryByText("This day is not shared")).toBeNull();
  });

  it("returns to wherever it was entered from", async () => {
    render(
      <SharedDayScreen savedDayId={DAY_ID} backHref="/playbooks/board" backLabel="Who shares the most" />,
    );
    expect(
      (await screen.findByRole("link", { name: "← Who shares the most" })).getAttribute("href"),
    ).toBe("/playbooks/board");
  });

  it("renders a day whose stops have all been removed", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay({ stops: [] }), isAuthor: false }));
    renderDay();
    expect(await screen.findByText("This day is empty now")).toBeTruthy();
  });
});

// Starting a NEW trip from the day, with this day as day 1 (Mitchell,
// 2026-09-08). The dialog's own behaviour, driven through the screen that
// mounts it — the same way the existing-trip branch above is covered.
describe("starting a new trip from a shared day", () => {
  /** Opens the dialog and switches the picker to the new-trip branch. */
  async function chooseNewTrip() {
    renderDay();
    await userEvent.click(await screen.findByRole("button", { name: "Add to a trip" }));
    const select = await screen.findByLabelText("Which trip");
    await userEvent.selectOptions(select, screen.getByRole("option", { name: "Start a new trip" }));
    return select;
  }

  // The ORDER is the assertion, not a detail of it — though no longer for the
  // reason it was written: the dates clause is gone (2026-09-08), so an insert
  // that overtook the start date would still be credited. What the order still
  // protects is the SHAPE of the sequence — three calls, each against the new
  // trip's real id, with `SetTripStartDate` in the middle. Hence one recorded
  // call log rather than three independent `toHaveBeenCalledWith`s, which pass
  // in any order.
  it("creates the trip named after the day, dates it, and only then inserts", async () => {
    const calls: string[] = [];
    createTripMock.mockImplementation(async (input: { name: string }) => {
      calls.push(`createTrip(${input.name})`);
      return ok({ tripId: NEW_TRIP_ID });
    });
    // The whole batch, not just its first command: this pins that the ONE
    // command sent is SetTripStartDate against the NEW trip's real id, rather
    // than the picker's sentinel value or a SetTripDates that would displace
    // the day.
    sendTripCommandBatchMock.mockImplementation(async (tripId: string, commands: unknown) => {
      calls.push(`batch(${tripId},${JSON.stringify(commands)})`);
      return ok({ detail: {}, history: {} });
    });
    insertSavedDayMock.mockImplementation(async (tripId: string, savedDayId: string) => {
      calls.push(`insert(${tripId},${savedDayId})`);
      return ok({ detail: {}, history: {} });
    });

    await chooseNewTrip();
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2027-04-01" } });
    await userEvent.click(screen.getByRole("button", { name: "Add to trip" }));

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/trips/${NEW_TRIP_ID}`));
    expect(calls).toEqual([
      // The day's name verbatim — there is no name field, by decision.
      `createTrip(${savedDay().name})`,
      // SetTripStartDate, never SetTripDates: the latter reconciles day COUNT
      // and would mint an empty day 1, pushing the playbook day to day 2.
      `batch(${NEW_TRIP_ID},${JSON.stringify([
        { type: "SetTripStartDate", tripId: NEW_TRIP_ID, startDate: "2027-04-01" },
      ])})`,
      `insert(${NEW_TRIP_ID},${DAY_ID})`,
    ]);
  });

  // The inverse of what this asserted until 2026-09-08, when the field became
  // optional (Mitchell: "no make that field optional now") because the dates
  // clause it existed to satisfy was dropped the same day.
  //
  // The ABSENCE of the batch is the assertion. "It navigated" would hold just
  // as well for a build that sent `SetTripStartDate` with `startDate: ""` — a
  // command the domain would reject and the user would meet as an error on a
  // trip that had already been created.
  it("creates an UNDATED trip when the start date is left blank, sending no dates command", async () => {
    await chooseNewTrip();
    const submit = screen.getByRole("button", { name: "Add to trip" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    expect((screen.getByLabelText("Start date") as HTMLInputElement).value).toBe("");

    await userEvent.click(submit);

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/trips/${NEW_TRIP_ID}`));
    expect(createTripMock).toHaveBeenCalledTimes(1);
    expect(sendTripCommandBatchMock).not.toHaveBeenCalled();
    expect(insertSavedDayMock).toHaveBeenCalledWith(NEW_TRIP_ID, DAY_ID);
  });

  // `NewTripWizard`'s latch (CodeRabbit, PR #32): a failure at a later step used
  // to mint a second trip on every attempt. The retry here also proves the
  // second half — re-sending the same SetTripStartDate is rejected as a no-op
  // by the domain, so the dated step must be SKIPPED rather than repeated, or
  // the user can never get past their own first attempt.
  it("does not mint a second trip when a retry follows a failed insert", async () => {
    insertSavedDayMock
      .mockResolvedValueOnce({ ok: false, error: { status: 500, message: "insert blew up" } })
      .mockResolvedValue(ok({ detail: {}, history: {} }));
    sendTripCommandBatchMock
      .mockResolvedValueOnce(ok({ detail: {}, history: {} }))
      .mockResolvedValue({
        ok: false,
        error: { status: 409, message: "This change would have no effect." },
      });

    await chooseNewTrip();
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2027-04-01" } });
    await userEvent.click(screen.getByRole("button", { name: "Add to trip" }));
    expect(await screen.findByText("insert blew up")).toBeTruthy();
    expect(pushMock).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Add to trip" }));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/trips/${NEW_TRIP_ID}`));
    expect(createTripMock).toHaveBeenCalledTimes(1);
    expect(sendTripCommandBatchMock).toHaveBeenCalledTimes(1);
    expect(insertSavedDayMock).toHaveBeenCalledTimes(2);
  });

  // The case the optional field opened up, and the one the latch is most likely
  // to get wrong: blank is not "already dated as nothing". `datedAs: null` has
  // to stay distinguishable from a real date, or a user who submits blank,
  // fails at the insert and THEN picks a date gets their date silently dropped
  // on the retry — a trip they explicitly dated arriving undated, with no error
  // anywhere to say so.
  it("sends the dates command on a retry that adds a date the blank first attempt had not", async () => {
    insertSavedDayMock
      .mockResolvedValueOnce({ ok: false, error: { status: 500, message: "insert blew up" } })
      .mockResolvedValue(ok({ detail: {}, history: {} }));

    await chooseNewTrip();
    await userEvent.click(screen.getByRole("button", { name: "Add to trip" }));
    expect(await screen.findByText("insert blew up")).toBeTruthy();
    // Nothing was dated on the first pass, which is what the retry then has to
    // notice.
    expect(sendTripCommandBatchMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2027-04-01" } });
    await userEvent.click(screen.getByRole("button", { name: "Add to trip" }));

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/trips/${NEW_TRIP_ID}`));
    expect(sendTripCommandBatchMock).toHaveBeenCalledTimes(1);
    expect(sendTripCommandBatchMock).toHaveBeenCalledWith(NEW_TRIP_ID, [
      { type: "SetTripStartDate", tripId: NEW_TRIP_ID, startDate: "2027-04-01" },
    ]);
    // Still one trip — the latch's original job, unchanged.
    expect(createTripMock).toHaveBeenCalledTimes(1);
    expect(insertSavedDayMock).toHaveBeenCalledTimes(2);
  });

  // The dead end this replaces: "You have no trips yet. Start one from Your
  // trips, then come back for this day" sent the one reader most likely to want
  // this day away from it.
  it("is the default for somebody with no trips at all", async () => {
    fetchTripsMock.mockResolvedValue(ok([]));
    renderDay();
    await userEvent.click(await screen.findByRole("button", { name: "Add to a trip" }));

    await screen.findByLabelText("Which trip");
    expect(screen.getByRole("option", { name: "Start a new trip" })).toBeTruthy();
    // The Start date field, not the select's `value`, is what proves the branch
    // is actually SELECTED: a single-option select has no unselected state —
    // jsdom follows the spec and reports option 0 whatever React set — so
    // reading `select.value` here would pass against a component still holding
    // "". The date field renders off the component's own state.
    expect(screen.getByLabelText("Start date")).toBeTruthy();
    expect(screen.queryByText(/You have no trips yet/)).toBeNull();
  });
});

// Deleting your own day (Mitchell, 2026-09-01). The server decides all three
// rules — owner, unpublished, soft — and these assert only what the rail
// offers and what it does with the answer.
// KI-2026-09-23-i: an operator hid the day, and its author opened it to find it
// exactly as before. The note is addressed to them and to nobody else.
describe("a day an operator hid from the library", () => {
  const moderation = { moderatedAt: "2026-09-23T10:00:00.000Z", moderationNote: "Advertising a tour company, not a day." };

  it("tells its author, with the operator's note", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay(), isAuthor: true, moderation }));
    renderDay();
    const banner = await screen.findByTestId("day-hidden");
    expect(banner.textContent).toContain("A moderator hid this day from the library");
    expect(banner.textContent).toContain("“Advertising a tour company, not a day.”");
  });

  it("says so without a note line when the operator left none", async () => {
    fetchSavedDayMock.mockResolvedValue(
      ok({ savedDay: savedDay(), isAuthor: true, moderation: { ...moderation, moderationNote: null } }),
    );
    renderDay();
    const banner = await screen.findByTestId("day-hidden");
    expect(banner.textContent).toContain("A moderator hid this day from the library");
    expect(banner.textContent).not.toContain("note");
  });

  it("says nothing on a day that is not hidden", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay(), isAuthor: true, moderation: null }));
    renderDay();
    await screen.findByTestId("author-strip");
    expect(screen.queryByTestId("day-hidden")).toBeNull();
  });

  // The route never sends a non-author one; this is the screen's own wall.
  it("never shows the note to somebody who is not the author", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay(), isAuthor: false, moderation }));
    renderDay();
    await screen.findByTestId("author-strip");
    expect(screen.queryByTestId("day-hidden")).toBeNull();
    expect(screen.queryByText(/Advertising a tour company/)).toBeNull();
  });
});

describe("deleting your own day", () => {
  const authorsPrivateDay = () =>
    fetchSavedDayMock.mockResolvedValue(
      ok({ savedDay: savedDay({ visibility: "private" }), isAuthor: true }),
    );

  it("is not offered on somebody else's day", async () => {
    renderDay();
    await screen.findByTestId("day-facts");
    expect(screen.queryByRole("button", { name: /delete/i })).toBeNull();
  });

  // Greyed with the reason attached, not withheld — the departure from
  // ADR-031's "hidden, not greyed" that the component's own comment argues:
  // this control IS the author's to use, and the only thing in the way is the
  // Unpublish button in the same viewport.
  it("is disabled with a reason while the day is published", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay(), isAuthor: true }));
    renderDay();
    const button = await screen.findByRole("button", { name: "Delete this day" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.getAttribute("title")).toBe("Unpublish it first");
    expect(screen.getByText(/Unpublish it first/)).toBeTruthy();
    expect(deleteSavedDayMock).not.toHaveBeenCalled();
  });

  it("confirms first, then deletes and returns to Discover", async () => {
    authorsPrivateDay();
    renderDay();
    await userEvent.click(await screen.findByRole("button", { name: "Delete this day" }));
    // The confirmation is a Dialog with a destructive button — SettingsSheet's
    // delete-trip idiom, not a second confirmation shape.
    expect(await screen.findByText(/Anyone who already added it to a trip keeps their copy/)).toBeTruthy();
    expect(deleteSavedDayMock).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deleteSavedDayMock).toHaveBeenCalledWith(DAY_ID));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/playbooks"));
  });

  it("does nothing on Cancel", async () => {
    authorsPrivateDay();
    renderDay();
    await userEvent.click(await screen.findByRole("button", { name: "Delete this day" }));
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(deleteSavedDayMock).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
  });

  // The race the 409 exists for: published between the page load and the
  // click. Reported in the rail rather than inside the dialog, because the
  // dialog was covering the Unpublish button that is the answer.
  it("reports a refusal in place and stays on the page", async () => {
    authorsPrivateDay();
    deleteSavedDayMock.mockResolvedValue({
      ok: false,
      error: { status: 409, message: "Unpublish this day before deleting it.", code: "published" },
    });
    renderDay();
    await userEvent.click(await screen.findByRole("button", { name: "Delete this day" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    const banner = await screen.findByTestId("delete-failed");
    expect(banner.textContent).toContain("Unpublish it first");
    expect(pushMock).not.toHaveBeenCalled();
  });
});

// ADR-061: the library is readable without an account. Everything a reader
// sees, none of what only an account can do, and Add asks them to sign in.
describe("a shared day, read with no account", () => {
  const MARKER = "pending_playbook_add";

  it("asks them to sign in from Make this your trip, both ways back to this day, and banks the add first", async () => {
    session = null;
    renderDay();
    await userEvent.click(await screen.findByRole("button", { name: "Make this your trip" }));

    const dialog = await screen.findByRole("dialog", { name: "Sign in to add this day" });
    // The slugged path, the one the day answers 200 on: the bare id costs the
    // return a 308 on the way back.
    const back = encodeURIComponent(`/playbooks/day/kyoto-temples-on-foot-${DAY_ID}`);
    const signIn = within(dialog).getByRole("link", { name: "Sign in" });
    expect(signIn.getAttribute("href")).toBe(`/signin?callbackUrl=${back}`);
    expect(within(dialog).getByRole("link", { name: "Create an account" }).getAttribute("href")).toBe(
      `/signup?callbackUrl=${back}`,
    );
    // Never the trip picker: there are no trips to pick from.
    expect(screen.queryByLabelText("Which trip")).toBeNull();
    expect(fetchTripsMock).not.toHaveBeenCalled();

    // Opening the dialog is not a request; the click on the way out is.
    expect(window.localStorage.getItem(MARKER)).toBeNull();
    fireEvent.click(signIn);
    expect(JSON.parse(window.localStorage.getItem(MARKER) ?? "null")).toMatchObject({ savedDayId: DAY_ID });

    // A middle click opens its tab with no `click` event.
    window.localStorage.removeItem(MARKER);
    fireEvent(within(dialog).getByRole("link", { name: "Create an account" }), new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(JSON.parse(window.localStorage.getItem(MARKER) ?? "null")).toMatchObject({ savedDayId: DAY_ID, intent: "new-trip" });
  });

  it("offers no Report and no review form, and still lists what people said", async () => {
    session = null;
    fetchReviewsMock.mockResolvedValue(
      ok({
        summary: { average: 5, count: 1, histogram: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 1 } },
        reviews: [
          {
            savedDayId: DAY_ID,
            reviewerId: "dev-mei",
            reviewerDisplayName: "Mei Tanaka",
            stars: 5,
            note: "Go early.",
            createdAt: "2026-09-10T00:00:00.000Z",
            updatedAt: "2026-09-10T00:00:00.000Z",
            isMine: false,
          },
        ],
        mine: null,
      }),
    );
    renderDay();

    expect(await screen.findByText("Mei Tanaka")).toBeTruthy();
    expect(screen.queryByTestId("review-form")).toBeNull();
    expect(screen.queryByRole("button", { name: "1 star" })).toBeNull();
    expect(screen.queryAllByRole("button", { name: /^Report / })).toHaveLength(0);
  });

  // A review held on this device was written by whoever was signed in here
  // before. Shown, it would be a "You · Queued" row that is not theirs; sent,
  // it could only be refused. It waits in storage for a session.
  it("neither shows nor sends a review held on this device", async () => {
    session = null;
    holdReview(DAY_ID, { stars: 4, note: null, heldAt: "2026-09-10T00:00:00.000Z" });
    renderDay();

    expect(await screen.findByTestId("reviews-empty")).toBeTruthy();
    expect(screen.queryByText("Queued")).toBeNull();
    expect(putReviewMock).not.toHaveBeenCalled();
  });

  // Copilot, PR #293: an expired cookie reads `undefined` before `null`, and a
  // review held from an earlier session must not be sent in that window — the
  // PUT could only 401. It waits for a CONFIRMED reader.
  it("does not send a held review while the session is not known yet", async () => {
    session = undefined;
    holdReview(DAY_ID, { stars: 4, note: null, heldAt: "2026-09-10T00:00:00.000Z" });
    try {
      renderDay();
      expect(await screen.findByRole("heading", { level: 1 })).toBeTruthy();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(putReviewMock).not.toHaveBeenCalled();
    } finally {
      window.localStorage.clear();
    }
  });

  // Signed-in-only controls hide on a CONFIRMED `null` only.
  it("keeps Report while the session is not known yet", async () => {
    session = undefined;
    renderDay();
    expect(await screen.findByRole("button", { name: "Report this day" })).toBeTruthy();
  });
});

describe("back from signing in to add", () => {
  const MARKER = "pending_playbook_add";

  // A new account: no trips yet. A test about an account that has some says so.
  beforeEach(() => {
    fetchTripsMock.mockResolvedValue(ok([]));
  });

  // The whole round trip through the real dialog: signed out, press the way in,
  // then the same day again with an account.
  async function returnThrough(link: "Sign in" | "Create an account") {
    session = null;
    renderDay();
    await userEvent.click(await screen.findByRole("button", { name: "Make this your trip" }));
    const prompt = await screen.findByRole("dialog", { name: "Sign in to add this day" });
    fireEvent.click(within(prompt).getByRole("link", { name: link }));
    cleanup();
    session = { id: "dev-bob" };
    renderDay();
  }

  // Mitchell, 2026-10-19: only a new account has no trip to choose, so only
  // sign-up skips the choice.
  it("goes straight to a new trip after creating an account", async () => {
    await returnThrough("Create an account");

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/trips/${NEW_TRIP_ID}`));
    expect(insertSavedDayMock).toHaveBeenCalledWith(NEW_TRIP_ID, DAY_ID);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // Decision 15: the sign-up page links to Sign in, so the link pressed here is
  // not proof the account is new. One with trips is asked, starting on a new one.
  it("opens the dialog on a new trip, and makes none, for an account that already has trips", async () => {
    let answer: (value: unknown) => void = () => {};
    fetchTripsMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await returnThrough("Create an account");

    // While the list is read, no trip is being made, so none is announced.
    await waitFor(() => expect(fetchTripsMock).toHaveBeenCalled());
    expect(screen.queryByText("Making your trip from this day…")).toBeNull();
    await act(async () =>
      answer(ok([{ tripId: TRIP_ID, name: "Japan", status: "active", members: [{ userId: "u", role: "owner", name: null, email: null }], createdAt: "2026-01-01T00:00:00.000Z" }])),
    );

    const picker = (await screen.findByLabelText("Which trip")) as HTMLSelectElement;
    await waitFor(() => expect(picker.value).toBe("new"));
    expect(createTripMock).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(MARKER)).toBeNull();
    // The hold ends with the read: closing the dialog leaves Add pressable.
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect((screen.getByRole("button", { name: "Add to a trip" }) as HTMLButtonElement).disabled).toBe(false);
  });

  // A press while the list is read would open the dialog, and the empty list
  // would then make a trip beside the one the dialog can start: two trips.
  it("holds the add button, and announces nothing, while the trip list is read", async () => {
    let answer: (value: unknown) => void = () => {};
    fetchTripsMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await returnThrough("Create an account");

    await waitFor(() => expect(fetchTripsMock).toHaveBeenCalled());
    const add = (await screen.findByRole("button", { name: "Add to a trip" })) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(screen.queryByText("Making your trip from this day…")).toBeNull();
    await act(async () => answer(ok([])));

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/trips/${NEW_TRIP_ID}`));
  });

  // A failed read is not proof of no trips: writing on it could give an
  // account that has trips a duplicate.
  it("opens the dialog on a new trip, and makes none, when the trip list cannot be read", async () => {
    fetchTripsMock.mockResolvedValue({ ok: false, error: { status: 500, message: "x" } });
    await returnThrough("Create an account");

    const picker = (await screen.findByLabelText("Which trip")) as HTMLSelectElement;
    await waitFor(() => expect(picker.value).toBe("new"));
    expect(createTripMock).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
    // A failed read ends the hold too.
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect((screen.getByRole("button", { name: "Add to a trip" }) as HTMLButtonElement).disabled).toBe(false);
  });

  // Banked by the build before decision 5, where the marker only opened the
  // dialog. The trip list bounces the reader to the day; the day must open it.
  it("opens the add dialog for a marker banked with no intent, after the trip list's bounce", async () => {
    session = { id: "dev-bob" };
    window.localStorage.setItem(MARKER, JSON.stringify({ savedDayId: DAY_ID, at: Date.now() }));
    expect(pendingPlaybookAddDay()).toBe(DAY_ID);
    renderDay();

    expect(await screen.findByLabelText("Which trip")).toBeTruthy();
    expect(createTripMock).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(MARKER)).toBeNull();
  });

  it("opens the add dialog after signing in, and makes no trip", async () => {
    await returnThrough("Sign in");

    expect(await screen.findByLabelText("Which trip")).toBeTruthy();
    expect(createTripMock).not.toHaveBeenCalled();
    expect(insertSavedDayMock).not.toHaveBeenCalled();
    // Spent like the other: a reload must not open it again.
    expect(window.localStorage.getItem(MARKER)).toBeNull();
  });

  // M50 decision 5: the press before signing up was the choice, so the return
  // makes the trip rather than asking again which one.
  it("makes a new trip named for the day, undated, holding it, and opens no dialog", async () => {
    session = { id: "dev-bob" };
    rememberPlaybookAdd(DAY_ID);
    renderDay();

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith(`/trips/${NEW_TRIP_ID}`));
    expect(createTripMock).toHaveBeenCalledWith({ name: savedDay().name, source: "playbook" });
    expect(sendTripCommandBatchMock).not.toHaveBeenCalled();
    expect(insertSavedDayMock).toHaveBeenCalledWith(NEW_TRIP_ID, DAY_ID);
    expect(screen.queryByRole("dialog")).toBeNull();
    // Spent: a reload must not make a second trip.
    expect(window.localStorage.getItem(MARKER)).toBeNull();
  });

  it("makes one trip, not two, under StrictMode and across a remount", async () => {
    session = { id: "dev-bob" };
    rememberPlaybookAdd(DAY_ID);
    const view = render(
      <StrictMode>
        <SharedDayScreen savedDayId={DAY_ID} backHref="/playbooks" backLabel="Discover" />
      </StrictMode>,
    );
    await waitFor(() => expect(pushMock).toHaveBeenCalledTimes(1));
    view.unmount();
    renderDay();
    expect(await screen.findByRole("button", { name: "Add to a trip" })).toBeTruthy();

    expect(createTripMock).toHaveBeenCalledTimes(1);
    expect(insertSavedDayMock).toHaveBeenCalledTimes(1);
  });

  it("says the day was withdrawn when it went while they were signing up", async () => {
    session = { id: "dev-bob" };
    insertSavedDayMock.mockResolvedValue({ ok: false, error: { status: 404, message: "gone" } });
    rememberPlaybookAdd(DAY_ID);
    renderDay();

    expect(await screen.findByTestId("day-withdrawn")).toBeTruthy();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("shows the trip being made, and takes no second press while it is", async () => {
    session = { id: "dev-bob" };
    let finish: (value: unknown) => void = () => {};
    insertSavedDayMock.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    rememberPlaybookAdd(DAY_ID);
    renderDay();

    const button = await screen.findByRole("button", { name: "Making your trip…" });
    expect(button.getAttribute("aria-busy")).toBe("true");
    // Disabled would drop focus to <body>; pending keeps it here.
    expect((button as HTMLButtonElement).disabled).toBe(false);
    // A press that got through would open the add dialog beside the trip being made.
    fireEvent.click(button);
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => finish(ok({ detail: {}, history: {} })));
    expect(pushMock).toHaveBeenCalledWith(`/trips/${NEW_TRIP_ID}`);
  });

  it("opens the dialog on the trip it made, saying why, when the add fails another way", async () => {
    session = { id: "dev-bob" };
    // None on return, then the one it made beside an older one.
    fetchTripsMock.mockResolvedValueOnce(ok([])).mockResolvedValue(
      ok([
        { tripId: TRIP_ID, name: "Japan", status: "active", members: [{ userId: "u", role: "owner", name: null, email: null }], createdAt: "2026-01-01T00:00:00.000Z" },
        { tripId: NEW_TRIP_ID, name: savedDay().name, status: "active", members: [{ userId: "u", role: "owner", name: null, email: null }], createdAt: "2026-01-02T00:00:00.000Z" },
      ]),
    );
    insertSavedDayMock.mockResolvedValue({ ok: false, error: { status: 500, message: "Server error" } });
    rememberPlaybookAdd(DAY_ID);
    renderDay();

    const picker = (await screen.findByLabelText("Which trip")) as HTMLSelectElement;
    await waitFor(() => expect(picker.value).toBe(NEW_TRIP_ID));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/could not add the day to it.*Server error/)).toBeTruthy();
    expect(pushMock).not.toHaveBeenCalled();
    expect(createTripMock).toHaveBeenCalledTimes(1);
  });

  // On a phone the rail, and so the button's label, stacks after the whole
  // day: the reader at the top would see nothing change. And a disabled
  // button's new label is not announced.
  it("says the trip is being made out loud, and above the rail", async () => {
    session = { id: "dev-bob" };
    insertSavedDayMock.mockReturnValue(new Promise(() => {}));
    rememberPlaybookAdd(DAY_ID);
    renderDay();

    await screen.findByRole("button", { name: "Making your trip…" });
    const statuses = await screen.findAllByRole("status");
    expect(statuses.some((s) => s.textContent === "Making your trip from this day…")).toBe(true);
    expect(within(screen.getByRole("complementary")).queryByText("Making your trip from this day…")).toBeNull();
  });

  it("does not pull a reader who has gone elsewhere back to the trip", async () => {
    session = { id: "dev-bob" };
    let finish: (value: unknown) => void = () => {};
    insertSavedDayMock.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    rememberPlaybookAdd(DAY_ID);
    const view = renderDay();

    await screen.findByRole("button", { name: "Making your trip…" });
    // A city or tag link is another route, so this page unmounts.
    view.unmount();
    await act(async () => finish(ok({ detail: {}, history: {} })));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(insertSavedDayMock).toHaveBeenCalledTimes(1);
    expect(pushMock).not.toHaveBeenCalled();
  });

  it("tells them about the empty trip it made when the day went while they signed up", async () => {
    session = { id: "dev-bob" };
    insertSavedDayMock.mockResolvedValue({ ok: false, error: { status: 404, message: "gone" } });
    rememberPlaybookAdd(DAY_ID);
    renderDay();

    const banner = await screen.findByTestId("day-withdrawn");
    expect(within(banner).getByText(/already made a trip for it.*empty, in Your trips/)).toBeTruthy();
  });

  it("offers a new trip again, saying why, when the trip could not be made", async () => {
    session = { id: "dev-bob" };
    createTripMock.mockResolvedValue({ ok: false, error: { status: 500, message: "Server error" } });
    rememberPlaybookAdd(DAY_ID);
    renderDay();

    const picker = (await screen.findByLabelText("Which trip")) as HTMLSelectElement;
    const dialog = screen.getByRole("dialog");
    await waitFor(() => expect(within(dialog).getByText(/could not make the trip.*Server error/)).toBeTruthy());
    // Not the reader's first trip: one press of Add would put the day there.
    expect(picker.value).toBe("new");
    expect(insertSavedDayMock).not.toHaveBeenCalled();
  });

  it("does nothing for a marker banked on another day", async () => {
    session = { id: "dev-bob" };
    rememberPlaybookAdd("aa000000-0000-4000-8000-0000000000ff");
    renderDay();

    expect(await screen.findByRole("button", { name: "Add to a trip" })).toBeTruthy();
    // The marker is read once the day has loaded; wait for that to have happened.
    await waitFor(() => expect(window.localStorage.getItem(MARKER)).toBeNull());
    expect(createTripMock).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Which trip")).toBeNull();
  });

  it("waits for a signed-in reader before it reads the marker", async () => {
    session = null;
    rememberPlaybookAdd(DAY_ID);
    renderDay();

    expect(await screen.findByRole("button", { name: "Make this your trip" })).toBeTruthy();
    expect(createTripMock).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(MARKER)).not.toBeNull();
  });
});

// Decision 6: for every reader, signed in or not, and always the clean link —
// never `?from=`, which would hand the next reader this one's way back.
describe("sharing a day", () => {
  // The slugged path: the one URL the day page answers 200 on.
  const cleanUrl = `${window.location.origin}/playbooks/day/kyoto-temples-on-foot-${DAY_ID}`;

  function stubNavigator(key: "share" | "clipboard", value: unknown) {
    const before = Object.getOwnPropertyDescriptor(navigator, key);
    Object.defineProperty(navigator, key, { value, configurable: true });
    return () => {
      if (before) Object.defineProperty(navigator, key, before);
      else delete (navigator as unknown as Record<string, unknown>)[key];
    };
  }

  it("copies the clean link where there is no share sheet, and says so", async () => {
    session = null;
    const writeText = vi.fn(async () => {});
    const restore = [stubNavigator("share", undefined), stubNavigator("clipboard", { writeText })];
    try {
      renderDay();
      fireEvent.click(await screen.findByRole("button", { name: "Share" }));
      expect(await screen.findByRole("button", { name: "Link copied" })).toBeTruthy();
      expect(writeText).toHaveBeenCalledWith(cleanUrl);
    } finally {
      restore.forEach((undo) => undo());
    }
  });

  it("hands the day to the share sheet where there is one, and says nothing when it is dismissed", async () => {
    const share = vi.fn(async () => {
      throw new DOMException("dismissed", "AbortError");
    });
    const writeText = vi.fn(async () => {});
    const restore = [stubNavigator("share", share), stubNavigator("clipboard", { writeText })];
    try {
      renderDay();
      fireEvent.click(await screen.findByRole("button", { name: "Share" }));
      await waitFor(() => expect(share).toHaveBeenCalledWith({ title: "Kyoto temples on foot", url: cleanUrl }));
      // Dismissing is the reader saying no: no copy behind their back.
      expect(writeText).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Share" })).toBeTruthy();
    } finally {
      restore.forEach((undo) => undo());
    }
  });
});

// M37 part 5, the approved `PlaybookDay` and `PlaybookPhone` artboards: a day
// with a cover runs it edge to edge, and the title block stands on its fade.
// Without one the page is what it was. Only the author is offered the picker,
// which is Trip settings' own (`CoverPicker`), pointed at this day's routes.
describe("a day's cover", () => {
  const cover = tripCoverFactory.build({ alt: "Lanterns along the Kamo river", photographerName: "Aiko Tanaka" });
  const withCover = (isAuthor: boolean) =>
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay(), isAuthor, moderation: null, cover }));

  it("stands the title, cities, meta line and Share on the photo, credited, for a reader", async () => {
    withCover(false);
    renderDay();
    const band = await screen.findByTestId("day-cover");
    const photo = within(band).getByRole("img", { name: "Lanterns along the Kamo river" });
    // The page's largest image, above the fold.
    expect(photo.getAttribute("loading")).toBe("eager");
    expect(photo.getAttribute("fetchpriority")).toBe("high");
    expect(within(band).getByRole("heading", { level: 1, name: "Kyoto temples on foot" })).toBeTruthy();
    expect(within(band).getByRole("link", { name: "Kyoto" }).getAttribute("href")).toBe("/playbooks/city/kyoto");
    expect(within(band).getByTestId("playbook-meta").textContent).toContain("2 stops");
    // One Share and one title on the page, both on the band.
    expect(screen.getAllByTestId("share-day")).toHaveLength(1);
    expect(within(band).getByTestId("share-day")).toBeTruthy();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    // Credited and linked wherever the photo is (Unsplash's guidelines).
    const credits = within(band).getAllByText((_, el) => el?.tagName === "P" && el.textContent === "Photo by Aiko Tanaka on Unsplash");
    expect(credits.length).toBeGreaterThan(0);
    expect(within(credits[0]!).getByRole("link", { name: "Aiko Tanaka" })).toBeTruthy();
    // The way back is a pill over the photo, named for where it goes.
    expect(within(band).getByRole("link", { name: "Back to Discover" }).getAttribute("href")).toBe("/playbooks");
    expect(screen.queryByRole("button", { name: "Edit cover" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add cover" })).toBeNull();
  });

  // M49 decision 10, amended 2026-10-25: no cover buttons on the photo; the
  // photo itself opens a menu, as the trip's band does; M69 D8 added its
  // Reposition, from 768px up.
  it("offers its author the photo as a menu of Change cover, Reposition and Remove, and Change cover opens the picker on this day's routes", async () => {
    withCover(true);
    searchCoversMock.mockResolvedValue(ok([]));
    renderDay();
    const band = await screen.findByTestId("day-cover");
    expect(within(band).queryByRole("button", { name: /change cover|remove/i })).toBeNull();
    await userEvent.click(within(band).getByRole("button", { name: "Edit cover" }));
    await screen.findByRole("menu");
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Change cover", "Reposition", "Remove"]);
    await userEvent.click(screen.getByRole("menuitem", { name: "Change cover" }));
    const dialog = await screen.findByRole("dialog", { name: "Cover photo" });
    // Trip settings' picker: the same search row, the same cover menu.
    await userEvent.type(within(dialog).getByRole("searchbox", { name: "Search photos" }), "kamo");
    await userEvent.click(within(dialog).getByRole("button", { name: "Search" }));
    await waitFor(() => expect(searchCoversMock).toHaveBeenCalledWith(DAY_ID, "kamo", 1));
    // The page's cover, handed in: shown at once, and not read again.
    expect(within(dialog).getByRole("button", { name: "Edit cover" })).toBeTruthy();
    expect(fetchCoverMock).not.toHaveBeenCalled();
  });

  // On a phone the band only overflows sideways, so a vertical move changes
  // nothing on screen (Mitchell, 2026-12-22).
  it("offers no Reposition on a phone", async () => {
    vi.stubGlobal("matchMedia", (media: string) => ({
      matches: media === "(max-width: 767px)",
      media,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    withCover(true);
    renderDay();
    const band = await screen.findByTestId("day-cover");
    await userEvent.click(within(band).getByRole("button", { name: "Edit cover" }));
    await screen.findByRole("menu");
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Change cover", "Remove"]);
  });

  it("is the page it always was without one, for a reader: no photo and no cover controls", async () => {
    renderDay();
    await screen.findByTestId("author-strip");
    expect(screen.queryByTestId("day-cover")).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add cover" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit cover" })).toBeNull();
    expect(screen.getByRole("link", { name: "← Discover" })).toBeTruthy();
  });

  // PR #354 review: the route answers the stored cover in full, so a pick
  // patches it in rather than re-reading the day and its author's numbers;
  // and the dialog hands focus to the control that now exists, not `<body>`.
  it("offers its author Add cover without one; a pick patches the band in, and closing focuses the cover", async () => {
    const candidate: CoverCandidate = {
      id: cover.unsplashId,
      urls: cover.urls,
      alt: cover.alt,
      photographerName: cover.photographerName,
      photographerUrl: cover.photographerUrl,
      photoPageUrl: cover.photoPageUrl,
      downloadLocation: "https://api.unsplash.com/photos/x/download",
    };
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay(), isAuthor: true, moderation: null }));
    searchCoversMock.mockResolvedValue(ok([candidate]));
    setCoverMock.mockResolvedValue(ok(cover));
    renderDay();
    expect(screen.queryByTestId("day-cover")).toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: "Add cover" }));
    const reads = fetchSavedDayMock.mock.calls.length;
    const profileReads = fetchPublicProfileMock.mock.calls.length;
    const dialog = await screen.findByRole("dialog", { name: "Cover photo" });
    await userEvent.type(within(dialog).getByRole("searchbox", { name: "Search photos" }), "kyoto");
    await userEvent.click(within(dialog).getByRole("button", { name: "Search" }));
    await userEvent.click(await within(dialog).findByRole("button", { name: "Use photo by Aiko Tanaka" }));
    expect(setCoverMock).toHaveBeenCalledWith(DAY_ID, candidate);
    const band = await screen.findByTestId("day-cover");
    expect(fetchSavedDayMock).toHaveBeenCalledTimes(reads);
    expect(fetchPublicProfileMock).toHaveBeenCalledTimes(profileReads);
    expect(fetchCoverMock).not.toHaveBeenCalled();

    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    const edit = within(band).getByRole("button", { name: "Edit cover" });
    await waitFor(() => expect(edit.matches(":focus")).toBe(true));
  });

  // M69 D9: the author's *Use an image link*, on this day's route.
  it("takes an image link from its author on this day's route and patches the band in", async () => {
    const linked = { ...cover, source: "url" as const, url: "https://photos.example.com/kamo.jpg", credit: null, position: 50 };
    fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay(), isAuthor: true, moderation: null }));
    setCoverUrlMock.mockResolvedValue(ok(linked));
    renderDay();
    await userEvent.click(await screen.findByRole("button", { name: "Add cover" }));
    const dialog = await screen.findByRole("dialog", { name: "Cover photo" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Use an image link" }));
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Image link" }), "https://photos.example.com/kamo.jpg{Enter}");
    await waitFor(() =>
      expect(setCoverUrlMock).toHaveBeenCalledWith(DAY_ID, { url: "https://photos.example.com/kamo.jpg", alt: null, credit: null }),
    );
    await screen.findByTestId("day-cover");
  });

  it("repositions the cover from the menu: the slider saves through the day's route, and a Cancel stores nothing", async () => {
    withCover(true);
    setPositionMock.mockResolvedValue(ok({ ...cover, position: 49 }));
    renderDay();
    const band = await screen.findByTestId("day-cover");
    await userEvent.click(within(band).getByRole("button", { name: "Edit cover" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Reposition" }));
    const slider = await within(band).findByRole("slider", { name: "Cover position" });
    // The menu is replaced by the slider while it is open.
    expect(within(band).queryByRole("button", { name: "Edit cover" })).toBeNull();
    await userEvent.keyboard("{ArrowDown}");
    await userEvent.click(within(band).getByRole("button", { name: "Save position" }));
    await waitFor(() => expect(setPositionMock).toHaveBeenCalledWith(DAY_ID, cover.position - 1));
    await waitFor(() => expect(within(band).queryByRole("slider")).toBeNull());
    expect(slider.isConnected).toBe(false);
    await waitFor(() => expect(within(band).getByRole("button", { name: "Edit cover" }).matches(":focus")).toBe(true));

    await userEvent.click(within(band).getByRole("button", { name: "Edit cover" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Reposition" }));
    // The band now holds what the server answered: a reopened slider starts at
    // the saved 49, not the position the page was read with.
    const reopened = await within(band).findByRole("slider", { name: "Cover position" });
    expect(reopened.getAttribute("aria-valuenow")).toBe(String(cover.position - 1));
    await userEvent.click(await within(band).findByRole("button", { name: "Cancel" }));
    expect(setPositionMock).toHaveBeenCalledTimes(1);
  });

  it("drops the band when the day's cover was taken in another tab: the position save answers no-cover", async () => {
    withCover(true);
    setPositionMock.mockResolvedValue({ ok: false, error: { status: 404, message: "no-cover" } });
    renderDay();
    const band = await screen.findByTestId("day-cover");
    await userEvent.click(within(band).getByRole("button", { name: "Edit cover" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Reposition" }));
    await userEvent.click(await within(band).findByRole("button", { name: "Save position" }));
    await waitFor(() => expect(screen.queryByTestId("day-cover")).toBeNull());
    // Said outside the band, which went with the cover.
    expect(screen.getByText("This cover was removed, so its position was not saved.")).toBeTruthy();
    const add = await screen.findByRole("button", { name: "Add cover" });
    await waitFor(() => expect(add.matches(":focus")).toBe(true));
  });

  it("leaves focus where a reader moved it while a slow position save was out", async () => {
    withCover(true);
    let answer!: (result: unknown) => void;
    setPositionMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderDay();
    const band = await screen.findByTestId("day-cover");
    await userEvent.click(within(band).getByRole("button", { name: "Edit cover" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Reposition" }));
    await userEvent.click(await within(band).findByRole("button", { name: "Save position" }));
    const elsewhere = screen.getByRole("button", { name: "Unpublish" });
    act(() => elsewhere.focus());
    await act(async () => answer(ok({ ...cover, position: 49 })));
    await waitFor(() => expect(within(band).queryByRole("slider")).toBeNull());
    // The refocus waits a frame; wait one past it.
    await act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));
    expect(elsewhere.matches(":focus")).toBe(true);
  });

  it("keeps the slider open and says so when the position cannot be saved", async () => {
    withCover(true);
    setPositionMock.mockResolvedValue({ ok: false, error: { status: 500, message: "boom" } });
    renderDay();
    const band = await screen.findByTestId("day-cover");
    await userEvent.click(within(band).getByRole("button", { name: "Edit cover" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Reposition" }));
    await userEvent.click(await within(band).findByRole("button", { name: "Save position" }));
    expect(await within(band).findByRole("alert")).toBeTruthy();
    expect(within(band).getByRole("slider", { name: "Cover position" })).toBeTruthy();
  });

  it("removes the cover from the photo's menu, leaving Add cover with focus on it", async () => {
    withCover(true);
    renderDay();
    const band = await screen.findByTestId("day-cover");
    await userEvent.click(within(band).getByRole("button", { name: "Edit cover" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByTestId("day-cover")).toBeNull());
    expect(clearCoverMock).toHaveBeenCalledWith(DAY_ID);
    const add = screen.getByRole("button", { name: "Add cover" });
    await waitFor(() => expect(add.matches(":focus")).toBe(true));
  });

  // M69 part 6 (ADR-099): a day's cover shows before the server answers. The
  // write itself is the real client's, held at the wire, so that `send()`'s
  // optimism is what is on screen.
  describe("is optimistic", () => {
    let release!: () => void;
    let real: typeof import("@/lib/apiClient");

    beforeEach(async () => {
      real = await vi.importActual<typeof import("@/lib/apiClient")>("@/lib/apiClient");
      const gate = new Promise<void>((resolve) => (release = resolve));
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          await gate;
          return new Response(JSON.stringify({ error: "nope" }), { status: 500 });
        }),
      );
    });
    afterEach(() => vi.unstubAllGlobals());

    // PR 897 review: the refusal took focus back from wherever the reader had gone.
    it("leaves focus alone on a refused removal once the reader has moved elsewhere", async () => {
      withCover(true);
      clearCoverMock.mockImplementation((...args: Parameters<typeof real.clearSavedDayCover>) => real.clearSavedDayCover(...args));
      renderDay();
      const band = await screen.findByTestId("day-cover");
      await userEvent.click(within(band).getByRole("button", { name: "Edit cover" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Add cover" }).matches(":focus")).toBe(true));
      // Outside the screen: what is on it moves between the two layouts.
      const elsewhere = document.body.appendChild(document.createElement("input"));
      act(() => elsewhere.focus());
      release();
      expect(await screen.findByText("Couldn’t remove the cover. Try again.")).toBeTruthy();
      // Past the frame the screen would have moved it in.
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      expect(elsewhere.matches(":focus")).toBe(true);
      elsewhere.remove();
    });

    it("takes a removed cover off the page before the answer, and puts it back on a refusal", async () => {
      withCover(true);
      clearCoverMock.mockImplementation((...args: Parameters<typeof real.clearSavedDayCover>) => real.clearSavedDayCover(...args));
      renderDay();
      const band = await screen.findByTestId("day-cover");
      await userEvent.click(within(band).getByRole("button", { name: "Edit cover" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));

      await waitFor(() => expect(screen.queryByTestId("day-cover")).toBeNull());
      // Not on <body> while the answer is out: the band's controls went with it.
      await waitFor(() => expect(screen.getByRole("button", { name: "Add cover" }).matches(":focus")).toBe(true));
      release();
      expect(await screen.findByTestId("day-cover")).toBeTruthy();
      expect(await screen.findByText("Couldn’t remove the cover. Try again.")).toBeTruthy();
      await waitFor(() => expect(screen.getByRole("button", { name: "Edit cover" }).matches(":focus")).toBe(true));

      // The save light's Retry landing: nothing is left to say.
      vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
      await act(async () => retryFailedSends());
      await waitFor(() => expect(screen.queryByTestId("day-cover")).toBeNull());
      expect(screen.queryByText("Couldn’t remove the cover. Try again.")).toBeNull();
    });

    it("moves a repositioned cover before the answer, and puts it back on a refusal", async () => {
      withCover(true);
      renderDay();
      const band = await screen.findByTestId("day-cover");
      const photo = () => within(band).getByRole("img").style.objectPosition;
      let saving!: Promise<unknown>;
      // The write alone, not through the slider, which holds its own draft until the answer.
      act(() => {
        saving = real.setSavedDayCoverPosition(DAY_ID, 10);
      });
      expect(photo()).toBe("center 10%");
      release();
      await act(async () => void (await saving));
      expect(photo()).toBe(`center ${cover.position}%`);
    });

    it("shows a picked photo before the answer, and takes it back on a refusal", async () => {
      const candidate: CoverCandidate = {
        id: cover.unsplashId,
        urls: cover.urls,
        alt: cover.alt,
        photographerName: cover.photographerName,
        photographerUrl: cover.photographerUrl,
        photoPageUrl: cover.photoPageUrl,
        downloadLocation: "https://api.unsplash.com/photos/x/download",
      };
      fetchSavedDayMock.mockResolvedValue(ok({ savedDay: savedDay(), isAuthor: true, moderation: null, cover: null }));
      searchCoversMock.mockResolvedValue(ok([candidate]));
      setCoverMock.mockImplementation((...args: Parameters<typeof real.setSavedDayCover>) => real.setSavedDayCover(...args));
      renderDay();
      await userEvent.click(await screen.findByRole("button", { name: "Add cover" }));
      const dialog = await screen.findByRole("dialog", { name: "Cover photo" });
      await userEvent.type(within(dialog).getByRole("searchbox", { name: "Search photos" }), "kyoto");
      await userEvent.click(within(dialog).getByRole("button", { name: "Search" }));
      await userEvent.click(await within(dialog).findByRole("button", { name: "Use photo by Aiko Tanaka" }));

      // Behind the open picker, so it is not in the accessibility tree.
      expect(await screen.findByTestId("day-cover")).toBeTruthy();
      release();
      await waitFor(() => expect(screen.queryByTestId("day-cover")).toBeNull());
      expect(await within(dialog).findByText("That didn't work. Try again.")).toBeTruthy();
    });
  });

  it("removes the cover in the picker, and closing focuses Add cover", async () => {
    withCover(true);
    renderDay();
    const band = await screen.findByTestId("day-cover");
    await userEvent.click(within(band).getByRole("button", { name: "Edit cover" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Change cover" }));
    const dialog = await screen.findByRole("dialog", { name: "Cover photo" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Edit cover" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByTestId("day-cover")).toBeNull());
    expect(clearCoverMock).toHaveBeenCalledWith(DAY_ID);

    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    const add = screen.getByRole("button", { name: "Add cover" });
    await waitFor(() => expect(add.matches(":focus")).toBe(true));
  });
});

// M42 D9: what kind of day it is, and the tags that say so, as the server
// worked them out (`describeByTags`). A chip links to its tag's global page
// when the tag has one (`linkedTags`, from the lattice) — not only when the
// description names it.
describe("what kind of day it is", () => {
  const described = {
    savedDay: savedDay(),
    isAuthor: false,
    description: "Sightseeing",
    tags: ["sight", "meal"],
    namedTags: ["sight"],
    linkedTags: ["sight", "meal"],
  };
  const chips = () => within(screen.getByTestId(`tag-chips-${DAY_ID}`)).getAllByTestId(/^tag-chip-/).map((c) => c.textContent);

  it("describes the day under its title and shows its tags, most used first, linking every tag with a page", async () => {
    fetchSavedDayMock.mockResolvedValue(ok(described));
    renderDay();
    expect(
      await screen.findByRole("heading", { level: 1, name: "Kyoto temples on foot", description: "Sightseeing" }),
    ).toBeTruthy();
    // A chip's label carries a trailing space: it is the crawler's separator
    // between chips, so the expectation spells it, not a typo.
    expect(chips()).toEqual(["Sight ", "Food "]);
    const links = within(screen.getByTestId(`tag-chips-${DAY_ID}`)).getAllByRole("link");
    // Meal links although the description does not name it: its page exists.
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["/playbooks/tag/sight", "/playbooks/tag/meal"]);
  });

  it("describes it the same way on a day with a cover", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ ...described, cover: tripCoverFactory.build() }));
    renderDay();
    const band = await screen.findByTestId("day-cover");
    expect(within(band).getByRole("heading", { level: 1, name: "Kyoto temples on foot", description: "Sightseeing" })).toBeTruthy();
    expect(chips()).toEqual(["Sight ", "Food "]);
  });

  it("says nothing, and draws no tags, for a day too lightly tagged to describe", async () => {
    fetchSavedDayMock.mockResolvedValue(ok({ ...described, description: null, tags: [], namedTags: [] }));
    renderDay();
    expect(await screen.findByRole("heading", { level: 1, name: "Kyoto temples on foot", description: "" })).toBeTruthy();
    expect(screen.queryByTestId(`tag-chips-${DAY_ID}`)).toBeNull();
  });
});

