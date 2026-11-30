import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiscoverDay, PublicProfileResponse } from "@/lib/playbooks";

const fetchPublicProfileMock = vi.fn();
vi.mock("@/lib/apiClient", () => ({
  fetchPublicProfile: (...a: unknown[]) => fetchPublicProfileMock(...a),
}));

import { ProfileScreen } from "./ProfileScreen";
import { backTarget } from "./backLink";
import { backQuery } from "./backQuery";

function day(over: Partial<DiscoverDay> = {}): DiscoverDay {
  return {
    savedDayId: "aa000000-0000-4000-8000-000000000001",
    ownerId: "dev-alice",
    ownerDisplayName: "Alice",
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

const profile: PublicProfileResponse = {
  // `displayName` is what the ENDPOINT resolved (`publicNameFor` on the
  // server), which for a `dev-alice` with no name is "Alice" — not the raw id this fixture
  // used to carry, which the endpoint has never returned and which the page
  // now renders verbatim because it stopped re-deriving the name itself.
  author: { userId: "dev-alice", displayName: "Alice", playbooksShared: 2, adds: 3, reviewsReceived: 0, averageRating: null },
  knows: [
    { city: "Kyoto", days: 2 },
    { city: "Hakone", days: 1 },
  ],
  days: [day(), day({ savedDayId: "aa000000-0000-4000-8000-000000000002", name: "Tokyo to Hakone", adds: 1 })],
};

const ok = <T,>(value: T) => ({ ok: true as const, value });

beforeEach(() => {
  fetchPublicProfileMock.mockReset().mockResolvedValue(ok(profile));
});
afterEach(cleanup);

const renderProfile = (from?: string) =>
  render(<ProfileScreen userId="dev-alice" back={backTarget({ from })} />);

describe("a public profile", () => {
  // Derived, never authored: every number comes off the same endpoint that
  // produces Discover's cards, and the numbers on screen have to add up
  // against the cards below them.
  it("shows numbers that agree with the days it lists", async () => {
    renderProfile();
    await screen.findByTestId("profile-numbers");
    expect(screen.getByTestId("profile-number-playbooks-shared").textContent).toBe("2Playbooks shared");
    expect(screen.getByTestId("profile-number-added-to-trips").textContent).toBe("3Added to trips");

    const cards = within(screen.getByTestId("profile-days")).getAllByTestId("discover-card");
    expect(cards).toHaveLength(profile.author.playbooksShared);
    // Both sides RENDERED. This used to sum the fixture and compare it to the
    // fixture, which held whatever the fixture said and never touched the page
    // (CodeRabbit, PR 102) — the agreement being claimed is between the
    // headline number and the cards under it, so both have to be read off the
    // screen.
    const addsOnCards = cards.map((card) => {
      const shown = /Added to (\d+) trips?/.exec(card.textContent ?? "");
      expect(shown, `a card does not say how often it was added: ${card.textContent}`).not.toBeNull();
      return Number(shown![1]);
    });
    expect(addsOnCards).toHaveLength(2);
    expect(addsOnCards.reduce((sum, n) => sum + n, 0)).toBe(
      Number(screen.getByTestId("profile-number-added-to-trips").textContent!.replace(/\D+$/, "")),
    );
  });

  // M12 link 5: the average and the count read `PublicAuthor`, which sums the
  // same counters the cards carry. With no reviews the average is an em dash,
  // as the design draws it — never `0.0`, which would read as a verdict.
  it("states the average rating and the reviews received, to one decimal", async () => {
    fetchPublicProfileMock.mockResolvedValue(
      ok({ ...profile, author: { ...profile.author, reviewsReceived: 7, averageRating: 4.25 } }),
    );
    renderProfile();
    await screen.findByTestId("profile-numbers");
    expect(screen.getByTestId("profile-number-average-rating").textContent).toBe("4.3Average rating");
    expect(screen.getByTestId("profile-number-reviews-received").textContent).toBe("7Reviews received");
  });

  it("shows no average for a person nobody has reviewed", async () => {
    renderProfile();
    await screen.findByTestId("profile-numbers");
    expect(screen.getByTestId("profile-number-average-rating").textContent).toBe("—Average rating");
    expect(screen.getByTestId("profile-number-reviews-received").textContent).toBe("0Reviews received");
  });

  // The day list is a PAGE (`discoverDays` caps it), and `playbooksShared` counts
  // every published day. When they disagree the page says which it is showing
  // rather than letting the card count read as the total.
  it("says so when it is showing fewer days than the person has shared", async () => {
    fetchPublicProfileMock.mockResolvedValue(
      ok({ ...profile, author: { ...profile.author, playbooksShared: 30 } }),
    );
    renderProfile();
    expect((await screen.findByTestId("profile-day-page")).textContent).toBe(
      "Showing the 2 newest of 30 playbooks shared.",
    );
  });

  it("says nothing about paging when every shared day is on the page", async () => {
    renderProfile();
    await screen.findByTestId("profile-days");
    expect(screen.queryByTestId("profile-day-page")).toBeNull();
  });

  // A first read that FAILS leaves `loading` false and `data` null. The page
  // used to sit under its own sync banner pulsing a skeleton at a profile that
  // was never coming (CodeRabbit, PR 102).
  it("stops pretending to load when the first read failed", async () => {
    fetchPublicProfileMock.mockResolvedValue({ ok: false, error: { status: 0, message: "Network error" } });
    renderProfile();
    await screen.findByText("This profile did not load");
    expect(screen.queryByRole("status", { name: "Loading this profile" })).toBeNull();
    // Test-pruning: the page keeps only its own halves here (its error
    // copy, its skeleton going away, and that it wires the banner at all).
    // The banner's contract — exactly one Retry, and that it reloads —
    // is the owner test's (ReadStates.test.tsx), not re-proved here.
    expect(screen.getByTestId("library-sync-failure")).toBeTruthy();
  });

  it("shows the skeleton only while the first read is still in flight", () => {
    fetchPublicProfileMock.mockReturnValue(new Promise(() => {}));
    renderProfile();
    expect(screen.getByRole("status", { name: "Loading this profile" })).toBeTruthy();
  });

  // §15: no bio, no follow, no avatar, no public user record. (The rating and
  // reviews-received this used to exclude arrived with M12 link 5 — above.)
  it("has no bio, follow or avatar", async () => {
    renderProfile();
    await screen.findByTestId("profile-numbers");
    expect(screen.queryByRole("button", { name: /follow/i })).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
  });

  // A way INTO the library rather than a dead end: the chip opens the city's
  // page, or a Discover search for a city whose name has no slug — never a
  // filter on this page's own list.
  it("turns a Knows chip into the city's page, or a Discover search when it has none", async () => {
    fetchPublicProfileMock.mockResolvedValue(ok({ ...profile, knows: [...profile.knows, { city: "京都", days: 1 }] }));
    renderProfile();
    const knows = await screen.findByTestId("knows-cities");
    expect(within(knows).getByRole("link", { name: "Kyoto · 2" }).getAttribute("href")).toBe("/playbooks/city/kyoto");
    expect(within(knows).getByRole("link", { name: "京都 · 1" }).getAttribute("href")).toBe(
      `/playbooks?city=${encodeURIComponent("京都")}`,
    );
  });

  it("comes back to wherever it was entered from", async () => {
    renderProfile("board");
    expect((await screen.findByRole("link", { name: "← Who shares the most" })).getAttribute("href")).toBe(
      "/playbooks/board",
    );
    cleanup();
    renderProfile();
    expect((await screen.findByRole("link", { name: "← Discover" })).getAttribute("href")).toBe("/playbooks");
  });

  it("says plainly when somebody has shared nothing", async () => {
    fetchPublicProfileMock.mockResolvedValue(
      ok({ author: { userId: "dev-dan", displayName: "Dan", playbooksShared: 0, adds: 0, reviewsReceived: 0, averageRating: null }, knows: [], days: [] }),
    );
    renderProfile();
    expect(await screen.findByText("No shared days yet")).toBeTruthy();
  });

  // The name is the endpoint's answer, not a second derivation from the id in
  // the URL. This page used to call `displayNameFor({ userId })` itself, which
  // made `PublicAuthor.displayName` dead here and let the API and the page
  // disagree — and the disagreement was the whole point of the fix: a profile
  // with nothing on it may be a mistyped id, and only the server knows that it
  // has zero days and zero adds, so only the server can decide to name it
  // neutrally rather than as "Traveler <six characters of the URL>"
  // (KI-2026-09-05-y / F-G05).
  it("heads the page with the name the endpoint resolved, not one minted from the id in the URL", async () => {
    fetchPublicProfileMock.mockResolvedValue(
      ok({ author: { userId: "dev-alice", displayName: "A traveler", playbooksShared: 0, adds: 0, reviewsReceived: 0, averageRating: null }, knows: [], days: [] }),
    );
    renderProfile();
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("A traveler");
    expect(screen.queryByText("Alice")).toBeNull();
  });
});

describe("the contextual back link", () => {
  // Read from the query string rather than from history: `router.back()`
  // returns to wherever the browser was, which after a reload or a pasted link
  // is not the page the label claims.
  it("returns to the day it was opened from", () => {
    expect(backTarget({ from: "day", day: "abc" })).toEqual({
      href: "/playbooks/day/abc",
      label: "the day",
    });
  });

  it("returns to the profile it was opened from", () => {
    expect(backTarget({ from: "profile", profile: "dev-alice" })).toEqual({
      href: "/playbooks/profile/dev-alice",
      label: "the profile",
    });
  });

  it("falls back to Discover for anything it does not recognise", () => {
    for (const from of [undefined, null, "", "nonsense", "day", "profile"]) {
      expect(backTarget({ from })).toEqual({ href: "/playbooks", label: "Discover" });
    }
  });

  // The write half. A card on a profile has to hand the day route the origin
  // that route reads back, and the two used to be spelled at opposite ends of
  // the codebase with nothing tying them together.
  it("round-trips an origin from the link that carries it", () => {
    expect(backQuery({ from: "profile", profile: "dev-alice" })).toBe(
      "?from=profile&profile=dev-alice",
    );
    const params = new URLSearchParams(backQuery({ from: "profile", profile: "dev alice" }));
    expect(backTarget({ from: params.get("from"), profile: params.get("profile") })).toEqual({
      href: "/playbooks/profile/dev%20alice",
      label: "the profile",
    });
  });

  // A plain list's card says nothing: back is Discover either way, and a
  // query would send the day to the uncached copy (2026-11-06).
  it("writes no query for a bare Discover origin", () => {
    expect(backQuery({ from: "playbooks" })).toBe("");
    expect(backTarget({ from: null })).toEqual(backTarget({ from: "playbooks" }));
  });

  // Back from a day opened under *Yours*, page two, is *Yours*, page two
  // (Mitchell, 2026-10-28), not Discover's first page of Everyone.
  it("returns to the Discover search the day was opened from", () => {
    const after = "6f1f8c2e-0000-4000-8000-000000000001";
    const params = new URLSearchParams(
      backQuery({ from: "playbooks", discover: `city=Kyoto&city=Uji&scope=yours&after=${after}` }),
    );
    expect(backTarget({ from: params.get("from"), discover: params.get("discover") })).toEqual({
      href: `/playbooks?city=Kyoto&city=Uji&scope=yours&after=${after}`,
      label: "Discover",
    });
  });

  // Written again from what it parses to, so a hand-edited `?discover=` can
  // name a Discover search and nothing else.
  it("keeps only what a Discover search can say", () => {
    expect(backTarget({ from: "playbooks", discover: "scope=yours&next=//evil.example&sort=bogus" })).toEqual({
      href: "/playbooks?scope=yours",
      label: "Discover",
    });
    expect(backTarget({ from: "playbooks", discover: "next=//evil.example" })).toEqual({
      href: "/playbooks",
      label: "Discover",
    });
  });

  it("sends a day link on a profile back to that profile, not to Discover", async () => {
    renderProfile();
    const days = await screen.findByTestId("profile-days");
    const link = within(days).getByRole("link", { name: "Kyoto temples on foot" });
    expect(link.getAttribute("href")).toBe(
      "/playbooks/day/kyoto-temples-on-foot-aa000000-0000-4000-8000-000000000001?from=profile&profile=dev-alice",
    );
  });
});
