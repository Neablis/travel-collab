import { randomUUID } from "node:crypto";
import { beforeAll, expect, it, describe, vi } from "vitest";
import type { DiscoverResponse, LeaderboardResponse, PublicProfileResponse } from "@/lib/playbooks";
import { executeTripCommand } from "@/server/planning/commands";
import { sharedDayView } from "@/server/library/sharedDayView";
import { db } from "@/server/db/client";
import { savedDays, users } from "@/server/db/schema";
import { entitleAccounts } from "@/server/test-support/entitledAccount";
import { eq } from "drizzle-orm";

// The leaderboard (M11b link 7) and the public profile (link 8), against the
// real ledger.
//
// The board is global by construction — it ranks everyone who has ever had a
// day taken — so nothing here asserts a POSITION. It asserts the two things the
// gate actually names: the numbers are the ledger's, and this run's two people
// sit in the ledger's order relative to each other. Cities are minted for
// `route.int.test.ts`'s reason.
const RUN = randomUUID().slice(0, 8);
const POPULAR = `board-popular-${RUN}`;
const QUIET = `board-quiet-${RUN}`;
const TAKER = `board-taker-${RUN}`;

const city = (stem: string) => `${stem}${randomUUID().slice(0, 8)}`;

let currentUserId: string | null = POPULAR;

vi.mock("@/server/identity/auth", () => ({
  auth: vi.fn(async () => (currentUserId ? { user: { id: currentUserId } } : null)),
}));

const { GET: BOARD } = await import("./route");

/**
 * A request from a reader with no account, from an IP of its own: anonymous
 * reads are charged per IP (`publicLibraryLimit.ts`), and a shared one would
 * make this file's count depend on every other file's.
 */
const anonymous = () =>
  new Request("http://test/x", { headers: { "x-forwarded-for": `anon-${randomUUID()}` } });
const { GET: PROFILE } = await import("../profile/[userId]/route");
const { GET: DISCOVER } = await import("../route");
const { POST: SAVE } = await import("../../saved-days/route");
const { POST: PUBLISH } = await import("../../saved-days/[savedDayId]/publish/route");
const { POST: INSERT } = await import("../../trips/[tripId]/saved-days/[savedDayId]/route");

async function saveDay(name: string, cityName: string): Promise<string> {
  const tripId = randomUUID();
  const dayId = randomUUID();
  await executeTripCommand({ type: "CreateTrip", tripId, name: "Source" }, currentUserId!);
  await executeTripCommand({ type: "AddDay", tripId, dayId }, currentUserId!);
  await executeTripCommand(
    {
      type: "AddActivity",
      tripId,
      activityId: randomUUID(),
      dayId,
      title: `Stop in ${cityName}`,
      timeWindow: { start: "09:00", end: "10:00" },
      location: { name: `Place in ${cityName}`, city: cityName },
    },
    currentUserId!,
  );
  const res = await SAVE(
    new Request("http://test/x", { method: "POST", body: JSON.stringify({ name, tripId, dayIds: [dayId] }) }),
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { savedDay: { savedDayId: string } }).savedDay.savedDayId;
}

async function publish(savedDayId: string): Promise<void> {
  const res = await PUBLISH(new Request("http://test/x", { method: "POST" }), {
    params: Promise.resolve({ savedDayId }),
  });
  expect(res.status).toBe(200);
}

/** Take a day into a fresh DATED trip, so the add counts (link 4's rule). */
async function take(savedDayId: string): Promise<void> {
  const tripId = randomUUID();
  await executeTripCommand({ type: "CreateTrip", tripId, name: "Target" }, currentUserId!);
  const dated = await executeTripCommand(
    {
      type: "SetTripDates",
      tripId,
      startDate: "2027-04-01",
      endDate: "2027-04-02",
      newDayIds: [randomUUID(), randomUUID()],
    },
    currentUserId!,
  );
  if (!dated.ok) throw new Error(`could not date the trip: ${dated.error.message}`);
  const res = await INSERT(new Request("http://test/x", { method: "POST" }), {
    params: Promise.resolve({ tripId, savedDayId }),
  });
  expect(res.status).toBe(200);
}

async function board(): Promise<{ status: number; body: LeaderboardResponse }> {
  const res = await BOARD(new Request("http://test/x"));
  return { status: res.status, body: (await res.json()) as LeaderboardResponse };
}

async function profile(userId: string): Promise<PublicProfileResponse> {
  const res = await PROFILE(new Request("http://test/x"), {
    params: Promise.resolve({ userId }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as PublicProfileResponse;
}

// The whole scenario, built once: two authors whose numbers could be swapped
// without either of them being obviously wrong (2 days/1 add vs 1 day/2 adds).
const CITY = city("board");
let popularDay: string;
let alsoPopularDay: string;
let quietDay: string;

{
  currentUserId = POPULAR;
  popularDay = await saveDay(`Popular ${RUN}`, CITY);
  await publish(popularDay);
  alsoPopularDay = await saveDay(`Also popular ${RUN}`, CITY);
  await publish(alsoPopularDay);

  currentUserId = QUIET;
  quietDay = await saveDay(`Quiet ${RUN}`, CITY);
  await publish(quietDay);

  // Two different people take the popular day into two different dated trips —
  // two ledger rows. The quiet author's day is taken by nobody.
  currentUserId = TAKER;
  await take(popularDay);
  currentUserId = QUIET;
  await take(popularDay);

  // The author taking their OWN day into their OWN trip: link 4's surviving
  // negative case, and the one that would inflate a board that counted raw
  // inserts. Present here so the board's number is proof the rule held.
  currentUserId = POPULAR;
  await take(popularDay);
}

describe("GET /api/playbooks/board", () => {
  // ADR-061: the board is public. A reader with no account has no row, so
  // there is nothing to tint — `meUserId` is null, not absent and not 401.
  it("serves a reader with no account, with no row of theirs", async () => {
    currentUserId = null;
    const res = await BOARD(anonymous());
    expect(res.status).toBe(200);
    const body = (await res.json()) as LeaderboardResponse;
    expect(body.meUserId).toBeNull();
    expect(body.authors.map((a) => a.userId)).toContain(POPULAR);
    currentUserId = POPULAR;
  });

  it("counts the LEDGER, not raw inserts, and ranks on it", async () => {
    currentUserId = TAKER;
    const { body } = await board();
    const popular = body.authors.find((a) => a.userId === POPULAR)!;
    const quiet = body.authors.find((a) => a.userId === QUIET)!;

    // Three inserts happened against the popular day; two of them counted. The
    // author's own add is the one that did not.
    expect(popular.adds).toBe(2);
    expect(quiet.adds).toBe(0);
    // Playbooks SHARED is the published count, and it is deliberately not the
    // ranking: the person with more days is not the person with more adds here,
    // so a board that ranked on post volume would order these two the other way.
    expect(popular.playbooksShared).toBe(2);
    expect(quiet.playbooksShared).toBe(1);

    const order = body.authors.map((a) => a.userId);
    expect(order.indexOf(POPULAR)).toBeLessThan(order.indexOf(QUIET));
  });

  it("tells the reader which row is theirs, without moving it", async () => {
    currentUserId = QUIET;
    const { body } = await board();
    expect(body.meUserId).toBe(QUIET);
    // Never pinned: the quiet author has fewer adds than the popular one and
    // stays below them on their OWN view of the board.
    const order = body.authors.map((a) => a.userId);
    expect(order.indexOf(POPULAR)).toBeLessThan(order.indexOf(QUIET));
  });

  it("ranks on adds sorted descending, over every row it returns", async () => {
    currentUserId = TAKER;
    const { body } = await board();
    const adds = body.authors.map((a) => a.adds);
    // The witness. "Already sorted" is true of a single row and of any run of
    // equal values, so without a floor this held whatever the board returned,
    // including one row (CodeRabbit, PR 102). The floors are what this run's
    // own seed guarantees rather than a guess: POPULAR sits at 2 adds and QUIET
    // at 0, so there are at least two rows carrying at least two values.
    expect(adds.length, "a one-row board is sorted by accident").toBeGreaterThan(1);
    expect(new Set(adds).size, "an all-equal board is sorted by accident").toBeGreaterThan(1);
    expect(adds).toEqual([...adds].sort((x, y) => y - x));
  });
});

describe("GET /api/playbooks/profile/:userId", () => {
  // ADR-061: a profile is already the page everybody sees alike, so a reader
  // with no account gets exactly the signed-in stranger's page.
  it("serves a reader with no account the same page a signed-in stranger sees", async () => {
    currentUserId = TAKER;
    const stranger = await profile(POPULAR);
    currentUserId = null;
    const res = await PROFILE(anonymous(), { params: Promise.resolve({ userId: POPULAR }) });
    expect(res.status).toBe(200);
    const seen = (await res.json()) as PublicProfileResponse;
    expect(seen.days.map((d) => d.savedDayId).sort()).toEqual(stranger.days.map((d) => d.savedDayId).sort());
    expect(seen.days).toHaveLength(2);
    expect(seen.days.every((d) => !d.isMine)).toBe(true);
    currentUserId = POPULAR;
  });

  // The exit-gate box: "a profile's day count and adds AGREE with the same
  // person's numbers in Discover — checked against a seed where they could
  // disagree." The two are computed differently on purpose: the profile counts
  // the ledger, and a Discover card carries the denormalised `saved_days.adds`.
  // If those ever came apart, this is where it shows.
  it("agrees with Discover about the same person's days and adds", async () => {
    currentUserId = TAKER;
    const seen = await profile(POPULAR);

    const res = await DISCOVER(new Request(`http://test/api/playbooks?city=${CITY}`));
    const discovered = (await res.json()) as { days: { ownerId: string; adds: number; savedDayId: string }[] };
    const theirs = discovered.days.filter((d) => d.ownerId === POPULAR);

    expect(seen.author.playbooksShared).toBe(theirs.length);
    expect(seen.author.adds).toBe(theirs.reduce((sum, d) => sum + d.adds, 0));
    expect(seen.days.map((d) => d.savedDayId).sort()).toEqual(
      theirs.map((d) => d.savedDayId).sort(),
    );
  });

  it("derives the cities that person knows from their published days", async () => {
    currentUserId = TAKER;
    const seen = await profile(POPULAR);
    expect(seen.knows).toEqual([{ city: CITY, days: 2 }]);
  });

  // A private day is not shared, so it is not on the profile — even when the
  // reader IS its author. A profile is what other people see.
  // A profile is what OTHER people see, so its owner gets the same page: the
  // third day here is saved and never published, and must not appear for the
  // author any more than for a stranger.
  //
  // This is the test that caught `everyone` becoming a superset (2026-09-01):
  // the profile used to get "published only" for free from that scope, and the
  // moment the scope widened, an author saw three days where everybody else saw
  // two. The rule is now stated rather than implied — `publishedOnly` on the
  // query — and this is what holds it.
  it("shows the author the same page everybody else sees", async () => {
    currentUserId = POPULAR;
    await saveDay(`Kept back ${RUN}`, CITY);
    const mine = await profile(POPULAR);
    expect(mine.author.playbooksShared).toBe(2);
    expect(mine.days).toHaveLength(2);
    expect(mine.days.map((d) => d.name)).not.toContain(`Kept back ${RUN}`);
  });

  // A profile reached from a stale link is an honest empty page, not a 404 —
  // which would answer "does this account exist" for anyone who asked.
  it("answers for somebody with no days at all", async () => {
    currentUserId = TAKER;
    const nobody = await profile(`board-ghost-${RUN}`);
    expect(nobody.author).toEqual({
      userId: `board-ghost-${RUN}`,
      // NOT a derived handle. The id is what the profile IS and what the URL
      // carries, and the name is still never the raw identifier ("Dont show
      // the UUID", 2026-09-01) — but it is no longer `Traveler ${RUN.slice(-6)}`
      // either, which is what this asserted until 2026-09-07. `board-ghost-…`
      // is an id no account has, and six characters off the end of any string
      // a stranger types into the URL rendered as a plausible individual who
      // had simply shared nothing (KI-2026-09-05-y / F-G05). Zero days and zero
      // adds is the strongest thing that can be said without answering "does
      // this account exist", so that is what it says. The suffix and its width
      // are still pinned, for the people the leaderboard actually ranks, by
      // `src/lib/displayName.test.ts` and by "keeps the derived handle for
      // somebody who HAS shared" below.
      displayName: "A traveler",
      playbooksShared: 0,
      // The deprecated alias (`server/library/playbookWireAliases.ts`) — goes with it.
      daysShared: 0,
      adds: 0,
      reviewsReceived: 0,
      averageRating: null,
    });
    expect(nobody.days).toEqual([]);
    expect(nobody.knows).toEqual([]);
  });

  // The other side of the neutral name, and the reason it is conditioned on
  // "has nothing" rather than applied to every profile: the leaderboard ranks
  // people against each other, so everyone with days or adds must still render
  // as somebody in particular. A flat "A traveler" for POPULAR here would make
  // every row on that page the same person — the failure `lib/displayName.ts`'s
  // six-character suffix exists to prevent.
  // POPULAR has no `users` name, so the handle is `publicNameFor`'s answer;
  // the named cases are "what the library calls a person" below.
  it("keeps the derived handle for somebody who HAS shared", async () => {
    currentUserId = TAKER;
    const seen = await profile(POPULAR);
    expect(seen.author.displayName).toBe(`Traveler ${POPULAR.replace(/[^A-Za-z0-9]/g, "").slice(-6)}`);
    expect(seen.author.playbooksShared).toBeGreaterThan(0);
  });

  // THE OTHER HALF OF THE SAME CONDITION, and the test above cannot reach it.
  // `publicAuthor` neutralises on `playbooksShared === 0 && adds === 0`, so an
  // implementation that dropped the `adds` clause entirely would pass every
  // other test in this file (CodeRabbit, PR #155; and the path instruction that
  // an invariant asserted only in a comment is the KI-1 / KI-14 defect class).
  //
  // The state is reachable and is not contrived: publish a day, let somebody
  // take it, then unpublish. The ledger row survives — that is the point of a
  // ledger — so the author has adds but nothing currently shared. Flipped
  // through the database because no route unpublishes, and inventing one for a
  // test would be the tail wagging the dog.
  it("keeps the derived handle for somebody with adds but nothing currently shared", async () => {
    const UNSHARED = `board-unshared-${RUN}`;
    currentUserId = UNSHARED;
    const day = await saveDay(`Unshared ${RUN}`, CITY);
    await publish(day);
    currentUserId = TAKER;
    await take(day);

    await db
      .update(savedDays)
      .set({ visibility: "private" })
      .where(eq(savedDays.id, day));

    currentUserId = TAKER;
    const seen = await profile(UNSHARED);
    expect(seen.author.playbooksShared).toBe(0);
    expect(seen.author.adds).toBeGreaterThan(0);
    expect(seen.author.displayName).toBe(
      `Traveler ${UNSHARED.replace(/[^A-Za-z0-9]/g, "").slice(-6)}`,
    );
  });

  // KI-2026-09-19-c. The count is of PLAYBOOKS — published `saved_days` rows —
  // and since M23 a Playbook is a sequence, so one three-day Playbook adds ONE.
  // The field used to be called `daysShared`, which read "1 day shared" beneath a
  // Playbook three days long. This pins the number to the noun: an author
  // whose only Playbook is three days long has shared exactly one Playbook.
  it("counts a three-day Playbook as one playbook shared", async () => {
    const SEQUENCE = `board-sequence-${RUN}`;
    currentUserId = SEQUENCE;
    const tripId = randomUUID();
    const dayIds = [randomUUID(), randomUUID(), randomUUID()];
    await executeTripCommand({ type: "CreateTrip", tripId, name: "Three days" }, SEQUENCE);
    for (const dayId of dayIds) {
      await executeTripCommand({ type: "AddDay", tripId, dayId }, SEQUENCE);
      await executeTripCommand(
        {
          type: "AddActivity",
          tripId,
          activityId: randomUUID(),
          dayId,
          title: `Stop in ${CITY}`,
          timeWindow: { start: "09:00", end: "10:00" },
          location: { name: `Place in ${CITY}`, city: CITY },
        },
        SEQUENCE,
      );
    }
    const res = await SAVE(
      new Request("http://test/x", {
        method: "POST",
        body: JSON.stringify({ name: `Sequence ${RUN}`, tripId, dayIds }),
      }),
    );
    expect(res.status).toBe(201);
    await publish(((await res.json()) as { savedDay: { savedDayId: string } }).savedDay.savedDayId);

    currentUserId = TAKER;
    const seen = await profile(SEQUENCE);
    expect(seen.days.map((d) => d.dayCount)).toEqual([3]);
    expect(seen.author.playbooksShared).toBe(1);
  });
});

// Mitchell, 2026-10-02 (ADR-061 decision 4, amended): the library names a
// person by first name and last initial — the chosen name, else the sign-in
// name, never the address — and keeps the handle for an account with no usable
// name. Every surface reads it off the same `users` columns, so the board, the
// profile and Discover are checked against one seed here. The surname and the
// address are seeded on every account so there is something to leak.
describe("what the library calls a person", () => {
  const CHOSEN = `board-chosen-${RUN}`;
  const SIGNED_IN = `board-signed-in-${RUN}`;
  const ADDRESS = `board-address-${RUN}`;
  const SILENT = `board-silent-${RUN}`;
  // M38 D2: chose a name, and did not opt in to publishing it.
  const PRIVATE = `board-private-${RUN}`;
  const NAMES_CITY = city("names");
  let privateDay = "";

  beforeAll(async () => {
    await entitleAccounts([CHOSEN, SIGNED_IN, ADDRESS, SILENT, PRIVATE]);
    const named = async (
      id: string,
      set: { name: string | null; displayName: string | null; publicDisplayName?: boolean },
    ) => db.update(users).set({ ...set, email: `${id}@example.com` }).where(eq(users.id, id));
    await named(CHOSEN, { displayName: "Dee Ray", name: "Dana Reyes", publicDisplayName: true });
    await named(PRIVATE, { displayName: "Pip Quill", name: "Paula Hart", publicDisplayName: false });
    await named(SIGNED_IN, { displayName: null, name: "Sam Ortiz" });
    await named(ADDRESS, { displayName: null, name: `${ADDRESS}@example.com` });
    await named(SILENT, { displayName: "Nora Quist", name: "Nora Quist" });
    for (const id of [CHOSEN, SIGNED_IN, ADDRESS]) {
      currentUserId = id;
      await publish(await saveDay(`Named ${id}`, NAMES_CITY));
    }
    currentUserId = PRIVATE;
    privateDay = await saveDay(`Named ${PRIVATE}`, NAMES_CITY);
    await publish(privateDay);
  });

  /**
   * The board row, the profile and the Discover card for one person, as a
   * stranger's client receives them. Signed in, so these reads are not charged
   * to the shared anonymous allowance; a name does not depend on the reader.
   */
  async function everywhere(userId: string) {
    currentUserId = TAKER;
    const onBoard = (await board()).body.authors.find((a) => a.userId === userId)!;
    const onProfile = (await profile(userId)).author;
    const res = await DISCOVER(new Request(`http://test/api/playbooks?city=${NAMES_CITY}`));
    const card = ((await res.json()) as DiscoverResponse).days.find((d) => d.ownerId === userId)!;
    return {
      names: [onBoard.displayName, onProfile.displayName, card.ownerDisplayName],
      wire: JSON.stringify([onBoard, onProfile, card]),
    };
  }

  it("prefers the name they chose and opted in to publishing, cut to its first word and last initial", async () => {
    const { names, wire } = await everywhere(CHOSEN);
    expect(names).toEqual(["Dee R.", "Dee R.", "Dee R."]);
    for (const leak of ["Reyes", "Ray", "Dana", "@example.com"]) expect(wire).not.toContain(leak);
  });

  // M38's gate: a display name is chosen for the people on a trip, and a
  // public page shows it only when its owner opts in (D2). Until then every
  // library surface — the board, the profile, Discover and the published
  // day's page — uses the sign-in name, and the chosen one is nowhere on the wire.
  it("never shows a chosen name its owner has not opted in to publishing", async () => {
    const { names, wire } = await everywhere(PRIVATE);
    expect(names).toEqual(["Paula H.", "Paula H.", "Paula H."]);
    const dayPage = await sharedDayView(privateDay, null);
    expect(dayPage?.author.displayName).toBe("Paula H.");
    for (const leak of ["Pip", "Quill"]) expect(wire + JSON.stringify(dayPage)).not.toContain(leak);
  });

  it("uses the sign-in name when nothing was chosen", async () => {
    const { names, wire } = await everywhere(SIGNED_IN);
    expect(names).toEqual(["Sam O.", "Sam O.", "Sam O."]);
    expect(wire).not.toContain("Ortiz");
  });

  it("keeps the handle when the only name is an address", async () => {
    const { names, wire } = await everywhere(ADDRESS);
    const handle = `Traveler ${ADDRESS.replace(/[^A-Za-z0-9]/g, "").slice(-6)}`;
    expect(names).toEqual([handle, handle, handle]);
    expect(wire).not.toContain("@example.com");
  });

  // `publicAuthor`'s rule survives the names: a profile with nothing shared and
  // no adds names nobody, so a URL cannot learn that an account exists or what
  // it is called. SILENT has a perfectly good name and must not get it here.
  it("names nobody on a profile with nothing on it, however good their name", async () => {
    currentUserId = TAKER;
    const author = (await profile(SILENT)).author;
    expect(author.displayName).toBe("A traveler");
    expect(JSON.stringify(author)).not.toContain("Nora");
  });
});

// Version skew across the KI-2026-09-19-c / KI-2026-09-25-a renames. A tab
// still on the previous bundle parses these bodies with schemas that REQUIRE
// `daysShared` and `sharedDayCount`; without them every one of these reads
// fails until reload. So for one release each route sends the old key beside
// the new one, same value. Delete this block with `playbookWireAliases.ts`.
describe("deprecated wire aliases (remove after the next deploy)", () => {
  it("sends the old key beside the new one, with the same value, on all three reads", async () => {
    currentUserId = TAKER;

    const onBoard = (await board()).body.authors.find((a) => a.userId === POPULAR) as unknown as Record<
      string,
      unknown
    >;
    expect(onBoard.playbooksShared).toBe(2);
    expect(onBoard.daysShared).toBe(onBoard.playbooksShared);

    const author = (await profile(POPULAR)).author as unknown as Record<string, unknown>;
    expect(author.playbooksShared).toBe(2);
    expect(author.daysShared).toBe(author.playbooksShared);

    const res = await DISCOVER(new Request(`http://test/api/playbooks?city=${CITY}`));
    const feed = (await res.json()) as Record<string, unknown>;
    expect(feed.sharedPlaybookCount).toBeGreaterThan(0);
    expect(feed.sharedDayCount).toBe(feed.sharedPlaybookCount);
  });
});

// `reviewsReceived` / `averageRating` (M12 link 5), read off the denormalised
// counters. Written through the database because the review write path is not
// built yet; these two columns are ordinary CRUD, not planning state.
//
// The numbers are chosen so each plausible wrong computation gives a different
// answer: popularDay 5★×1 and alsoPopularDay 3★×3 is a mean of REVIEWS of
// (5 + 9) / 4 = 3.5; a mean of per-day means says 4; and letting the
// `saved_day_adds` join repeat popularDay once per add (it has two) says
// (10 + 9) / 5 = 3.8 over 5 reviews. The quiet author's only day is rated and
// moderated, so it must count for nothing.
describe("an author's review totals", () => {
  it("is the mean of the reviews on their visible days, the same on the board and the profile", async () => {
    await db.update(savedDays).set({ rating: 5, reviewCount: 1 }).where(eq(savedDays.id, popularDay));
    await db.update(savedDays).set({ rating: 3, reviewCount: 3 }).where(eq(savedDays.id, alsoPopularDay));
    await db
      .update(savedDays)
      .set({ rating: 5, reviewCount: 2, moderatedAt: new Date() })
      .where(eq(savedDays.id, quietDay));

    currentUserId = TAKER;
    const { body } = await board();
    const popular = body.authors.find((a) => a.userId === POPULAR)!;
    expect(popular).toMatchObject({ reviewsReceived: 4, averageRating: 3.5 });
    // Moderating the quiet author's only day takes them off the board
    // altogether (M12 link 6: "removed from ... the board"), so their totals
    // are asserted on the profile below instead.
    expect(body.authors.map((a) => a.userId)).not.toContain(QUIET);

    expect((await profile(POPULAR)).author).toMatchObject({ reviewsReceived: 4, averageRating: 3.5 });
    expect((await profile(QUIET)).author).toMatchObject({ reviewsReceived: 0, averageRating: null });
  });
});
