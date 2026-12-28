import { randomUUID } from "node:crypto";
import { afterEach, afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { TripDetail, type ListedTripSummary, type TripSummaryMember } from "@tc/contracts";
import { defaultPersonColor, resolveTripColors } from "@tc/domain";
import { idAvoidingColors } from "@/server/test-support/personaIds";
import { db } from "@/server/db/client";
import {
  events,
  pages,
  tripDetails,
  tripGuests,
  tripInvites,
  tripMemberships,
  tripAccessRevs,
  tripChatRevs,
  tripMessages,
  tripShares,
  tripSummaries,
  tripTravellers,
  users,
} from "@/server/db/schema";
import { executeTripCommand } from "@/server/planning/commands";
import { upsertUser, writePreferences } from "@/server/identity/users";
import { acceptInvite, createInvite } from "@/server/access/invites";
import { setTravelling } from "@/server/access/travellers";
import { createShare } from "@/server/access/shares";
import { postMessage } from "@/server/chat/messages";
import { addGuest } from "@/server/access/guests";
import { tripSpend } from "@/lib/cost";
import { captureAnalytics } from "@/test-support/analytics";
import { distinctIdFor } from "@/server/analytics/distinctId";

// Every id here is fresh per run, so the grid these tests read is only ever
// this file's own rows — no truncation, same convention as the sibling route
// int tests. That matters more here than anywhere else: GET /api/trips is the
// one route whose result set used to be "every trip on the instance".
const OWNER = `trips-owner-${randomUUID()}`;
const GUEST = `trips-guest-${randomUUID()}`;
const STRANGER = `trips-stranger-${randomUUID()}`;

let currentUserId: string = OWNER;

vi.mock("@/server/identity/auth", () => ({
  auth: vi.fn(async () => (currentUserId ? { user: { id: currentUserId } } : null)),
}));

// The real query, wrapped so one test can make it fail.
vi.mock("@/server/chat/messages", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/chat/messages")>();
  return { ...actual, unreadByTrip: vi.fn(actual.unreadByTrip) };
});
const { unreadByTrip } = await import("@/server/chat/messages");
vi.mock("@/server/access/guests", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/access/guests")>();
  return { ...actual, listGuestsByTrip: vi.fn(actual.listGuestsByTrip) };
});
const { listGuestsByTrip } = await import("@/server/access/guests");

// Import after the mocks so the route picks up the mocked `auth`.
const { GET, POST } = await import("./route");
const { GET: GET_TRIP } = await import("./[tripId]/route");

type Summary = {
  tripId: string;
  name: string;
  members: TripSummaryMember[];
  unreadChat: number;
  spend: ListedTripSummary["spend"];
};

// Members as a card carries them when they have no `users` row — every id this
// file mints that the naming tests below do not sign in: no name, no persona,
// and each one's default colour as the trip resolves it in join order (M38 D3).
// That rule is `resolveTripColors`' to pin; the colour test below pins that the
// list applies it.
function unnamed(members: Pick<TripSummaryMember, "userId" | "role" | "travelling">[]): TripSummaryMember[] {
  const colors = resolveTripColors(members.map(({ userId }) => ({ userId, color: null })));
  return members.map((m) => ({
    ...m,
    name: null,
    displayName: null,
    avatar: null,
    color: colors.get(m.userId)!,
    colorShifted: false,
  }));
}

const seeded: string[] = [];
const signedIn: string[] = [];

async function seedTrip(name: string, owner = OWNER): Promise<string> {
  const tripId = randomUUID();
  const result = await executeTripCommand({ type: "CreateTrip", tripId, name }, owner);
  if (!result.ok) throw new Error(`failed to seed trip: ${result.error.message}`);
  seeded.push(tripId);
  return tripId;
}

// This file seeds ~14 trips per run, and it is the one testing a query whose
// old cost grew with how many trips exist — leaving them behind would be a
// slow-motion version of the e2e trip leak (PR #71 review §9). Scoped to the
// ids this file minted, so it cannot disturb a sibling suite.
afterAll(async () => {
  if (signedIn.length > 0) await db.delete(users).where(inArray(users.id, signedIn));
  if (seeded.length === 0) return;
  await db.delete(tripShares).where(inArray(tripShares.tripId, seeded));
  await db.delete(tripGuests).where(inArray(tripGuests.tripId, seeded));
  await db.delete(tripInvites).where(inArray(tripInvites.tripId, seeded));
  await db.delete(tripMemberships).where(inArray(tripMemberships.tripId, seeded));
  await db.delete(tripTravellers).where(inArray(tripTravellers.tripId, seeded));
  await db.delete(tripAccessRevs).where(inArray(tripAccessRevs.tripId, seeded));
  await db.delete(tripMessages).where(inArray(tripMessages.tripId, seeded));
  await db.delete(tripChatRevs).where(inArray(tripChatRevs.tripId, seeded));
  await db.delete(pages).where(inArray(pages.tripId, seeded));
  await db.delete(tripDetails).where(inArray(tripDetails.tripId, seeded));
  await db.delete(tripSummaries).where(inArray(tripSummaries.tripId, seeded));
  await db.delete(events).where(inArray(events.streamId, seeded));
});

async function join(
  tripId: string,
  role: "viewer" | "editor",
  userId: string,
  invitedBy = OWNER,
): Promise<void> {
  const invite = await createInvite(tripId, invitedBy, { email: null, role });
  const accepted = await acceptInvite(invite.token, userId);
  if (!accepted.ok) throw new Error(`failed to accept: ${accepted.error.message}`);
}

async function grid(): Promise<Summary[]> {
  const response = await GET();
  expect(response.status).toBe(200);
  return ((await response.json()) as { trips: Summary[] }).trips;
}

// A premium owner: the list caps a lapsed owner's collaborators to viewer, as
// the trip's own reads do (KI-2026-10-05-f, `collaborationGate.int.test.ts`),
// and the roles these tests read are the ones an entitled owner gave.
async function premium(userId: string): Promise<void> {
  await db.update(users).set({ planId: "premium", planVersion: 1 }).where(eq(users.id, userId));
}

beforeAll(async () => {
  signedIn.push(OWNER);
  await upsertUser({ id: OWNER, email: null, name: null, image: null });
  await premium(OWNER);
});

beforeEach(() => {
  currentUserId = OWNER;
});

describe("GET /api/trips visibility", () => {
  it("401s when unauthenticated", async () => {
    currentUserId = "";
    expect((await GET()).status).toBe(401);
  });

  // The case a naive `JOIN trip_memberships` drops on the floor: every trip
  // made in the eight milestones before that table existed, and every trip
  // anyone has made since without inviting a soul. Its ONLY record of an
  // owner is the projection's own member list.
  it("shows a trip the caller owns in the projection with no membership row at all", async () => {
    const tripId = await seedTrip("Projection only");
    const rows = await db.select().from(tripMemberships);
    expect(rows.filter((r) => r.tripId === tripId)).toEqual([]);

    const mine = (await grid()).find((t) => t.tripId === tripId);
    expect(mine).toBeDefined();
    expect(mine!.name).toBe("Projection only");
    expect(mine!.members).toEqual(unnamed([{ userId: OWNER, role: "owner", travelling: true }]));
  });

  // M11 exit gate, SPEC R4: shared trips appear in the same grid, and the
  // caller is not in the projection's member list at all.
  it("shows a trip the caller reaches only through an accepted invite", async () => {
    const tripId = await seedTrip("Shared with me");
    await join(tripId, "editor", GUEST);
    currentUserId = GUEST;

    const shared = (await grid()).find((t) => t.tripId === tripId);
    expect(shared).toBeDefined();
    expect(shared!.name).toBe("Shared with me");
    // The avatar stack counts travellers: the effective list, not the
    // projection's owner-only one, and the owner still heads it.
    expect(shared!.members).toEqual(
      unnamed([
        { userId: OWNER, role: "owner", travelling: true },
        { userId: GUEST, role: "editor", travelling: true },
      ]),
    );
  });

  it("serves an owned and a shared trip in the same shape — indistinguishable in the grid", async () => {
    const own = await seedTrip("Ours", GUEST);
    const shared = await seedTrip("Theirs");
    await join(shared, "viewer", GUEST);
    currentUserId = GUEST;

    const trips = await grid();
    const a = trips.find((t) => t.tripId === own)!;
    const b = trips.find((t) => t.tripId === shared)!;
    expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
    expect(a.members).toEqual(unnamed([{ userId: GUEST, role: "owner", travelling: true }]));
    // A viewer joins travelling unless the invite said otherwise (D3, as
    // superseded 2026-10-25: travelling is opt-out for every role).
    expect(b.members).toEqual(
      unnamed([
        { userId: OWNER, role: "owner", travelling: true },
        { userId: GUEST, role: "viewer", travelling: true },
      ]),
    );
  });

  // Travellers spec W21: the cards' "N travellers" and their avatars read
  // `travelling` off these members, and the list used to leave it off, so
  // every member counted. Two trips, so the overlay is shown to be per trip.
  it("says who is not travelling, trip by trip", async () => {
    const both = await seedTrip("Both going");
    const ownerStays = await seedTrip("Owner stays home");
    await join(both, "editor", GUEST);
    await join(ownerStays, "editor", GUEST);
    const marked = await setTravelling(ownerStays, OWNER, OWNER, false);
    expect(marked.ok).toBe(true);

    const trips = await grid();
    expect(trips.find((t) => t.tripId === both)!.members).toEqual(
      unnamed([
        { userId: OWNER, role: "owner", travelling: true },
        { userId: GUEST, role: "editor", travelling: true },
      ]),
    );
    expect(trips.find((t) => t.tripId === ownerStays)!.members).toEqual(
      unnamed([
        { userId: OWNER, role: "owner", travelling: false },
        { userId: GUEST, role: "editor", travelling: true },
      ]),
    );
  });

  // M38 part 3: a card names its people, so each member carries who they are —
  // the owner from the projection and the guest from a membership row alike,
  // since both halves of the list are named in the one users read. The
  // address is never on it: a card is read by everyone on the trip.
  it("names every member by their persona, and never by their address", async () => {
    const owner = `trips-named-owner-${randomUUID()}`;
    const guest = idAvoidingColors("trips-named-guest", ["plum"]);
    signedIn.push(owner, guest);
    await upsertUser({ id: owner, email: `${owner}@example.test`, name: "Dana Reyes", image: null });
    await upsertUser({ id: guest, email: `${guest}@example.test`, name: "Sam Okafor", image: null });
    await writePreferences(owner, { displayName: "Dee", avatar: "compass", color: "plum" });
    await premium(owner);
    const tripId = await seedTrip("Named", owner);
    await join(tripId, "editor", guest, owner);
    currentUserId = guest;

    const trip = (await grid()).find((t) => t.tripId === tripId)!;
    expect(trip.members).toEqual([
      { userId: owner, role: "owner", travelling: true, name: "Dana Reyes", displayName: "Dee", avatar: "compass", color: "plum", colorShifted: false },
      // Chose no colour: their default (D3), which this id keeps clear of plum.
      { userId: guest, role: "editor", travelling: true, name: "Sam Okafor", displayName: null, avatar: null, color: defaultPersonColor(guest), colorShifted: false },
    ]);
    expect(JSON.stringify(trip)).not.toContain("@example.test");
  });

  // M38 D3: each card's colours are that trip's, resolved on the server. Two
  // members who both chose ochre: the owner keeps it, the later joiner shows
  // ochre's successor with `colorShifted`, and a member who chose nothing shows
  // their deterministic default rather than a null.
  it("resolves each trip's colour clashes, and fills a colour for a member who chose none", async () => {
    const owner = `trips-colour-owner-${randomUUID()}`;
    const clasher = `trips-colour-clasher-${randomUUID()}`;
    const unchosen = idAvoidingColors("trips-colour-unchosen", ["ochre", "rose"]);
    signedIn.push(owner, clasher, unchosen);
    for (const id of [owner, clasher, unchosen]) await upsertUser({ id, email: null, name: null, image: null });
    await writePreferences(owner, { color: "ochre" });
    await writePreferences(clasher, { color: "ochre" });
    const tripId = await seedTrip("Colours", owner);
    await join(tripId, "editor", clasher, owner);
    await join(tripId, "editor", unchosen, owner);
    currentUserId = unchosen;

    const trip = (await grid()).find((t) => t.tripId === tripId)!;
    expect(trip.members.map(({ userId, color, colorShifted }) => ({ userId, color, colorShifted }))).toEqual([
      { userId: owner, color: "ochre", colorShifted: false },
      { userId: clasher, color: "rose", colorShifted: true },
      { userId: unchosen, color: defaultPersonColor(unchosen), colorShifted: false },
    ]);
  });

  // THE security assertion (project review L3). The predicate now lives in
  // SQL precisely so this cannot regress by deleting a `.filter()`.
  it("never serves a trip the caller has no relationship to", async () => {
    const theirs = await seedTrip("Not yours");
    currentUserId = STRANGER;

    const trips = await grid();
    expect(trips.map((t) => t.tripId)).not.toContain(theirs);
    // Stronger, and the actual cross-tenant claim: a stranger sees nothing.
    expect(trips).toEqual([]);
  });

  // A pinned share link is a bearer credential served at /s/<token>, not a
  // membership — it never put the trip in anyone's grid and still does not.
  it("does not surface a trip on the strength of a share token alone", async () => {
    const theirs = await seedTrip("Pinned");
    const share = await createShare(theirs, OWNER);
    expect(share.ok).toBe(true);
    currentUserId = STRANGER;

    expect((await grid()).map((t) => t.tripId)).not.toContain(theirs);
  });

  it("still hides a deleted trip from its own owner", async () => {
    const tripId = await seedTrip("Gone");
    const deleted = await executeTripCommand({ type: "DeleteTrip", tripId }, OWNER);
    expect(deleted.ok).toBe(true);

    expect((await grid()).map((t) => t.tripId)).not.toContain(tripId);
  });
});

describe("GET /api/trips unread chat", () => {
  // M46 D5: each card says how many of its trip's messages the reader has not
  // read. Overlaid here, never on `TripSummary`, so `/v1/trips` is unchanged.
  it("gives each trip the reader's own unread count", async () => {
    const talking = await seedTrip("Talking");
    const silent = await seedTrip("Silent");
    await join(talking, "editor", GUEST);
    await join(silent, "editor", GUEST);
    await postMessage(talking, OWNER, { body: "Flights are booked" });
    await postMessage(talking, OWNER, { body: "Hotel too" });

    currentUserId = GUEST;
    const theirs = await grid();
    expect(theirs.find((t) => t.tripId === talking)!.unreadChat).toBe(2);
    expect(theirs.find((t) => t.tripId === silent)!.unreadChat).toBe(0);

    // The author's own messages are never unread to them.
    currentUserId = OWNER;
    expect((await grid()).find((t) => t.tripId === talking)!.unreadChat).toBe(0);
  });

  // An auxiliary badge must not take down the landing page: if the unread
  // read fails, Home still lists every trip, each at zero (review of PR 435).
  it("still lists every trip, at zero unread, when the unread query fails", async () => {
    const talking = await seedTrip("Talking, unreadable");
    await join(talking, "editor", GUEST);
    await postMessage(talking, OWNER, { body: "Anyone there?" });
    vi.mocked(unreadByTrip).mockRejectedValueOnce(new Error("statement timeout"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    currentUserId = GUEST;
    const theirs = await grid();
    expect(theirs.find((t) => t.tripId === talking)!.unreadChat).toBe(0);
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
  });
});

describe("GET /api/trips cost", () => {
  // PR #71 review §6: the route ran one `effectiveMembers` query per surviving
  // trip inside a Promise.all. Counting statements is the only way to pin that
  // it no longer does — an assertion on the response body cannot see it.
  it("issues a constant number of statements no matter how many trips are visible", async () => {
    const solo = `trips-cost-solo-${randomUUID()}`;
    const many = `trips-cost-many-${randomUUID()}`;

    await seedTrip("One", solo);
    for (const name of ["A", "B", "C", "D", "E"]) {
      const tripId = await seedTrip(name, many);
      await join(tripId, "viewer", solo, many);
    }

    const spy = vi.spyOn(db.$client, "query");

    // `solo` owns one trip and is a viewer on all five of `many`'s, so it is
    // SOLO's grid that has six cards and MANY's that has five — the two user
    // ids describe what each owns, not what each sees.
    currentUserId = solo;
    spy.mockClear();
    const sixCards = await grid();
    const forSixTrips = spy.mock.calls.length;

    currentUserId = many;
    spy.mockClear();
    const fiveCards = await grid();
    const forFiveTrips = spy.mock.calls.length;

    spy.mockRestore();

    expect(sixCards.length).toBe(6); // 1 owned + 5 joined as viewer
    expect(fiveCards.length).toBe(5);
    // The summaries query, then one batched read each of the granted members,
    // who is travelling, every member's persona (M38; M37 D5: in one read,
    // never per card), the unread chat counts (M46 D5), and — for each card's
    // budget line, which was a `GET /api/trips/:id` per card — the stored
    // details and the guests. Then the lapse cap's one batched Entitlements
    // read for every owner of a shared trip on the page — plan, grants and
    // subscription, three statements however many owners (KI-2026-10-05-f).
    expect(forSixTrips).toBe(10);
    expect(forFiveTrips).toBe(forSixTrips);
  });
});

// Each card's "planned of budget" line is made from `spend`, which Home used
// to get by fetching every grid trip's own detail. It has to be the figure the
// trip page shows, so it is checked against that page's own read: recosted
// for every traveller, the invited member and the guest included.
describe("GET /api/trips spend", () => {
  const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });

  async function pricedTrip(name: string, budget: number | null): Promise<string> {
    const tripId = await seedTrip(name);
    const dayId = randomUUID();
    if (budget !== null) await executeTripCommand({ type: "SetTripBudget", tripId, budget: usd(budget) }, OWNER);
    await executeTripCommand({ type: "AddDay", tripId, dayId }, OWNER);
    await executeTripCommand(
      { type: "AddActivity", tripId, activityId: randomUUID(), dayId, title: "Ramen", cost: usd(30_00) },
      OWNER,
    );
    // A backlog idea counts toward the total too, as the trip page counts it.
    await executeTripCommand(
      { type: "AddActivity", tripId, activityId: randomUUID(), title: "Onsen", cost: usd(10_00) },
      OWNER,
    );
    await join(tripId, "editor", GUEST);
    const baby = await addGuest(tripId, "Baby", OWNER);
    if (!baby.ok) throw new Error(`failed to add a guest: ${baby.error.message}`);
    return tripId;
  }

  async function tripPage(tripId: string): Promise<TripDetail> {
    const res = await GET_TRIP(new Request("http://test/x"), { params: Promise.resolve({ tripId }) });
    expect(res.status).toBe(200);
    return TripDetail.parse(((await res.json()) as { trip: unknown }).trip);
  }

  it("serves the total and budget the trip page shows, priced for members and guests", async () => {
    const tripId = await pricedTrip("Priced", 500_00);
    const page = await tripPage(tripId);
    const spend = (await grid()).find((t) => t.tripId === tripId)!.spend;

    expect(spend).toEqual({ totalMinor: tripSpend(page).total, budgetMinor: tripSpend(page).budget, currency: page.currency });
    // Three travellers — the owner, the invited editor, the guest — at 30 + 10
    // each. Pinned as a number too, so the two reads cannot agree on a wrong one.
    expect(spend).toEqual({ totalMinor: 120_00, budgetMinor: 500_00, currency: "USD" });
  });

  it("serves a null budget for a trip without one, and still its total", async () => {
    const tripId = await pricedTrip("Unbudgeted", null);
    const page = await tripPage(tripId);
    const spend = (await grid()).find((t) => t.tripId === tripId)!.spend;

    expect(spend).toEqual({ totalMinor: tripSpend(page).total, budgetMinor: null, currency: page.currency });
    expect(spend?.totalMinor).toBe(120_00);
  });

  it("serves no figures for a trip whose stored detail does not parse, and still lists it and the rest", async () => {
    const broken = await seedTrip("Broken doc");
    const fine = await pricedTrip("Fine", 500_00);
    await db
      .update(tripDetails)
      .set({ doc: { tripId: broken } as unknown as TripDetail })
      .where(eq(tripDetails.tripId, broken));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const trips = await grid();
    logged.mockRestore();
    expect(trips.find((t) => t.tripId === broken)?.spend).toBeNull();
    expect(trips.find((t) => t.tripId === fine)?.spend?.totalMinor).toBe(120_00);
  });

  // A budget line must not take the list down (PR 481 review), and a guests
  // read that fails must not leave a total recosted without them: that would
  // be 80_00 here, a wrong figure, where null is an honest missing one.
  it("still lists every trip, with no figures, when the guests read fails", async () => {
    const tripId = await pricedTrip("Guests unreadable", 500_00);
    vi.mocked(listGuestsByTrip).mockRejectedValueOnce(new Error("statement timeout"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const trips = await grid();
    logged.mockRestore();
    expect(trips.find((t) => t.tripId === tripId)?.spend).toBeNull();
  });
});

// M65 decision 7: `trip-created` is sent for a trip made from the browser, with
// the `source` the client names, stitched to the owner's distinct id.
describe("POST /api/trips sends trip-created (M65 decision 7)", () => {
  const post = (body: unknown) =>
    POST(
      new Request("http://localhost/api/trips", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  async function created(body: Record<string, unknown>) {
    vi.stubEnv("UMAMI_ID_SECRET", "trips-secret");
    const capture = captureAnalytics();
    const response = await post({ name: "Lisbon", ...body });
    await capture.flush();
    const expectedId = distinctIdFor(OWNER);
    return { response, events: capture.events, expectedId };
  }

  it.each(["blank", "picker", "playbook", "assistant"])("sends source %s as the client named it", async (source) => {
    const { response, events, expectedId } = await created({ source });
    expect(response.status).toBe(201);
    expect(events).toEqual([{ name: "trip-created", data: { source }, distinctId: expectedId }]);
  });

  it("reads a bare create as blank", async () => {
    const { events } = await created({});
    expect(events.map((event) => event.data)).toEqual([{ source: "blank" }]);
  });

  it("refuses a source the browser may not claim (import and api are the server's own)", async () => {
    const { response, events } = await created({ source: "import" });
    expect(response.status).toBe(400);
    expect(events).toEqual([]);
  });

  it("sends nothing when the create is refused as already existing", async () => {
    const tripId = randomUUID();
    await created({ tripId });
    const { response, events } = await created({ tripId });
    expect(response.status).toBe(400);
    expect(events).toEqual([]);
  });

  it("still creates the trip when Umami is unreachable", async () => {
    vi.stubEnv("UMAMI_INTERNAL_URL", "http://umami.test");
    vi.stubEnv("UMAMI_WEBSITE_ID", "test-website");
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("connect ECONNREFUSED"))));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const response = await post({ name: "Porto", source: "picker" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(response.status).toBe(201);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("trip-created not sent"));
    warn.mockRestore();
  });
});
