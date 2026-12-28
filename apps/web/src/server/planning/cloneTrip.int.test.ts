import { newPageDoc } from "@tc/contracts";
import { entitleAccounts } from "@/server/test-support/entitledAccount";
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { events, pages } from "../db/schema";
import { executeTripCommand } from "./commands";
import { getTripDetail } from "./projections";
import { executePageCommand } from "./pageCommands";
import { cloneSharedTrip, duplicateTrip } from "./cloneTrip";
import { rebuildProjections } from "./projections";
import { acceptInvite, createInvite } from "../access/invites";
import { createShare, revokeShare } from "../access/shares";

const actor = "user-1";

// Duplicate asks the access seam, whose module also holds the session wrapper;
// the actor is passed in, so no session is read.
vi.mock("../identity/auth", () => ({ auth: vi.fn(async () => null) }));

// **A pass-through, except when a test switches it on** (KI-2026-09-25-h), the
// same seam `public-api/export.int.test.ts` uses. Switched on, projecting any
// event other than a trip's genesis throws inside the transaction projecting
// it: it stands in for a dropped connection or a pool timeout after the copy's
// `CreateTrip`, and it fails a compensating `DeleteTrip` as well.
const injectProjectionFailure = vi.hoisted(() => ({ on: false }));
vi.mock("./projections", async (importOriginal) => {
  const real = await importOriginal<typeof import("./projections")>();
  return {
    ...real,
    applyTripEvents: (...args: Parameters<typeof real.applyTripEvents>) => {
      if (injectProjectionFailure.on && args[1].some((e) => e.type !== "TripCreated")) {
        return Promise.reject(new Error("Injected: projecting after the trip's genesis failed."));
      }
      return real.applyTripEvents(...args);
    },
  };
});

// No beforeEach truncation: every test mints its own randomUUID() tripId and
// every assertion below reads back through that tripId (getTripDetail,
// duplicateTrip's own result, or a pages query scoped by result.tripId) —
// see eventStore.int.test.ts's comment and docs/testing-baseline.md for the
// isolation-strategy writeup (Phase 2 Task 2.6).
describe("duplicateTrip", () => {
  it("copies planning state into a fresh stream with fresh ids", async () => {
    const tripId = randomUUID();
    const dayId = randomUUID();
    const activityId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Japan" }, actor);
    await executeTripCommand({ type: "AddDay", tripId, dayId }, actor);
    await executeTripCommand(
      { type: "AddActivity", tripId, activityId, dayId, title: "Ramen" },
      actor,
    );

    const result = await duplicateTrip(tripId, actor);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.detail.name).toBe("Japan (copy)");
    expect(result.detail.tripId).not.toBe(tripId);
    expect(result.detail.days).toHaveLength(1);
    // Fresh ids: reusing source ids across streams is the KI-1 hazard.
    expect(result.detail.days[0]!.dayId).not.toBe(dayId);
    expect(Object.keys(result.detail.activities)[0]).not.toBe(activityId);
    expect(Object.values(result.detail.activities)[0]!.title).toBe("Ramen");

    // The source is untouched.
    const source = await getTripDetail(tripId);
    expect(source!.days[0]!.dayId).toBe(dayId);
  });

  // M26 link 6c — SPEC §27: "Duplicate lands a real card named '(copy)' with
  // dates and travellers cleared — a copy is a starting point, not a
  // commitment."
  it("clears the dates but keeps the days, and takes none of the source's members", async () => {
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Japan" }, actor);
    await executeTripCommand({ type: "AddDay", tripId, dayId: randomUUID() }, actor);
    await executeTripCommand({ type: "AddDay", tripId, dayId: randomUUID() }, actor);
    await executeTripCommand(
      { type: "SetTripDates", tripId, startDate: "2027-06-01", endDate: null, newDayIds: [] },
      actor,
    );

    const result = await duplicateTrip(tripId, actor);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.detail.startDate).toBeNull();
    // The SHAPE is what was worth copying: clearing the days too would make
    // Duplicate a rename of an empty trip.
    expect(result.detail.days).toHaveLength(2);
    // The travellers half of §27's sentence, which needs no code —
    // `diff.ts` does not diff `members`, so the copy has only its owner. This
    // asserts that rather than leaving a reader to go looking for the clearing
    // code, and it fails the day membership becomes diffable.
    expect(result.detail.members.map((m) => m.userId)).toEqual([actor]);

    // The source keeps its own dates.
    const source = await getTripDetail(tripId);
    expect(source!.startDate).toBe("2027-06-01");
  });

  // M56 part 4: every trip the picker creates has a style, so a copy that
  // dropped it (or could not carry it) would lose what the assistant is told.
  it("keeps the source's pace and tags", async () => {
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Japan" }, actor);
    await executeTripCommand({ type: "SetTripStyle", tripId, pace: "slow", tags: ["museum", "beach"] }, actor);

    const result = await duplicateTrip(tripId, actor);
    expect(result.ok && { pace: result.detail.pace, tags: result.detail.tags }).toEqual({
      pace: "slow",
      tags: ["museum", "beach"],
    });
  });

  it("does not copy the source trip's pages", async () => {
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Japan" }, actor);
    await executePageCommand(
      {
        type: "CreatePage",
        tripId,
        pageId: randomUUID(),
        title: "Packing",
        context: { tripId },
        content: newPageDoc(),
      },
      actor,
    );

    const result = await duplicateTrip(tripId, actor);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Pages are a separate CRUD module (ADR-014); a duplicate copies planning
    // state only. Query the pages table directly rather than calling
    // listPages, which would lazily seed default pages on the destination
    // trip and mask "not copied" behind a false "not empty".
    const copied = await db.select().from(pages).where(eq(pages.tripId, result.tripId));
    expect(copied).toHaveLength(0);
  });

  it("refuses to duplicate a deleted trip", async () => {
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Gone" }, actor);
    await executeTripCommand({ type: "DeleteTrip", tripId }, actor);
    const result = await duplicateTrip(tripId, actor);
    expect(result.ok === false && result.error.code).toBe("trip-deleted");
  });
});

// ── M11 link 5: lineage, and cloning something that is not yours ────────────

describe("clone-with-lineage", () => {
  it("records which trip, which history point, and what it was called", async () => {
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Kyoto" }, actor);
    await executeTripCommand({ type: "AddDay", tripId, dayId: randomUUID() }, actor);

    const result = await duplicateTrip(tripId, actor);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.detail.forkedFrom).toEqual({ tripId, atSeq: 2, name: "Kyoto" });
  });

  it("leaves a trip that started from nothing with no lineage at all", async () => {
    const tripId = randomUUID();
    const created = await executeTripCommand({ type: "CreateTrip", tripId, name: "Fresh" }, actor);
    expect(created.ok && created.detail.forkedFrom).toBeNull();
  });

  // The ancestor's name is a SNAPSHOT stored in the genesis event, not a
  // lookup: the credit has to survive the original being renamed, deleted, or
  // never having been readable by whoever holds the copy.
  it("keeps the ancestor's name as it was, even after the ancestor is renamed", async () => {
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Kyoto" }, actor);
    const result = await duplicateTrip(tripId, actor);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    await executeTripCommand({ type: "SetTripName", tripId, name: "Osaka, actually" }, actor);

    const copy = await getTripDetail(result.tripId);
    expect(copy!.forkedFrom!.name).toBe("Kyoto");
  });

  it("does not inherit the ancestor's own lineage — a copy of a copy points at the copy", async () => {
    const rootId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId: rootId, name: "Root" }, actor);
    const first = await duplicateTrip(rootId, actor);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await duplicateTrip(first.tripId, actor);
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.detail.forkedFrom!.tripId).toBe(first.tripId);
    expect(second.detail.forkedFrom!.name).toBe("Root (copy)");
  });

  // Lineage lives in the genesis event, so it must survive a rebuild — the
  // thing that would otherwise quietly break AGENTS.md invariant 2.
  it("survives a projection rebuild", async () => {
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Kyoto" }, actor);
    const result = await duplicateTrip(tripId, actor);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    await rebuildProjections();

    const rebuilt = await getTripDetail(result.tripId);
    expect(rebuilt!.forkedFrom).toEqual({ tripId, atSeq: 1, name: "Kyoto" });
  });
});

describe("who may clone", () => {
  const bob = "clone-bob";

  it("lets an invited VIEWER duplicate — a copy takes nothing from the source", async () => {
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Kyoto" }, actor);
    const invite = await createInvite(tripId, actor, { email: null, role: "viewer" });
    await acceptInvite(invite.token, bob);

    const result = await duplicateTrip(tripId, bob);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // …and it is theirs, editable, because it is a new stream they created.
    expect(result.detail.members).toEqual([{ userId: bob, role: "owner", travelling: true }]);
    expect((await executeTripCommand({ type: "AddDay", tripId: result.tripId, dayId: randomUUID() }, bob)).ok).toBe(true);
  });

  // M44 (ADR-086 decision 2): a copy is a write the cloner owns, but the
  // booking in it is somebody else's credential unless they could edit it.
  it("copies a booking whole for an editor, and its provider alone for a viewer", async () => {
    const tripId = randomUUID();
    const dayId = randomUUID();
    const booking = { confirmation: "XK29QP", provider: "Opentable", url: "https://example.com/r/1" };
    // An editor under an owner on the free plan reads as a viewer (M20 link 6).
    await entitleAccounts([actor]);
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Kyoto" }, actor);
    await executeTripCommand({ type: "AddDay", tripId, dayId }, actor);
    await executeTripCommand({ type: "AddActivity", tripId, activityId: randomUUID(), dayId, title: "Dinner", booking }, actor);
    await acceptInvite((await createInvite(tripId, actor, { email: null, role: "viewer" })).token, bob);
    await acceptInvite((await createInvite(tripId, actor, { email: null, role: "editor" })).token, "clone-editor");
    const bookingOfCopy = async (who: string) => {
      const result = await duplicateTrip(tripId, who);
      if (!result.ok) throw new Error("unreachable");
      return Object.values(result.detail.activities)[0]!.booking;
    };

    expect(await bookingOfCopy("clone-editor")).toEqual(booking);
    expect(await bookingOfCopy(bob)).toEqual({ provider: "Opentable" });
    const share = await createShare(tripId, actor);
    if (!share.ok) throw new Error("unreachable");
    const fromLink = await cloneSharedTrip(share.value.token, "clone-stranger-3");
    if (!fromLink.ok) throw new Error("unreachable");
    expect(Object.values(fromLink.detail.activities)[0]!.booking).toEqual({ provider: "Opentable" });
  });

  it("still refuses a stranger", async () => {
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Kyoto" }, actor);
    const result = await duplicateTrip(tripId, "clone-stranger");
    expect(result.ok === false && result.error.code).toBe("forbidden");
  });
});

describe("cloning a share link", () => {
  const stranger = "clone-stranger-2";

  it("copies the PINNED state, not what the trip has become since", async () => {
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Kyoto" }, actor);
    await executeTripCommand({ type: "AddDay", tripId, dayId: randomUUID() }, actor);
    await executeTripCommand(
      { type: "SetTripDates", tripId, startDate: "2027-06-01", endDate: null, newDayIds: [] },
      actor,
    );
    const share = await createShare(tripId, actor);
    expect(share.ok).toBe(true);
    if (!share.ok) return;

    // The source moves on after the link is handed out.
    await executeTripCommand({ type: "AddDay", tripId, dayId: randomUUID() }, actor);
    await executeTripCommand({ type: "SetTripName", tripId, name: "Osaka" }, actor);

    const result = await cloneSharedTrip(share.value.token, stranger);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // One day, the old name — exactly what the link shows.
    expect(result.detail.days).toHaveLength(1);
    expect(result.detail.name).toBe("Kyoto (copy)");
    // **And the dates are NOT cleared here.** §27's clearing rule is about
    // Duplicate — your own trip, copied as a starting point. A share link
    // showed a particular state and its dates are part of what the holder
    // chose to take, so `cloneFrom`'s `clearDates` stays off for this caller
    // and for the demo's "Make this trip mine" (M26 link 6c).
    expect(result.detail.startDate).toBe("2027-06-01");
    expect(result.detail.forkedFrom).toEqual({ tripId, atSeq: share.value.seq, name: "Kyoto" });
  });

  it("gives the clone to whoever cloned it, editable, with the source untouched", async () => {
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Kyoto" }, actor);
    const share = await createShare(tripId, actor);
    expect(share.ok).toBe(true);
    if (!share.ok) return;

    const result = await cloneSharedTrip(share.value.token, stranger);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.detail.members).toEqual([{ userId: stranger, role: "owner", travelling: true }]);
    expect((await executeTripCommand({ type: "AddDay", tripId: result.tripId, dayId: randomUUID() }, stranger)).ok).toBe(true);
    // The stranger is still nothing to the source.
    expect((await executeTripCommand({ type: "AddDay", tripId, dayId: randomUUID() }, stranger)).ok).toBe(false);
    expect((await getTripDetail(tripId))!.days).toHaveLength(0);
  });

  it("keeps the pace and tags the link showed", async () => {
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Kyoto" }, actor);
    await executeTripCommand({ type: "SetTripStyle", tripId, pace: "packed", tags: ["show"] }, actor);
    const share = await createShare(tripId, actor);
    expect(share.ok).toBe(true);
    if (!share.ok) return;

    const result = await cloneSharedTrip(share.value.token, stranger);
    expect(result.ok && { pace: result.detail.pace, tags: result.detail.tags }).toEqual({
      pace: "packed",
      tags: ["show"],
    });
  });

  it("refuses an unknown token", async () => {
    const result = await cloneSharedTrip("nope", stranger);
    expect(result.ok === false && result.error.code).toBe("not-found");
  });

  it("refuses a link that has been turned off", async () => {
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Kyoto" }, actor);
    const share = await createShare(tripId, actor);
    expect(share.ok).toBe(true);
    if (!share.ok) return;
    await revokeShare(tripId, share.value.shareId);

    const result = await cloneSharedTrip(share.value.token, stranger);
    expect(result.ok === false && result.error.code).toBe("share-unavailable");
  });
});

// Mitchell asked for this explicitly: confirm remapping every id does not
// break referential integrity on the clone.
//
// Worth being precise about what "integrity" means here. There is no SQL
// foreign key to break — days and activities are not rows, they live inside
// the `trip_details` jsonb document and inside event payloads. The integrity
// that exists is INTRA-DOCUMENT: every activityId a day lists, and every id in
// the backlog, must be a key in `activities`; and no id may be shared with the
// trip it was copied from (the KI-1 hazard). That is what these pin.
describe("clone id remapping — referential integrity", () => {
  async function seedRichTrip(): Promise<{ tripId: string; dayIds: string[]; activityIds: string[] }> {
    const tripId = randomUUID();
    const dayIds = [randomUUID(), randomUUID()];
    const activityIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Rich" }, actor);
    for (const dayId of dayIds) await executeTripCommand({ type: "AddDay", tripId, dayId }, actor);
    // Two on day one, one on day two, one left in the backlog — so the clone
    // has to remap across all three containers, not just the easy one.
    await executeTripCommand(
      { type: "AddActivity", tripId, activityId: activityIds[0]!, dayId: dayIds[0], title: "A",
        timeWindow: { start: "09:00", end: "10:00" }, cost: { amountMinor: 500, currency: "USD" },
        booking: { confirmation: "XK29QP", provider: "Opentable" } },
      actor,
    );
    await executeTripCommand(
      { type: "AddActivity", tripId, activityId: activityIds[1]!, dayId: dayIds[0], title: "B",
        kind: "transit", mode: "train", endLocation: { name: "Osaka Station" } },
      actor,
    );
    await executeTripCommand(
      { type: "AddActivity", tripId, activityId: activityIds[2]!, dayId: dayIds[1], title: "C" },
      actor,
    );
    await executeTripCommand(
      { type: "AddActivity", tripId, activityId: activityIds[3]!, title: "D (parked)" },
      actor,
    );
    return { tripId, dayIds, activityIds };
  }

  it("every id a clone references resolves inside the clone", async () => {
    const source = await seedRichTrip();
    const result = await duplicateTrip(source.tripId, actor);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const keys = new Set(Object.keys(result.detail.activities));
    const referenced = [
      ...result.detail.days.flatMap((d) => d.activityIds),
      ...result.detail.backlog,
    ];
    // No dangling reference…
    for (const id of referenced) expect(keys.has(id), `${id} is referenced but absent`).toBe(true);
    // …and no orphan the other way: every activity is placed exactly once.
    expect([...referenced].sort()).toEqual([...keys].sort());
    expect(referenced.length).toBe(new Set(referenced).size);
  });

  it("shares no day or activity id with the trip it was copied from", async () => {
    const source = await seedRichTrip();
    const result = await duplicateTrip(source.tripId, actor);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const sourceIds = new Set([...source.dayIds, ...source.activityIds]);
    const cloneIds = [
      ...result.detail.days.map((d) => d.dayId),
      ...Object.keys(result.detail.activities),
    ];
    for (const id of cloneIds) expect(sourceIds.has(id), `${id} leaked from the source`).toBe(false);
    // The shape is preserved even though every id changed.
    expect(result.detail.days).toHaveLength(2);
    expect(result.detail.days[0]!.activityIds).toHaveLength(2);
    expect(result.detail.days[1]!.activityIds).toHaveLength(1);
    expect(result.detail.backlog).toHaveLength(1);
  });

  it("carries each stop's content across unchanged, in order", async () => {
    const source = await seedRichTrip();
    const result = await duplicateTrip(source.tripId, actor);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const titleAt = (dayIndex: number, slot: number) =>
      result.detail.activities[result.detail.days[dayIndex]!.activityIds[slot]!]!.title;
    expect([titleAt(0, 0), titleAt(0, 1), titleAt(1, 0)]).toEqual(["A", "B", "C"]);
    expect(result.detail.activities[result.detail.backlog[0]!]!.title).toBe("D (parked)");
    // Content that is NOT an id rides along untouched.
    const first = result.detail.activities[result.detail.days[0]!.activityIds[0]!]!;
    expect(first.timeWindow).toEqual({ start: "09:00", end: "10:00" });
    expect(first.cost).toEqual({ amountMinor: 500, currency: "USD" });
    expect(first.booking).toEqual({ confirmation: "XK29QP", provider: "Opentable" });
    const leg = result.detail.activities[result.detail.days[0]!.activityIds[1]!]!;
    expect(leg).toMatchObject({ mode: "train", endLocation: { name: "Osaka Station" } });
  });

  // The source is the other half of "does not break integrity".
  it("leaves the source's own ids exactly as they were", async () => {
    const source = await seedRichTrip();
    await duplicateTrip(source.tripId, actor);

    const after = (await getTripDetail(source.tripId))!;
    expect(after.days.map((d) => d.dayId)).toEqual(source.dayIds);
    expect(Object.keys(after.activities).sort()).toEqual([...source.activityIds].sort());
  });
});

// **A copy's creation and its contents are one transaction** (KI-2026-09-25-h).
// The failure lands after the copy's `CreateTrip` has been appended and
// projected, and it fails any cleanup write too, so the only thing that can
// keep a bare "<name> (copy)" out of the cloner's list is that its creation
// rolled back with the rest of it.
describe("a clone that fails after its trip was created", () => {
  it("leaves no stream at all, not even a deleted one", async () => {
    const cloner = `user-${randomUUID()}`;
    const tripId = randomUUID();
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Lisbon" }, cloner);
    await executeTripCommand({ type: "AddDay", tripId, dayId: randomUUID() }, cloner);
    const streamsOf = async () =>
      [...new Set((await db.select().from(events).where(eq(events.actorId, cloner))).map((e) => e.streamId))];
    const before = await streamsOf();

    injectProjectionFailure.on = true;
    try {
      await expect(duplicateTrip(tripId, cloner)).rejects.toThrow("Injected");
    } finally {
      injectProjectionFailure.on = false;
    }

    expect(await streamsOf()).toEqual(before);
  });
});
