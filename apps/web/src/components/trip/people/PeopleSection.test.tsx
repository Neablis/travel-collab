import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Guest, PersonColor, TripAccess, TripMemberProfile } from "@tc/contracts";
import { tripAccessFixture, tripInviteFactory, tripMemberProfileFactory } from "@tc/factories";

const fetchTripAccessMock = vi.fn();
const createTripInviteMock = vi.fn();
const revokeTripInviteMock = vi.fn();
const setTravellingMock = vi.fn();
const changeMemberRoleMock = vi.fn();
const removeMemberMock = vi.fn();
const leaveTripMock = vi.fn();
const createGuestMock = vi.fn();
const updateGuestMock = vi.fn();
const removeGuestMock = vi.fn();
const linkGuestMock = vi.fn();
const unlinkGuestMock = vi.fn();

vi.mock("@/lib/apiClient", () => ({
  fetchTripAccess: (...args: unknown[]) => fetchTripAccessMock(...args),
  createTripInvite: (...args: unknown[]) => createTripInviteMock(...args),
  revokeTripInvite: (...args: unknown[]) => revokeTripInviteMock(...args),
  setTravelling: (...args: unknown[]) => setTravellingMock(...args),
  changeMemberRole: (...args: unknown[]) => changeMemberRoleMock(...args),
  removeMember: (...args: unknown[]) => removeMemberMock(...args),
  leaveTrip: (...args: unknown[]) => leaveTripMock(...args),
  createGuest: (...args: unknown[]) => createGuestMock(...args),
  updateGuest: (...args: unknown[]) => updateGuestMock(...args),
  removeGuest: (...args: unknown[]) => removeGuestMock(...args),
  linkGuest: (...args: unknown[]) => linkGuestMock(...args),
  unlinkGuest: (...args: unknown[]) => unlinkGuestMock(...args),
  inviteLink: (token: string) => `http://test/invite/${token}`,
}));

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: pushMock }) }));

// Who is reading. The owner by default, which is who most of these tests are.
let meId: string | undefined = "dev-alice";
vi.mock("@/components/account/useSessionUser", () => ({
  useSessionUser: () => (meId === undefined ? undefined : { id: meId }),
}));

// The colour the reader stored on their account (M38), which the shifted
// tooltip reads to say what they chose. None by default.
let chosenColor: PersonColor | null = null;
vi.mock("@/components/account/PreferencesProvider", async (orig) => {
  const actual = await orig<typeof import("@/components/account/PreferencesProvider")>();
  return { ...actual, usePreferences: () => ({ ...actual.usePreferences(), color: chosenColor }) };
});

// Who the trip's poll last said has it open (M46 D7). Null renders outside a
// trip, which is every test here but the one about the dot.
let tripOnline: ReadonlySet<string> | null = null;
vi.mock("@/components/trip/context/TripProvider", async (orig) => {
  const actual = await orig<typeof import("@/components/trip/context/TripProvider")>();
  return { ...actual, useOptionalTrip: () => (tripOnline === null ? null : { online: tripOnline }) };
});

import { PeopleSection } from "./PeopleSection";

const tripId = "6e9a2c9e-3f7a-4b6e-9d3f-2b1a5c8d7e6f";

// Alice owns the trip, Bob can edit, and Cara's invite is out. Cara's address
// differs from any member's, so an assertion about the member list cannot
// accidentally match the invite row. Built once, so every read a test serves
// holds the same invite id and token.
const owners = tripAccessFixture({ tripId });
const access = (overrides: Partial<TripAccess> = {}): TripAccess => ({ ...owners, ...overrides });
const [alice, bob] = owners.members as [TripMemberProfile, TripMemberProfile];
const invite = owners.invites[0]!;

const writeText = vi.fn().mockResolvedValue(undefined);

/** Opens a row's `⋯` menu. A plain click, as ADR-012 invariant 3 requires of every overlay. */
function openMenu(name: string) {
  fireEvent.click(screen.getByRole("button", { name: `Actions for ${name}` }));
}

/** A row by the id it carries beside its testid (testing.md §5). */
function rowBy(testId: string, attribute: string, id: string): HTMLElement {
  const row = screen.queryAllByTestId(testId).find((r) => r.getAttribute(attribute) === id);
  if (row === undefined) throw new Error(`no ${testId} with ${attribute}="${id}"`);
  return row;
}
const personRow = (userId: string) => rowBy("person-row", "data-user-id", userId);
const inviteRow = (inviteId: string) => rowBy("invite-row", "data-invite-id", inviteId);

function menuItems(): string[] {
  return screen.getAllByRole("menuitem").map((item) => item.textContent ?? "");
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  // Plan and referral reads a screen makes on the side (`useAiEntitled`, `useReferralLink`) go through
  // `send()` to the page's own origin, which the unit lane refuses; answer them with a refusal.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
  meId = "dev-alice";
  chosenColor = null;
  tripOnline = null;
  fetchTripAccessMock.mockReset().mockResolvedValue({ ok: true, value: access() });
  createTripInviteMock.mockReset();
  revokeTripInviteMock.mockReset().mockResolvedValue({ ok: true, value: { ...invite, status: "revoked" } });
  setTravellingMock.mockReset();
  changeMemberRoleMock.mockReset();
  removeMemberMock.mockReset();
  leaveTripMock.mockReset();
  createGuestMock.mockReset();
  updateGuestMock.mockReset();
  removeGuestMock.mockReset();
  linkGuestMock.mockReset();
  unlinkGuestMock.mockReset();
  pushMock.mockReset();
  writeText.mockReset().mockResolvedValue(undefined);
  Object.assign(navigator, { clipboard: { writeText } });
});

describe("PeopleSection", () => {
  // Mitchell, PR #269 preview: *"Need a skeleton placeholder here, so it
  // doesnt pop in magically"*. Without the skeleton the member list is nothing
  // at all until the access request lands, then appears whole.
  it("holds the list's place while it loads, and gives it up when the list lands", async () => {
    let answer: (value: unknown) => void = () => {};
    fetchTripAccessMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<PeopleSection tripId={tripId} />);

    expect(screen.getByRole("status", { name: "Loading people" })).toBeTruthy();
    expect(screen.queryByText("Alice")).toBeNull();
    // …and the invite rows under it, which pop in with the same answer.
    // Skeletons are aria-hidden, so their test id is the handle.
    expect(screen.getByTestId("people-skeleton-invites")).toBeTruthy();

    answer({ ok: true, value: access() });
    expect(await screen.findByText("Alice")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Loading people" })).toBeNull();
  });

  // Trip settings remounts this on every open, and the provider already holds
  // the list: the skeleton used to come back each time anyway, and the list
  // reflowed in over it (Mitchell, trip preview).
  it("paints the provider's list at once, then takes its own fresher read", async () => {
    const dana = tripMemberProfileFactory.build({ userId: "dev-dana", role: "suggester", name: "Dana", travelling: false });
    let answer: (value: unknown) => void = () => {};
    fetchTripAccessMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<PeopleSection tripId={tripId} access={access()} />);

    expect(screen.getByText("Alice")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Loading people" })).toBeNull();

    await act(async () => answer({ ok: true, value: access({ members: [alice, bob, dana] }) }));
    expect(within(screen.getByRole("list", { name: "Not travelling · 1" })).getByText("Dana")).toBeTruthy();
  });

  it("drops the placeholder when the list fails to load, so it is not left breathing", async () => {
    fetchTripAccessMock.mockResolvedValue({ ok: false, error: { message: "Could not load people" } });
    render(<PeopleSection tripId={tripId} />);

    expect(await screen.findByText("Could not load people")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Loading people" })).toBeNull();
  });

  it("names each person by the best thing it knows and says their role in words", async () => {
    render(<PeopleSection tripId={tripId} />);
    // Identity's name wins; an email stands in when there is no name.
    expect(await screen.findByText("Alice")).toBeTruthy();
    expect(screen.getByText("bob@example.com")).toBeTruthy();
    // Through the row testids, not as bare strings: "Can edit" is on invite
    // rows too, so a loose assertion would pass from an invite row with no
    // member carrying it (CodeRabbit, PR #71).
    expect(personRow("dev-alice").textContent).toContain("Owner · created the trip");
    expect(personRow("dev-bob").textContent).toContain("Can edit");
    // No raw enum anywhere on the surface (spec §4).
    const section = screen.getByTestId("people-section").textContent ?? "";
    expect(section).not.toMatch(/\b(owner|editor|viewer|suggester)\b/);
    // …and the outstanding invite is listed by the address it was sent to.
    expect(screen.getByText("cara@example.com")).toBeTruthy();
  });

  // M38: a row draws the person's chip — the glyph they picked — beside the
  // name they chose, not initials from their sign-in name.
  it("draws each member's chosen avatar beside their display name", async () => {
    fetchTripAccessMock.mockResolvedValue({
      ok: true,
      value: access({ members: [alice, { ...bob, displayName: "Bobby", avatar: "mountain", color: "plum" }] }),
    });
    render(<PeopleSection tripId={tripId} />);

    expect(await screen.findByText("Bobby")).toBeTruthy();
    expect(personRow("dev-bob").innerHTML).toContain("lucide-mountain");
  });

  it("says online on the row of each member the trip's poll says has it open", async () => {
    tripOnline = new Set(["dev-bob"]);
    render(<PeopleSection tripId={tripId} />);
    await screen.findByText("Alice");
    expect(within(personRow("dev-bob")).getByText("online")).toBeTruthy();
    expect(within(personRow("dev-alice")).queryByText("online")).toBeNull();
    // Whose row it is comes first: a screen reader reads the row in order, and
    // "online" before a name says nothing.
    expect(personRow("dev-bob").textContent).toMatch(/bob@example\.com.*online/);
  });

  it("marks the reader's own row, and crowns the owner's", async () => {
    render(<PeopleSection tripId={tripId} />);
    await screen.findByText("Alice");
    const own = personRow("dev-alice");
    expect(within(own).getByText("You")).toBeTruthy();
    expect(within(own).getByTestId("owner-crown")).toBeTruthy();
    const other = personRow("dev-bob");
    expect(within(other).queryByText("You")).toBeNull();
    expect(within(other).queryByTestId("owner-crown")).toBeNull();
  });

  // The fallback is a readable HANDLE, never the raw identifier (Mitchell,
  // 2026-09-01: "Dont show the UUID"). `displayNameFor` decides it.
  it("falls back to a readable handle, not the bare user id, when Identity knows nothing", async () => {
    fetchTripAccessMock.mockResolvedValue({
      ok: true,
      value: access({
        members: [{ userId: "dev-carol", role: "owner", name: null, email: null, image: null, displayName: null, avatar: null, color: null, colorShifted: false }],
        invites: [],
      }),
    });
    render(<PeopleSection tripId={tripId} />);
    expect(await screen.findByText("Carol")).toBeTruthy();
    expect(screen.queryByText("dev-carol")).toBeNull();
  });

  it("names an opaque provider id without printing it", async () => {
    const sub = "104773518912345678901";
    fetchTripAccessMock.mockResolvedValue({
      ok: true,
      value: access({
        members: [{ userId: sub, role: "owner", name: null, email: null, image: null, displayName: null, avatar: null, color: null, colorShifted: false }],
        invites: [],
      }),
    });
    render(<PeopleSection tripId={tripId} />);
    // Six trailing digits (CodeRabbit, pull request 104) — see `lib/displayName.ts`.
    expect(await screen.findByText("Traveler 678901")).toBeTruthy();
    expect(screen.queryByText(sub)).toBeNull();
  });

  describe("groups", () => {
    it("splits members by who is travelling, and lists pending invites apart", async () => {
      fetchTripAccessMock.mockResolvedValue({
        ok: true,
        value: access({ members: [alice, { ...bob, travelling: false }] }),
      });
      render(<PeopleSection tripId={tripId} />);
      const travelling = await screen.findByRole("list", { name: "Travelling · 1" });
      expect(within(travelling).getByText("Alice")).toBeTruthy();
      const not = screen.getByRole("list", { name: "Not travelling · 1" });
      expect(within(not).getByText("bob@example.com")).toBeTruthy();
      const invited = screen.getByRole("list", { name: "Invited · 1" });
      expect(within(invited).getByText("cara@example.com")).toBeTruthy();
      expect(screen.getByText("People · 2")).toBeTruthy();
    });

    // An empty group is hidden rather than drawn as a heading over nothing.
    it("hides a group with nobody in it", async () => {
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access({ invites: [] }) });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      expect(screen.queryByRole("list", { name: /^Not travelling/ })).toBeNull();
      expect(screen.queryByRole("list", { name: /^Invited/ })).toBeNull();
    });

    // Counted with `travellerIds`, so a member with no `travelling` at all —
    // a server from before the field — counts as travelling (W1).
    it("says how many travellers costs are split across", async () => {
      fetchTripAccessMock.mockResolvedValue({
        ok: true,
        value: access({
          members: [
            alice,
            { ...bob, travelling: false },
            { userId: "dev-dan", role: "suggester", name: "Dan", email: null, image: null, displayName: null, avatar: null, color: null, colorShifted: false },
          ],
        }),
      });
      render(<PeopleSection tripId={tripId} />);
      expect(await screen.findByText("Costs are split across 2 travellers.")).toBeTruthy();
    });

    it("says one traveller in the singular", async () => {
      fetchTripAccessMock.mockResolvedValue({
        ok: true,
        value: access({ members: [alice, { ...bob, travelling: false }] }),
      });
      render(<PeopleSection tripId={tripId} />);
      expect(await screen.findByText("Costs are split across 1 traveller.")).toBeTruthy();
    });

    // KI-2026-10-05-e, Mitchell 2026-10-25: with nobody travelling, a stop
    // nobody picked is priced at zero. The line says so rather than "split
    // across 0", so a board of zeros is never a surprise.
    it("says an unpicked stop costs nothing while nobody is travelling", async () => {
      fetchTripAccessMock.mockResolvedValue({
        ok: true,
        value: access({ members: [{ ...alice, travelling: false }, { ...bob, travelling: false }] }),
      });
      render(<PeopleSection tripId={tripId} />);
      expect(
        await screen.findByText("Nobody is marked as travelling, so a stop nobody is picked for costs nothing until someone is."),
      ).toBeTruthy();
      expect(screen.queryByText(/split across 0/)).toBeNull();
    });

    it("describes a pending invite in words: role, whether they travel, and when it was sent", async () => {
      fetchTripAccessMock.mockResolvedValue({
        ok: true,
        value: access({
          invites: [
            { ...invite, role: "editor", travelling: true },
            tripInviteFactory.build({ tripId, email: null, role: "viewer", travelling: false }),
          ],
        }),
      });
      render(<PeopleSection tripId={tripId} />);
      const invited = await screen.findByRole("list", { name: "Invited · 2" });
      const [withEmail, link] = within(invited).getAllByRole("listitem");
      expect(withEmail!.textContent).toMatch(/Can edit · will travel · sent /);
      // A null email reads "Link invite", and an invite that will not travel
      // says nothing about travelling rather than "won't travel".
      expect(link!.textContent).toContain("Link invite");
      expect(link!.textContent).toMatch(/Can view · sent /);
      expect(link!.textContent).not.toContain("travel");
    });

    // Two link invites have no address to tell them apart, and both menus
    // were "Actions for Link invite" — a screen reader could not say which.
    it("names each link invite's menu by its role and age", async () => {
      fetchTripAccessMock.mockResolvedValue({
        ok: true,
        value: access({
          invites: [
            tripInviteFactory.build({ tripId, email: null, role: "viewer", travelling: false }),
            tripInviteFactory.build({ tripId, email: null, role: "editor", travelling: true }),
          ],
        }),
      });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByRole("list", { name: "Invited · 2" });
      const names = screen
        .getAllByRole("button", { name: /^Actions for Link invite/ })
        .map((b) => b.getAttribute("aria-label"));
      expect(names).toEqual([
        expect.stringMatching(/^Actions for Link invite, Can view, sent .+/),
        expect.stringMatching(/^Actions for Link invite, Can edit, will travel, sent .+/),
      ]);
    });

    // KI-2026-10-04-b: an invite accepted in another browser while this is
    // open. The provider re-reads access on the poll's `accessRev`; the
    // section adopts what it read without a second request of its own.
    it("adopts a newer TripAccess from the provider while open", async () => {
      const dana = tripMemberProfileFactory.build({ userId: "dev-dana", role: "suggester", name: "Dana", travelling: false });
      const atLoad = access();
      const { rerender } = render(<PeopleSection tripId={tripId} access={atLoad} />);
      await screen.findByRole("list", { name: "Invited · 1" });

      rerender(<PeopleSection tripId={tripId} access={access({ members: [alice, bob, dana], invites: [] })} />);
      const not = await screen.findByRole("list", { name: "Not travelling · 1" });
      expect(within(not).getByText("Dana")).toBeTruthy();
      expect(screen.queryByRole("list", { name: /^Invited/ })).toBeNull();
      expect(fetchTripAccessMock).toHaveBeenCalledTimes(1);
    });

    // The section's own mount read and the provider's re-read race. Whichever
    // lands last used to win, so a slow mount read (rev 5) overwrote the
    // provider's newer one (rev 6) — and the provider, already at 6, never
    // re-reads to correct it.
    it("keeps a newer TripAccess when an older read lands after it", async () => {
      const dana = tripMemberProfileFactory.build({ userId: "dev-dana", role: "suggester", name: "Dana", travelling: false });
      let answer: (value: unknown) => void = () => {};
      fetchTripAccessMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const { rerender } = render(<PeopleSection tripId={tripId} access={null} />);

      rerender(
        <PeopleSection tripId={tripId} access={access({ members: [alice, bob, dana], invites: [], accessRev: "6" })} />,
      );
      expect(await screen.findByRole("list", { name: "Not travelling · 1" })).toBeTruthy();

      // Inside `act`, so the read has resolved and rendered before the asserts.
      await act(async () => answer({ ok: true, value: access({ accessRev: "5" }) }));
      expect(screen.getByRole("list", { name: "Not travelling · 1" })).toBeTruthy();
      expect(screen.queryByRole("list", { name: /^Invited/ })).toBeNull();
    });
  });

  describe("the row menu", () => {
    // Spec §4: the owner can never be removed or changed. Their menu holds
    // only the travelling toggle.
    it("offers the owner nothing on their own row but the travelling toggle", async () => {
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      openMenu("Alice");
      expect(menuItems()).toEqual(["Mark as not travelling"]);
    });

    it("offers the owner the toggle, a role change and removal on someone else's row", async () => {
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      openMenu("bob@example.com");
      expect(menuItems()).toEqual(["Mark as not travelling", "Change role…", "Remove from trip…"]);
    });

    it("offers a member the toggle and Leave on their own row", async () => {
      meId = "dev-bob";
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access({ myRole: "editor", invites: [] }) });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      openMenu("bob@example.com");
      expect(menuItems()).toEqual(["Mark as not travelling", "Leave trip…"]);
    });

    // The session probe can be slow or fail outright; the server that answered
    // the read already knows who asked. Without it the member's own row had
    // no menu at all, and so no way to leave the trip.
    it("offers a member their own row's menu with no session, from who the server says is reading", async () => {
      meId = undefined;
      fetchTripAccessMock.mockResolvedValue({
        ok: true,
        value: access({ myRole: "editor", invites: [], viewerId: "dev-bob" }),
      });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      expect(within(personRow("dev-bob")).getByText("You")).toBeTruthy();
      openMenu("bob@example.com");
      expect(menuItems()).toEqual(["Mark as not travelling", "Leave trip…"]);
    });

    // D4: a member decides travelling for themselves only. Everything on
    // anyone else's row is the owner's, so there is no menu to show at all.
    it("gives a member no menu on anyone else's row", async () => {
      meId = "dev-bob";
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access({ myRole: "editor", invites: [] }) });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      expect(screen.queryByRole("button", { name: "Actions for Alice" })).toBeNull();
      expect(screen.getByRole("button", { name: "Actions for bob@example.com" })).toBeTruthy();
    });

    it("marks someone not travelling, moves their row, recounts, and says the access changed", async () => {
      setTravellingMock.mockResolvedValue({
        ok: true,
        value: access({ members: [alice, { ...bob, travelling: false }] }),
      });
      const onAccessChanged = vi.fn();
      render(<PeopleSection tripId={tripId} onAccessChanged={onAccessChanged} />);
      await screen.findByText("Costs are split across 2 travellers.");
      openMenu("bob@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Mark as not travelling" }));

      await waitFor(() => expect(setTravellingMock).toHaveBeenCalledWith(tripId, "dev-bob", false));
      const not = await screen.findByRole("list", { name: "Not travelling · 1" });
      expect(within(not).getByText("bob@example.com")).toBeTruthy();
      expect(screen.getByText("Costs are split across 1 traveller.")).toBeTruthy();
      // From the response, not a second read.
      expect(fetchTripAccessMock).toHaveBeenCalledTimes(1);
      expect(onAccessChanged).toHaveBeenCalledTimes(1);
    });

    it("marks someone travelling again from the Not travelling group", async () => {
      fetchTripAccessMock.mockResolvedValue({
        ok: true,
        value: access({ members: [alice, { ...bob, travelling: false }] }),
      });
      setTravellingMock.mockResolvedValue({ ok: true, value: access() });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByRole("list", { name: "Not travelling · 1" });
      openMenu("bob@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Mark as travelling" }));

      await waitFor(() => expect(setTravellingMock).toHaveBeenCalledWith(tripId, "dev-bob", true));
      expect(await screen.findByRole("list", { name: "Travelling · 2" })).toBeTruthy();
      expect(screen.queryByRole("list", { name: /^Not travelling/ })).toBeNull();
    });

    it("reports a refused toggle and leaves the row where it was", async () => {
      setTravellingMock.mockResolvedValue({ ok: false, error: { status: 403, message: "forbidden" } });
      const onAccessChanged = vi.fn();
      render(<PeopleSection tripId={tripId} onAccessChanged={onAccessChanged} />);
      await screen.findByText("Alice");
      openMenu("bob@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Mark as not travelling" }));

      expect(await screen.findByText("forbidden")).toBeTruthy();
      expect(screen.getByRole("list", { name: "Travelling · 2" })).toBeTruthy();
      expect(onAccessChanged).not.toHaveBeenCalled();
    });

    it("changes a member's role in place, offering only the roles an invite can hold", async () => {
      changeMemberRoleMock.mockResolvedValue({
        ok: true,
        value: access({ members: [alice, { ...bob, role: "suggester" }] }),
      });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      openMenu("bob@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Change role…" }));

      const dialog = await screen.findByRole("dialog");
      const roles = within(dialog).getAllByRole("radio").map((r) => r.textContent);
      expect(roles).toEqual(["Can edit", "Can suggest", "Can view"]);
      await userEvent.click(within(dialog).getByRole("radio", { name: "Can suggest" }));
      await userEvent.click(within(dialog).getByRole("button", { name: "Change role" }));

      await waitFor(() => expect(changeMemberRoleMock).toHaveBeenCalledWith(tripId, "dev-bob", "suggester"));
      await waitFor(() => expect(personRow("dev-bob").textContent).toContain("Can suggest"));
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  describe("destructive actions confirm first", () => {
    it("removes a member only after the confirm, saying what happens", async () => {
      removeMemberMock.mockResolvedValue({ ok: true, value: access({ members: [alice] }) });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      openMenu("bob@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Remove from trip…" }));

      const dialog = await screen.findByRole("dialog");
      expect(dialog.textContent).toContain("bob@example.com loses access. Stops they were picked for keep the pick.");
      expect(removeMemberMock).not.toHaveBeenCalled();

      await userEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(removeMemberMock).toHaveBeenCalledWith(tripId, "dev-bob"));
      await waitFor(() => expect(screen.queryByText("bob@example.com")).toBeNull());
    });

    it("does nothing when the confirm is cancelled", async () => {
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      openMenu("bob@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Remove from trip…" }));
      await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));

      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(removeMemberMock).not.toHaveBeenCalled();
      expect(screen.getByText("bob@example.com")).toBeTruthy();
    });

    it("leaves the trip after the confirm, and goes home", async () => {
      meId = "dev-bob";
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access({ myRole: "editor", invites: [] }) });
      leaveTripMock.mockResolvedValue({ ok: true, value: { ok: true } });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      openMenu("bob@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Leave trip…" }));

      const dialog = await screen.findByRole("dialog");
      expect(dialog.textContent).toContain("You lose access");
      expect(leaveTripMock).not.toHaveBeenCalled();
      await userEvent.click(within(dialog).getByRole("button", { name: "Leave trip" }));

      await waitFor(() => expect(leaveTripMock).toHaveBeenCalledWith(tripId));
      expect(pushMock).toHaveBeenCalledWith("/home");
    });

    // A cancel that closed the dialog mid-leave did not stop the leave: the
    // request was already out, and its answer still sent the reader home from
    // a dialog they had dismissed. While it is in flight nothing closes it.
    it("cannot be cancelled while the leave is in flight", async () => {
      meId = "dev-bob";
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access({ myRole: "editor", invites: [] }) });
      let answer: (value: unknown) => void = () => {};
      leaveTripMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      openMenu("bob@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Leave trip…" }));
      const dialog = await screen.findByRole("dialog");
      await userEvent.click(within(dialog).getByRole("button", { name: "Leave trip" }));
      await waitFor(() => expect(leaveTripMock).toHaveBeenCalledWith(tripId));

      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      await userEvent.keyboard("{Escape}");
      expect(screen.getByRole("dialog")).toBe(dialog);
      expect(pushMock).not.toHaveBeenCalled();

      await act(async () => answer({ ok: true, value: { ok: true } }));
      expect(pushMock).toHaveBeenCalledWith("/home");
    });

    it("stays put and says so when leaving is refused", async () => {
      meId = "dev-bob";
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access({ myRole: "editor", invites: [] }) });
      leaveTripMock.mockResolvedValue({ ok: false, error: { status: 500, message: "could not leave" } });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      openMenu("bob@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Leave trip…" }));
      await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Leave trip" }));

      expect(await screen.findByText("could not leave")).toBeTruthy();
      expect(pushMock).not.toHaveBeenCalled();
    });

    it("revokes an invite only after the confirm, and re-reads the list", async () => {
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      openMenu("cara@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Revoke invite…" }));

      const dialog = await screen.findByRole("dialog");
      expect(dialog.textContent).toContain("The link stops working. If they already joined, they lose access.");
      expect(revokeTripInviteMock).not.toHaveBeenCalled();

      await userEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
      await waitFor(() => expect(revokeTripInviteMock).toHaveBeenCalledWith(tripId, invite.inviteId));
      expect(fetchTripAccessMock).toHaveBeenCalledTimes(2);
    });
  });

  // M69: these dialogs close on confirm, so another can be opened while the first write is still out.
  describe("a write still out", () => {
    const refusedRemove = { ok: false as const, error: { status: 403, message: "not yours to remove" } };

    async function removeBobHeld() {
      let answer!: (value: unknown) => void;
      removeMemberMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      openMenu("bob@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Remove from trip…" }));
      await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
      return (value: unknown) => act(async () => answer(value));
    }

    it("leaves a second dialog usable, and open when the first write answers", async () => {
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      const answer = await removeBobHeld();

      openMenu("cara@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Revoke invite…" }));
      const revoke = () => within(screen.getByRole("dialog")).getByRole("button", { name: "Revoke" });
      expect(revoke().hasAttribute("disabled")).toBe(false);

      await answer({ ok: true, value: access({ members: [alice] }) });
      await userEvent.click(revoke());
      expect(revokeTripInviteMock).toHaveBeenCalledWith(tripId, invite.inviteId);
    });

    it("keeps a refusal on screen when a write started before it succeeds after it", async () => {
      let travelled!: (value: unknown) => void;
      setTravellingMock.mockReturnValue(new Promise((resolve) => (travelled = resolve)));
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      const answer = await removeBobHeld();
      openMenu("Alice");
      fireEvent.click(screen.getByRole("menuitem", { name: "Mark as not travelling" }));

      await answer(refusedRemove);
      await act(async () => travelled({ ok: true, value: access() }));

      expect(screen.getByText("not yours to remove")).toBeTruthy();
    });

    it("keeps a guest refusal on screen when a write started before it succeeds after it", async () => {
      const guests: Guest[] = ["Grandma", "Uncle"].map((name, at) => ({
        guestId: `guest_${at}`,
        tripId,
        name,
        travelling: true,
        linkedUserId: null,
        createdBy: "dev-alice",
        createdAt: "2026-01-01T00:00:00.000Z",
      }));
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access({ guests }) });
      const answers: ((value: unknown) => void)[] = [];
      updateGuestMock.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Grandma");
      for (const name of ["Grandma", "Uncle"]) {
        openMenu(name);
        fireEvent.click(screen.getByRole("menuitem", { name: "Mark as not travelling" }));
      }

      await act(async () => answers[0]!({ ok: false, error: { status: 403, message: "not yours to change" } }));
      await act(async () => answers[1]!({ ok: true, value: { ...guests[1], travelling: false } }));

      expect(screen.getByText("not yours to change")).toBeTruthy();
    });

    // PR 897 review: a guest added while a toggle was out folded the toggle's unanswered value into
    // what the section held, so the refusal did not take it back.
    it("takes a refused guest toggle back after another guest was added meanwhile", async () => {
      const real = await vi.importActual<typeof import("@/lib/apiClient")>("@/lib/apiClient");
      const uncle: Guest = {
        guestId: "guest_uncle",
        tripId,
        name: "Uncle",
        travelling: true,
        linkedUserId: null,
        createdBy: "dev-alice",
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access({ guests: [uncle] }) });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (!String(url).includes("guest_uncle")) return new Response("{}", { status: 500 });
          await gate;
          return new Response(JSON.stringify({ error: { message: "nope" } }), { status: 403 });
        }),
      );
      updateGuestMock.mockImplementation((...args: Parameters<typeof real.updateGuest>) => real.updateGuest(...args));
      createGuestMock.mockResolvedValue({ ok: true, value: { ...uncle, guestId: "guest_aunt", name: "Aunt" } });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Uncle");
      openMenu("Uncle");
      fireEvent.click(screen.getByRole("menuitem", { name: "Mark as not travelling" }));
      await waitFor(() => expect(within(rowBy("guest-row", "data-guest-id", "guest_uncle")).getByText("Not travelling")).toBeTruthy());

      fireEvent.click(screen.getByRole("button", { name: "Add guest" }));
      fireEvent.change(screen.getByLabelText("Guest name"), { target: { value: "Aunt" } });
      fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));
      await waitFor(() => expect(createGuestMock).toHaveBeenCalled());

      await act(async () => release());
      expect(await screen.findByText("nope")).toBeTruthy();
      expect(within(rowBy("guest-row", "data-guest-id", "guest_uncle")).getByText("Travelling")).toBeTruthy();
    });

    // Trip settings unmounts the section, and a refusal is not in the save light: it waits here.
    it("says a refusal that arrived after the section closed, the next time it opens", async () => {
      const first = render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      const answer = await removeBobHeld();
      first.unmount();
      await answer(refusedRemove);

      render(<PeopleSection tripId={tripId} />);

      expect(await screen.findByText("not yours to remove")).toBeTruthy();
    });
  });

  /** Revokes the one pending invite through its menu and the confirm. */
  async function revokeThroughConfirm() {
    openMenu("cara@example.com");
    fireEvent.click(screen.getByRole("menuitem", { name: "Revoke invite…" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke" }));
  }

  describe("copying an invite's link", () => {
    it("copies an outstanding invite's link and says so on the row", async () => {
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("cara@example.com");
      openMenu("cara@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy invite link" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(`http://test/invite/${invite.token}`));
      await waitFor(() => expect(within(inviteRow(invite.inviteId)).getByText("Copied")).toBeTruthy());
    });

    // A blocked clipboard permission is not worth a red banner — but it does
    // need a way out, so the link is shown as selectable text (CodeRabbit,
    // PR #70).
    it("reveals the link as selectable text when the clipboard is denied", async () => {
      writeText.mockRejectedValueOnce(new Error("denied"));
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("cara@example.com");
      openMenu("cara@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy invite link" }));

      const fallback = await screen.findByLabelText("Invite link");
      expect(screen.queryByText("denied")).toBeNull();
      expect((fallback as HTMLInputElement).value).toBe(`http://test/invite/${invite.token}`);
      expect(fallback.hasAttribute("readonly")).toBe(true);
      expect(within(inviteRow(invite.inviteId)).queryByText("Copied")).toBeNull();
    });

    // A revoked invite's link no longer works, so offering it to copy is
    // offering a dead link.
    it("drops the fallback link once its invite is revoked", async () => {
      writeText.mockRejectedValueOnce(new Error("denied"));
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("cara@example.com");
      openMenu("cara@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy invite link" }));
      expect(await screen.findByLabelText("Invite link")).toBeTruthy();

      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access({ invites: [{ ...invite, status: "revoked" }] }) });
      await revokeThroughConfirm();
      await waitFor(() => expect(screen.queryByRole("list", { name: /^Invited/ })).toBeNull());
      expect(screen.queryByLabelText("Invite link")).toBeNull();
    });

    it("lets Copied go after a few seconds", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        render(<PeopleSection tripId={tripId} />);
        await screen.findByText("cara@example.com");
        openMenu("cara@example.com");
        fireEvent.click(screen.getByRole("menuitem", { name: "Copy invite link" }));
        expect(await within(inviteRow(invite.inviteId)).findByText("Copied")).toBeTruthy();
        // The timer is started by an effect, which may not have run when the word appears.
        await act(async () => vi.advanceTimersByTime(0));

        await act(async () => vi.advanceTimersByTime(5_000));
        expect(within(inviteRow(invite.inviteId)).queryByText("Copied")).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("hides the fallback again once a copy succeeds", async () => {
      writeText.mockRejectedValueOnce(new Error("denied"));
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("cara@example.com");
      openMenu("cara@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy invite link" }));
      expect(await screen.findByLabelText("Invite link")).toBeTruthy();

      openMenu("cara@example.com");
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy invite link" }));
      await waitFor(() => expect(screen.queryByLabelText("Invite link")).toBeNull());
    });
  });

  describe("errors", () => {
    // A retry that worked must not leave the previous failure sitting next to
    // fresh, correct data. Reached through two revokes, because a section
    // whose FIRST read failed renders nothing to act on.
    it("clears a previous error once a reload succeeds", async () => {
      fetchTripAccessMock
        .mockResolvedValueOnce({ ok: true, value: access() })
        .mockResolvedValueOnce({ ok: false, error: { status: 500, message: "boom" } })
        .mockResolvedValue({ ok: true, value: access() });

      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("cara@example.com");
      await revokeThroughConfirm();
      expect(await screen.findByText("boom")).toBeTruthy();

      await revokeThroughConfirm();
      await waitFor(() => expect(screen.queryByText("boom")).toBeNull());
    });

    // The reverse: `load()` clears the error on success, so a handler that set
    // its own error BEFORE reloading would wipe its own message and a failed
    // revoke would look like a success.
    it("still reports a failed revoke, even though the reload after it succeeds", async () => {
      revokeTripInviteMock.mockResolvedValue({ ok: false, error: { status: 500, message: "could not revoke" } });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("cara@example.com");
      await revokeThroughConfirm();
      expect(await screen.findByText("could not revoke")).toBeTruthy();
    });
  });

  describe("inviting", () => {
    // The invite list carries tokens, so a non-owner must not see the controls
    // at all — the server refuses them too (access/route.int.test.ts).
    it("offers no invite controls to a non-owner", async () => {
      meId = "dev-bob";
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access({ myRole: "editor", invites: [] }) });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      expect(screen.queryByRole("button", { name: "Invite" })).toBeNull();
      expect(screen.queryByRole("list", { name: /^Invited/ })).toBeNull();
    });

    it("creates an invite from the dialog, copies the link and lists it", async () => {
      fetchTripAccessMock.mockResolvedValueOnce({ ok: true, value: access({ invites: [] }) });
      createTripInviteMock.mockResolvedValue({ ok: true, value: { ...invite, token: "fresh" } });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");

      await userEvent.click(screen.getByRole("button", { name: "Invite" }));
      const dialog = await screen.findByRole("dialog");
      await userEvent.type(within(dialog).getByLabelText("Email (optional)"), "cara@example.com");
      await userEvent.click(within(dialog).getByRole("radio", { name: "Can view" }));
      await userEvent.click(within(dialog).getByRole("button", { name: "Create invite" }));

      await waitFor(() =>
        expect(createTripInviteMock).toHaveBeenCalledWith(tripId, {
          email: "cara@example.com",
          role: "viewer",
          // Travelling is opt-out for every role (KI-2026-10-05-e, Mitchell
          // 2026-10-25): a viewer invite starts as coming on the trip.
          travelling: true,
        }),
      );
      // Copying is what actually delivers the invite — an email is a courtesy.
      expect(writeText).toHaveBeenCalledWith("http://test/invite/fresh");
      expect(await within(dialog).findByText("Emailed to cara@example.com.")).toBeTruthy();
      await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(await screen.findByRole("list", { name: "Invited · 1" })).toBeTruthy();
    });

    it("surfaces a failed invite rather than looking like it worked", async () => {
      createTripInviteMock.mockResolvedValue({ ok: false, error: { status: 403, message: "forbidden" } });
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access({ invites: [] }) });
      const onInvitesChanged = vi.fn();
      render(<PeopleSection tripId={tripId} onInvitesChanged={onInvitesChanged} />);
      await screen.findByText("Alice");
      await userEvent.click(screen.getByRole("button", { name: "Invite" }));
      await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Create invite" }));
      expect(await screen.findByText("forbidden")).toBeTruthy();
      expect(onInvitesChanged).not.toHaveBeenCalledWith(true);
    });

    // W73: the board polls once someone can arrive, and an invite made here is
    // that moment — the board read its invites before this one existed.
    it("tells the board once an invite is made", async () => {
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access({ invites: [] }) });
      createTripInviteMock.mockResolvedValue({ ok: true, value: invite });
      const onInvitesChanged = vi.fn();
      render(<PeopleSection tripId={tripId} onInvitesChanged={onInvitesChanged} />);
      await screen.findByText("Alice");
      expect(onInvitesChanged).toHaveBeenLastCalledWith(false);
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access() });
      await userEvent.click(screen.getByRole("button", { name: "Invite" }));
      await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Create invite" }));
      await waitFor(() => expect(onInvitesChanged).toHaveBeenCalledWith(true));
    });

    // ...and once the last one is revoked here, the board can stop (CodeRabbit
    // on #314: it polled a solo trip until it was closed).
    it("tells the board once no invite is out", async () => {
      const onInvitesChanged = vi.fn();
      render(<PeopleSection tripId={tripId} onInvitesChanged={onInvitesChanged} />);
      await screen.findByText("cara@example.com");
      expect(onInvitesChanged).toHaveBeenLastCalledWith(true);
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access({ invites: [{ ...invite, status: "revoked" }] }) });
      await revokeThroughConfirm();
      await waitFor(() => expect(onInvitesChanged).toHaveBeenLastCalledWith(false));
    });
  });

  // **The collaboration gate's client half** (M20 link 6, design handoff §17.3).
  // The endpoint refuses with the tier named (`collaborationGate.int.test.ts`);
  // this is where a person reads it — before trying, rather than after. The
  // form stays on screen, disabled, under a CTA (Mitchell, 2026-09-15); since
  // the travellers spec it lives in the invite dialog, and the section itself
  // carries at most one banner (§4).
  describe("when the trip owner is not entitled to collaborators", () => {
    const solo = { members: [alice], invites: [] };
    const unentitled = (overrides: Partial<TripAccess> = {}) =>
      access({ collaboratorsEntitled: false, ...overrides });

    it("shows the invite form disabled, with the way to upgrade where Create invite was", async () => {
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: unentitled(solo) });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      await userEvent.click(screen.getByRole("button", { name: "Invite" }));
      const dialog = await screen.findByRole("dialog");
      // Every control, because a form whose button alone is disabled still
      // takes a typed address and still looks like it is going somewhere.
      // `:disabled` rather than `.disabled`: an enclosing `fieldset disabled`
      // disables its descendants without stamping the property on each.
      expect(within(dialog).getByLabelText("Email (optional)").matches(":disabled")).toBe(true);
      for (const radio of within(dialog).getAllByRole("radio")) {
        expect(radio.matches(":disabled")).toBe(true);
      }
      expect(within(dialog).getByRole("checkbox", { name: /Coming on the trip/ }).matches(":disabled")).toBe(true);
      expect(within(dialog).queryByRole("button", { name: "Create invite" })).toBeNull();
      expect(within(dialog).getByRole("link", { name: "See plans" }).getAttribute("href")).toBe("/plans");
    });

    // The gated treatment must not leak into the paying case, which is the
    // failure this whole change could plausibly introduce.
    it("leaves an entitled owner's dialog alone", async () => {
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: access({}) });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      await userEvent.click(screen.getByRole("button", { name: "Invite" }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByLabelText("Email (optional)").matches(":disabled")).toBe(false);
      expect(within(dialog).queryByRole("link", { name: "See plans" })).toBeNull();
      expect(screen.queryByTestId("collaborators-gate")).toBeNull();
    });

    it("names the tier, says planning is free, offers the plans and shows no price", async () => {
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: unentitled(solo) });
      render(<PeopleSection tripId={tripId} />);
      const block = await screen.findByTestId("collaborators-gate");
      expect(block.textContent).toContain("Premium");
      expect(block.textContent).toContain("always free");
      expect(block.textContent).not.toMatch(/\$|\bUSD\b|per month/i);
      expect(within(block).getByTestId("collaborators-gate-cta").getAttribute("href")).toBe("/plans");
    });

    // The lapse banner states the read boundary in the same words the server
    // uses — nothing removed, no role rewritten, restored by paying again.
    // **And it is the only banner** (spec §4): the gate note does not stack
    // under it.
    it("explains the cap when collaborators are already on the trip, as the one banner", async () => {
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: unentitled() });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      const banner = screen.getByRole("status");
      expect(banner.textContent).toContain("read this trip but not edit it");
      expect(banner.textContent).toContain("Nobody was removed");
      expect(banner.textContent).toContain("restores everyone");
      expect(within(banner).getByRole("link", { name: "See plans" }).getAttribute("href")).toBe("/plans");
      expect(screen.queryByTestId("collaborators-gate")).toBeNull();
    });

    // Every granted row is read-capped to `viewer` during a lapse, so the
    // dialog would open on *Can view* whatever the stored role is, and a
    // change would show no effect. Resubscribing restores the roles.
    it("offers no role change during a lapse", async () => {
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: unentitled({ members: [alice, { ...bob, role: "viewer" }] }) });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      openMenu("bob@example.com");
      expect(menuItems()).toEqual(["Mark as not travelling", "Remove from trip…"]);
    });

    // A solo trip is not a lapse. With nobody else on it there is nothing
    // capped, so the banner would be describing a loss that did not happen.
    it("shows no lapse banner on a trip with no collaborators", async () => {
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: unentitled(solo) });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByTestId("collaborators-gate");
      expect(screen.queryByRole("status")).toBeNull();
    });

    // An editor reading an unentitled owner's trip is told nothing about that
    // owner's billing. The gate and the banner are the OWNER's surfaces.
    it("says nothing to a non-owner", async () => {
      meId = "dev-bob";
      fetchTripAccessMock.mockResolvedValue({ ok: true, value: unentitled({ myRole: "editor" }) });
      render(<PeopleSection tripId={tripId} />);
      await screen.findByText("Alice");
      expect(screen.queryByTestId("collaborators-gate")).toBeNull();
      expect(screen.queryByRole("status")).toBeNull();
    });
  });
});

// Guests ride on the access read (Fix 2): the section adopts `access.guests`
// and never makes its own guest read — this suite's apiClient mock does not
// even export one, so a stray call would throw rather than silently pass.
describe("PeopleSection — guests from the access read", () => {
  const grandma: Guest = {
    guestId: "guest_mock_grandma",
    tripId,
    name: "Grandma",
    travelling: true,
    linkedUserId: null,
    createdBy: "dev-alice",
    createdAt: "2026-10-15T00:00:00.000Z",
  };

  function addGuestNamed(name: string) {
    fireEvent.click(screen.getByRole("button", { name: "Add guest" }));
    fireEvent.change(screen.getByLabelText("Guest name"), { target: { value: name } });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));
  }

  it("renders the access read's guests, with no separate fetch", async () => {
    // A rev on the provided read, so the section's own mount read (no rev)
    // is the older one `isOlder` drops rather than the list's replacement.
    render(<PeopleSection tripId={tripId} access={access({ guests: [grandma], accessRev: "5" })} />);

    const row = await screen.findByTestId("guest-row");
    expect(row.getAttribute("data-guest-id")).toBe("guest_mock_grandma");
    expect(within(row).getByText("Grandma")).toBeTruthy();
    expect(screen.getByText("Guests · 1")).toBeTruthy();
  });

  // The new row appears before the POST answers, under a client-minted id;
  // the POST's answer swaps that id for the server's, and the count stays one.
  it("shows the new guest at once, then swaps the provisional id for the server's", async () => {
    let answer!: (result: { ok: true; value: Guest }) => void;
    createGuestMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<PeopleSection tripId={tripId} access={access()} />);
    await screen.findByText("Guests · 0");

    addGuestNamed("Grandma");

    const provisional = await screen.findByTestId("guest-row");
    expect(within(provisional).getByText("Grandma")).toBeTruthy();
    expect(provisional.getAttribute("data-guest-id")).toMatch(/^guest_temp-/);
    expect(screen.getByText("Guests · 1")).toBeTruthy();

    await act(async () => {
      answer({ ok: true, value: { ...grandma, guestId: "guest_mock_1" } });
    });

    const confirmed = screen.getByTestId("guest-row");
    expect(confirmed.getAttribute("data-guest-id")).toBe("guest_mock_1");
    expect(within(confirmed).getByText("Grandma")).toBeTruthy();
    expect(screen.getByText("Guests · 1")).toBeTruthy();
  });

  // A failed create takes the provisional row back out and says what the
  // server answered, in the section's own error spot.
  it("removes the provisional row and says so when the create fails", async () => {
    createGuestMock.mockResolvedValue({ ok: false, error: { status: 500, message: "The trip service is down" } });
    render(<PeopleSection tripId={tripId} access={access()} />);
    await screen.findByText("Guests · 0");

    addGuestNamed("Grandma");
    // Optimistic first: the row is there even though the POST will fail.
    expect(await screen.findByTestId("guest-row")).toBeTruthy();

    expect(await screen.findByText("The trip service is down")).toBeTruthy();
    expect(screen.queryByTestId("guest-row")).toBeNull();
    expect(screen.getByText("Guests · 0")).toBeTruthy();
  });

  // While the POST is in flight the provisional row shows no `⋯` menu: its
  // actions would send the client-minted id to the server and 404.
  it("renders no menu trigger on a provisional row", async () => {
    let answer!: (result: { ok: true; value: Guest }) => void;
    createGuestMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<PeopleSection tripId={tripId} access={access()} />);
    await screen.findByText("Guests · 0");

    addGuestNamed("Grandma");

    const provisional = await screen.findByTestId("guest-row");
    expect(provisional.getAttribute("data-guest-id")).toMatch(/^guest_temp-/);
    expect(within(provisional).queryByRole("button", { name: "Actions for Grandma" })).toBeNull();

    await act(async () => {
      answer({ ok: true, value: { ...grandma, guestId: "guest_mock_1" } });
    });

    // The real row carries the menu again once the server answers.
    const confirmed = screen.getByTestId("guest-row");
    expect(within(confirmed).getByRole("button", { name: "Actions for Grandma" })).toBeTruthy();
  });

  // A newer-rev adopt landing while the POST is still in flight must not drop
  // the provisional row: it rides along, and the POST's answer still swaps it
  // for the server's guest. (Without the carry, a quick re-add can land
  // twice — the server has no name uniqueness.)
  it("keeps the provisional row across a newer-rev adopt, then swaps it when the POST answers", async () => {
    let answer!: (result: { ok: true; value: Guest }) => void;
    createGuestMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { rerender } = render(<PeopleSection tripId={tripId} access={access({ accessRev: "5" })} />);
    await screen.findByText("Guests · 0");

    addGuestNamed("Grandma");

    const provisional = await screen.findByTestId("guest-row");
    expect(provisional.getAttribute("data-guest-id")).toMatch(/^guest_temp-/);

    // The trip's rev moved elsewhere (another browser) while the POST is in flight.
    rerender(<PeopleSection tripId={tripId} access={access({ guests: [grandma], accessRev: "6" })} />);

    // The adopt carried the provisional row alongside the server's list.
    const tempId = provisional.getAttribute("data-guest-id");
    const carried = screen
      .getAllByTestId("guest-row")
      .find((r) => r.getAttribute("data-guest-id") === tempId);
    expect(carried).toBeTruthy();
    expect(screen.getByText("Guests · 2")).toBeTruthy();

    await act(async () => {
      answer({ ok: true, value: { ...grandma, guestId: "guest_mock_1" } });
    });

    const ids = screen.getAllByTestId("guest-row").map((r) => r.getAttribute("data-guest-id"));
    expect(ids).toEqual(expect.arrayContaining(["guest_mock_1", "guest_mock_grandma"]));
    expect(screen.getByText("Guests · 2")).toBeTruthy();
  });
});

// M38 open question 4 (artboard 4): Sam and Priya both chose plum, and Sam
// joined first, so the server shows Priya in ochre on this trip. She alone is
// told why, on her own chip; nobody else sees a hint, because nothing about
// them changed.
describe("PeopleSection — a colour the trip shifted", () => {
  const sam = tripMemberProfileFactory.build({ userId: "dev-sam", name: "Sam", avatar: "mountain", color: "plum" });
  const priya = tripMemberProfileFactory.build({
    userId: "dev-priya",
    name: "Priya",
    avatar: "camera",
    color: "ochre",
    colorShifted: true,
  });
  // Shifted too, but not the reader: the hint is about the reader's own colour.
  const mei = tripMemberProfileFactory.build({ userId: "dev-mei", name: "Mei", color: "rose", colorShifted: true });

  beforeEach(() => {
    meId = "dev-priya";
    fetchTripAccessMock.mockResolvedValue({
      ok: true,
      value: access({ myRole: "editor", invites: [], members: [alice, sam, priya, mei] }),
    });
  });

  it("tells the reader who chose their colour first, on their own row only", async () => {
    chosenColor = "plum";
    render(<PeopleSection tripId={tripId} />);
    await screen.findByText("Priya");

    expect(within(personRow("dev-priya")).getByTitle("Sam chose plum first, so you're ochre on this trip.")).toBeTruthy();
    expect(within(personRow("dev-mei")).queryByTitle(/on this trip/)).toBeNull();
  });

  // The chip is `aria-hidden` and its title needs a mouse, so the sentence is
  // printed on the row too — what a phone, a keyboard or a screen reader gets.
  it("prints the same sentence on the reader's row, not only as a tooltip", async () => {
    chosenColor = "plum";
    render(<PeopleSection tripId={tripId} />);
    await screen.findByText("Priya");

    expect(within(personRow("dev-priya")).getByText("Sam chose plum first, so you're ochre on this trip.")).toBeTruthy();
    expect(within(personRow("dev-mei")).queryByText(/on this trip/)).toBeNull();
    expect(within(personRow("dev-sam")).queryByText(/on this trip/)).toBeNull();
  });

  // Before the reader's own preferences land there is no stored colour to
  // find the holder of, so the line names nobody rather than guessing.
  it("says only what the trip shows while it does not know the reader's choice", async () => {
    render(<PeopleSection tripId={tripId} />);
    await screen.findByText("Priya");

    expect(
      within(personRow("dev-priya")).getByTitle("You show in ochre on this trip, because someone chose your colour first."),
    ).toBeTruthy();
  });
});
