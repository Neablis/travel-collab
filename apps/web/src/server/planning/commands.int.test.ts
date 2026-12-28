import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { decideTripCommand, evolveTrip, foldEnvelopes } from "@tc/domain";
import { db } from "../db/client";
import { events, tripDetails, tripSummaries } from "../db/schema";
import { executeTripCommand, executeTripCommandBatch, executeTripCreation } from "./commands";
import { appendToStream, readStream } from "./eventStore";
import { recordReceipts } from "./commandReceipts";
import { getTripDetail, rebuildProjections } from "./projections";

const exec = (command: object, actorId = "user-1") => executeTripCommand(command, actorId);

async function seedBoard() {
  const tripId = randomUUID();
  const dayA = randomUUID();
  const dayB = randomUUID();
  const colosseum = randomUUID();
  const vatican = randomUUID();
  await exec({ type: "CreateTrip", tripId, name: "Rome 2027" });
  await exec({ type: "AddDay", tripId, dayId: dayA });
  await exec({ type: "AddDay", tripId, dayId: dayB });
  await exec({
    type: "AddActivity",
    tripId,
    activityId: colosseum,
    title: "Colosseum",
    timeWindow: { start: "09:00", end: "11:00" },
    location: { name: "Rome", lat: 41.8902, lng: 12.4922 },
  });
  await exec({
    type: "AddActivity",
    tripId,
    activityId: vatican,
    title: "Vatican Museums",
    timeWindow: { start: "10:00", end: "12:00" },
  });
  return { tripId, dayA, dayB, colosseum, vatican };
}

// The `beforeEach` that deleted every row of trip_details, trip_summaries and
// events is gone (KI-89, the same defect KI-69 fixed in six sibling files).
// Every trip id below is minted per test, so each assertion filters to the rows
// the test itself wrote instead of counting the whole database — which is what
// the truncation was really propping up.
describe("executeTripCommand", () => {
  it("appends TripCreated with the actor and updates both projections", async () => {
    // A decoy trip nobody asserts about, standing in for a concurrent run or a
    // developer's own data. It is the regression guard for KI-89: the scoped
    // counts below stay 1 only while they are scoped, and the decoy's rows
    // survive to the end of the test only while nothing truncates.
    const decoyTripId = randomUUID();
    await exec({ type: "CreateTrip", tripId: decoyTripId, name: "Someone else's trip" });

    const tripId = randomUUID();
    const result = await exec({ type: "CreateTrip", tripId, name: "Rome 2027" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.tripId).toBe(tripId);

    const eventRows = await db.select().from(events).where(eq(events.streamId, tripId));
    expect(eventRows).toHaveLength(1);
    expect(eventRows[0]!.actorId).toBe("user-1");

    expect(await db.select().from(tripSummaries).where(eq(tripSummaries.tripId, tripId))).toHaveLength(1);
    const detail = await getTripDetail(tripId);
    expect(detail).toMatchObject({ tripId, name: "Rome 2027", days: [], backlog: [], conflicts: [] });

    expect(await db.select().from(events).where(eq(events.streamId, decoyTripId))).toHaveLength(1);
    expect(await db.select().from(tripSummaries).where(eq(tripSummaries.tripId, decoyTripId))).toHaveLength(1);
  });

  it("returns the authoritative detail + history on success", async () => {
    const tripId = randomUUID();
    await exec({ type: "CreateTrip", tripId, name: "Rome 2027" });
    const dayId = randomUUID();
    const result = await exec({ type: "AddDay", tripId, dayId });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.detail.days).toHaveLength(1);
    expect(result.history.entries[0]?.description).toBe("Added Day 1");
  });

  it("rejects a duplicate tripId with a typed error", async () => {
    const tripId = randomUUID();
    await exec({ type: "CreateTrip", tripId, name: "Rome 2027" });
    const second = await exec({ type: "CreateTrip", tripId, name: "Rome again" });
    expect(second).toEqual({
      ok: false,
      error: { code: "trip-already-exists", message: "A trip with this id already exists." },
    });
  });

  it("rejects invalid input via the contract schema", async () => {
    const result = await exec({ type: "CreateTrip", tripId: "not-a-uuid", name: "" });
    expect(result.ok).toBe(false);
  });

  it("rejects a non-member via the AccessPolicy seam", async () => {
    const { tripId } = await seedBoard();
    const result = await exec({ type: "AddDay", tripId, dayId: randomUUID() }, "user-2");
    expect(result).toEqual({
      ok: false,
      error: { code: "forbidden", message: "Not a member of this trip." },
    });
  });

  // `owner` is the only role anything mints (TripCreated), so the owner-only
  // commands have to stay reachable for the creator — and the role has to
  // survive the trip_summaries/trip_details jsonb round trip, since the next
  // command's authorization reads it back out of the folded stream.
  it("mints the creator as owner and keeps owner-only commands reachable", async () => {
    const { tripId } = await seedBoard();
    expect((await getTripDetail(tripId))?.members).toEqual([{ userId: "user-1", role: "owner" }]);
    const summary = await db.select().from(tripSummaries).where(eq(tripSummaries.tripId, tripId));
    expect(summary[0]?.members).toEqual([{ userId: "user-1", role: "owner" }]);
    expect((await exec({ type: "DeleteTrip", tripId })).ok).toBe(true);
    expect((await exec({ type: "RestoreTrip", tripId })).ok).toBe(true);
    await rebuildProjections();
    expect((await getTripDetail(tripId))?.members).toEqual([{ userId: "user-1", role: "owner" }]);
  });

  it("runs the board flow; conflicts are data and never block the write", async () => {
    const { tripId, dayA, dayB, colosseum, vatican } = await seedBoard();

    await exec({ type: "MoveActivity", tripId, activityId: colosseum, toDayId: dayA, position: 0 });
    const overlapping = await exec({ type: "MoveActivity", tripId, activityId: vatican, toDayId: dayA, position: 1 });
    expect(overlapping.ok).toBe(true); // the write succeeded despite creating a conflict

    let detail = await getTripDetail(tripId);
    expect(detail?.days).toEqual([
      { dayId: dayA, activityIds: [colosseum, vatican], date: null, costSubtotal: 0 },
      { dayId: dayB, activityIds: [], date: null, costSubtotal: 0 },
    ]);
    expect(detail?.conflicts).toHaveLength(1);
    expect(detail?.conflicts[0]).toMatchObject({
      kind: "time-overlap",
      severity: "warn",
      subjects: [colosseum, vatican].sort(),
    });

    // resolving by moving away clears the conflict
    await exec({ type: "MoveActivity", tripId, activityId: vatican, toDayId: dayB, position: 0 });
    detail = await getTripDetail(tripId);
    expect(detail?.conflicts).toEqual([]);
  });

  it("flags impossible geography for far-apart same-day activities", async () => {
    const { tripId, dayA, colosseum } = await seedBoard();
    const met = randomUUID();
    await exec({
      type: "AddActivity",
      tripId,
      activityId: met,
      title: "The Met",
      dayId: dayA,
      location: { name: "New York", lat: 40.7794, lng: -73.9632 },
    });
    await exec({ type: "MoveActivity", tripId, activityId: colosseum, toDayId: dayA, position: 0 });
    const detail = await getTripDetail(tripId);
    expect(detail?.conflicts.some((c) => c.kind === "impossible-geography")).toBe(true);
  });

  it("supports the display-only start date", async () => {
    const { tripId } = await seedBoard();
    await exec({ type: "SetTripStartDate", tripId, startDate: "2027-05-01" });
    expect((await getTripDetail(tripId))?.startDate).toBe("2027-05-01");
    await exec({ type: "SetTripStartDate", tripId, startDate: null });
    expect((await getTripDetail(tripId))?.startDate).toBeNull();
  });

  it("undo → redo → revert flow through the one pipeline", async () => {
    const tripId = randomUUID();
    const dayId = randomUUID();
    const activityId = randomUUID();
    const run = (input: unknown) => executeTripCommand(input, "int-user");
    expect((await run({ type: "CreateTrip", tripId, name: "History trip" })).ok).toBe(true);
    expect((await run({ type: "AddDay", tripId, dayId })).ok).toBe(true);
    expect((await run({ type: "AddActivity", tripId, activityId, dayId, title: "Colosseum" })).ok).toBe(true);

    expect((await run({ type: "UndoLastChange", tripId })).ok).toBe(true);
    expect((await getTripDetail(tripId))?.activities[activityId]).toBeUndefined();

    expect((await run({ type: "RedoChange", tripId })).ok).toBe(true);
    expect((await getTripDetail(tripId))?.activities[activityId]).toBeDefined();

    expect((await run({ type: "RevertToState", tripId, toSeq: 1 })).ok).toBe(true);
    const reverted = await getTripDetail(tripId);
    expect(reverted?.days).toEqual([]);
    expect(Object.keys(reverted?.activities ?? {})).toEqual([]);

    const noop = await run({ type: "RevertToState", tripId, toSeq: 1 });
    expect(noop.ok).toBe(false);
    if (!noop.ok) expect(noop.error.code).toBe("already-at-that-state");
  });

  it("dismissal persists through the projection and is revertible", async () => {
    const tripId = randomUUID();
    const dayId = randomUUID();
    const run = (input: unknown) => executeTripCommand(input, "int-user");
    await run({ type: "CreateTrip", tripId, name: "Dismiss trip" });
    await run({ type: "AddDay", tripId, dayId });
    await run({ type: "AddActivity", tripId, activityId: randomUUID(), dayId, title: "A", timeWindow: { start: "09:00", end: "11:00" } });
    await run({ type: "AddActivity", tripId, activityId: randomUUID(), dayId, title: "B", timeWindow: { start: "10:00", end: "12:00" } });
    const conflicted = await getTripDetail(tripId);
    const conflictId = conflicted?.conflicts[0]?.id;
    expect(conflictId).toBeDefined();
    expect((await run({ type: "DismissConflict", tripId, conflictId })).ok).toBe(true);
    expect((await getTripDetail(tripId))?.dismissedConflictIds).toEqual([conflictId]);
    expect((await run({ type: "UndoLastChange", tripId })).ok).toBe(true);
    expect((await getTripDetail(tripId))?.dismissedConflictIds).toEqual([]);
  });

  it("a history command racing a concurrent write serializes or returns the typed conflict", async () => {
    const tripId = randomUUID();
    const run = (input: unknown) => executeTripCommand(input, "int-user");
    await run({ type: "CreateTrip", tripId, name: "Race trip" });
    await run({ type: "AddDay", tripId, dayId: randomUUID() });
    const [undo, add] = await Promise.all([
      run({ type: "UndoLastChange", tripId }),
      run({ type: "AddDay", tripId, dayId: randomUUID() }),
    ]);
    const failures = [undo, add].filter((r) => !r.ok);
    for (const f of failures) {
      if (!f.ok) expect(f.error.code).toBe("concurrency-conflict");
    }
    // Whatever interleaving happened, the store must be consistent:
    const detail = await getTripDetail(tripId);
    expect(detail).not.toBeNull();
  });

  it("GOLDEN: rebuild from the log equals the live projections", async () => {
    const first = await seedBoard();
    const second = await seedBoard();
    await exec({
      type: "MoveActivity",
      tripId: second.tripId,
      activityId: second.vatican,
      toDayId: second.dayA,
      position: 0,
    });

    const conflictedSecond = await getTripDetail(second.tripId);
    const conflictIdSecond = conflictedSecond?.conflicts[0]?.id;
    if (conflictIdSecond !== undefined) {
      await exec({ type: "DismissConflict", tripId: second.tripId, conflictId: conflictIdSecond });
    }
    await exec({ type: "UndoLastChange", tripId: second.tripId });
    await exec({ type: "RedoChange", tripId: second.tripId });
    await exec({ type: "RevertToState", tripId: second.tripId, toSeq: 1 });

    // Scoped to this test's two trips (KI-89). Unscoped, this compared every
    // row of both projection tables before and after the rebuild, which held
    // only because the truncation guaranteed those were the only rows.
    // `rebuildProjections()` itself is still database-wide — that is a property
    // of the function under test, not something the test can scope away — so
    // the rebuild below still re-projects every trip in the log; only the
    // comparison is narrowed. The length assertions keep that honest: a
    // filtered comparison of two empty arrays would pass while proving nothing.
    const tripIds = [first.tripId, second.tripId];
    const summariesOfThisTest = () =>
      db.select().from(tripSummaries).where(inArray(tripSummaries.tripId, tripIds)).orderBy(asc(tripSummaries.tripId));
    const detailsOfThisTest = () =>
      db.select().from(tripDetails).where(inArray(tripDetails.tripId, tripIds)).orderBy(asc(tripDetails.tripId));

    const liveSummaries = await summariesOfThisTest();
    const liveDetails = await detailsOfThisTest();
    expect(liveSummaries).toHaveLength(2);
    expect(liveDetails).toHaveLength(2);

    await rebuildProjections();

    const rebuiltSummaries = await summariesOfThisTest();
    const rebuiltDetails = await detailsOfThisTest();

    const normalize = (rows: typeof liveSummaries) =>
      rows.map((r) => ({ ...r, createdAt: new Date(r.createdAt).toISOString() }));
    expect(normalize(rebuiltSummaries)).toEqual(normalize(liveSummaries));
    expect(rebuiltDetails).toEqual(liveDetails);
  });
});

// Same truncating `beforeEach`, removed on the same grounds (KI-89). Nothing in
// this block ever asserted over a whole table — every test here reads back
// through its own `tripId` — so it needed no other change.
describe("executeTripCommandBatch", () => {
  it("appends a batch of commands as ONE history entry", async () => {
    const tripId = randomUUID();
    await exec({ type: "CreateTrip", tripId, name: "Batch trip" });
    const result = await executeTripCommandBatch(
      [
        { type: "AddDay", tripId, dayId: randomUUID() },
        { type: "AddDay", tripId, dayId: randomUUID() },
      ],
      "user-1",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.detail.days).toHaveLength(2);
    // one entry for the batch, plus the creation entry
    const userEntries = result.history.entries.filter((e) => e.origin.kind === "user");
    expect(userEntries).toHaveLength(2);
    expect(userEntries[0]?.description).toBe("Added Day 1; Added Day 2");
  });

  it("is all-or-nothing — a later invalid command appends nothing", async () => {
    const tripId = randomUUID();
    await exec({ type: "CreateTrip", tripId, name: "Batch trip" });
    const before = await getTripDetail(tripId);
    const result = await executeTripCommandBatch(
      [
        { type: "AddDay", tripId, dayId: randomUUID() },
        { type: "RemoveDay", tripId, dayId: randomUUID() }, // ghost day
      ],
      "user-1",
    );
    expect(result.ok).toBe(false);
    const after = await getTripDetail(tripId);
    expect(after?.days).toEqual(before?.days); // unchanged
  });

  it("rejects a non-member via the AccessPolicy seam", async () => {
    const { tripId } = await seedBoard();
    const result = await executeTripCommandBatch(
      [{ type: "AddDay", tripId, dayId: randomUUID() }],
      "user-2",
    );
    expect(result).toEqual({
      ok: false,
      error: { code: "forbidden", message: "Not a member of this trip." },
    });
  });

  it("rejects commands that target different trips", async () => {
    const tripId = randomUUID();
    const otherTripId = randomUUID();
    await exec({ type: "CreateTrip", tripId, name: "Batch trip" });
    const result = await executeTripCommandBatch(
      [
        { type: "AddDay", tripId, dayId: randomUUID() },
        { type: "AddDay", tripId: otherTripId, dayId: randomUUID() },
      ],
      "user-1",
    );
    expect(result.ok).toBe(false);
  });

  it("skips a no-op sub-command instead of aborting the batch", async () => {
    const tripId = randomUUID();
    await exec({ type: "CreateTrip", tripId, name: "No-op batch trip" }); // defaults currency USD
    const dayId = randomUUID();
    const result = await executeTripCommandBatch(
      [
        { type: "SetTripCurrency", tripId, currency: "USD" }, // no-op: already USD
        { type: "AddDay", tripId, dayId },
      ],
      "user-1",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.detail.days).toHaveLength(1); // the AddDay applied despite the no-op
  });

  it("rejects a batch that is entirely no-ops", async () => {
    const tripId = randomUUID();
    await exec({ type: "CreateTrip", tripId, name: "All no-op trip" });
    const result = await executeTripCommandBatch(
      [{ type: "SetTripCurrency", tripId, currency: "USD" }],
      "user-1",
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected rejection");
    expect(result.error.code).toBe("no-op");
  });
});

// KI-2026-09-19-b / -f. The genesis and its follow-up are one transaction, so a
// follow-up refusal leaves no stream at all — the property a compensating
// `DeleteTrip` could only approximate (it left a created-then-deleted stream,
// and a live empty trip whenever it failed as well).
describe("executeTripCreation", () => {
  const streamOf = (tripId: string) => db.select().from(events).where(eq(events.streamId, tripId));

  it("creates the trip and applies the follow-up as two history entries", async () => {
    const tripId = randomUUID();
    const result = await executeTripCreation(
      { type: "CreateTrip", tripId, name: "Imported" },
      [
        { type: "AddDay", tripId, dayId: randomUUID() },
        { type: "AddDay", tripId, dayId: randomUUID() },
      ],
      "user-1",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.detail.days).toHaveLength(2);
    expect(result.detail.members).toEqual([expect.objectContaining({ userId: "user-1", role: "owner" })]);
    // The same history two separate writes produced: creation, then the import.
    expect(result.history.entries.map((e) => e.description)).toEqual([
      "Added Day 1; Added Day 2",
      expect.stringContaining("Imported"),
    ]);
    expect(new Set((await streamOf(tripId)).map((e) => e.batchId)).size).toBe(2);
  });

  it("rolls the creation back when the follow-up is refused", async () => {
    const tripId = randomUUID();
    const result = await executeTripCreation(
      { type: "CreateTrip", tripId, name: "Never was" },
      [
        { type: "AddDay", tripId, dayId: randomUUID() },
        { type: "RemoveDay", tripId, dayId: randomUUID() }, // ghost day
      ],
      "user-1",
    );
    expect(result.ok).toBe(false);
    expect(await streamOf(tripId)).toEqual([]);
    expect(await getTripDetail(tripId)).toBeNull();
    const summary = await db.select().from(tripSummaries).where(eq(tripSummaries.tripId, tripId));
    expect(summary).toEqual([]);
  });

  it("refuses a follow-up aimed at another trip, and writes nothing", async () => {
    const tripId = randomUUID();
    const { tripId: other } = await seedBoard();
    const result = await executeTripCreation(
      { type: "CreateTrip", tripId, name: "Hijack" },
      [{ type: "AddDay", tripId: other, dayId: randomUUID() }],
      "user-1",
    );
    expect(result.ok).toBe(false);
    expect(await streamOf(tripId)).toEqual([]);
  });

  it("refuses a CreateTrip onto an existing trip, and touches it not at all", async () => {
    const { tripId } = await seedBoard();
    const before = await streamOf(tripId);
    const result = await executeTripCreation(
      { type: "CreateTrip", tripId, name: "Again" },
      [{ type: "AddDay", tripId, dayId: randomUUID() }],
      "user-2",
    );
    expect(result.ok).toBe(false);
    expect(await streamOf(tripId)).toHaveLength(before.length);
  });
});

// KI-5 residual race #1. A page's unload flush (one keepalive batch, no
// `expectedSeq`) reaching the server while the command in flight ahead of it is
// still inside its transaction: both read the same head, both insert the same
// seq, and the second inserter waits on `events_stream_seq` and then loses.
// The in-flight command is stood in for by a transaction that appends a real
// AddDay and then stays open until the test lets it go — the window CI's slower
// runner opened by itself.
describe("executeTripCommandBatch racing an uncommitted append on the same stream (KI-5)", () => {
  async function holdAppend(tripId: string) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let appended!: (pid: number) => void;
    const holding = new Promise<number>((resolve) => (appended = resolve));
    const done = db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      const history = await readStream(tx, tripId);
      const decision = decideTripCommand(
        foldEnvelopes(history),
        { type: "AddDay", tripId, dayId: randomUUID() },
        { actorId: "user-1" },
      );
      if (!decision.ok) throw new Error(decision.rejection.message);
      const result = await appendToStream(tx, {
        streamId: tripId,
        expectedSeq: history.length,
        events: decision.events,
        actorId: "user-1",
        occurredAt: new Date().toISOString(),
        batchId: randomUUID(),
        origin: { kind: "user" },
      });
      if (!result.ok) throw new Error("the held append should own the head");
      appended(rows[0]!.pid);
      await released;
    });
    const pid = await holding;
    return { release, done, pid };
  }

  // Resolves once another backend is queued behind `pid` — i.e. the racing
  // batch has read the old head, decided, and is waiting at its insert.
  async function blockedBehind(pid: number) {
    for (;;) {
      const { rows } = await db.execute<{ n: number }>(
        sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`,
      );
      if (rows[0]!.n > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async function seqsOf(tripId: string) {
    const rows = await db
      .select({ seq: events.seq })
      .from(events)
      .where(eq(events.streamId, tripId))
      .orderBy(asc(events.seq));
    return rows.map((r) => r.seq);
  }

  it("a batch with no precondition lands after the concurrent append instead of being refused", async () => {
    const tripId = randomUUID();
    await exec({ type: "CreateTrip", tripId, name: "Unload flush race" });
    const held = await holdAppend(tripId);

    const flushedDays = [randomUUID(), randomUUID()];
    const flush = executeTripCommandBatch(
      flushedDays.map((dayId) => ({ type: "AddDay", tripId, dayId })),
      "user-1",
    );
    await blockedBehind(held.pid);
    held.release();
    await held.done;

    const result = await flush;
    // The refusal itself, not just `ok: false`, is what a red run should show.
    expect(result.ok ? "applied" : result.error).toBe("applied");
    if (!result.ok) return;
    // The held command first, then the flushed units in the order they were sent.
    expect(result.detail.days.map((d) => d.dayId).slice(1)).toEqual(flushedDays);
    expect(await seqsOf(tripId)).toEqual([1, 2, 3, 4]);
    expect((await getTripDetail(tripId))?.days).toHaveLength(3);
  });

  it("a batch WITH an expectedSeq precondition is still refused by the same race", async () => {
    const tripId = randomUUID();
    await exec({ type: "CreateTrip", tripId, name: "Pinned race" });
    const held = await holdAppend(tripId);

    const pinned = executeTripCommandBatch(
      [{ type: "AddDay", tripId, dayId: randomUUID() }],
      "user-1",
      undefined,
      { expectedSeq: 1 },
    );
    await blockedBehind(held.pid);
    held.release();
    await held.done;

    const result = await pinned;
    // Refused by the append it lost, not by a re-run's precondition check (which
    // would carry `currentSeq`): a pinned batch is never decided a second time.
    expect(result).toEqual({
      ok: false,
      error: { code: "concurrency-conflict", message: "Someone else changed this trip. Retry." },
    });
    expect(await seqsOf(tripId)).toEqual([1, 2]);
  });
});

// ADR-066: a client unit carries a key, and a unit already on the trip's
// receipts is never applied again. Each case is one of KI-5's unload-flush
// orderings: the page's own send and its `pagehide` flush both carrying the
// unit in flight, and which of them lands first.
describe("keyed units (ADR-066, KI-5)", () => {
  // A transaction that appends `dayIds` as AddDays and records `keys`, then
  // stays open until released: the unit in flight, or a flush, mid-commit.
  async function holdKeyedAppend(tripId: string, dayIds: string[], keys: string[]) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let appended!: (pid: number) => void;
    const holding = new Promise<number>((resolve) => (appended = resolve));
    const done = db.transaction(async (tx) => {
      const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      const history = await readStream(tx, tripId);
      let state = foldEnvelopes(history);
      const decided = [];
      for (const dayId of dayIds) {
        const decision = decideTripCommand(state, { type: "AddDay", tripId, dayId }, { actorId: "user-1" });
        if (!decision.ok) throw new Error(decision.rejection.message);
        for (const e of decision.events) state = evolveTrip(state, e);
        decided.push(...decision.events);
      }
      const result = await appendToStream(tx, {
        streamId: tripId,
        expectedSeq: history.length,
        events: decided,
        actorId: "user-1",
        occurredAt: new Date().toISOString(),
        batchId: randomUUID(),
        origin: { kind: "user" },
      });
      if (!result.ok) throw new Error("the held append should own the head");
      if (!(await recordReceipts(tx, tripId, keys))) throw new Error("the held receipts should be first");
      appended(rows[0]!.pid);
      await released;
    });
    const pid = await holding;
    return { release, done, pid };
  }

  async function blockedBehind(pid: number) {
    for (;;) {
      const { rows } = await db.execute<{ n: number }>(
        sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`,
      );
      if (rows[0]!.n > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async function seqsOf(tripId: string) {
    const rows = await db.select({ seq: events.seq }).from(events).where(eq(events.streamId, tripId)).orderBy(asc(events.seq));
    return rows.map((r) => r.seq);
  }

  async function newTrip() {
    const tripId = randomUUID();
    await exec({ type: "CreateTrip", tripId, name: "Keyed units" });
    return tripId;
  }

  const addDay = (tripId: string, dayId: string) => ({ type: "AddDay", tripId, dayId }) as const;
  const flush = (tripId: string, units: { key: string; dayId: string }[]) =>
    executeTripCommandBatch(
      units.map((u) => addDay(tripId, u.dayId)),
      "user-1",
      undefined,
      { units: units.map((u) => ({ key: u.key, size: 1 })) },
    );

  it("a single command sent twice with the same key is applied once, and the second answers with the trip", async () => {
    const tripId = await newTrip();
    const key = randomUUID();
    const dayId = randomUUID();
    const first = await executeTripCommand(addDay(tripId, dayId), "user-1", { idempotencyKey: key });
    const again = await executeTripCommand(addDay(tripId, dayId), "user-1", { idempotencyKey: key });
    expect(first.ok).toBe(true);
    // Without the receipt: `day-already-exists`.
    expect(again.ok ? "applied" : again.error).toBe("applied");
    if (again.ok) expect(again.detail.days.map((d) => d.dayId)).toEqual([dayId]);
    expect(await seqsOf(tripId)).toEqual([1, 2]);
  });

  it("a flush carrying the head the server already applied skips it and applies the units behind it", async () => {
    // KI-5's 2026-09-25 CI red, by keys rather than by the client guessing: the
    // head's request reached the server, its response did not reach the page.
    const tripId = await newTrip();
    const head = { key: randomUUID(), dayId: randomUUID() };
    const behind = [{ key: randomUUID(), dayId: randomUUID() }, { key: randomUUID(), dayId: randomUUID() }];
    await executeTripCommand(addDay(tripId, head.dayId), "user-1", { idempotencyKey: head.key });

    const result = await flush(tripId, [head, ...behind]);
    expect(result.ok ? "applied" : result.error).toBe("applied");
    if (result.ok) expect(result.detail.days.map((d) => d.dayId)).toEqual([head.dayId, ...behind.map((u) => u.dayId)]);
    expect(await seqsOf(tripId)).toEqual([1, 2, 3, 4]);
  });

  it("a flush of units that are all applied already answers with the trip and appends nothing", async () => {
    const tripId = await newTrip();
    const units = [{ key: randomUUID(), dayId: randomUUID() }];
    expect((await flush(tripId, units)).ok).toBe(true);
    const again = await flush(tripId, units);
    expect(again.ok ? "applied" : again.error).toBe("applied");
    expect(await seqsOf(tripId)).toEqual([1, 2]);
  });

  it("a flush racing the head's still-open transaction waits, then leaves the head out (residual 1)", async () => {
    const tripId = await newTrip();
    const head = { key: randomUUID(), dayId: randomUUID() };
    const behind = { key: randomUUID(), dayId: randomUUID() };
    const held = await holdKeyedAppend(tripId, [head.dayId], [head.key]);

    const racing = flush(tripId, [head, behind]);
    await blockedBehind(held.pid);
    held.release();
    await held.done;

    const result = await racing;
    expect(result.ok ? "applied" : result.error).toBe("applied");
    if (result.ok) expect(result.detail.days.map((d) => d.dayId)).toEqual([head.dayId, behind.dayId]);
    expect(await seqsOf(tripId)).toEqual([1, 2, 3]);
  });

  it("a flush that overtakes a head that never arrived applies the head first, and the late head is answered, not re-applied (residual 2)", async () => {
    const tripId = await newTrip();
    const head = { key: randomUUID(), dayId: randomUUID() };
    const behind = { key: randomUUID(), dayId: randomUUID() };

    const flushed = await flush(tripId, [head, behind]);
    expect(flushed.ok).toBe(true);
    if (flushed.ok) expect(flushed.detail.days.map((d) => d.dayId)).toEqual([head.dayId, behind.dayId]);

    const late = await executeTripCommand(addDay(tripId, head.dayId), "user-1", { idempotencyKey: head.key });
    expect(late.ok ? "applied" : late.error).toBe("applied");
    expect(await seqsOf(tripId)).toEqual([1, 2, 3]);
  });

  it("a head whose append loses to a flush that already carried it is answered as applied (residual 1, rarer ordering)", async () => {
    const tripId = await newTrip();
    const head = { key: randomUUID(), dayId: randomUUID() };
    const behind = { key: randomUUID(), dayId: randomUUID() };
    // The flush is the one mid-commit, and it carries the head.
    const held = await holdKeyedAppend(tripId, [head.dayId, behind.dayId], [head.key, behind.key]);

    const racing = executeTripCommand(addDay(tripId, head.dayId), "user-1", { idempotencyKey: head.key });
    await blockedBehind(held.pid);
    held.release();
    await held.done;

    const result = await racing;
    // Before ADR-066: `concurrency-conflict`, to a page that is gone.
    expect(result.ok ? "applied" : result.error).toBe("applied");
    if (result.ok) expect(result.detail.days.map((d) => d.dayId)).toEqual([head.dayId, behind.dayId]);
    expect(await seqsOf(tripId)).toEqual([1, 2, 3]);
  });

  it("a keyed head that loses its race to someone else's write is still refused, never decided again", async () => {
    const tripId = await newTrip();
    const held = await holdKeyedAppend(tripId, [randomUUID()], [randomUUID()]);
    const racing = executeTripCommand(addDay(tripId, randomUUID()), "user-1", { idempotencyKey: randomUUID() });
    await blockedBehind(held.pid);
    held.release();
    await held.done;
    const result = await racing;
    expect(result.ok ? "applied" : result.error.code).toBe("concurrency-conflict");
    expect(await seqsOf(tripId)).toEqual([1, 2]);
  });

  it("refuses units that do not partition the commands, or repeat a key", async () => {
    const tripId = await newTrip();
    const commands = [addDay(tripId, randomUUID()), addDay(tripId, randomUUID())];
    const short = await executeTripCommandBatch(commands, "user-1", undefined, { units: [{ key: "a", size: 1 }] });
    const repeated = await executeTripCommandBatch(commands, "user-1", undefined, {
      units: [{ key: "a", size: 1 }, { key: "a", size: 1 }],
    });
    expect(short.ok ? "applied" : short.error.code).toBe("invalid-command");
    expect(repeated.ok ? "applied" : repeated.error.code).toBe("invalid-command");
    expect(await seqsOf(tripId)).toEqual([1]);
  });
});

// PR #345's review of ADR-066: a refused unit no longer sinks the flush, and a
// keyed no-op is answered from its receipt.
describe("keyed units: refusals and no-ops (ADR-066)", () => {
  async function newTrip() {
    const tripId = randomUUID();
    await exec({ type: "CreateTrip", tripId, name: "Keyed refusals" });
    return tripId;
  }

  it("a unit the domain refuses is left out, and the units behind it are still applied", async () => {
    // The unload flush carries the unit in flight; if the server is refusing
    // it, the edits behind it must not be lost with it.
    const tripId = await newTrip();
    const behind = randomUUID();
    const result = await executeTripCommandBatch(
      [{ type: "RemoveDay", tripId, dayId: randomUUID() }, { type: "AddDay", tripId, dayId: behind }],
      "user-1",
      undefined,
      { units: [{ key: randomUUID(), size: 1 }, { key: randomUUID(), size: 1 }] },
    );
    expect(result.ok ? result.detail.days.map((d) => d.dayId) : result.error).toEqual([behind]);
  });

  it("a unit is atomic within itself: one refused command refuses its whole unit", async () => {
    const tripId = await newTrip();
    const inRefusedUnit = randomUUID();
    const behind = randomUUID();
    const result = await executeTripCommandBatch(
      [
        { type: "AddDay", tripId, dayId: inRefusedUnit },
        { type: "RemoveDay", tripId, dayId: randomUUID() },
        { type: "AddDay", tripId, dayId: behind },
      ],
      "user-1",
      undefined,
      { units: [{ key: randomUUID(), size: 2 }, { key: randomUUID(), size: 1 }] },
    );
    expect(result.ok ? result.detail.days.map((d) => d.dayId) : result.error).toEqual([behind]);
  });

  it("a keyed batch whose every unit is refused answers with the first refusal", async () => {
    const tripId = await newTrip();
    const result = await executeTripCommandBatch(
      [{ type: "RemoveDay", tripId, dayId: randomUUID() }],
      "user-1",
      undefined,
      { units: [{ key: randomUUID(), size: 1 }] },
    );
    expect(result.ok ? "applied" : result.error.code).toBe("day-not-found");
  });

  it("a keyed no-op is recorded: a resend after the trip moved is answered, not decided again", async () => {
    const tripId = await newTrip();
    const key = randomUUID();
    const sameName = { type: "SetTripName", tripId, name: "Keyed refusals" } as const;
    const first = await executeTripCommand(sameName, "user-1", { idempotencyKey: key });
    expect(first.ok ? "applied" : first.error.code).toBe("no-op");
    await exec({ type: "SetTripName", tripId, name: "Renamed by someone else" });

    const resent = await executeTripCommand(sameName, "user-1", { idempotencyKey: key });
    expect(resent.ok ? resent.detail.name : resent.error).toBe("Renamed by someone else");
  });

  it("a keyed no-op unit in a batch is recorded the same way", async () => {
    const tripId = await newTrip();
    const unit = { key: randomUUID(), size: 1 };
    const sameName = { type: "SetTripName", tripId, name: "Keyed refusals" } as const;
    const first = await executeTripCommandBatch([sameName], "user-1", undefined, { units: [unit] });
    expect(first.ok ? "applied" : first.error.code).toBe("no-op");
    await exec({ type: "SetTripName", tripId, name: "Renamed by someone else" });

    const resent = await executeTripCommandBatch([sameName], "user-1", undefined, { units: [unit] });
    expect(resent.ok ? resent.detail.name : resent.error).toBe("Renamed by someone else");
  });
});
