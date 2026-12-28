// KI-2026-09-23-e: the production importer against a real database. The
// failure mode it pins — a stop's coordinates are corrected in `content/`, the
// trip was imported before the correction, and re-importing silently leaves
// the old pin in production because the trip "already exists".
//
// Lives here rather than beside the script because the integration lane only
// collects `src/**/*.int.test.ts`; it imports the script's own `importTrips`,
// so what runs is the importer and not a re-creation of it.
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { locationFactory, tripCoverFactory } from "@tc/factories";
import { parseBundle, playbookIdFor, tripIdFor, type ContentBundleV1 } from "@tc/fixtures";
import type { Location } from "@tc/contracts";
import { db } from "../db/client";
import { events, pendingEmbeddings, savedDayCovers, savedDays } from "../db/schema";
import { getTripDetail } from "../planning/projections";
import { getSavedDayCover, setSavedDayCover } from "./savedDayCovers";
import { importBundles, importPlaybooks, importTrips } from "../../../scripts/import-content-production";

const owner = "user-content-import";

// Where the 2026-09-23 audit moved Yaowarat Road: the same place, re-pinned.
const WRONG = { lat: 13.881591, lng: 100.644533 };
const RIGHT = { lat: 13.741152, lng: 100.508311 };

/**
 * A two-day bundle whose first stop is at `yaowarat`. Its id is fresh per call
 * site so the derived trip id is too — the lane's database is shared by every
 * suite in the run.
 */
function bundleWith(id: string, yaowarat: Location): ContentBundleV1 {
  return parseBundle({
    $schema: "travel-collab/content-bundle/v1",
    bundle: { id, name: "Location reconcile", origin: "ai" },
    trips: [
      {
        key: "bangkok",
        name: "Bangkok",
        startDate: "2027-03-01",
        days: [
          {
            label: "Arrive",
            stops: [
              { title: "Yaowarat after dark", location: yaowarat },
              { title: "Sarnies breakfast", location: locationFactory.build() },
            ],
          },
          { label: "Temples", stops: [{ title: "Wat Pho", location: locationFactory.build() }] },
        ],
      },
    ],
  });
}

async function eventTypes(tripId: string): Promise<string[]> {
  const rows = await db
    .select({ type: events.type })
    .from(events)
    .where(eq(events.streamId, tripId))
    .orderBy(asc(events.seq));
  return rows.map((r) => r.type);
}

async function yaowaratLocation(tripId: string) {
  const detail = await getTripDetail(tripId);
  return Object.values(detail!.activities).find((a) => a.title === "Yaowarat after dark")!.location;
}

describe("importTrips — an existing trip's stop locations (KI-2026-09-23-e)", () => {
  it("takes a corrected coordinate as one ActivityUpdated, and a re-run with no change appends nothing", async () => {
    const id = `reconcile-${randomUUID().slice(0, 8)}`;
    const base = locationFactory.build({ name: "Yaowarat Road", city: "Bangkok", countryCode: "TH" });
    // One bundle object per state of the file, so the unchanged stops carry
    // the identical location across runs, as a real file would.
    const before = bundleWith(id, { ...base, ...WRONG });
    const after: ContentBundleV1 = structuredClone(before);
    after.trips[0]!.days[0]!.stops[0]!.location = { ...base, ...RIGHT };
    const tripId = tripIdFor(id, "bangkok");

    await importTrips(before, owner);
    expect(await yaowaratLocation(tripId)).toMatchObject(WRONG);
    const imported = await eventTypes(tripId);

    const second = await importTrips(after, owner);
    expect(await yaowaratLocation(tripId)).toEqual({ ...base, ...RIGHT });
    expect((await eventTypes(tripId)).slice(imported.length)).toEqual(["ActivityUpdated"]);
    expect(second).toMatchObject({ created: 0, skipped: 1, reconciled: 1 });

    const third = await importTrips(after, owner);
    expect((await eventTypes(tripId)).length).toBe(imported.length + 1);
    expect(third).toMatchObject({ skipped: 1, reconciled: 0 });
  });

  it("plans the correction on a dry run, old → new, and writes nothing", async () => {
    const id = `reconcile-${randomUUID().slice(0, 8)}`;
    const base = locationFactory.build({ name: "Yaowarat Road", city: "Bangkok", countryCode: "TH" });
    const before = bundleWith(id, { ...base, ...WRONG });
    const after: ContentBundleV1 = structuredClone(before);
    after.trips[0]!.days[0]!.stops[0]!.location = { ...base, ...RIGHT };
    const tripId = tripIdFor(id, "bangkok");
    await importTrips(before, owner);
    const imported = await eventTypes(tripId);

    const dry = await importTrips(after, owner, { dryRun: true });

    expect(dry.planned).toEqual([
      expect.objectContaining({
        title: "Yaowarat after dark",
        from: expect.objectContaining(WRONG),
        to: expect.objectContaining(RIGHT),
      }),
    ]);
    expect(await eventTypes(tripId)).toEqual(imported);
    expect(await yaowaratLocation(tripId)).toMatchObject(WRONG);
  });

  // Title is the only thing a stop and its activity share (activity ids are
  // minted fresh at import), so a retitled stop has no partner. Pairing it by
  // position instead would move a pin onto whatever stop now sits there.
  it("reports a stop it cannot pair with an activity, and changes nothing", async () => {
    const id = `reconcile-${randomUUID().slice(0, 8)}`;
    const before = bundleWith(id, { ...locationFactory.build(), ...WRONG });
    const tripId = tripIdFor(id, "bangkok");
    await importTrips(before, owner);
    const imported = await eventTypes(tripId);

    const retitled = structuredClone(before);
    retitled.trips[0]!.days[0]!.stops[1]!.title = "Sarnies, Charoen Krung";
    retitled.trips[0]!.days[0]!.stops[1]!.location = { ...locationFactory.build(), lat: 1, lng: 1 };
    const r = await importTrips(retitled, owner);

    expect(r.unmatched).toEqual([
      "bangkok: stop in the file with no activity — day 1: Sarnies, Charoen Krung",
      "bangkok: activity with no stop in the file — day 1: Sarnies breakfast",
    ]);
    expect(r.reconciled).toBe(0);
    expect(await eventTypes(tripId)).toEqual(imported);
  });
});

// KI-2026-09-24-b: a playbook's trailing rest day leaves no `dayIndex` behind,
// so only the bundle's declared day count knows it is there (ADR-048 decision
// 2). The dev route passed it; the production importer let `newSavedDayRow`
// fall back to the stops' floor, and the row came out one day short.
describe("importPlaybooks — the declared day count (KI-2026-09-24-b)", () => {
  it("keeps an empty middle day as a gap and an empty last day in dayCount", async () => {
    const id = `playbook-days-${randomUUID().slice(0, 8)}`;
    const bundle = parseBundle({
      $schema: "travel-collab/content-bundle/v1",
      bundle: { id, name: "Rest days", origin: "ai" },
      playbooks: [
        {
          key: "slow",
          name: "Slow week",
          ownerId: owner,
          sourceTrip: { name: "Kyoto" },
          days: [
            { stops: [{ title: "Fushimi Inari" }] },
            { stops: [] },
            { stops: [{ title: "Arashiyama" }] },
            { stops: [] },
          ],
        },
      ],
    });

    await importPlaybooks(bundle, false);

    const [row] = await db
      .select({ dayCount: savedDays.dayCount, stops: savedDays.stops })
      .from(savedDays)
      .where(eq(savedDays.id, playbookIdFor(id, "slow")));
    expect((row!.stops as { dayIndex: number }[]).map((s) => s.dayIndex)).toEqual([0, 2]);
    expect(row!.dayCount).toBe(4);
  });
});

// 2026-10-23: four Italy playbooks imported on 2026-10-21 never reached
// `day_embeddings`. The importer inserts `saved_days` directly, past
// `storeSavedDay`'s enqueue, so retrieval could not find them.
describe("importPlaybooks — the embed queue", () => {
  it("queues every day it writes, and re-queues a pruned day so the sweep tombstones it", async () => {
    const id = `playbook-embed-${randomUUID().slice(0, 8)}`;
    const twoDays = [{ stops: [{ title: "Fushimi Inari" }] }, { stops: [] }];
    const bundle = (keys: string[], days: { stops: { title: string }[] }[] = twoDays) =>
      parseBundle({
        $schema: "travel-collab/content-bundle/v1",
        bundle: { id, name: "Embed queue", origin: "ai" },
        playbooks: keys.map((key) => ({
          key,
          name: `Day ${key}`,
          ownerId: owner,
          sourceTrip: { name: "Kyoto" },
          days,
        })),
      });
    const queued = async (savedDayId: string) =>
      (
        await db
          .select({ dayIndex: pendingEmbeddings.dayIndex, status: pendingEmbeddings.status })
          .from(pendingEmbeddings)
          .where(and(eq(pendingEmbeddings.sourceType, "playbook"), eq(pendingEmbeddings.sourceId, savedDayId)))
          .orderBy(asc(pendingEmbeddings.dayIndex))
      ).map((r) => `${r.dayIndex}:${r.status}`);
    const pruned = playbookIdFor(id, "pruned");

    await importPlaybooks(bundle(["kept", "pruned"]), false);
    expect(await queued(playbookIdFor(id, "kept"))).toEqual(["0:pending", "1:pending"]);

    await db.update(pendingEmbeddings).set({ status: "done" }).where(eq(pendingEmbeddings.sourceId, pruned));
    await importPlaybooks(bundle(["kept"]), true);
    expect(await queued(pruned)).toEqual(["0:pending", "1:pending"]);
  });

  it("re-queues the days a shortened re-import drops, so the sweep tombstones them", async () => {
    const id = `playbook-shrink-${randomUUID().slice(0, 8)}`;
    const bundle = (days: { stops: { title: string }[] }[]) =>
      parseBundle({
        $schema: "travel-collab/content-bundle/v1",
        bundle: { id, name: "Shrink", origin: "ai" },
        playbooks: [{ key: "day", name: "Day", ownerId: owner, sourceTrip: { name: "Kyoto" }, days }],
      });
    const savedDayId = playbookIdFor(id, "day");

    await importPlaybooks(bundle([{ stops: [{ title: "Fushimi Inari" }] }, { stops: [{ title: "Arashiyama" }] }]), false);
    await db.update(pendingEmbeddings).set({ status: "done" }).where(eq(pendingEmbeddings.sourceId, savedDayId));
    await importPlaybooks(bundle([{ stops: [{ title: "Fushimi Inari" }] }]), false);

    const rows = await db
      .select({ dayIndex: pendingEmbeddings.dayIndex, status: pendingEmbeddings.status })
      .from(pendingEmbeddings)
      .where(eq(pendingEmbeddings.sourceId, savedDayId))
      .orderBy(asc(pendingEmbeddings.dayIndex));
    expect(rows.map((r) => `${r.dayIndex}:${r.status}`)).toEqual(["0:pending", "1:pending"]);
  });
});

// PR 509 review: every open PR's preview build imports into one database, so
// two runs can overlap. Unserialised, the second's insert of a fresh day hits
// the first's uncommitted row (a duplicate key), and its CreateTrip is refused
// while the first is still filling the trip.
describe("importBundles — two runs at once", () => {
  it("wait for each other: both succeed, and the trip is built once", async () => {
    const id = `concurrent-${randomUUID().slice(0, 8)}`;
    const bundle: ContentBundleV1 = parseBundle({
      ...bundleWith(id, locationFactory.build()),
      playbooks: [
        {
          key: "day",
          name: "One day",
          ownerId: owner,
          sourceTrip: { name: "Bangkok" },
          days: [{ stops: [{ title: "Wat Pho" }] }],
        },
      ],
    });
    const options = { prune: false, skipTrips: false, skipPlaybooks: false, lock: true };

    const runs = await Promise.allSettled([
      importBundles([bundle], owner, options),
      importBundles([bundle], owner, options),
    ]);

    expect(runs.map((r) => (r.status === "rejected" ? String(r.reason) : "ok"))).toEqual(["ok", "ok"]);
    expect((await getTripDetail(tripIdFor(id, "bangkok")))?.days).toHaveLength(2);
    expect(await db.select().from(savedDays).where(eq(savedDays.id, playbookIdFor(id, "day")))).toHaveLength(1);
  });
});

// PR 509 review r2: the lock's transaction sits idle for the whole run, so the
// server can end its session (an idle-in-transaction timeout, a restart). With
// no listener on that client, node-postgres's 'error' event was unhandled and
// killed the process between writes; the run must fail as a caught error.
describe("importBundles — the lock's session lost mid-run", () => {
  it("rejects with the reason instead of crashing the process", async () => {
    const bundles = Array.from({ length: 6 }, () => bundleWith(`lost-${randomUUID().slice(0, 8)}`, locationFactory.build()));
    const options = { prune: false, skipTrips: false, skipPlaybooks: false, lock: true };

    const run = importBundles(bundles, owner, options);
    // Whoever holds the advisory lock is the lock's own connection: end it.
    let terminated = false;
    for (let i = 0; i < 400 && !terminated; i++) {
      const { rows } = await db.$client.query(
        `select pg_terminate_backend(pid) as ok from pg_locks
          where locktype = 'advisory' and granted and database = (select oid from pg_database where datname = current_database())`,
      );
      terminated = rows.length > 0;
      if (!terminated) await new Promise((r) => setTimeout(r, 5));
    }

    expect(terminated).toBe(true);
    await expect(run).rejects.toThrow(/lost the import lock/);
  });
});

// M53 part D: the duplicate guard on the import path. The four 2026-10-21
// pairs (Bologna, Florence, Rome, the Amalfi Coast) were content-identical
// days whose second copy arrived through this importer, writing public rows
// directly — so the refusal lives here, before the transaction, not on a
// publish transition the importer never takes.
describe("importPlaybooks — the duplicate guard (M53 part D)", () => {
  // The lane's database is shared by every suite in the run, so each case
  // gets its own tag in the name and the summary: a case must collide only
  // with the day it imports itself, never with another case's.
  const dayBundle = (
    id: string,
    key: string,
    tag: string,
    overrides: { summary?: string; visibility?: "public" | "private"; city?: string } = {},
  ) =>
    parseBundle({
      $schema: "travel-collab/content-bundle/v1",
      bundle: { id, name: "Duplicate guard", origin: "ai" },
      playbooks: [
        {
          key,
          name: `3 days in Bologna ${tag}: tortellini, mortadella & market mornings`,
          summary: overrides.summary ?? `Eat your way through Italy's food capital ${tag}.`,
          ownerId: owner,
          visibility: overrides.visibility ?? "public",
          sourceTrip: { name: "Bologna" },
          days: [
            {
              stops: [
                {
                  title: "Breakfast crawl at Mercato di Mezzo",
                  timeWindow: { start: "09:00", end: "11:00" },
                  location: { name: "Mercato di Mezzo", city: overrides.city ?? "Bologna" },
                },
              ],
            },
          ],
        },
      ],
    });
  const row = async (savedDayId: string) =>
    db.select({ id: savedDays.id }).from(savedDays).where(eq(savedDays.id, savedDayId));

  it("refuses a day with the same title and description as an already-published day, and writes nothing", async () => {
    const tag = randomUUID().slice(0, 8);
    const first = `dup-first-${tag}`;
    const second = `dup-second-${tag}`;
    await importPlaybooks(dayBundle(first, "one", tag), false);
    expect(await row(playbookIdFor(first, "one"))).toHaveLength(1);

    await expect(importPlaybooks(dayBundle(second, "two", tag), false)).rejects.toThrow(/duplicate day/);
    expect(await row(playbookIdFor(second, "two"))).toEqual([]);
    expect(await row(playbookIdFor(first, "one"))).toHaveLength(1);
  });

  it("lets a fork through: the same name with an edited description", async () => {
    const tag = randomUUID().slice(0, 8);
    const first = `dup-fork-${tag}`;
    const second = `dup-fork-b-${tag}`;
    await importPlaybooks(dayBundle(first, "one", tag), false);
    await importPlaybooks(dayBundle(second, "two", tag, { summary: `A different take on Bologna's food capital ${tag}.` }), false);
    expect(await row(playbookIdFor(first, "one"))).toHaveLength(1);
    expect(await row(playbookIdFor(second, "two"))).toHaveLength(1);
  });

  it("lets a re-import of the same day through, and does not treat a private day as published", async () => {
    const tag = randomUUID().slice(0, 8);
    const id = `dup-reimport-${tag}`;
    await importPlaybooks(dayBundle(id, "one", tag), false);
    await importPlaybooks(dayBundle(id, "one", tag), false);
    expect(await row(playbookIdFor(id, "one"))).toHaveLength(1);

    const privateTag = `${tag}-private`;
    const privateId = `dup-private-${tag}`;
    const publicId = `dup-public-${tag}`;
    await importPlaybooks(dayBundle(privateId, "one", privateTag, { visibility: "private" }), false);
    await importPlaybooks(dayBundle(publicId, "two", privateTag), false);
    expect(await row(playbookIdFor(publicId, "two"))).toHaveLength(1);
  });
});

// M37 part 5, PR #354 review: `saved_day_covers` has no foreign key, so the
// importer's hard deletes must see to it. A day re-imported keeps its id and
// its author's cover; a day pruned for good takes its cover row with it.
describe("importPlaybooks — a playbook day's cover", () => {
  it("is carried through a re-import, and deleted with a pruned day", async () => {
    const id = `playbook-covers-${randomUUID().slice(0, 8)}`;
    const playbook = (key: string) => ({
      key,
      name: `Day ${key}`,
      ownerId: owner,
      sourceTrip: { name: "Kyoto" },
      days: [{ stops: [{ title: "Fushimi Inari" }] }],
    });
    const bundle = (keys: string[]) =>
      parseBundle({
        $schema: "travel-collab/content-bundle/v1",
        bundle: { id, name: "Covers", origin: "ai" },
        playbooks: keys.map(playbook),
      });
    const kept = playbookIdFor(id, "kept");
    const pruned = playbookIdFor(id, "pruned");

    await importPlaybooks(bundle(["kept", "pruned"]), false);
    const cover = tripCoverFactory.build();
    const candidate = {
      id: cover.unsplashId,
      urls: cover.urls,
      alt: cover.alt,
      photographerName: cover.photographerName,
      photographerUrl: cover.photographerUrl,
      photoPageUrl: cover.photoPageUrl,
      downloadLocation: `https://api.unsplash.com/photos/${cover.unsplashId}/download`,
    };
    await setSavedDayCover(kept, candidate, owner);
    await setSavedDayCover(pruned, candidate, owner);

    await importPlaybooks(bundle(["kept"]), true);

    expect(await getSavedDayCover(kept)).toMatchObject({ source: "unsplash", unsplashId: candidate.id });
    expect(await db.select().from(savedDays).where(eq(savedDays.id, pruned))).toEqual([]);
    expect(await db.select().from(savedDayCovers).where(eq(savedDayCovers.savedDayId, pruned))).toEqual([]);
  });
});

describe("importPlaybooks — first_published_at (M61 decision 11)", () => {
  it("is set once: a re-import without keptOn does not reset it", async () => {
    const id = `playbook-first-published-${randomUUID().slice(0, 8)}`;
    const bundle = (keptOn?: string) =>
      parseBundle({
        $schema: "travel-collab/content-bundle/v1",
        bundle: { id, name: "First published", origin: "ai" },
        playbooks: [
          {
            key: "day",
            name: `Day ${id}`,
            ownerId: owner,
            visibility: "public",
            ...(keptOn ? { keptOn } : {}),
            sourceTrip: { name: "Kyoto" },
            days: [{ stops: [{ title: "Fushimi Inari" }] }],
          },
        ],
      });
    const dayId = playbookIdFor(id, "day");
    const first = async () =>
      (await db.select({ at: savedDays.firstPublishedAt }).from(savedDays).where(eq(savedDays.id, dayId)))[0]?.at;

    await importPlaybooks(bundle("2026-03-01"), false);
    expect(await first()).toEqual(new Date("2026-03-01"));

    await importPlaybooks(bundle(), false);
    expect(await first()).toEqual(new Date("2026-03-01"));
  });

  it("keeps the earlier date when a later run adds an earlier keptOn", async () => {
    const id = `playbook-earlier-kepton-${randomUUID().slice(0, 8)}`;
    const bundle = (keptOn?: string) =>
      parseBundle({
        $schema: "travel-collab/content-bundle/v1",
        bundle: { id, name: "Earlier keptOn", origin: "ai" },
        playbooks: [
          {
            key: "day",
            name: `Day ${id}`,
            ownerId: owner,
            visibility: "public",
            ...(keptOn ? { keptOn } : {}),
            sourceTrip: { name: "Kyoto" },
            days: [{ stops: [{ title: "Fushimi Inari" }] }],
          },
        ],
      });
    const dayId = playbookIdFor(id, "day");
    const first = async () =>
      (await db.select({ at: savedDays.firstPublishedAt }).from(savedDays).where(eq(savedDays.id, dayId)))[0]?.at;

    // No keptOn stamps this run's now; the next run dates the day to March.
    await importPlaybooks(bundle(), false);
    await importPlaybooks(bundle("2026-03-01"), false);
    expect(await first()).toEqual(new Date("2026-03-01"));
  });
});
