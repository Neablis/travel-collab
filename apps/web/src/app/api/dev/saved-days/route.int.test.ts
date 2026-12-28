import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JAPAN_SAVED_DAYS, STARTER_SAVED_DAYS } from "@tc/fixtures";
import { db } from "@/server/db/client";
import { savedDayAdds, savedDays } from "@/server/db/schema";
import { deleteReview, putReview } from "@/server/library/reviews";
import { reviewCounterDrift } from "@/server/test-support/reviewCounters";

// The cities each fixture day covers, read off its stops by hand. The seeder
// derives these through the domain's rule; this table is the independent
// answer that makes the comparison mean something.
const EXPECTED_CITIES: Record<string, string[]> = {
  "Kyoto temples on foot": ["Kyoto"],
  "Tokyo to Hakone, slowly": ["Tokyo", "Hakone"],
  "Nakameguro, unhurried": ["Tokyo"],
  "Kyoto, then an evening in Osaka": ["Kyoto", "Osaka"],
  "Naoshima in one day": ["Naoshima"],
  // The starter library (2026-09-01), read off its stops the same way. The
  // interesting ones are "Sintra without the queue", which starts in Lisbon and
  // spends itself in Sintra, and "Porto: bridge, cellar, sunset", which crosses
  // the river into a different municipality mid-day.
  "Lisbon: Alfama downhill, all day": ["Lisbon"],
  "Sintra without the queue": ["Lisbon", "Sintra"],
  "Mexico City: Coyoacán, slowly": ["Mexico City"],
  "Glen Coe on foot, then a fire": ["Glencoe"],
  "New York: uptown museums in the cold": ["New York"],
  "Porto: bridge, cellar, sunset": ["Porto", "Vila Nova de Gaia"],
};

// The demo library's seeder — what `pnpm --filter web db:seed` calls so the
// demo DATABASE carries the same saved days the demo FIXTURE declares.
//
// This is the one file here that legitimately touches fixed ids: the fixtures
// name them, and re-seeding over them is the idempotency the route provides.
// Every assertion is scoped to exactly those rows.
//
// Both fixtures, because the route seeds both: the gate's five Japan days and
// the starter library's six. `SEEDED` is the concatenation the route itself
// builds, so a day added to either file is covered here without a second loop.

let currentUserId: string | null = `seed-caller-${randomUUID()}`;

vi.mock("@/server/identity/auth", () => ({
  auth: vi.fn(async () => (currentUserId ? { user: { id: currentUserId } } : null)),
}));

const { POST } = await import("./route");

const ORIGINAL_ENV = { ...process.env };
const SEEDED = [...JAPAN_SAVED_DAYS, ...STARTER_SAVED_DAYS];
const IDS = SEEDED.map((day) => day.savedDayId);
const EXPECTED_ADDS = SEEDED.reduce((n, day) => n + day.addedBy.length, 0);

function openGate() {
  process.env.AUTH_DEV_LOGIN = "true";
  delete process.env.VERCEL_ENV;
}

beforeEach(() => {
  currentUserId = `seed-caller-${randomUUID()}`;
  delete process.env.AUTH_DEV_LOGIN;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("POST /api/dev/saved-days", () => {
  it("404s when dev login is off, without saying the route exists", async () => {
    const res = await POST();
    expect(res.status).toBe(404);
  });

  it("404s on a production deployment even with the opt-in set", async () => {
    process.env.AUTH_DEV_LOGIN = "true";
    process.env.VERCEL_ENV = "production";
    expect((await POST()).status).toBe(404);
  });

  it("401s an unauthenticated caller", async () => {
    openGate();
    currentUserId = null;
    expect((await POST()).status).toBe(401);
  });

  it("writes every fixture day with its cities DERIVED, not authored", async () => {
    openGate();
    const res = await POST();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ savedDays: IDS.length, adds: EXPECTED_ADDS });

    const rows = await db.select().from(savedDays).where(inArray(savedDays.id, IDS));
    expect(rows).toHaveLength(IDS.length);

    for (const fixture of SEEDED) {
      const row = rows.find((r) => r.id === fixture.savedDayId);
      expect(row, `no row for ${fixture.name}`).toBeDefined();
      expect(row!.ownerId).toBe(fixture.ownerId);
      expect(row!.visibility).toBe(fixture.visibility);
      // Written out, NOT computed with `citiesOfStops`. Deriving the expected
      // value with the same function the seeder uses makes the assertion a
      // tautology: get the rule wrong and both sides move together while the
      // test stays green. These are the answers a person read off the stops.
      //
      // The interesting ones are the last two. "Kyoto, then an evening in
      // Osaka" has an un-citied Shinkansen stop in the middle, which must be
      // skipped rather than ending the list; and every day here must be in
      // TIME order with duplicates collapsed to first occurrence.
      // Raised in review on pull request 101.
      expect(row!.cities, `cities for ${fixture.name}`).toEqual(EXPECTED_CITIES[fixture.name]);
      // A public day carries a publish time; a private one does not.
      expect(row!.publishedAt === null).toBe(fixture.visibility === "private");
    }
  });

  // The starter days author WHEN they were kept, and the route must write that
  // rather than "now". Discover's season filter buckets from this exact column
  // (`Season`, apps/web/src/lib/playbooks.ts), so a route that stamped every row
  // with the seed time would put all eleven days in one season and leave three
  // quarters of that control returning nothing — with the seed still looking
  // correct in every other respect.
  it("writes each starter day's authored kept-on date, not the seed time", async () => {
    openGate();
    expect((await POST()).status).toBe(200);

    const rows = await db
      .select()
      .from(savedDays)
      .where(inArray(savedDays.id, STARTER_SAVED_DAYS.map((d) => d.savedDayId)));

    for (const fixture of STARTER_SAVED_DAYS) {
      const row = rows.find((r) => r.id === fixture.savedDayId);
      expect(row, `no row for ${fixture.name}`).toBeDefined();
      expect(fixture.keptOn, `${fixture.name} has no keptOn`).toBeDefined();
      expect(row!.createdAt.toISOString()).toBe(new Date(fixture.keptOn!).toISOString());
    }

    // And the point of authoring them: all four seasons are occupied, so every
    // option of the filter has something behind it in a fresh database.
    const months = new Set(STARTER_SAVED_DAYS.map((d) => new Date(d.keptOn!).getUTCMonth() + 1));
    const seasons = new Set(
      [...months].map((m) => (m <= 2 || m === 12 ? "winter" : m <= 5 ? "spring" : m <= 8 ? "summer" : "fall")),
    );
    expect(seasons).toEqual(new Set(["spring", "summer", "fall", "winter"]));
  });

  // "Kept out of …" is the line every shared day leads with. Eleven days all
  // naming the same source trip is a library that reads as one trip cut up.
  it("gives the starter days source trips of their own", async () => {
    openGate();
    expect((await POST()).status).toBe(200);

    const rows = await db
      .select()
      .from(savedDays)
      .where(inArray(savedDays.id, STARTER_SAVED_DAYS.map((d) => d.savedDayId)));
    const sources = new Set(rows.map((r) => r.sourceTripName));
    expect(sources.size).toBeGreaterThan(1);
    expect([...sources]).not.toContain("Japan: Tokyo → Kyoto → Osaka");
  });

  it("writes the ledger, and the counter agrees with it row for row", async () => {
    openGate();
    expect((await POST()).status).toBe(200);

    for (const fixture of SEEDED) {
      const ledger = await db
        .select()
        .from(savedDayAdds)
        .where(eq(savedDayAdds.savedDayId, fixture.savedDayId));
      expect(ledger).toHaveLength(fixture.addedBy.length);
      expect(ledger.map((r) => r.tripId).sort()).toEqual(
        fixture.addedBy.map((a) => a.tripId).sort(),
      );

      const row = await db
        .select({ adds: savedDays.adds })
        .from(savedDays)
        .where(eq(savedDays.id, fixture.savedDayId));
      expect(row[0]!.adds).toBe(fixture.addedBy.length);
    }
  });

  // Re-seeding is what `db:reseed` does, and a seeder that doubled its own
  // ledger on the second run would double `adds` with it — the exact
  // counter-versus-ledger disagreement the whole link exists to prevent.
  it("is idempotent: a second run leaves the same rows and the same counts", async () => {
    openGate();
    expect((await POST()).status).toBe(200);
    expect((await POST()).status).toBe(200);

    expect(await db.select().from(savedDays).where(inArray(savedDays.id, IDS))).toHaveLength(
      IDS.length,
    );
    expect(
      await db.select().from(savedDayAdds).where(inArray(savedDayAdds.savedDayId, IDS)),
    ).toHaveLength(EXPECTED_ADDS);
    for (const fixture of SEEDED) {
      const row = await db
        .select({ adds: savedDays.adds })
        .from(savedDays)
        .where(eq(savedDays.id, fixture.savedDayId));
      expect(row[0]!.adds).toBe(fixture.addedBy.length);
    }
  });

  // A re-seed deletes and rewrites the rows under the same ids, and
  // `newSavedDayRow` writes them unreviewed. The reviews on them are not the
  // seed's to delete, so the counters are recomputed from them instead —
  // without that, every re-seed zeroed a reviewed day's rating (M12 link 2).
  it("keeps the review counters true to the reviews across a re-seed", async () => {
    openGate();
    expect((await POST()).status).toBe(200);
    const day = SEEDED.find((d) => d.visibility === "public")!;
    const reviewer = `seed-reviewer-${randomUUID()}`;
    expect((await putReview(day.savedDayId, reviewer, { stars: 4, note: null })).kind).toBe("saved");

    expect((await POST()).status).toBe(200);
    const [row] = await db
      .select({ rating: savedDays.rating, reviewCount: savedDays.reviewCount })
      .from(savedDays)
      .where(eq(savedDays.id, day.savedDayId));
    expect(row).toEqual({ rating: 4, reviewCount: 1 });
    expect(await reviewCounterDrift(IDS)).toEqual([]);

    await deleteReview(day.savedDayId, reviewer);
  });

  // The same rewrite would otherwise clear `moderated_at` — `newSavedDayRow`
  // writes a fresh row with none — and republish a day an operator had hidden.
  it("keeps a moderated day moderated across a re-seed", async () => {
    openGate();
    expect((await POST()).status).toBe(200);
    const day = SEEDED.find((d) => d.visibility === "public")!;
    const hiddenAt = new Date("2026-09-20T12:00:00.000Z");
    await db
      .update(savedDays)
      .set({ moderatedAt: hiddenAt, moderationNote: "spam" })
      .where(eq(savedDays.id, day.savedDayId));

    try {
      expect((await POST()).status).toBe(200);
      const [row] = await db
        .select({ moderatedAt: savedDays.moderatedAt, moderationNote: savedDays.moderationNote })
        .from(savedDays)
        .where(eq(savedDays.id, day.savedDayId));
      expect(row).toEqual({ moderatedAt: hiddenAt, moderationNote: "spam" });
    } finally {
      // Fixed ids, shared with every other file's reads of the demo library.
      await db
        .update(savedDays)
        .set({ moderatedAt: null, moderationNote: null })
        .where(eq(savedDays.id, day.savedDayId));
    }
  });
});
