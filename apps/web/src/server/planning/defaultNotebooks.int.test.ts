// The trip's default notebooks: add the missing ones, reset one, undo a reset
// (Mitchell, 2026-09-27; owner only). Against real Postgres, because each of
// these is a claim about the log and the projection together: the rows that
// come back, the events that went in, and what folding those events recovers.
//
// No beforeEach truncation: every test mints its own trip, as the sibling
// suites do (`pages.int.test.ts`).
import { newPageDoc, PageDoc, SYSTEM_ACTOR_ID } from "@tc/contracts";
import { foldPages } from "@tc/domain";
import { DEFAULT_TEMPLATES, OVERVIEW_TEMPLATE } from "@tc/pages";
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { executeTripCommand } from "./commands";
import { appendToStream, readStream } from "./eventStore";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { events, pages } from "../db/schema";
import { applyPageEvents, rebuildProjections } from "./projections";
import { db } from "../db/client";
import { listPages } from "./pages";
import { tripPagesView } from "./tripViews";
import { tripAccessFor } from "../access/trip-access";
import { grantMembership } from "../access/members";
import { entitleAccounts } from "../test-support/entitledAccount";
import {
  addMissingDefaultPages,
  executePageCommand,
  resetPageToDefault,
  restorePageVersion,
} from "./pageCommands";

// The index read's access check reaches the session module, which this file
// never asks: every reader here is named directly (`tripAccessFor`).
vi.mock("@/server/identity/auth", () => ({ auth: vi.fn(async () => null) }));

const docWith = (text: string) => ({
  ...newPageDoc(),
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

async function tripOwnedBy(ownerId: string) {
  const tripId = randomUUID();
  const created = await executeTripCommand({ type: "CreateTrip", tripId, name: "Lisbon 2028" }, ownerId);
  expect(created.ok).toBe(true);
  return tripId;
}

const owner = () => `owner-${randomUUID()}`;

// A seed that is not the Overview, by its template rather than by its words.
const A_SEED = DEFAULT_TEMPLATES.at(-1)!.title;

describe("addMissingDefaultPages", () => {
  // A trip made before a seed existed, simulated the way it looks from here: a
  // seed the trip does not have. Deleted through the command, so the row and
  // the log agree about its absence.
  it("adds only the missing seeds, leaves the others untouched, and is idempotent", async () => {
    const ownerId = owner();
    const tripId = await tripOwnedBy(ownerId);
    const seeded = await listPages(tripId);
    const gone = seeded.find((p) => p.title === A_SEED)!;
    const kept = seeded.filter((p) => p.id !== gone.id);
    expect((await executePageCommand({ type: "DeletePage", tripId, pageId: gone.id }, ownerId)).ok).toBe(true);
    // An edit to a seed that is NOT missing, so "untouched" means something.
    const overview = kept.find((p) => p.kind === "overview")!;
    expect((await executePageCommand({ type: "EditPage", tripId, pageId: overview.id, content: docWith("ours") }, ownerId)).ok).toBe(true);
    const before = await listPages(tripId);

    const added = await addMissingDefaultPages(tripId, ownerId);
    expect(added.ok).toBe(true);

    const after = await listPages(tripId);
    expect(after.map((p) => p.seedKey).sort()).toEqual(DEFAULT_TEMPLATES.map((t) => t.key).sort());
    // The survivors are the same rows, same ids, not re-seeded.
    for (const page of before) expect(after.find((p) => p.id === page.id)).toEqual(page);
    // Back under the id it had, so every link to it still resolves — the
    // Overview's card above all, which a fresh id left saying "this notebook
    // was deleted" (walk on the reset PR, 2026-09-27).
    const back = after.find((p) => p.title === A_SEED)!;
    expect(back.id).toBe(gone.id);
    expect(back.actorId).toBe(SYSTEM_ACTOR_ID);

    // Again: nothing missing, nothing written — not even an event.
    const head = (await readStream(db, tripId)).length;
    const again = await addMissingDefaultPages(tripId, ownerId);
    expect(again.ok && again.seq).toBe(null);
    expect((await listPages(tripId)).length).toBe(after.length);
    expect((await readStream(db, tripId)).length).toBe(head);
  });
});

// M52 decision 9, as amended (Mitchell, 2026-10-23): every trip has Today. A
// new trip is seeded with it; one made before it gains it on its next
// notebook-index load, whoever reads it, and once; and it cannot be deleted,
// so there is no "deleted, so not again" to honour.
describe("Today, on every trip", () => {
  /**
   * A trip as one seeded before Today looks: its notebooks are rows with no
   * events (lazy seeding writes none) and none of them is Today. A viewer is
   * on it, who will be the one to load the index.
   */
  async function tripFromBeforeToday() {
    const ownerId = owner();
    await entitleAccounts([ownerId]);
    const tripId = await tripOwnedBy(ownerId);
    const viewerId = `viewer-${randomUUID()}`;
    await grantMembership(db, { tripId, userId: viewerId, role: "viewer", invitedBy: ownerId, now: new Date().toISOString() });
    await listPages(tripId);
    await db.delete(pages).where(and(eq(pages.tripId, tripId), eq(pages.seedKey, "today")));
    return { tripId, ownerId, viewerId };
  }

  async function loadIndexAs(userId: string, tripId: string) {
    const access = await tripAccessFor(userId, tripId, "viewer");
    if (!access.ok) throw new Error(`expected ${userId} to read ${tripId}`);
    return (await tripPagesView(tripId, access)).pages;
  }

  it("is seeded into a new trip, scoped to today, beside the Overview", async () => {
    const tripId = await tripOwnedBy(owner());
    const seeded = await listPages(tripId);
    expect(seeded.slice(0, 2).map((p) => [p.seedKey, p.context])).toEqual([
      ["overview", { tripId }],
      ["today", { tripId, dateScope: "today" }],
    ]);
  });

  it("is gained once by a trip made before it, on a viewer's index load, through the log", async () => {
    const { tripId, viewerId } = await tripFromBeforeToday();
    const before = (await readStream(db, tripId)).length;

    const listed = await loadIndexAs(viewerId, tripId);
    const today = listed.find((p) => p.seedKey === "today");
    expect(today).toMatchObject({ title: "Today", context: { tripId, dateScope: "today" }, actorId: SYSTEM_ACTOR_ID });
    // Into the log, so a rebuild keeps it (Invariant 2). The whole batch,
    // backfilled genesis included, is the system's: a viewer may not add a
    // notebook, so History must not say this one did (PR 540 review).
    const added = (await readStream(db, tripId)).slice(before);
    expect(added.filter((e) => e.type === "PageCreated" && (e.payload as { seedKey?: string }).seedKey === "today")).toHaveLength(1);
    expect([...new Set(added.map((e) => e.actorId))]).toEqual([SYSTEM_ACTOR_ID]);

    // Once: the next load writes nothing.
    const head = (await readStream(db, tripId)).length;
    expect((await loadIndexAs(viewerId, tripId)).filter((p) => p.seedKey === "today")).toHaveLength(1);
    expect((await readStream(db, tripId)).length).toBe(head);
  });

  it("refuses to be deleted, and comes back under its old id on a trip whose log shows it deleted", async () => {
    const { tripId, ownerId, viewerId } = await tripFromBeforeToday();
    const today = (await loadIndexAs(ownerId, tripId)).find((p) => p.seedKey === "today")!;
    expect(await executePageCommand({ type: "DeletePage", tripId, pageId: today.id }, ownerId)).toMatchObject({
      ok: false,
      error: { code: "page-undeletable" },
    });

    // No command can delete it now, so the old delete is written as one was:
    // straight into the log, and projected.
    const appended = await appendToStream(db, {
      streamId: tripId,
      expectedSeq: (await readStream(db, tripId)).length,
      events: [{ type: "PageDeleted", version: 1, payload: { tripId, pageId: today.id } }],
      actorId: ownerId,
      occurredAt: new Date().toISOString(),
      batchId: randomUUID(),
      origin: { kind: "user" },
    });
    if (!appended.ok) throw new Error("append failed");
    await applyPageEvents(db, appended.envelopes);
    expect((await listPages(tripId)).some((p) => p.seedKey === "today")).toBe(false);

    const back = (await loadIndexAs(viewerId, tripId)).find((p) => p.seedKey === "today");
    expect(back?.id).toBe(today.id);
  });

  // *Reset to default* (Mitchell, 2026-10-23: "restore to base"): Today is a
  // seed, so it has one, like every notebook that came with the trip.
  it("resets to its default, as every seed does", async () => {
    const ownerId = owner();
    const tripId = await tripOwnedBy(ownerId);
    const today = (await listPages(tripId)).find((p) => p.seedKey === "today")!;
    await executePageCommand({ type: "EditPage", tripId, pageId: today.id, title: "Our day", content: docWith("ours") }, ownerId);
    const reset = await resetPageToDefault(tripId, today.id, ownerId);
    expect(reset.ok && reset.page).toMatchObject({ id: today.id, title: "Today", context: { tripId, dateScope: "today" } });
  });
});

// A link card to a missing default adds that one notebook (Mitchell,
// 2026-10-03). The others stay missing: the card asked for Money, not for
// everything the index's button would add.
describe("addMissingDefaultPages, asked for one default", () => {
  it("adds that notebook and leaves the other missing ones missing", async () => {
    const ownerId = owner();
    const tripId = await tripOwnedBy(ownerId);
    for (const page of (await listPages(tripId)).filter((p) => p.kind !== "overview" && p.seedKey !== "today")) {
      expect((await executePageCommand({ type: "DeletePage", tripId, pageId: page.id }, ownerId)).ok).toBe(true);
    }

    expect((await addMissingDefaultPages(tripId, ownerId, "money")).ok).toBe(true);
    expect((await listPages(tripId)).map((p) => p.seedKey).sort()).toEqual(["money", "overview", "today"]);

    // Asked again for the one it now has: nothing written.
    const again = await addMissingDefaultPages(tripId, ownerId, "money");
    expect(again.ok && again.seq).toBe(null);
  });
});

// Mitchell, 2026-09-27: *"You should be allowed to rename a default notebook,
// or delete one."* A default is known by its seed key, so a renamed one is
// still that default: "Add missing" has nothing to add, and Reset still works.
// Until then a seed was known by its title, and this trip got a second "Money"
// beside "Budget" (KI-2026-09-27-e).
describe("a renamed default notebook", () => {
  it("is still that default: nothing is missing, and it resets to its template", async () => {
    const ownerId = owner();
    const tripId = await tripOwnedBy(ownerId);
    const money = (await listPages(tripId)).find((p) => p.seedKey === "money")!;
    expect((await executePageCommand({ type: "EditPage", tripId, pageId: money.id, title: "Budget" }, ownerId)).ok).toBe(true);

    const added = await addMissingDefaultPages(tripId, ownerId);
    expect(added.ok && added.seq).toBe(null);
    const titles = (await listPages(tripId)).map((p) => p.title);
    expect(titles.filter((t) => t === "Money")).toEqual([]);
    expect(titles.filter((t) => t === "Budget")).toHaveLength(1);

    const reset = await resetPageToDefault(tripId, money.id, ownerId);
    expect(reset.ok && reset.page).toMatchObject({ id: money.id, title: "Money", seedKey: "money" });
  });
});

// A seed deleted and then seeded again leaves the log holding two `system`
// pages with one title, at different times. The rebuild replays both, and
// used to re-insert the old one on top of the new one's row, failing on the
// seed index (then `pages_system_seed_unique`) — for every trip on the
// instance, since the rebuild reads them all. Found by the full integration
// run, not this file.
describe("a projection rebuild after a seed was added back", () => {
  it("rebuilds the trip's notebooks as they were", async () => {
    const ownerId = owner();
    const tripId = await tripOwnedBy(ownerId);
    const gone = (await listPages(tripId)).find((p) => p.title === A_SEED)!;
    await executePageCommand({ type: "DeletePage", tripId, pageId: gone.id }, ownerId);
    expect((await addMissingDefaultPages(tripId, ownerId)).ok).toBe(true);
    const live = await db.select().from(pages).where(eq(pages.tripId, tripId)).orderBy(asc(pages.id));

    await rebuildProjections();

    expect(await db.select().from(pages).where(eq(pages.tripId, tripId)).orderBy(asc(pages.id))).toEqual(live);
  });
});

describe("resetPageToDefault", () => {
  it("puts the template back under the same id, as an edit the log can fold back past", async () => {
    const ownerId = owner();
    const tripId = await tripOwnedBy(ownerId);
    const seeded = await listPages(tripId);
    const overview = seeded.find((p) => p.kind === "overview")!;
    await executePageCommand(
      { type: "EditPage", tripId, pageId: overview.id, title: "Our plan", content: docWith("our own words") },
      ownerId,
    );

    const reset = await resetPageToDefault(tripId, overview.id, ownerId);
    expect(reset.ok).toBe(true);
    if (!reset.ok) return;

    // Same id, the template's title, and the template's document, whose links
    // name this trip's siblings by seed key and so need nothing built per trip.
    // The title is stored as the template's, so it reads as the trip's again
    // (M43 decision 3).
    expect(reset.page?.id).toBe(overview.id);
    expect(reset.page?.title).toBe("Overview — Lisbon 2028");
    expect((await listPages(tripId)).find((p) => p.id === overview.id)?.title).toBe("Overview — Lisbon 2028");
    expect(PageDoc.parse(reset.page?.content)).toEqual(PageDoc.parse(OVERVIEW_TEMPLATE.content));

    // One more edit in the trip's log, not a delete and recreate.
    const stream = await readStream(db, tripId);
    const last = stream.at(-1)!;
    expect(last.type).toBe("PageEdited");
    expect(last.payload as { pageId: string; title: string }).toMatchObject({ pageId: overview.id, title: OVERVIEW_TEMPLATE.title });
    expect(stream.map((e) => e.type)).not.toContain("PageDeleted");

    // And the version before it is recoverable from the log.
    const restored = await restorePageVersion(tripId, overview.id, reset.seq! - 1, ownerId);
    expect(restored.ok).toBe(true);
    expect(restored.ok && restored.page?.title).toBe("Our plan");
    expect(PageDoc.parse(restored.ok && restored.page?.content)).toEqual(PageDoc.parse(docWith("our own words")));
  });

  it("refuses a notebook a person made — it has no default", async () => {
    const ownerId = owner();
    const tripId = await tripOwnedBy(ownerId);
    const pageId = randomUUID();
    await executePageCommand(
      { type: "CreatePage", tripId, pageId, title: A_SEED, context: { tripId }, content: docWith("mine") },
      ownerId,
    );
    const reset = await resetPageToDefault(tripId, pageId, ownerId);
    expect(!reset.ok && reset.error.code).toBe("not-a-default");
  });
});

// Mitchell, 2026-09-27: *"Only trip owner"*. An editor who CAN edit notebooks
// is refused these, which is what makes it an owner rule rather than the
// editor rule every other notebook write has.
describe("the default-notebook actions are the owner's", () => {
  async function sharedTrip() {
    const ownerId = owner();
    await entitleAccounts([ownerId]); // so granted collaborators keep their role (M20)
    const tripId = await tripOwnedBy(ownerId);
    const now = new Date().toISOString();
    const editorId = `editor-${randomUUID()}`;
    const viewerId = `viewer-${randomUUID()}`;
    await grantMembership(db, { tripId, userId: editorId, role: "editor", invitedBy: ownerId, now });
    await grantMembership(db, { tripId, userId: viewerId, role: "viewer", invitedBy: ownerId, now });
    const overview = (await listPages(tripId)).find((p) => p.kind === "overview")!;
    return { tripId, ownerId, editorId, viewerId, overview };
  }

  it("refuses an editor and a viewer, and lets the owner through", async () => {
    const { tripId, ownerId, editorId, viewerId, overview } = await sharedTrip();
    // The editor really is an editor: an ordinary notebook edit goes through.
    expect((await executePageCommand({ type: "EditPage", tripId, pageId: overview.id, content: docWith("x") }, editorId)).ok).toBe(true);

    for (const actor of [editorId, viewerId]) {
      expect(await resetPageToDefault(tripId, overview.id, actor)).toMatchObject({ ok: false, error: { code: "forbidden" } });
      expect(await addMissingDefaultPages(tripId, actor)).toMatchObject({ ok: false, error: { code: "forbidden" } });
      expect(await restorePageVersion(tripId, overview.id, 1, actor)).toMatchObject({ ok: false, error: { code: "forbidden" } });
    }
    expect((await resetPageToDefault(tripId, overview.id, ownerId)).ok).toBe(true);
  });
});

// Migration 0032 gave every seed that existed its key, and a rebuild has to
// give the same ones, or Invariant 2's "rebuild equals stored" breaks on the
// first trip that predates it. So: trips shaped as they were before the key
// existed — a log whose events carry none, a renamed seed with the pre-fix
// "Add missing" copy beside it, and a trip the log has never heard of — keys
// wiped, the migration's own backfill statement run, then a rebuild.
describe("the seed-key backfill (migration 0032)", () => {
  /** A trip's notebooks as they were seeded before Today existed: the rows, less Today's. */
  async function seededBeforeToday(tripId: string) {
    await listPages(tripId);
    await db.delete(pages).where(and(eq(pages.tripId, tripId), eq(pages.seedKey, "today")));
    return listPages(tripId);
  }

  const migration = readFileSync(fileURLToPath(new URL("../../../drizzle/0032_notebook_seed_key.sql", import.meta.url)), "utf8");
  const backfill = /-- seed-key backfill: begin\n([\s\S]*?)-- seed-key backfill: end/.exec(migration)![1]!;
  // Then 0070's, which came after: a replay must agree with both in turn.
  const kindMigration = readFileSync(fileURLToPath(new URL("../../../drizzle/0070_pages_kind.sql", import.meta.url)), "utf8");
  const kindBackfill = /-- kind backfill: begin\n([\s\S]*?)-- kind backfill: end/.exec(kindMigration)![1]!;

  /**
   * The Overview as these trips held it before M43: its old marker in the
   * context of its row and of its `PageCreated` (which `seedKeyOf` still reads
   * a pre-key Overview off), and no `kind` column yet.
   */
  async function asBeforeKind(trips: string[]) {
    const overviewIds = sql`(select id::text from pages where seed_key = 'overview')`;
    await db
      .update(events)
      .set({ payload: sql`jsonb_set(${events.payload}, '{context,kind}', '"overview"')` })
      .where(and(inArray(events.streamId, trips), eq(events.type, "PageCreated"), sql`${events.payload}->>'pageId' in ${overviewIds}`));
    await db
      .update(pages)
      .set({ context: sql`jsonb_set(${pages.context}, '{kind}', '"overview"')`, kind: null })
      .where(and(inArray(pages.tripId, trips), eq(pages.seedKey, "overview")));
  }

  it("keys the seeds that existed, the renamed one included, and a rebuild keys them alike", async () => {
    const ownerId = owner();
    const tripId = await tripOwnedBy(ownerId);
    // Seeded as a trip was then: Today came with M52, long after the key.
    const seeded = await seededBeforeToday(tripId);
    const money = seeded.find((p) => p.seedKey === "money")!;
    // Renamed through the command, which gives every page its genesis first.
    await executePageCommand({ type: "EditPage", tripId, pageId: money.id, title: "Budget" }, ownerId);
    // The log as it was written before keys existed: no event names one.
    await db
      .update(events)
      .set({ payload: sql`${events.payload} - 'seedKey'` })
      .where(and(eq(events.streamId, tripId), eq(events.type, "PageCreated")));
    // And the second "Money" the old "Add missing" planted beside "Budget".
    const copyId = randomUUID();
    // Two more pages carrying the old marker that 0032 never keyed: one a
    // person made through the hole decision 2 closes, and a second `system`
    // Overview, later in the log, that lost 0032's ranking. Neither is the
    // Overview, in the backfill as on a rebuild.
    const personMarkedId = randomUUID();
    const losingOverviewId = randomUUID();
    const marked = { tripId, kind: "overview" };
    const created = (pageId: string, title: string, context: object, actorId: string) => ({
      type: "PageCreated" as const,
      version: 1,
      payload: { tripId, pageId, title, context, content: newPageDoc(), actorId },
    });
    const appended = await appendToStream(db, {
      streamId: tripId,
      expectedSeq: (await readStream(db, tripId)).length,
      events: [
        created(copyId, "Money", { tripId }, SYSTEM_ACTOR_ID),
        created(personMarkedId, "My overview", marked, ownerId),
        created(losingOverviewId, "Overview", marked, SYSTEM_ACTOR_ID),
      ],
      actorId: ownerId,
      occurredAt: new Date().toISOString(),
      batchId: randomUUID(),
      origin: { kind: "user" },
    });
    if (!appended.ok) throw new Error("append refused");
    await applyPageEvents(db, appended.envelopes);
    // A trip nobody has commanded a notebook on: rows, no events.
    const untouched = await tripOwnedBy(ownerId);
    await seededBeforeToday(untouched);

    const trips = [tripId, untouched];
    await asBeforeKind(trips);
    await db.update(pages).set({ context: marked }).where(inArray(pages.id, [personMarkedId, losingOverviewId]));
    await db.update(pages).set({ seedKey: null }).where(inArray(pages.tripId, trips));
    await db.execute(sql.raw(backfill));
    await db.execute(sql.raw(kindBackfill));

    const unkeyed = await db
      .select({ id: pages.id, kind: pages.kind, context: pages.context })
      .from(pages)
      .where(inArray(pages.id, [personMarkedId, losingOverviewId]));
    expect(unkeyed).toHaveLength(2);
    for (const row of unkeyed) expect(row).toEqual({ id: row.id, kind: null, context: { tripId } });

    const keysOf = async (trip: string) =>
      Object.fromEntries((await listPages(trip)).map((p) => [p.id, p.seedKey ?? null]));
    const expected = Object.fromEntries(seeded.map((p) => [p.id, p.seedKey!]));
    expect(await keysOf(tripId)).toEqual({ ...expected, [copyId]: null, [personMarkedId]: null, [losingOverviewId]: null });
    expect(Object.values(await keysOf(untouched)).sort()).toEqual(seeded.map((p) => p.seedKey).sort());

    const backfilled = await db.select().from(pages).where(inArray(pages.tripId, trips)).orderBy(asc(pages.id));
    await rebuildProjections();
    expect(await db.select().from(pages).where(inArray(pages.tripId, trips)).orderBy(asc(pages.id))).toEqual(backfilled);
  });

  // KI-2026-09-27-e's own history, one step further: the renamed seed is then
  // deleted. The backfill sees only the copy, and keys it; a replay meets the
  // renamed seed alive first, and must hand the copy the key at the delete.
  it("keys the copy when the renamed seed beside it was deleted, and a rebuild and the fold key it alike", async () => {
    const ownerId = owner();
    const tripId = await tripOwnedBy(ownerId);
    const seeded = await listPages(tripId);
    const money = seeded.find((p) => p.seedKey === "money")!;
    await executePageCommand({ type: "EditPage", tripId, pageId: money.id, title: "Budget" }, ownerId);
    await db
      .update(events)
      .set({ payload: sql`${events.payload} - 'seedKey'` })
      .where(and(eq(events.streamId, tripId), eq(events.type, "PageCreated")));
    const copyId = randomUUID();
    const appended = await appendToStream(db, {
      streamId: tripId,
      expectedSeq: (await readStream(db, tripId)).length,
      events: [
        {
          type: "PageCreated",
          version: 1,
          payload: { tripId, pageId: copyId, title: "Money", context: { tripId }, content: newPageDoc(), actorId: SYSTEM_ACTOR_ID },
        },
      ],
      actorId: ownerId,
      occurredAt: new Date().toISOString(),
      batchId: randomUUID(),
      origin: { kind: "user" },
    });
    if (!appended.ok) throw new Error("append refused");
    await applyPageEvents(db, appended.envelopes);
    expect((await executePageCommand({ type: "DeletePage", tripId, pageId: money.id }, ownerId)).ok).toBe(true);

    await asBeforeKind([tripId]);
    await db.update(pages).set({ seedKey: null }).where(eq(pages.tripId, tripId));
    await db.execute(sql.raw(backfill));
    await db.execute(sql.raw(kindBackfill));
    const rowsOf = () => db.select().from(pages).where(eq(pages.tripId, tripId)).orderBy(asc(pages.id));
    const backfilled = await rowsOf();
    expect(backfilled.find((p) => p.id === copyId)?.seedKey).toBe("money");

    await rebuildProjections();
    expect(await rowsOf()).toEqual(backfilled);
    const folded = foldPages(await readStream(db, tripId));
    expect(Object.fromEntries(Object.entries(folded).map(([id, p]) => [id, p.seedKey]))).toEqual(
      Object.fromEntries(backfilled.map((p) => [p.id, p.seedKey])),
    );
  });

  // The other direction: a create that NAMES a key takes it from a page that
  // only implied it (a deleted seed brought back with its key), rather than
  // colliding with it on `pages_seed_key_unique`.
  it("gives a named key to its page over one that only implied it, in the rows as in the fold", async () => {
    const ownerId = owner();
    const tripId = await tripOwnedBy(ownerId);
    const [implied, named] = [randomUUID(), randomUUID()];
    const create = (pageId: string, seedKey?: string) => ({
      type: "PageCreated",
      version: 1,
      payload: { tripId, pageId, title: "Money", context: { tripId }, content: newPageDoc(), actorId: SYSTEM_ACTOR_ID, ...(seedKey === undefined ? {} : { seedKey }) },
    });
    for (const event of [create(implied), create(named, "money")]) {
      const appended = await appendToStream(db, {
        streamId: tripId,
        expectedSeq: (await readStream(db, tripId)).length,
        events: [event],
        actorId: ownerId,
        occurredAt: new Date().toISOString(),
        batchId: randomUUID(),
        origin: { kind: "user" },
      });
      if (!appended.ok) throw new Error("append refused");
      await applyPageEvents(db, appended.envelopes);
    }
    const rows = await db.select({ id: pages.id, seedKey: pages.seedKey }).from(pages).where(inArray(pages.id, [implied, named]));
    const expected = { [implied]: null, [named]: "money" };
    expect(Object.fromEntries(rows.map((r) => [r.id, r.seedKey]))).toEqual(expected);
    const folded = foldPages(await readStream(db, tripId));
    expect({ [implied]: folded[implied]?.seedKey, [named]: folded[named]?.seedKey }).toEqual(expected);
  });
});
