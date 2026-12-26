import { act, cleanup, render, screen, within } from "@testing-library/react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type { TripSummary, UserPreferences } from "@tc/contracts";
import { tripCoverFactory, tripSummaryFactory, tripSummaryMemberFactory } from "@tc/factories";
import { PreferencesProvider } from "@/components/account/PreferencesProvider";
import { offlineStatus } from "@/lib/offline/status";
import { TripCard } from "./TripCard";

const updatePreferencesMock = vi.fn();
vi.mock("@/lib/apiClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/apiClient")>()),
  updatePreferences: (...args: unknown[]) => updatePreferencesMock(...args),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

afterEach(() => {
  cleanup();
});

/** A `TripSummary` from `tripSummaryFactory`, planned unless `overrides` say otherwise. */
function tripSummaryFixture(overrides: Partial<TripSummary> = {}): TripSummary {
  return tripSummaryFactory.build({
    tripId: "6e9a2c9e-3f7a-4b6e-9d3f-2b1a5c8d7e6f",
    name: "Iceland Ring Road",
    // Planned, so the cost slot is the cost slot: an unplanned trip puts its
    // next steps there instead (M37), which would let the absence tests below
    // pass on a card that never had a cost line to show.
    dayCount: 3,
    stopCount: 5,
    ...overrides,
  });
}

// Two members instead of the single-member default fixture, so the "one
// avatar per member" assertion below is actually meaningful (not vacuously
// true for a length-1 array).
const twoMemberTrip = () =>
  tripSummaryFixture({
    members: [
      tripSummaryMemberFactory.build({ userId: "dev-alice", role: "owner" }),
      tripSummaryMemberFactory.build({ userId: "dev-bob", role: "owner" }),
    ],
  });

describe("TripCard", () => {
  it("says how a trip is saved only when it was chosen by hand", () => {
    const trip = tripSummaryFixture();
    offlineStatus.setSaved({ target: trip.tripId, tripId: trip.tripId, confirmedAt: Date.now(), missing: null });
    offlineStatus.setChosen(null);
    render(<TripCard trip={trip} />);
    expect(screen.queryByText(/saved for offline/i)).toBeNull();
    act(() => offlineStatus.setChosen(trip.tripId));
    expect(screen.getByText(/^✓ Saved for offline · /)).toBeTruthy();
    act(() => offlineStatus.reset());
  });

  it("renders the trip name as a display heading, a state badge, an accent bar, and the actions menu with Duplicate/Delete", () => {
    const trip = tripSummaryFixture();
    render(
      <TripCard
        trip={trip}
        menuSlot={
          <div role="menu">
            <button role="menuitem">Duplicate</button>
            <button role="menuitem">Delete</button>
          </div>
        }
      />,
    );

    expect(screen.getByRole("heading", { name: trip.name })).toBeTruthy();
    expect(screen.getByText(/active/i)).toBeTruthy(); // state badge
    expect(screen.getByTestId("accent-bar")).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /duplicate/i })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: /delete/i })).toBeTruthy();
  });

  it("shows a human-readable created date, not the raw ISO timestamp", () => {
    const trip = tripSummaryFixture({ createdAt: "2026-07-08T12:00:00.000Z" });
    render(<TripCard trip={trip} />);

    expect(screen.queryByText(trip.createdAt)).toBeNull();
    expect(screen.getByText(/jul(y)? 8, 2026/i)).toBeTruthy();
  });

  // Home renders its cards on the server now (2026-10-18), in UTC, and the
  // browser hydrates them in the reader's zone. `createdAt` is an instant, so
  // near midnight the two fall on different days; a label formatted in the
  // local zone during render made React discard the server's HTML.
  it("hydrates the server's created date without a mismatch, then shows the reader's own", async () => {
    const originalTz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      // 03:00 UTC on the 16th is still the evening of the 15th in Los Angeles.
      const trip = tripSummaryFixture({ startDate: null, createdAt: "2030-06-16T03:00:00.000Z" });
      const host = document.createElement("div");
      host.innerHTML = renderToString(<TripCard trip={trip} />);
      document.body.append(host);
      expect(within(host).getByText(/^Created Jun 16, 2030 ·/)).toBeTruthy();

      const onRecoverableError = vi.fn();
      let root: Root | undefined;
      await act(async () => {
        root = hydrateRoot(host, <TripCard trip={trip} />, { onRecoverableError });
      });
      expect(onRecoverableError).not.toHaveBeenCalled();
      expect(within(host).getByText(/^Created Jun 15, 2030 ·/)).toBeTruthy();
      act(() => root?.unmount());
    } finally {
      document.body.replaceChildren();
      process.env.TZ = originalTz;
    }
  });

  it("keys the accent bar off a stable field of the trip (same trip -> same accent across renders)", () => {
    const trip = tripSummaryFixture();
    const { unmount } = render(<TripCard trip={trip} />);
    const firstClass = screen.getByTestId("accent-bar").className;
    unmount();

    render(<TripCard trip={trip} />);
    // eslint-disable-next-line no-restricted-syntax -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    expect(screen.getByTestId("accent-bar").className).toBe(firstClass);
  });

  it("renders a footer avatar stack with one avatar per member, alongside the state badge", () => {
    const trip = twoMemberTrip();
    render(<TripCard trip={trip} />);

    const group = screen.getByRole("group", { name: /2 travelers/i });
    expect(group.children.length).toBe(trip.members.length);

    // Still shows the state badge next to the avatars, not in place of it.
    expect(screen.getByText(/active/i)).toBeTruthy();
  });

  // M54 decision 9: the card's stack is the shared one, capped like the
  // header's, where it used to draw every face.
  it("draws four faces and counts the rest", () => {
    const trip = tripSummaryFixture({
      members: ["a", "b", "c", "d", "e", "f"].map((id, i) =>
        tripSummaryMemberFactory.build({ userId: `dev-${id}`, role: i === 0 ? "owner" : "editor", travelling: true }),
      ),
    });
    render(<TripCard trip={trip} />);

    const group = screen.getByRole("group", { name: "6 travelers" });
    expect(within(group).getAllByTestId("avatar-face")).toHaveLength(4);
    expect(within(group).getByText("+2")).toBeTruthy();
  });

  // M54 decision 9: a face's tip says the person's role as well as their name.
  it("names each traveller's role in their face's tip", () => {
    const trip = tripSummaryFixture({
      members: [
        tripSummaryMemberFactory.build({ userId: "dev-dana", role: "owner", displayName: "Dana Reyes" }),
        tripSummaryMemberFactory.build({ userId: "dev-sam", role: "editor", displayName: "Sam Okafor" }),
      ],
    });
    render(<TripCard trip={trip} />);

    const group = screen.getByRole("group", { name: "2 travelers" });
    expect(within(group).getAllByTestId("avatar-face").map((face) => face.dataset.avatarTip)).toEqual([
      "Dana Reyes · Owner",
      "Sam Okafor · Can edit",
    ]);
  });

  // Travellers spec §5: a member who joined to advise is on the trip, not on
  // the road, so the stack names and shows the travellers only.
  it("counts and shows the travellers, not every member", () => {
    const trip = tripSummaryFixture({
      members: [...twoMemberTrip().members, tripSummaryMemberFactory.build({ userId: "dev-carol", role: "suggester", travelling: false })],
    });
    render(<TripCard trip={trip} />);

    // The avatars are aria-hidden, so what a reader sees is their initials.
    const group = screen.getByRole("group", { name: "2 travelers" });
    expect(within(group).getByText("AL")).toBeTruthy();
    expect(within(group).getByText("BO")).toBeTruthy();
    expect(within(group).queryByText("CA")).toBeNull();
  });

  // M38 part 3: the list now says who each member is, so the initials are the
  // person's — the name they chose first, then their sign-in name — not their
  // id's handle ("Traveler 4f2a91" → "T4").
  it("draws each traveller's initials from their name, not their id", () => {
    const trip = tripSummaryFixture({
      members: [
        tripSummaryMemberFactory.build({ userId: "6b1f0c7e-2d4a-4c8e-9f1a-3e5d7c9b4f2a", role: "owner", name: "Dana Reyes", displayName: "Mo Tanaka" }),
        tripSummaryMemberFactory.build({ userId: "0a9e8d7c-6b5a-4f3e-8d2c-1b0a9f8e7d6c", role: "editor", name: "Sam Okafor" }),
      ],
    });
    render(<TripCard trip={trip} />);

    const group = screen.getByRole("group", { name: "2 travelers" });
    expect(within(group).getByText("MT")).toBeTruthy();
    expect(within(group).getByText("SO")).toBeTruthy();
  });

  // M38: a face is the person's chip, so the glyph they picked stands in for
  // their initials.
  it("draws a traveller's chosen avatar in place of their initials", () => {
    const trip = tripSummaryFixture({
      members: [tripSummaryMemberFactory.build({ userId: "dev-dana", role: "owner", displayName: "Dana Reyes", avatar: "compass", color: "sky" })],
    });
    render(<TripCard trip={trip} />);

    const group = screen.getByRole("group", { name: "1 traveler" });
    expect(group.innerHTML).toContain("lucide-compass");
    expect(within(group).queryByText("DR")).toBeNull();
  });

  // Task 4.1 (M10 Phase 4): TripCard derives nothing here — it only ever
  // renders whatever already-formatted string the caller (page.tsx, which
  // formats it from the list's `spend` figures) hands it.
  it("shows planned spend against the budget", () => {
    const trip = tripSummaryFixture();
    render(<TripCard trip={trip} plannedOfBudget="$908.50 planned of $1,640.00" />);
    expect(screen.getByText("$908.50 planned of $1,640.00")).toBeTruthy();
  });

  it("renders no planned-spend line when the caller has no line to give it (honest absence, not a fabricated one)", () => {
    const trip = tripSummaryFixture();
    render(<TripCard trip={trip} />);
    expect(screen.queryByText(/planned of/)).toBeNull();
  });

  // Task 8.5's own verbatim test, skipped until KI-034 put a start date on
  // TripSummary. A trip with one shows it; a trip without one keeps the
  // honest "Created …" line (the test above) rather than a fabricated date.
  it("shows the trip's dates rather than its creation date", () => {
    const trip = tripSummaryFixture({ startDate: "2026-10-01" });
    render(<TripCard trip={trip} />);
    expect(screen.getByText(/^Thu, Oct 1, 2026/)).toBeTruthy();
    expect(screen.queryByText(/^Created /)).toBeNull();
  });
});

// M37: the card says the trip's length and stops, and a trip with nothing
// planned gets a designed state — its dates or "No dates yet", next steps for
// its owner, a nudge to invite while they plan alone — instead of reading like
// a full card with the facts missing (D6).
describe("TripCard — length, stops and the unplanned trip", () => {
  // The owner planning alone, stated rather than inherited from the factory's
  // default member: the invite nudge depends on exactly this list.
  const unplanned = (overrides: Partial<TripSummary> = {}) =>
    tripSummaryFixture({
      members: [tripSummaryMemberFactory.build({ userId: "dev-alice", role: "owner" })],
      dayCount: 0,
      stopCount: 0,
      ideaCount: 0,
      ...overrides,
    });

  it("says the trip's dates, length and stops, in the singular for one", () => {
    const { unmount } = render(
      <TripCard trip={tripSummaryFixture({ startDate: "2026-10-01", endDate: "2026-10-05", dayCount: 5, stopCount: 12 })} />,
    );
    expect(screen.getByText("Oct 1 – Oct 5, 2026 · 5 days · 12 stops")).toBeTruthy();
    unmount();

    render(<TripCard trip={tripSummaryFixture({ startDate: "2026-10-01", endDate: "2026-10-01", dayCount: 1, stopCount: 1 })} />);
    expect(screen.getByText("Thu, Oct 1, 2026 · 1 day · 1 stop")).toBeTruthy();
  });

  // "Dec 28 – Jan 3, 2027" would put the start in the wrong year.
  it("gives a range across New Year both its years", () => {
    render(<TripCard trip={tripSummaryFixture({ startDate: "2026-12-28", endDate: "2027-01-03", dayCount: 7, stopCount: 9 })} />);
    expect(screen.getByText("Dec 28, 2026 – Jan 3, 2027 · 7 days · 9 stops")).toBeTruthy();
  });

  // The header's *Add stop* puts a stop in the backlog, so a trip built that
  // way has no stops on a day and is still not a blank trip (PR #351 review).
  it("reads a trip with ideas but no stops as started, not blank", () => {
    const trip = unplanned({ startDate: "2026-10-01", endDate: "2026-10-05", dayCount: 5, ideaCount: 4 });
    const { unmount } = render(<TripCard trip={trip} plannedOfBudget="$0.00 planned of $1,640.00" viewerId="dev-alice" />);

    expect(screen.getByText("Oct 1 – Oct 5, 2026 · 5 days · 4 ideas, none on a day yet")).toBeTruthy();
    expect(screen.getByText("$0.00 planned of $1,640.00")).toBeTruthy();
    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Add the first|Invite who's coming/ })).toBeNull();
    unmount();

    render(<TripCard trip={unplanned({ ideaCount: 1 })} viewerId="dev-alice" />);
    expect(screen.getByText(/· 1 idea, none on a day yet$/)).toBeTruthy();
  });

  it("gives an owner planning alone the first day and the invite, and no cost line or badge", () => {
    const trip = unplanned();
    render(<TripCard trip={trip} plannedOfBudget="$0.00 planned of $1,640.00" viewerId="dev-alice" />);

    expect(screen.getByText("No dates yet · nothing planned yet")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add the first day" }).getAttribute("href")).toBe(
      `/trips/${trip.tripId}?view=Plan`,
    );
    expect(screen.getByRole("link", { name: "Invite who's coming" }).getAttribute("href")).toBe(
      `/trips/${trip.tripId}?settings=people`,
    );
    expect(screen.getByRole("link", { name: "Choose a cover photo" }).getAttribute("href")).toBe(
      `/trips/${trip.tripId}?settings=cover`,
    );
    expect(screen.queryByText(/planned of/)).toBeNull();
    expect(screen.queryByText("Active")).toBeNull();
  });

  // Every unplanned card offers the same three links, so each is described by
  // its trip's name; the name is the visible text alone, which is what a voice
  // user says and what the e2e suite's locators match.
  it("describes each next step by its own trip's name", () => {
    render(
      <>
        <TripCard trip={unplanned({ name: "Kyoto" })} viewerId="dev-alice" />
        <TripCard trip={unplanned({ name: "Lisbon" })} viewerId="dev-alice" />
      </>,
    );
    for (const step of ["Add the first day", "Invite who's coming", "Choose a cover photo"]) {
      expect(screen.getByRole("link", { name: step, description: "Kyoto" })).toBeTruthy();
      expect(screen.getByRole("link", { name: step, description: "Lisbon" })).toBeTruthy();
    }
  });

  // Setting dates makes days, so a dated trip with no stops has days to fill.
  it("offers a dated trip with days its first stop, not its first day", () => {
    render(
      <TripCard
        trip={unplanned({ startDate: "2026-10-01", endDate: "2026-10-05", dayCount: 5 })}
        viewerId="dev-alice"
      />,
    );
    expect(screen.getByText("Oct 1 – Oct 5, 2026 · 5 days · nothing planned yet")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add the first stop" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Add the first day/ })).toBeNull();
  });

  it("does not nudge an owner who is not alone", () => {
    const trip = unplanned({
      members: [
        tripSummaryMemberFactory.build({ userId: "dev-alice", role: "owner" }),
        tripSummaryMemberFactory.build({ userId: "dev-bob", role: "editor" }),
      ],
    });
    render(<TripCard trip={trip} viewerId="dev-alice" />);
    expect(screen.getByRole("link", { name: /Add the first day/ })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Invite who's coming/ })).toBeNull();
  });

  it("tells a reader it was shared with nothing is planned, with no actions", () => {
    render(<TripCard trip={unplanned()} viewerId="dev-bob" />);
    expect(screen.getByText("Nothing planned yet.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Add the first|Invite who's coming/ })).toBeNull();
  });

  // While the session probe is in flight the reader is unknown: say nothing
  // and offer nothing, rather than a reader's line that becomes an owner's
  // steps a moment later.
  it("says and offers nothing while the reader is not yet known", () => {
    render(<TripCard trip={unplanned()} viewerId={undefined} />);
    expect(screen.queryByText("Nothing planned yet.")).toBeNull();
    expect(screen.queryByRole("link", { name: /Add the first|Invite who's coming/ })).toBeNull();
  });

  it("offers a planned trip no next step", () => {
    render(<TripCard trip={tripSummaryFixture()} viewerId="dev-alice" />);
    expect(screen.queryByRole("link", { name: /Add the first|Invite who's coming/ })).toBeNull();
    expect(screen.queryByText(/nothing planned/i)).toBeNull();
  });
});

// M42 D9: the card says what kind of trip it is, as the description of the
// name's link, where focus lands, so the two are read together.
describe("TripCard — what kind of trip", () => {
  it("describes the trip under its name, and says nothing when the trip cannot say", () => {
    render(<TripCard trip={tripSummaryFixture({ description: "Beach & outdoors" })} />);
    expect(screen.getByRole("link", { name: "Iceland Ring Road", description: "Beach & outdoors" })).toBeTruthy();
    cleanup();

    render(<TripCard trip={tripSummaryFixture({ description: null })} />);
    expect(screen.getByRole("link", { name: "Iceland Ring Road", description: "" })).toBeTruthy();
  });
});

// M37 part 4: the approved canvas's card with a cover — the photo as a strip,
// credited where the badge was — and part 2's card, unchanged, without one.
describe("TripCard — a cover", () => {
  it("leads with the cover, lazily, credited and linked, with its menu still there", () => {
    const cover = tripCoverFactory.build({ alt: null, photographerName: "Rui Matos" });
    const trip = tripSummaryFixture({ cover });
    render(<TripCard trip={trip} menuSlot={<button aria-label={`Trip actions for ${trip.name}`} />} />);

    // No alt from Unsplash: who took it, instead (plan rule 8).
    const photo = screen.getByRole("img", { name: "Photo by Rui Matos" });
    expect(photo.getAttribute("loading")).toBe("lazy");
    expect(screen.getByRole("link", { name: "Rui Matos" }).getAttribute("href")).toBe(
      `${cover.photographerUrl}?utm_source=caesura&utm_medium=referral`,
    );
    expect(screen.getByRole("link", { name: "Unsplash" }).getAttribute("href")).toBe(
      "https://unsplash.com/?utm_source=caesura&utm_medium=referral",
    );
    expect(screen.getByRole("link", { name: trip.name })).toBeTruthy();
    expect(screen.getByRole("button", { name: `Trip actions for ${trip.name}` })).toBeTruthy();
  });

  it("draws no photo and no credit without a cover", () => {
    render(<TripCard trip={tripSummaryFixture()} />);
    // Witness: part 2's card, accent bar and badge.
    expect(screen.getByTestId("accent-bar")).toBeTruthy();
    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.queryByText(/Photo by/)).toBeNull();
  });
});

// M46 D5: a card says how many of its trip's chat messages the reader has not
// read, and nothing at all once they have.
describe("TripCard — unread chat", () => {
  it("shows the count, singular for one", () => {
    const trip = tripSummaryFixture();
    const { rerender } = render(<TripCard trip={trip} unreadChat={2} />);
    expect(screen.getByRole("img", { name: "2 unread messages" })).toBeTruthy();

    rerender(<TripCard trip={trip} unreadChat={1} />);
    expect(screen.getByRole("img", { name: "1 unread message" })).toBeTruthy();
  });

  it("shows nothing when there is nothing unread", () => {
    render(<TripCard trip={tripSummaryFixture()} unreadChat={0} />);
    // Witness: the card rendered.
    expect(screen.getByRole("heading", { name: "Iceland Ring Road" })).toBeTruthy();
    expect(screen.queryByRole("img", { name: /unread/ })).toBeNull();
  });
});

// M50 decision 7: once a trip is over, its card offers to publish its days, to
// the people who could keep them, until they dismiss it.
describe("TripCard — publish a trip that is over", () => {
  const preferences = (dismissedPublishOffers: string[]): UserPreferences => ({
    displayName: null,
    homeAirport: null,
    distanceUnit: "km",
    timeFormat: "12h",
    avatar: null,
    color: null,
    publicDisplayName: false,
    dismissedPublishOffers,
  });
  let n = 0;
  const trip = (name: string, endDate: string | null, role: "owner" | "viewer" | "suggester" = "owner") =>
    tripSummaryFixture({
      tripId: `6e9a2c9e-3f7a-4b6e-9d3f-${String(++n).padStart(12, "0")}`,
      name,
      startDate: endDate,
      endDate,
      members: [tripSummaryMemberFactory.build({ userId: "dev-alice", role })],
    });
  function renderCards(trips: TripSummary[], dismissed: string[] = []) {
    return render(
      <PreferencesProvider initialRead={{ preferences: preferences(dismissed), defaultColor: null, isAdmin: false }}>
        {trips.map((t) => (
          <TripCard key={t.tripId} trip={t} viewerId="dev-alice" />
        ))}
      </PreferencesProvider>,
    );
  }
  // Waits for the first offer, which is also the witness that today has been
  // read: before that no card offers anything.
  const offeredOn = async () => {
    await screen.findAllByRole("group", { name: / as a playbook$/ });
    return screen
      .getAllByTestId("trip-card")
      .filter((card) => within(card).queryByRole("group", { name: / as a playbook$/ }) !== null)
      .map((card) => within(card).getByRole("heading").textContent);
  };

  it("offers it on a trip that ended, and not on one still to come or undated", async () => {
    renderCards([trip("Lisbon", "2020-05-03"), trip("Later", "2999-01-01"), trip("Someday", null)]);
    expect(await offeredOn()).toEqual(["Lisbon"]);
  });

  it("offers it only to someone who could keep the days", async () => {
    renderCards([trip("Mine", "2020-05-03"), trip("Shown to me", "2020-05-03", "viewer"), trip("Suggesting", "2020-05-03", "suggester")]);
    expect(await offeredOn()).toEqual(["Mine"]);
  });

  it("stays dismissed, and dismissing stores the trip with those already dismissed", async () => {
    const gone = trip("Gone", "2020-05-03");
    const kept = trip("Kept", "2020-05-03");
    updatePreferencesMock.mockResolvedValue({ ok: true, value: preferences([gone.tripId, kept.tripId]) });
    renderCards([gone, kept], [gone.tripId]);
    expect(await offeredOn()).toEqual(["Kept"]);

    await userEvent.click(screen.getByRole("button", { name: "Dismiss publishing Kept" }));
    expect(screen.queryByRole("group", { name: / as a playbook$/ })).toBeNull();
    expect(updatePreferencesMock).toHaveBeenCalledWith({ dismissedPublishOffers: [gone.tripId, kept.tripId] });
  });
});
