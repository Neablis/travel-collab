import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SavedDay, TripDetail } from "@tc/contracts";
import { db } from "../db/client";
import { tripDetails } from "../db/schema";
import { executeTripCommand } from "../planning/commands";
import { getTripDetail } from "../planning/projections";
import { readStreamHeadSeq } from "../planning/eventStore";
import { saveDay } from "../library/savedDays";
import { grantMembership } from "./members";
import { addGuest, updateGuest } from "./guests";
import { acceptInvite, createInvite } from "./invites";
import { entitleAccounts } from "@/server/test-support/entitledAccount";

const OWNER = "trip-access-owner";
const STRANGER = "trip-access-stranger";
const GUEST = "trip-access-guest";

let currentUserId = OWNER;

vi.mock("../identity/auth", () => ({
  auth: vi.fn(async () => (currentUserId ? { user: { id: currentUserId } } : null)),
}));

const { requireTripAccess, withEffectiveMembers } = await import("./trip-access");
const { GET: GET_TRIP } = await import("@/app/api/trips/[tripId]/route");
const { GET: GET_HISTORY } = await import("@/app/api/trips/[tripId]/history/route");
const { GET: GET_ACCESS } = await import("@/app/api/trips/[tripId]/access/route");
const { GET: GET_GLOBALS } = await import("@/app/api/trips/[tripId]/globals/route");
const { GET: GET_PAGES } = await import("@/app/api/trips/[tripId]/pages/route");
const { GET: GET_HISTORY_AT } = await import("@/app/api/trips/[tripId]/history/[seq]/route");
const { GET: GET_EVENTS } = await import("@/app/api/trips/[tripId]/events/route");
const { GET: GET_WEATHER } = await import("@/app/api/trips/[tripId]/weather/route");
const { GET: GET_PAGE } = await import("@/app/api/trips/[tripId]/pages/[pageId]/route");
const { POST: POST_COMMAND } = await import("@/app/api/trips/[tripId]/commands/route");
const { POST: POST_BATCH } = await import("@/app/api/trips/[tripId]/commands/batch/route");
const { POST: POST_DUPLICATE } = await import("@/app/api/trips/[tripId]/duplicate/route");

// No DB truncation: every test seeds its own randomUUID() trip and reads back
// through it — the convention the sibling route int tests use.
async function seedDay(): Promise<{ tripId: string; dayId: string }> {
  const tripId = randomUUID();
  const dayId = randomUUID();
  await executeTripCommand({ type: "CreateTrip", tripId, name: "Access" }, OWNER);
  await executeTripCommand({ type: "AddDay", tripId, dayId }, OWNER);
  await executeTripCommand(
    { type: "AddActivity", tripId, activityId: randomUUID(), dayId, title: "Ramen" },
    OWNER,
  );
  return { tripId, dayId };
}

type RawDoc = Record<string, unknown> & { activities: Record<string, Record<string, unknown>> };

/**
 * Age the stored projection back to what a doc written before M18 (and before
 * lineage) actually looks like on disk: no `kind`, no `tags`, no `forkedFrom`
 * key at all. Rewriting the row is the only faithful way to get one — a doc is
 * re-written only when its trip next changes, so the real rows in this shape
 * are the ones nobody has touched since.
 */
async function ageDocToPreM18(tripId: string): Promise<void> {
  const rows = await db.select().from(tripDetails).where(eq(tripDetails.tripId, tripId));
  const doc = JSON.parse(JSON.stringify(rows[0]!.doc)) as RawDoc;
  for (const activity of Object.values(doc.activities)) {
    delete activity.kind;
    delete activity.tags;
  }
  delete doc.forkedFrom;
  await db
    .update(tripDetails)
    // The column is `$type<TripDetail>()`, which is precisely the lie under
    // test: what is stored has never been parsed.
    .set({ doc: doc as unknown as TripDetail })
    .where(eq(tripDetails.tripId, tripId));
}

/** Rewrite the stored doc so it no longer parses (KI-2026-10-28-c). */
async function breakStoredDoc(
  tripId: string,
  change: (doc: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  const [row] = await db.select().from(tripDetails).where(eq(tripDetails.tripId, tripId));
  await db
    .update(tripDetails)
    .set({ doc: change(row!.doc as unknown as Record<string, unknown>) as unknown as TripDetail })
    .where(eq(tripDetails.tripId, tripId));
}

/** The status `requireTripAccess` refuses `userId` a viewer read of a trip with. */
async function readStatusFor(tripId: string, userId: string): Promise<number> {
  currentUserId = userId;
  const access = await requireTripAccess(tripId, "viewer");
  if (!("error" in access)) throw new Error(`${userId} should not have read a malformed trip`);
  return access.error.status;
}

// **M20 link 6: this suite's trip owner has to be able to collaborate.**
// Seeding a trip by command mints no `users` row, and `entitlementsFor` reads a
// session with no row as bare `free` — so without this the owner's granted
// members cap to `viewer` on read and `POST /invites` refuses with 402. All of
// that is the gate working; this suite is about access, not entitlements.
beforeAll(async () => {
  await entitleAccounts([OWNER]);
});

beforeEach(() => {
  currentUserId = OWNER;
});

describe("requireTripAccess", () => {
  it("still answers the ordinary case with the effective member list", async () => {
    const { tripId } = await seedDay();
    const access = await requireTripAccess(tripId, "viewer");
    if ("error" in access) throw new Error(`expected access, got ${access.error.status}`);
    expect(access.userId).toBe(OWNER);
    expect(access.role).toBe("owner");
    expect(access.detail.tripId).toBe(tripId);
    expect(access.detail.members).toEqual([{ userId: OWNER, role: "owner", travelling: true }]);
  });

  // KI-2026-09-05-x. `trip_details.trip_id` is a uuid column, so a path segment
  // that is not one used to reach Postgres and come back as `22P02 invalid
  // input syntax for type uuid` — a throw out of the seam, which every
  // trip-scoped route turned into a 500 and the board rendered as the literal
  // words "Internal Server Error".
  //
  // 404 and not 400 on purpose: a mistyped shared link and a link to a trip
  // that no longer exists are the same fact to the person holding it, and the
  // seam already refuses to let a caller tell "no such trip" from "not yours".
  //
  // Asserted at BOTH ranks because they take different paths out of the
  // function — `viewer` is the demo trip's rank, so a regression that put the
  // check behind the demo branch would still pass one of them.
  it.each(["viewer", "editor"] as const)(
    "404s a tripId that is not a uuid, rather than throwing (minimum: %s)",
    async (minimum) => {
      const access = await requireTripAccess("not-a-uuid", minimum);
      if (!("error" in access)) throw new Error("a malformed id should not grant access");
      expect(access.error.status).toBe(404);
    },
  );

  it("403s a stranger", async () => {
    const { tripId } = await seedDay();
    currentUserId = STRANGER;
    const access = await requireTripAccess(tripId, "viewer");
    if (!("error" in access)) throw new Error("a stranger should not have access");
    expect(access.error.status).toBe(403);
  });

  // KI-2026-10-28-c: the stored doc's parse threw before membership was asked,
  // so a stranger was told `malformed-trip` (500) where a missing id is 404 and
  // a healthy trip 403 — confirming the trip exists. Members, from the log and
  // granted, still learn their trip is broken.
  it("403s a stranger to a trip whose stored doc will not parse, and 500s its members", async () => {
    const { tripId } = await seedDay();
    const member = `trip-access-member-${randomUUID().slice(0, 8)}`;
    await grantMembership(db, { tripId, userId: member, role: "viewer", invitedBy: OWNER, now: new Date().toISOString() });
    await breakStoredDoc(tripId, (doc) => ({ ...doc, name: 7 }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await readStatusFor(tripId, STRANGER)).toBe(403);
      expect(await readStatusFor(tripId, OWNER)).toBe(500);
      expect(await readStatusFor(tripId, member)).toBe(500);
    } finally {
      errors.mockRestore();
    }
  });

  // The members of a broken doc are read entry by entry: one that is not a
  // `TripMember` is dropped, never trusted or thrown on (a `null` read as a
  // member is a TypeError, which is not the parse failure and leaves as a 500).
  it("reads a broken doc's members entry by entry, keeping only the valid ones", async () => {
    const { tripId } = await seedDay();
    await breakStoredDoc(tripId, (doc) => ({
      ...doc,
      name: 7,
      members: [null, { userId: 42, role: "boss" }, { userId: OWNER, role: "owner" }],
    }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await readStatusFor(tripId, STRANGER)).toBe(403);
      expect(await readStatusFor(tripId, OWNER)).toBe(500);
    } finally {
      errors.mockRestore();
    }
  });

  // With no readable member list nobody can be shown to be the log's owner, so
  // the owner is answered as anyone else is: told nothing (the safe direction).
  it("403s even the owner of a broken doc whose member list is missing", async () => {
    const { tripId } = await seedDay();
    await breakStoredDoc(tripId, (doc) => ({ ...doc, name: 7, members: undefined }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await readStatusFor(tripId, OWNER)).toBe(403);
    } finally {
      errors.mockRestore();
    }
  });

  // PR #71 review §2. `getTripDetail` returns the stored doc RAW, so typing it
  // `TripDetail` without parsing was a claim nothing checked — the defaults
  // that make a pre-M18 doc legal only exist inside a parse.
  it("supplies the contract's defaults for a doc written before the fields existed", async () => {
    const { tripId } = await seedDay();
    await ageDocToPreM18(tripId);

    const access = await requireTripAccess(tripId, "viewer");
    if ("error" in access) throw new Error(`expected access, got ${access.error.status}`);
    const activities = Object.values(access.detail.activities);
    expect(activities).toHaveLength(1);
    expect(activities[0]!.kind).toBe("planned");
    expect(activities[0]!.tags).toEqual([]);
    expect(access.detail.forkedFrom).toBeNull();
  });

  // The confirmed 500: "Keep this day" on a pre-M18 trip inserted the library
  // row, THEN threw at `SavedDay.parse` because `stopsForDay` had copied
  // `undefined` into a required `SavedStop.kind` — leaving the user a 500 and
  // an orphaned, contract-violating row. This is the route's exact sequence
  // (requireTripAccess → saveDay → SavedDay.parse), one layer down.
  it("lets a day from a pre-M18 trip be kept, as a contract-valid saved day", async () => {
    const { tripId, dayId } = await seedDay();
    await ageDocToPreM18(tripId);

    const access = await requireTripAccess(tripId, "viewer");
    if ("error" in access) throw new Error(`expected access, got ${access.error.status}`);
    const saved = await saveDay({ name: "A kept day", dayIds: [dayId] }, access.detail, OWNER);
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(() => SavedDay.parse(saved.value)).not.toThrow();
    expect(saved.value.stops).toEqual([
      expect.objectContaining({ title: "Ramen", kind: "planned", tags: [] }),
    ]);
  });
});

// `POST /api/trips/:id/duplicate` read the source with `getTripDetail` before
// its own membership check, so a stranger got 404 for a missing trip, 403 for a
// healthy one and an unhandled throw for a broken one (KI-2026-10-28-c, PR 632).
describe("duplicating a trip whose stored doc will not parse", () => {
  const duplicate = (tripId: string) =>
    POST_DUPLICATE(new Request(`http://localhost/api/trips/${tripId}/duplicate`, { method: "POST" }), {
      params: Promise.resolve({ tripId }),
    });

  it("answers a stranger as for a healthy trip, and the owner that it is broken", async () => {
    const { tripId: healthy } = await seedDay();
    const { tripId: broken } = await seedDay();
    await breakStoredDoc(broken, (doc) => ({ ...doc, name: 7 }));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      currentUserId = STRANGER;
      const toHealthy = await duplicate(healthy);
      const toBroken = await duplicate(broken);
      expect(toBroken.status).toBe(toHealthy.status);
      expect(await toBroken.json()).toEqual(await toHealthy.json());
      currentUserId = OWNER;
      expect((await duplicate(broken)).status).toBe(500);
    } finally {
      errors.mockRestore();
    }
  });
});

// KI-74. The sibling declared one function below `requireTripAccess`, carrying
// the defect the parse there was added to fix: `withEffectiveMembers` spreads
// whatever it was handed and calls the result a `TripDetail`. Its parameter
// being typed `TripDetail` is not the guarantee it looks like — the raw
// `trip_details.doc` was typed exactly that way for eight milestones and every
// consumer inherited the lie. These are the callers the entry says it never had.
describe("withEffectiveMembers", () => {
  it("supplies the contract's defaults for a doc written before the fields existed", async () => {
    const { tripId } = await seedDay();
    await ageDocToPreM18(tripId);

    // Exactly the way a caller reaches it: the raw projection, typed
    // `TripDetail` by `getTripDetail`'s signature and parsed by nothing.
    const raw = await getTripDetail(tripId);
    if (raw === null) throw new Error("the seeded trip has no projection");

    const detail = await withEffectiveMembers(raw);
    const activities = Object.values(detail.activities);
    expect(activities).toHaveLength(1);
    expect(activities[0]!.kind).toBe("planned");
    expect(activities[0]!.tags).toEqual([]);
    expect(detail.forkedFrom).toBeNull();
  });

  it("still overlays the granted members onto the projected ones", async () => {
    const { tripId } = await seedDay();
    await grantMembership(db, {
      tripId,
      userId: GUEST,
      role: "editor",
      invitedBy: OWNER,
      now: new Date().toISOString(),
    });
    const raw = await getTripDetail(tripId);
    if (raw === null) throw new Error("the seeded trip has no projection");

    const detail = await withEffectiveMembers(raw);
    expect(detail.members).toEqual([
      { userId: OWNER, role: "owner", travelling: true },
      { userId: GUEST, role: "editor", travelling: true },
    ]);
  });
});

// **M38 decision 4: a pending invite's token opens no trip read.** It used to
// (M27 D12, *Have a look first*): `x-invite-token` made the caller a synthetic
// viewer, and the trip reads answered with the whole `TripDetail` — stop costs
// and all, which D4 says an invitee may not see before accepting. The look
// screen draws `GET /api/invites/:token/preview` now, and the header is
// retired. Its name is spelled out here because nothing in `src` names it any
// more, and a client still sending it must be answered as if it had not.
const RETIRED_INVITE_HEADER = "x-invite-token";

describe("a pending invite's token opens no trip read", () => {
  // Every trip read the retired viewer reached. A path with a segment past
  // `:tripId` gets a well-formed one, so were the token to open the read, the
  // answer would be a 200 or that read's own 404, not the refusal asserted below.
  type Read = (request: Request, tripId: string) => Promise<Response>;
  const at = <T extends object>(tripId: string, rest: T) => ({ params: Promise.resolve({ tripId, ...rest }) });
  const getTrip: Read = (r, id) => GET_TRIP(r, at(id, {}));
  const reads: [string, Read][] = [
    ["GET /api/trips/:id", getTrip],
    ["GET /api/trips/:id/history", (r, id) => GET_HISTORY(r, at(id, {}))],
    ["GET /api/trips/:id/history/:seq", (r, id) => GET_HISTORY_AT(r, at(id, { seq: "1" }))],
    ["GET /api/trips/:id/events", (r, id) => GET_EVENTS(r, at(id, {}))],
    ["GET /api/trips/:id/access", (r, id) => GET_ACCESS(r, at(id, {}))],
    ["GET /api/trips/:id/globals", (r, id) => GET_GLOBALS(r, at(id, {}))],
    ["GET /api/trips/:id/weather", (r, id) => GET_WEATHER(r, at(id, {}))],
    ["GET /api/trips/:id/pages", (r, id) => GET_PAGES(r, at(id, {}))],
    ["GET /api/trips/:id/pages/:pageId", (r, id) => GET_PAGE(r, at(id, { pageId: randomUUID() }))],
  ];

  async function statusOf(handler: Read, tripId: string, headers: Record<string, string> = {}): Promise<number> {
    // `after` is what the events read requires; the others ignore it.
    const response = await handler(new Request("http://test/x?after=0", { headers }), tripId);
    return response.status;
  }

  for (const [name, handler] of reads) {
    it(`${name} refuses a signed-out caller holding the token exactly as one without`, async () => {
      const { tripId } = await seedDay();
      const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
      currentUserId = "";

      const withToken = await statusOf(handler, tripId, { [RETIRED_INVITE_HEADER]: invite.token });
      const without = await statusOf(handler, tripId);
      expect(without).toBe(401);
      expect(withToken).toBe(without);
    });

    it(`${name} refuses a signed-in stranger holding the token exactly as one without`, async () => {
      const { tripId } = await seedDay();
      const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
      currentUserId = STRANGER;

      const withToken = await statusOf(handler, tripId, { [RETIRED_INVITE_HEADER]: invite.token });
      const without = await statusOf(handler, tripId);
      expect(without).toBe(403);
      expect(withToken).toBe(without);
    });
  }

  // The token still works for what it is for: accepting it is how the invitee
  // gets in. It just no longer stands in for a membership before that.
  it("leaves the invite pending and acceptable, and the trip readable once accepted", async () => {
    const { tripId } = await seedDay();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "viewer" });
    currentUserId = "";
    expect(await statusOf(getTrip, tripId, { [RETIRED_INVITE_HEADER]: invite.token })).toBe(401);

    expect((await acceptInvite(invite.token, GUEST)).ok).toBe(true);
    currentUserId = GUEST;
    expect(await statusOf(getTrip, tripId)).toBe(200);
  });
});

// ADR-060 decision 4: a price is per person, a stop nobody picked is priced
// for everyone on the trip, and who is on the trip is not in the planning log.
// So the totals follow the EFFECTIVE members at read time — a join changes
// them with no event — while the stored projection keeps the log's answer
// (invariant 2).
describe("a trip's totals follow its members at read time", () => {
  it("doubles a nobody-picked stop's total when a second member joins, with no event", async () => {
    const tripId = randomUUID();
    const dayId = randomUUID();
    const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Per person" }, OWNER);
    await executeTripCommand({ type: "SetTripBudget", tripId, budget: usd(100_00) }, OWNER);
    await executeTripCommand({ type: "AddDay", tripId, dayId }, OWNER);
    await executeTripCommand(
      { type: "AddActivity", tripId, activityId: randomUUID(), dayId, title: "Ramen", cost: usd(30_00) },
      OWNER,
    );
    const params = { params: Promise.resolve({ tripId }) };
    const read = async () => {
      const res = await GET_TRIP(new Request("http://test/x"), params);
      expect(res.status).toBe(200);
      return TripDetail.parse(((await res.json()) as { trip: unknown }).trip);
    };

    const solo = await read();
    expect([solo.tripCostTotal, solo.days[0]!.costSubtotal, solo.budgetRemaining]).toEqual([30_00, 30_00, 70_00]);
    const head = await readStreamHeadSeq(db, tripId);

    await grantMembership(db, { tripId, userId: GUEST, role: "editor", invitedBy: OWNER, now: new Date().toISOString() });

    const pair = await read();
    expect(pair.members).toHaveLength(2);
    expect([pair.tripCostTotal, pair.days[0]!.costSubtotal, pair.budgetRemaining]).toEqual([60_00, 60_00, 40_00]);
    expect(await readStreamHeadSeq(db, tripId), "a join is not a planning event").toBe(head);
    // The stored projection is the log's answer and is left alone.
    expect((await getTripDetail(tripId))!.tripCostTotal).toBe(30_00);

    // A command's response is the same overlay, so the board does not flick
    // back to the log's total after an edit.
    const write = await POST_COMMAND(
      new Request("http://test/x", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "SetTripName", tripId, name: "Per person, two" }),
      }),
      params,
    );
    expect(write.status).toBe(200);
    expect(TripDetail.parse(((await write.json()) as { detail: unknown }).detail).tripCostTotal).toBe(60_00);
  });

  // Guests spec P2: a named traveller with no account counts toward
  // per-person cost. Adding the guest changes the read's totals with no
  // event — the same read-time overlay the members take — and marking the
  // guest not travelling moves them back.
  it("counts a travelling guest in a nobody-picked stop's total, with no event", async () => {
    const tripId = randomUUID();
    const dayId = randomUUID();
    const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Per person" }, OWNER);
    await executeTripCommand({ type: "AddDay", tripId, dayId }, OWNER);
    await executeTripCommand(
      { type: "AddActivity", tripId, activityId: randomUUID(), dayId, title: "Ramen", cost: usd(30_00) },
      OWNER,
    );
    const params = { params: Promise.resolve({ tripId }) };
    const read = async () => {
      const res = await GET_TRIP(new Request("http://test/x"), params);
      expect(res.status).toBe(200);
      return TripDetail.parse(((await res.json()) as { trip: unknown }).trip);
    };

    expect((await read()).tripCostTotal).toBe(30_00);

    const added = await addGuest(tripId, "Baby", OWNER);
    expect(added.ok).toBe(true);
    const guestId = added.ok ? added.value.guestId : "";
    const head = await readStreamHeadSeq(db, tripId);

    const withGuest = await read();
    expect(withGuest.tripCostTotal).toBe(60_00);
    expect(withGuest.days[0]!.costSubtotal).toBe(60_00);
    expect(await readStreamHeadSeq(db, tripId), "adding a guest is not a planning event").toBe(head);
    // The stored projection is the log's answer and is left alone.
    expect((await getTripDetail(tripId))!.tripCostTotal).toBe(30_00);

    const toggled = await updateGuest(tripId, guestId, { travelling: false }, OWNER);
    expect(toggled.ok).toBe(true);
    expect((await read()).tripCostTotal).toBe(30_00);
  });

  // #314: a suggester who joined to advise doubled the per-person total. A
  // stop nobody picked is priced for the TRAVELLERS (travellers spec D1), so
  // someone who joins not travelling moves nothing — not the read, not a
  // command's response, and not the over-budget conflict the decider judges a
  // dismissal against.
  it("leaves a nobody-picked stop's total alone when a second member joins not travelling", async () => {
    const tripId = randomUUID();
    const dayId = randomUUID();
    const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Advised" }, OWNER);
    await executeTripCommand({ type: "SetTripBudget", tripId, budget: usd(50_00) }, OWNER);
    await executeTripCommand({ type: "AddDay", tripId, dayId }, OWNER);
    await executeTripCommand(
      { type: "AddActivity", tripId, activityId: randomUUID(), dayId, title: "Ramen", cost: usd(30_00) },
      OWNER,
    );
    const params = { params: Promise.resolve({ tripId }) };
    const read = async () => {
      const res = await GET_TRIP(new Request("http://test/x"), params);
      expect(res.status).toBe(200);
      return TripDetail.parse(((await res.json()) as { trip: unknown }).trip);
    };
    const post = (body: unknown) =>
      POST_COMMAND(
        new Request("http://test/x", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        params,
      );

    // Not travelling by the owner's choice: the preset for every role is travelling.
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor", travelling: false });
    expect((await acceptInvite(invite.token, GUEST)).ok).toBe(true);

    const pair = await read();
    expect(pair.members.find((m) => m.userId === GUEST)).toMatchObject({ travelling: false });
    expect([pair.tripCostTotal, pair.days[0]!.costSubtotal, pair.budgetRemaining]).toEqual([30_00, 30_00, 20_00]);
    expect(pair.conflicts.filter((c) => c.kind === "over-budget")).toEqual([]);

    const write = await post({ type: "SetTripName", tripId, name: "Advised, still one" });
    expect(write.status).toBe(200);
    expect(TripDetail.parse(((await write.json()) as { detail: unknown }).detail).tripCostTotal).toBe(30_00);

    // Charged for two, the trip would be over (60 > 50) and this would pass.
    const dismiss = await post({ type: "DismissConflict", tripId, conflictId: `over-budget:${tripId}` });
    expect([dismiss.status, ((await dismiss.json()) as { code: string }).code]).toEqual([400, "conflict-not-found"]);
  });

  // The over-budget conflict reads the same total, so it follows the members
  // too. Without this the join below showed the banner and a negative
  // `budgetRemaining`, and the board showed no conflict at all.
  it("raises the over-budget conflict when a join pushes the total past the budget, with no event", async () => {
    const tripId = randomUUID();
    const dayId = randomUUID();
    const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Over by two" }, OWNER);
    await executeTripCommand({ type: "SetTripBudget", tripId, budget: usd(50_00) }, OWNER);
    await executeTripCommand({ type: "AddDay", tripId, dayId }, OWNER);
    await executeTripCommand(
      { type: "AddActivity", tripId, activityId: randomUUID(), dayId, title: "Ramen", cost: usd(30_00) },
      OWNER,
    );
    const read = async () => {
      const res = await GET_TRIP(new Request("http://test/x"), { params: Promise.resolve({ tripId }) });
      expect(res.status).toBe(200);
      return TripDetail.parse(((await res.json()) as { trip: unknown }).trip);
    };
    const overBudget = (d: TripDetail) => d.conflicts.filter((c) => c.kind === "over-budget");

    const solo = await read();
    expect([solo.budgetRemaining, overBudget(solo)]).toEqual([20_00, []]);
    const head = await readStreamHeadSeq(db, tripId);

    await grantMembership(db, { tripId, userId: GUEST, role: "editor", invitedBy: OWNER, now: new Date().toISOString() });

    const pair = await read();
    expect(pair.budgetRemaining).toBe(-10_00);
    expect(overBudget(pair)).toEqual([
      expect.objectContaining({
        id: `over-budget:${tripId}`,
        description: "Trip total (60.00 USD) exceeds the budget (50.00 USD) by 10.00 USD.",
      }),
    ]);
    expect(await readStreamHeadSeq(db, tripId), "a join is not a planning event").toBe(head);
    // The stored projection is the log's one-member answer: within budget.
    expect(overBudget((await getTripDetail(tripId))!)).toEqual([]);
  });

  // PR #289 review: the decider judged the conflict for the log's members while
  // the reader showed it for the effective ones. So the conflict the person can
  // see was refused as `conflict-not-found`, and a dismissal made any other way
  // lapsed on the next unrelated command. Both doors — the single command and
  // the batch — have to hand the decider the reader's count.
  it("dismisses a conflict only the members raise, and keeps it dismissed across the next edit", async () => {
    const tripId = randomUUID();
    const dayId = randomUUID();
    const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Dismissed by two" }, OWNER);
    await executeTripCommand({ type: "SetTripBudget", tripId, budget: usd(50_00) }, OWNER);
    await executeTripCommand({ type: "AddDay", tripId, dayId }, OWNER);
    await executeTripCommand(
      { type: "AddActivity", tripId, activityId: randomUUID(), dayId, title: "Ramen", cost: usd(30_00) },
      OWNER,
    );
    await grantMembership(db, { tripId, userId: GUEST, role: "editor", invitedBy: OWNER, now: new Date().toISOString() });
    const params = { params: Promise.resolve({ tripId }) };
    const post = (route: typeof POST_COMMAND, body: unknown) =>
      route(
        new Request("http://test/x", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        params,
      );
    const conflictId = `over-budget:${tripId}`;

    const dismiss = await post(POST_COMMAND, { type: "DismissConflict", tripId, conflictId });
    expect(dismiss.status, JSON.stringify(await dismiss.clone().json())).toBe(200);

    const rename = await post(POST_BATCH, { commands: [{ type: "SetTripName", tripId, name: "Still over" }] });
    expect(rename.status).toBe(200);

    const res = await GET_TRIP(new Request("http://test/x"), params);
    const after = TripDetail.parse(((await res.json()) as { trip: unknown }).trip);
    expect(after.conflicts.map((c) => c.id)).toContain(conflictId);
    expect(after.dismissedConflictIds).toEqual([conflictId]);
  });
});

// M44 (ADR-086 decision 2): a booking's code is for editors and owners. The
// member read is where a viewer would otherwise get it.
describe("a booking on a member's trip read", () => {
  const booking = { confirmation: "XK29QP", provider: "Opentable", url: "https://example.com/r/1" };

  async function bookedTrip(): Promise<string> {
    const { tripId, dayId } = await seedDay();
    await executeTripCommand(
      { type: "AddActivity", tripId, activityId: randomUUID(), dayId, title: "Dinner", booking },
      OWNER,
    );
    return tripId;
  }

  async function bookingsSeenBy(userId: string, tripId: string): Promise<unknown[]> {
    currentUserId = userId;
    const res = await GET_TRIP(new Request("http://test/x"), { params: Promise.resolve({ tripId }) });
    expect(res.status).toBe(200);
    const trip = TripDetail.parse(((await res.json()) as { trip: unknown }).trip);
    return Object.values(trip.activities).flatMap((a) => (a.booking ? [a.booking] : []));
  }

  async function memberOf(tripId: string, role: "viewer" | "suggester" | "editor"): Promise<string> {
    const userId = `${GUEST}-booking-${role}-${randomUUID().slice(0, 8)}`;
    await grantMembership(db, { tripId, userId, role, invitedBy: OWNER, now: new Date().toISOString() });
    return userId;
  }

  it("is whole for the owner and an editor, and the provider alone for a viewer", async () => {
    const tripId = await bookedTrip();
    const viewer = await memberOf(tripId, "viewer");
    const editor = await memberOf(tripId, "editor");

    expect(await bookingsSeenBy(OWNER, tripId)).toEqual([booking]);
    expect(await bookingsSeenBy(editor, tripId)).toEqual([booking]);
    expect(await bookingsSeenBy(viewer, tripId)).toEqual([{ provider: "Opentable" }]);
  });

  // A suggester ranks below an editor; the rule is by rank, but nothing else
  // reads as one.
  it("gives a suggester the provider alone", async () => {
    const tripId = await bookedTrip();
    expect(await bookingsSeenBy(await memberOf(tripId, "suggester"), tripId)).toEqual([{ provider: "Opentable" }]);
  });

  // A viewer must still see that the stop is booked, as the assistant says.
  it("shows a viewer a code-only stop as booked, with no provider", async () => {
    const { tripId, dayId } = await seedDay();
    await executeTripCommand(
      { type: "AddActivity", tripId, activityId: randomUUID(), dayId, title: "Hotel", booking: { confirmation: "ZZ99" } },
      OWNER,
    );
    const seen = await bookingsSeenBy(await memberOf(tripId, "viewer"), tripId);
    expect(seen).toEqual([{ provider: null }]);
  });

  // The live read is not the only road to a stop: the events poll ships the
  // raw ActivityAdded payload, and a viewer reads it too.
  it("is kept out of a viewer's events poll, and left whole in an editor's", async () => {
    const tripId = await bookedTrip();
    const viewer = await memberOf(tripId, "viewer");
    const editor = await memberOf(tripId, "editor");
    const poll = async (userId: string) => {
      currentUserId = userId;
      const res = await GET_EVENTS(new Request("http://test/x?after=0"), { params: Promise.resolve({ tripId }) });
      expect(res.status).toBe(200);
      return res.text();
    };

    const asViewer = await poll(viewer);
    expect(asViewer).toContain("Dinner");
    expect(asViewer).not.toContain("XK29QP");
    expect(asViewer).not.toContain("example.com/r/1");
    expect(await poll(editor)).toContain("XK29QP");
  });

  // ActivityUpdated carries the whole stop, booking included, so the poll
  // redacts it as it does ActivityAdded.
  it("is kept out of a viewer's events poll after an edit to the booked stop", async () => {
    const { tripId, dayId } = await seedDay();
    const activityId = randomUUID();
    await executeTripCommand({ type: "AddActivity", tripId, activityId, dayId, title: "Dinner", booking }, OWNER);
    const before = await readStreamHeadSeq(db, tripId);
    await executeTripCommand({ type: "UpdateActivity", tripId, activityId, title: "Late dinner" }, OWNER);
    currentUserId = await memberOf(tripId, "viewer");
    const res = await GET_EVENTS(new Request(`http://test/x?after=${before}`), { params: Promise.resolve({ tripId }) });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Late dinner");
    expect(body).not.toContain("XK29QP");
  });

  it("is kept out of a viewer's replay of the trip at a revision", async () => {
    const tripId = await bookedTrip();
    const viewer = await memberOf(tripId, "viewer");
    const seq = String(await readStreamHeadSeq(db, tripId));
    currentUserId = viewer;
    const res = await GET_HISTORY_AT(new Request("http://test/x"), { params: Promise.resolve({ tripId, seq }) });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Opentable");
    expect(body).not.toContain("XK29QP");
    expect(body).not.toContain("example.com/r/1");
  });
});
