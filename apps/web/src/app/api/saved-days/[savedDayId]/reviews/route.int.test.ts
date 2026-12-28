import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REVIEW_NOTE_MAX, SavedDayVisibility, type Review, type ReviewSummary, type SavedDayReviewsResponse } from "@tc/contracts";
import { scenarios } from "@tc/factories";
import { db } from "@/server/db/client";
import { savedDayReviews, savedDays, users } from "@/server/db/schema";
import { putReview, recomputeReviewCounters } from "@/server/library/reviews";
import { deleteSavedDay, saveDay, setSavedDayVisibility } from "@/server/library/savedDays";
import { entitleAccounts, entitleByGrant } from "@/server/test-support/entitledAccount";

// The reviews route (M12 links 1-3), walked as the people who use it: an author
// who publishes, a reader who rates, and nobody signed in. The counters' own
// agreement with the rows is `server/reviews.int.test.ts`; this file owns the
// status codes and what a client is handed back.
//
// Actors minted per test (KI-69), so every count below is exact. Both hold
// `plus@v1`, because leaving a review needs `playbook.review` (ADR-071) and the
// gate answers before `own-day` or a private day's 404; the suite about that
// gate mints its own free account.

let AUTHOR = "";
let READER = "";
let currentUserId: string | null = null;

vi.mock("@/server/identity/auth", () => ({
  auth: vi.fn(async () => (currentUserId ? { user: { id: currentUserId } } : null)),
}));

const { GET, PUT, DELETE } = await import("./route");

beforeEach(async () => {
  AUTHOR = `m12-author-${randomUUID().slice(0, 8)}`;
  READER = `m12-reader-${randomUUID().slice(0, 8)}`;
  currentUserId = null;
  await entitleAccounts([AUTHOR, READER], "plus");
});

afterEach(() => {
  vi.useRealTimers();
});

/** A one-day Playbook of AUTHOR's, from the factory's ordinary trip. Published unless told otherwise. */
async function authorsDay(visibility: SavedDayVisibility = "public"): Promise<string> {
  const detail = scenarios.threeDayTrip();
  const saved = await saveDay({ name: "Reviewed", dayIds: [detail.days[0]!.dayId] }, detail, AUTHOR);
  if (!saved.ok) throw new Error(saved.error.message);
  if (visibility === "public") await setSavedDayVisibility(saved.value.savedDayId, AUTHOR, "public");
  return saved.value.savedDayId;
}

const ctx = (savedDayId: string) => ({ params: Promise.resolve({ savedDayId }) });

const put = (savedDayId: string, body: unknown) =>
  PUT(new Request("http://test/x", { method: "PUT", body: JSON.stringify(body) }), ctx(savedDayId));

async function read(savedDayId: string): Promise<SavedDayReviewsResponse> {
  const res = await GET(new Request("http://test/x"), ctx(savedDayId));
  expect(res.status).toBe(200);
  return (await res.json()) as SavedDayReviewsResponse;
}

type Saved = { review: Review; summary: ReviewSummary };

describe("PUT /api/saved-days/:id/reviews", () => {
  it("rates a published day and hands back the recomputed summary", async () => {
    const id = await authorsDay();
    currentUserId = READER;

    const res = await put(id, { stars: 4, note: "Worth the early start." });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Saved;
    expect(body.review).toMatchObject({ reviewerId: READER, stars: 4, note: "Worth the early start.", isMine: true });
    expect(body.summary).toEqual({ average: 4, count: 1, histogram: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 0 } });
  });

  it("updates a second post rather than adding a row, and the average moves", async () => {
    const id = await authorsDay();
    currentUserId = READER;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-20T10:00:00.000Z"));
    const first = (await (await put(id, { stars: 5 })).json()) as Saved;
    vi.setSystemTime(new Date("2026-09-21T10:00:00.000Z"));
    const second = (await (await put(id, { stars: 2 })).json()) as Saved;

    expect(second.summary).toMatchObject({ average: 2, count: 1 });
    expect(second.review.createdAt).toBe(first.review.createdAt);
    expect(second.review.updatedAt).toBe("2026-09-21T10:00:00.000Z");
    const rows = await db.select().from(savedDayReviews).where(eq(savedDayReviews.savedDayId, id));
    expect(rows).toHaveLength(1);
  });

  it("refuses a note one character over the cap, and writes nothing", async () => {
    const id = await authorsDay();
    currentUserId = READER;

    expect((await put(id, { stars: 3, note: "x".repeat(REVIEW_NOTE_MAX + 1) })).status).toBe(400);
    expect((await read(id)).summary.count).toBe(0);
    // The cap itself is allowed — refused past it, not at it.
    expect((await put(id, { stars: 3, note: "x".repeat(REVIEW_NOTE_MAX) })).status).toBe(200);
  });

  it("refuses the author rating their own day", async () => {
    const id = await authorsDay();
    currentUserId = AUTHOR;

    const res = await put(id, { stars: 5 });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "own-day" });
  });

  it("404s a private, a deleted and a moderated day alike", async () => {
    const privateDay = await authorsDay("private");
    const deletedDay = await authorsDay("private");
    await deleteSavedDay(deletedDay, AUTHOR);
    const moderatedDay = await authorsDay();
    // Unit 3 owns the operator action; the column is what this route reads.
    await db.update(savedDays).set({ moderatedAt: new Date() }).where(eq(savedDays.id, moderatedDay));

    currentUserId = READER;
    for (const id of [privateDay, deletedDay, moderatedDay]) {
      expect((await put(id, { stars: 4 })).status, id).toBe(404);
    }
    // Even the author: reviewing a private day is not a thing, own or not.
    currentUserId = AUTHOR;
    expect((await put(privateDay, { stars: 4 })).status).toBe(404);
  });

  it("409s a review queued against a publish the author has since replaced", async () => {
    const id = await authorsDay();
    const [row] = await db.select().from(savedDays).where(eq(savedDays.id, id));
    const current = row!.publishedAt!.toISOString();
    currentUserId = READER;

    const stale = await put(id, { stars: 4, seenPublishedAt: "2026-01-01T00:00:00.000Z" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({
      error: "day-changed",
      changedAt: current,
      authorDisplayName: expect.any(String),
    });
    expect((await read(id)).summary.count).toBe(0);

    expect((await put(id, { stars: 4, seenPublishedAt: current })).status).toBe(200);
  });

  // The reads opened to a reader with no account (ADR-061); the writes did not.
  it("401s a write when nobody is signed in", async () => {
    const id = await authorsDay();
    expect((await put(id, { stars: 4 })).status).toBe(401);
    expect((await DELETE(new Request("http://test/x", { method: "DELETE" }), ctx(id))).status).toBe(401);
  });
});

describe("GET /api/saved-days/:id/reviews, read by nobody signed in (ADR-061)", () => {
  /** Nobody signed in, from an IP of its own — anonymous reads are charged per IP. */
  const anonymousRead = (savedDayId: string) =>
    GET(new Request("http://test/x", { headers: { "x-forwarded-for": `anon-${randomUUID()}` } }), ctx(savedDayId));

  it("lists a published day's reviews with nothing marked as theirs", async () => {
    const id = await authorsDay();
    currentUserId = READER;
    expect((await put(id, { stars: 4, note: "Go early." })).status).toBe(200);
    // The witness: to its writer this review IS theirs, so `mine: null` below
    // is the null reader's answer, not an empty fixture's.
    expect((await read(id)).mine?.reviewerId).toBe(READER);

    currentUserId = null;
    const res = await anonymousRead(id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as SavedDayReviewsResponse;
    expect(body.mine).toBeNull();
    expect(body.reviews.map((r) => [r.reviewerId, r.isMine])).toEqual([[READER, false]]);
    expect(body.summary.count).toBe(1);
  });

  it("404s a private day and a moderated one, as it does a signed-in stranger", async () => {
    const privateDay = await authorsDay("private");
    const moderatedDay = await authorsDay();
    await db.update(savedDays).set({ moderatedAt: new Date() }).where(eq(savedDays.id, moderatedDay));
    for (const id of [privateDay, moderatedDay]) {
      expect((await anonymousRead(id)).status, id).toBe(404);
    }
  });
});

// Mitchell, 2026-10-02 (ADR-061 decision 4, amended): a byline is the
// reviewer's public name — first name and last initial of what they chose,
// else their sign-in name — and the day-changed banner names the author the
// same way. Surnames and addresses are seeded so there is something to leak.
describe("what a review calls people", () => {
  const OTHER = () => `m12-other-${AUTHOR.slice(-8)}`;

  beforeEach(async () => {
    await entitleAccounts([AUTHOR, READER]);
    await db
      .update(users)
      .set({ displayName: "Mei Lin", name: "Mei Lin", email: `${AUTHOR}@example.com` })
      .where(eq(users.id, AUTHOR));
    await db
      .update(users)
      .set({ displayName: "Dee Ray", name: "Dana Reyes", publicDisplayName: true, email: `${READER}@example.com` })
      .where(eq(users.id, READER));
  });

  it("bylines each reviewer by public name, and one with no account by handle", async () => {
    const id = await authorsDay();
    currentUserId = READER;
    const res = await put(id, { stars: 5 });
    expect(((await res.json()) as Saved).review.reviewerDisplayName).toBe("Dee R.");
    // No `users` row at all: the handle, as before. Written below the route,
    // because an account with no row is `free` and the route refuses it now; a
    // review like this is one such an account left before the gate.
    expect((await putReview(id, OTHER(), { stars: 3, note: null })).kind).toBe("saved");

    currentUserId = READER;
    const body = await read(id);
    expect(Object.fromEntries(body.reviews.map((r) => [r.reviewerId, r.reviewerDisplayName]))).toEqual({
      [READER]: "Dee R.",
      [OTHER()]: `Traveler ${OTHER().replace(/[^A-Za-z0-9]/g, "").slice(-6)}`,
    });
    expect(body.mine?.reviewerDisplayName).toBe("Dee R.");
    const wire = JSON.stringify(body);
    for (const leak of ["Reyes", "Ray", "@example.com"]) expect(wire).not.toContain(leak);
  });

  it("names the author by public name when the day changed under a review", async () => {
    const id = await authorsDay();
    currentUserId = READER;
    const stale = await put(id, { stars: 4, seenPublishedAt: "2026-01-01T00:00:00.000Z" });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { authorDisplayName: string }).authorDisplayName).toBe("Mei L.");
  });
});

describe("GET and DELETE /api/saved-days/:id/reviews", () => {
  it("reads a review back on a later request, as the reviewer and as anyone else", async () => {
    const id = await authorsDay();
    currentUserId = READER;
    await put(id, { stars: 5, note: "Go early." });

    // A sign-out, a sign-in or a restart is a fresh request and nothing more:
    // the review is a row, so the next GET reads it back from the table.
    const mine = await read(id);
    expect(mine.mine).toMatchObject({ stars: 5, note: "Go early.", isMine: true });
    expect(mine.reviews).toHaveLength(1);

    currentUserId = AUTHOR;
    const theirs = await read(id);
    expect(theirs.mine).toBeNull();
    expect(theirs.reviews[0]).toMatchObject({ reviewerId: READER, isMine: false });
    expect(theirs.summary).toMatchObject({ average: 5, count: 1 });
  });

  it("withdraws the caller's own review, and 404s when there is none", async () => {
    const id = await authorsDay();
    currentUserId = READER;
    await put(id, { stars: 1 });

    const remove = () => DELETE(new Request("http://test/x", { method: "DELETE" }), ctx(id));
    const res = await remove();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { summary: ReviewSummary }).summary).toMatchObject({ average: null, count: 0 });
    expect((await remove()).status).toBe(404);
  });

  // A hidden review answers as absent to its writer. If DELETE removed it, the
  // next PUT would insert a fresh visible row and undo the moderator's hide.
  it("404s a DELETE of a hidden review, and a PUT after it leaves the review hidden", async () => {
    const id = await authorsDay();
    const other = `m12-other-${randomUUID().slice(0, 8)}`;
    expect((await putReview(id, other, { stars: 5, note: null })).kind).toBe("saved");
    currentUserId = READER;
    await put(id, { stars: 1 });

    const mine = and(eq(savedDayReviews.savedDayId, id), eq(savedDayReviews.reviewerId, READER));
    // Unit 3's hide, in its shape: flag, then recompute, in one transaction.
    await db.transaction(async (tx) => {
      await tx.update(savedDayReviews).set({ hiddenAt: new Date() }).where(mine);
      await recomputeReviewCounters(tx, id);
    });
    const counters = async () =>
      (
        await db
          .select({ rating: savedDays.rating, reviewCount: savedDays.reviewCount })
          .from(savedDays)
          .where(eq(savedDays.id, id))
      )[0];
    expect(await counters()).toEqual({ rating: 5, reviewCount: 1 });

    expect((await DELETE(new Request("http://test/x", { method: "DELETE" }), ctx(id))).status).toBe(404);
    await put(id, { stars: 1 });

    const [row] = await db.select().from(savedDayReviews).where(mine);
    expect(row?.hiddenAt).toBeInstanceOf(Date);
    expect(await counters()).toEqual({ rating: 5, reviewCount: 1 });
  });
});

// Mitchell, 2026-10-11 (M42 D3, ADR-071): leaving a review needs Plus or
// Premium, "the cost keeps spammers out". Reading stays open, a free account's
// existing review stays, and no paying account loses anything.
describe("leaving a review needs playbook.review (ADR-071)", () => {
  async function freeAccount(): Promise<string> {
    const id = `m42-free-${randomUUID().slice(0, 8)}`;
    await entitleAccounts([id], "free");
    return id;
  }

  it("402s a free account, and writes nothing", async () => {
    const id = await authorsDay();
    currentUserId = await freeAccount();

    const res = await put(id, { stars: 4 });
    expect(res.status).toBe(402);
    expect(((await res.json()) as { code: string }).code).toBe("review-not-entitled");
    expect((await read(id)).summary.count).toBe(0);
  });

  // The no-loss guarantee: plus@v1 was sold before the entitlement existed,
  // and gains it in place rather than stranding every holder and every trial.
  it("lets a plus@v1 holder review", async () => {
    const id = await authorsDay();
    currentUserId = READER;
    expect((await put(id, { stars: 5 })).status).toBe(200);
  });

  it("lets an operator-granted Plus account review", async () => {
    const id = await authorsDay();
    const granted = `m42-granted-${randomUUID().slice(0, 8)}`;
    await entitleByGrant(granted, "plus");
    currentUserId = granted;
    expect((await put(id, { stars: 5 })).status).toBe(200);
  });

  it("lets a premium@v1 and a premium@v2 holder review", async () => {
    const id = await authorsDay();
    for (const version of [1, 2]) {
      const holder = `m42-premium-${randomUUID().slice(0, 8)}`;
      await entitleAccounts([holder], "premium");
      await db.update(users).set({ planVersion: version }).where(eq(users.id, holder));
      currentUserId = holder;
      expect((await put(id, { stars: 4 })).status, `premium@v${version}`).toBe(200);
    }
  });

  it("still shows a free account's review, and lets it withdraw it", async () => {
    const id = await authorsDay();
    const free = await freeAccount();
    // Left before the gate shipped, which is the only way a free account has one.
    expect((await putReview(id, free, { stars: 3, note: "Before the gate." })).kind).toBe("saved");

    expect((await read(id)).reviews.map((r) => r.reviewerId)).toEqual([free]);

    currentUserId = free;
    const res = await DELETE(new Request("http://test/x", { method: "DELETE" }), ctx(id));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { summary: ReviewSummary }).summary.count).toBe(0);
  });
});
