import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureAnalytics } from "@/test-support/analytics";
import { distinctIdFor } from "../analytics/distinctId";
import { resolveTripColors } from "@tc/domain";
import { db } from "../db/client";
import { entitleAccounts } from "@/server/test-support/entitledAccount";
import { tripInvites, users } from "../db/schema";
import { executeTripCommand, executeTripCommandBatch } from "../planning/commands";
import { getTripDetail } from "../planning/projections";
import {
  acceptInvite,
  createInvite,
  inviteByToken,
  listInvites,
  revokeInvite,
} from "./invites";
import { effectiveMembers, grantMembership, removeMember, sharedTripIds, withProfiles } from "./members";
import { readInviteLanding } from "./inviteLanding";

// Fresh identities per TEST (KI-69), replacing the fixed "dev-alice"/"dev-bob".
//
// This file's beforeEach was the widest teardown in the repo: it deleted every
// row of trip_invites, trip_memberships, trip_details, trip_summaries, events
// AND users. Three things depended on that, and all three are identity-shaped:
//
//   - `sharedTripIds(GUEST)` / `sharedTripIds(OWNER)` filter by user and
//     nothing else, so they were assertions about every membership row in the
//     database for a fixed pair of names.
//   - `withProfiles` expects OWNER to come back with `name: null`, i.e. that no
//     users row exists for "dev-alice" — a row an earlier test in this same
//     file inserts, and one a developer signed in as dev-alice genuinely has.
//   - the two `db.insert(users)` calls use the actor id as the primary key, so
//     without the truncation they threw a unique violation on the second run.
//
// Minting both per test makes each of those true by construction instead of by
// emptying tables this file does not own. "dev-" is kept as the prefix because
// these are dev-login-shaped identities, but the suffix means they can never
// collide with a real one.
let OWNER = "";
let GUEST = "";
// The third party: someone holding a link who is on neither side of the trip.
let CARA = "";

beforeEach(async () => {
  const run = randomUUID().slice(0, 8);
  OWNER = `dev-alice-${run}`;
  GUEST = `dev-bob-${run}`;
  CARA = `dev-cara-${run}`;
  // **M20 link 6: this suite's owner has to be able to collaborate.** Seeding a
  // trip by command mints no `users` row, and `entitlementsFor` reads a session
  // with no row as bare `free` — so without this the owner's granted members
  // cap to `viewer` on read and `createInvite`'s route refuses. All three are
  // the gate working; this suite is about invites, not about entitlements, and
  // says so here rather than asserting around it.
  await entitleAccounts([OWNER]);
});

async function seedTrip(name = "Kyoto"): Promise<string> {
  const tripId = randomUUID();
  const created = await executeTripCommand({ type: "CreateTrip", tripId, name }, OWNER);
  expect(created.ok).toBe(true);
  return tripId;
}

/**
 * Resolves once a backend in this database is parked on a lock WHILE RUNNING A
 * STATEMENT AGAINST `table` — e.g. the accept blocked on the membership
 * primary key, or the revoke blocked on the invite row a live accept holds.
 *
 * The `query` filter is what makes that specific. Without it this counted every
 * lock waiter in the database, and integration tests share `DATABASE_URL` with
 * local development, so an unrelated waiter could release the barrier before
 * the accept reached the primary key — leaving the test passing through the
 * guard path it exists to bypass (CodeRabbit, PR #71). The table is a
 * parameter rather than a constant for the same reason: a barrier that waits
 * for "some lock somewhere" is a barrier for nothing in particular.
 *
 * Polled rather than slept: a fixed sleep either flakes on a slow machine or
 * wastes the time on a fast one, and neither proves the block happened.
 * Throwing here is a real failure, not a flake: it means the statement reached
 * a decision without ever contending for the row.
 */
async function waitForABlockedBackend(table: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const pattern = `%${table}%`;
  for (;;) {
    const blocked = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from pg_stat_activity
       where datname = current_database()
         and state = 'active'
         and wait_event_type = 'Lock'
         and query ilike ${pattern}
    `);
    if (Number(blocked.rows[0]?.n ?? 0) > 0) return;
    if (Date.now() > deadline) {
      throw new Error(`no backend ever blocked on a ${table} row`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Teardown is scoped to the rows this test created (KI-69) rather than being a
// truncation of six shared tables. Only `users` needs cleaning: the two tests
// that insert one now use a per-test primary key, so the rows would otherwise
// accumulate in Identity forever. Everything else this file writes is keyed to
// a randomUUID trip and is invisible to every assertion here.
afterEach(async () => {
  await db.delete(users).where(inArray(users.id, [OWNER, GUEST, CARA]));
});

describe("invites — create, accept, revoke", () => {
  it("an accepted invite makes the guest a member of the trip", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: "bob@example.com", role: "editor" });
    expect(invite.status).toBe("pending");

    const accepted = await acceptInvite(invite.token, GUEST);
    expect(accepted).toEqual({ ok: true, value: { tripId, role: "editor" } });

    const detail = (await getTripDetail(tripId))!;
    // The PROJECTION is untouched — membership is CRUD, not an event
    // (AGENTS.md invariant 2 / ADR-003).
    expect(detail.members).toEqual([{ userId: OWNER, role: "owner" }]);
    // The effective list is where the guest shows up.
    expect(await effectiveMembers(db, tripId, detail.members)).toEqual([
      { userId: OWNER, role: "owner", travelling: true },
      { userId: GUEST, role: "editor", travelling: true },
    ]);
  });

  it("lets the invited editor actually change the trip", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    await acceptInvite(invite.token, GUEST);

    const result = await executeTripCommand({ type: "AddDay", tripId, dayId: randomUUID() }, GUEST);
    expect(result.ok).toBe(true);
  });

  it("refuses every planning command to an invited viewer", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "viewer" });
    await acceptInvite(invite.token, GUEST);

    const single = await executeTripCommand({ type: "AddDay", tripId, dayId: randomUUID() }, GUEST);
    expect(single).toEqual({
      ok: false,
      error: { code: "forbidden", message: "Not a member of this trip." },
    });

    const batch = await executeTripCommandBatch(
      [{ type: "AddDay", tripId, dayId: randomUUID() }],
      GUEST,
    );
    expect(batch.ok).toBe(false);
  });

  it("refuses an editor the owner-only commands", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    await acceptInvite(invite.token, GUEST);

    expect((await executeTripCommand({ type: "DeleteTrip", tripId }, GUEST)).ok).toBe(false);
  });

  it("is single-use: a second person cannot spend the same link", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    expect((await acceptInvite(invite.token, GUEST)).ok).toBe(true);

    const second = await acceptInvite(invite.token, CARA);
    expect(second).toEqual({
      ok: false,
      error: { code: "gone", message: "This invite has already been used." },
    });
  });

  it("is idempotent for the person who already spent it", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    await acceptInvite(invite.token, GUEST);
    expect(await acceptInvite(invite.token, GUEST)).toEqual({
      ok: true,
      value: { tripId, role: "editor" },
    });
  });

  // KI-2026-09-05-f item 5 (F-A06): `removeMember` deletes the membership and
  // leaves the invite `accepted`, so "you already spent this link" is no longer
  // true in the sense that matters — and accept said `ok` with a role the
  // person no longer held, while the landing said "already been used". Both
  // endpoints are asked here, because agreeing with each other is the claim.
  it("stops answering success for a spent link once its member is removed", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    expect((await acceptInvite(invite.token, GUEST)).ok).toBe(true);
    const detail = (await getTripDetail(tripId))!;
    expect(await removeMember(tripId, GUEST, detail.members)).toBe("removed");

    const used = "This invite has already been used.";
    expect(await acceptInvite(invite.token, GUEST)).toEqual({
      ok: false,
      error: { code: "gone", message: used },
    });
    expect((await readInviteLanding(invite.token, GUEST)).landing).toMatchObject({
      state: "unavailable",
      message: used,
    });
    // And nothing was re-granted on the way.
    expect(await effectiveMembers(db, tripId, detail.members)).toEqual([
      { userId: OWNER, role: "owner", travelling: true },
    ]);
  });

  // CodeRabbit, PR #70, confirmed against the code: the already-a-member guard
  // read `detail.members` — the PROJECTION, which carries only the owner — so
  // an existing member could accept a second outstanding invite and have
  // `grantMembership`'s upsert rewrite their role. The role they ended up with
  // was whichever link they chose to click last, which put role selection in
  // the recipient's hands rather than the owner's.
  it("refuses a second outstanding invite to someone already on the trip", async () => {
    const tripId = await seedTrip();
    const asEditor = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    const asViewer = await createInvite(tripId, OWNER, { email: null, role: "viewer" });

    expect((await acceptInvite(asEditor.token, GUEST)).ok).toBe(true);

    const second = await acceptInvite(asViewer.token, GUEST);
    expect(second).toEqual({
      ok: false,
      error: { code: "invalid", message: "You are already on this trip." },
    });

    // …and the role the OWNER granted is the role that stuck.
    const detail = (await getTripDetail(tripId))!;
    expect(await effectiveMembers(db, tripId, detail.members)).toEqual([
      { userId: OWNER, role: "owner", travelling: true },
      { userId: GUEST, role: "editor", travelling: true },
    ]);
  });

  // The mirror image: the recipient cannot demote-then-promote themselves
  // either, whichever order the links are clicked in.
  it("does not let acceptance order decide the role", async () => {
    const tripId = await seedTrip();
    const asViewer = await createInvite(tripId, OWNER, { email: null, role: "viewer" });
    const asEditor = await createInvite(tripId, OWNER, { email: null, role: "editor" });

    expect((await acceptInvite(asViewer.token, GUEST)).ok).toBe(true);
    expect((await acceptInvite(asEditor.token, GUEST)).ok).toBe(false);

    // Still a viewer: the first grant stands, and an editor's commands are
    // still refused.
    expect(
      (await executeTripCommand({ type: "AddDay", tripId, dayId: randomUUID() }, GUEST)).ok,
    ).toBe(false);
  });

  // The race CodeRabbit found in the first fix: the membership guard cannot be
  // serialized by moving it inside the transaction, because under READ
  // COMMITTED two simultaneous accepts of two DIFFERENT tokens both see no
  // membership. The primary key on (tripId, userId) is the real serialization
  // point, so `grantMembership` decides — first grant wins, the loser rolls
  // back including its token claim.
  //
  // What THIS test proves is the outcome under whatever interleaving the two
  // promises happen to get: exactly one accept wins and the result is never a
  // blend. It does NOT prove the primary-key branch, and its earlier comment
  // wrongly said it did (CodeRabbit, PR #70): `Promise.all` is free to let the
  // first accept commit before the second reads, in which case the second is
  // turned away by the in-transaction guard and `grantMembership` is never
  // reached — every assertion below still passes. The test after this one pins
  // that branch down deterministically; keep both, they cover different things.
  it("survives two invites accepted at the same instant", async () => {
    const tripId = await seedTrip();
    const asEditor = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    const asViewer = await createInvite(tripId, OWNER, { email: null, role: "viewer" });

    const [a, b] = await Promise.all([
      acceptInvite(asEditor.token, GUEST),
      acceptInvite(asViewer.token, GUEST),
    ]);

    // Exactly one wins; the other is refused rather than silently overwriting.
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);

    // Exactly one membership row, carrying the role of whichever accept won —
    // never a blend, and never the loser's role.
    const detail = (await getTripDetail(tripId))!;
    const members = await effectiveMembers(db, tripId, detail.members);
    const guest = members.filter((m) => m.userId === GUEST);
    expect(guest).toHaveLength(1);
    // Narrowed explicitly rather than via a ternary: `a.ok ? a : b` widens
    // back to the union, and the winner's role is the whole point here.
    const winner = a.ok ? a : b;
    if (!winner.ok) throw new Error("expected exactly one accept to succeed");
    expect(guest[0]!.role).toBe(winner.value.role);

    // …and the loser's token was NOT spent: rolling the transaction back
    // un-claims it, so the owner has not silently lost an invite to a grant
    // that never happened.
    const spent = (await listInvites(tripId)).filter((i) => i.status === "accepted");
    expect(spent).toHaveLength(1);
  });

  // The branch the test above cannot pin: the accept gets PAST the guard and
  // loses at the primary key. Forced deterministically by holding a membership
  // row for the same user open and UNCOMMITTED in a second transaction —
  // under READ COMMITTED the guard cannot see it, so the accept claims the
  // token and then blocks inside `grantMembership`. Committing the holder at
  // that point is what makes `onConflictDoNothing` return nothing.
  it("rolls the token claim back when the membership is lost at the primary key", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });

    let signalInserted!: () => void;
    let releaseHolder!: () => void;
    const holderInserted = new Promise<void>((resolve) => {
      signalInserted = resolve;
    });
    const holderMayCommit = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    const holder = db.transaction(async (tx) => {
      const won = await grantMembership(tx, {
        tripId,
        userId: GUEST,
        role: "viewer",
        invitedBy: OWNER,
        now: new Date().toISOString(),
      });
      if (!won) throw new Error("the holder should have taken the row uncontested");
      signalInserted();
      await holderMayCommit;
    });

    let accepting: ReturnType<typeof acceptInvite>;
    try {
      await holderInserted;
      accepting = acceptInvite(invite.token, GUEST);
      await waitForABlockedBackend("trip_memberships");
    } finally {
      // Always, or a thrown barrier leaves the holder's transaction open and
      // the pool one connection short for the rest of the file.
      releaseHolder();
    }
    await holder;

    const result = await accepting;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("invalid");

    // The claim was rolled back with the grant: the link is still spendable,
    // which is the whole point of throwing rather than returning.
    const [after] = await listInvites(tripId);
    expect(after?.status).toBe("pending");
    expect(after?.acceptedBy).toBeNull();

    // And the role that stands is the holder's, not the one the losing accept
    // told nobody about.
    const detail = (await getTripDetail(tripId))!;
    expect(await effectiveMembers(db, tripId, detail.members)).toEqual([
      { userId: OWNER, role: "owner", travelling: true },
      { userId: GUEST, role: "viewer", travelling: true },
    ]);
  });

  it("refuses the owner their own link, rather than silently doing nothing", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    const result = await acceptInvite(invite.token, OWNER);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("invalid");
  });

  it("refuses an unknown token", async () => {
    const result = await acceptInvite("not-a-real-token", GUEST);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("not-found");
  });

  it("refuses an invite to a deleted trip", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    await executeTripCommand({ type: "DeleteTrip", tripId }, OWNER);
    const result = await acceptInvite(invite.token, GUEST);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("gone");
  });

  // The point of the word: revoking takes the access away, not just the link.
  it("revoking an accepted invite removes the membership it created", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    await acceptInvite(invite.token, GUEST);
    expect((await executeTripCommand({ type: "AddDay", tripId, dayId: randomUUID() }, GUEST)).ok).toBe(true);

    const revoked = await revokeInvite(tripId, invite.inviteId);
    expect(revoked.ok).toBe(true);

    const detail = (await getTripDetail(tripId))!;
    expect(await effectiveMembers(db, tripId, detail.members)).toEqual([
      { userId: OWNER, role: "owner", travelling: true },
    ]);
    expect((await executeTripCommand({ type: "AddDay", tripId, dayId: randomUUID() }, GUEST)).ok).toBe(false);
  });

  it("a revoked link cannot be accepted", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    await revokeInvite(tripId, invite.inviteId);
    const result = await acceptInvite(invite.token, GUEST);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("gone");
  });

  // KI-2026-09-05-x. `trip_invites.id` is a uuid column, so the revoking UPDATE
  // came back `22P02 invalid input syntax for type uuid` and `DELETE
  // /api/trips/:id/invites/not-a-uuid` 500ed. The route already maps
  // `not-found` to a 404, so the fix is to answer the same way this function
  // answers an inviteId that names nothing.
  it("answers not-found for an inviteId that is not a uuid, rather than throwing", async () => {
    const tripId = await seedTrip();
    const result = await revokeInvite(tripId, "not-a-uuid");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("not-found");
  });

  it("revoking twice is a no-op, not an error", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    await revokeInvite(tripId, invite.inviteId);
    expect((await revokeInvite(tripId, invite.inviteId)).ok).toBe(true);
  });

  // PR #71 review §1, the review's HIGH finding, reproduced deterministically.
  // Revoke used to SELECT first: under READ COMMITTED that read saw
  // `pending` / `acceptedBy: null` while an accept was still in flight, so it
  // skipped the membership delete, and its unguarded UPDATE then wrote
  // `revoked` straight over the accept's committed row version. The invite
  // read "Revoked" and the membership lived — permanently, because re-revoking
  // returned early and no remove-member endpoint exists.
  //
  // The accept is impersonated by a held-open transaction rather than run
  // through `acceptInvite`, because what has to be pinned is the INTERLEAVING:
  // the invite row claimed and the membership inserted but not yet committed
  // when revoke arrives. Revoke's guarded UPDATE has to block on that row and
  // then see the accept's `acceptedBy` through RETURNING.
  it("leaves no membership when the accept commits mid-revoke", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });

    let signalClaimed!: () => void;
    let releaseAccept!: () => void;
    const accepted = new Promise<void>((resolve) => {
      signalClaimed = resolve;
    });
    const acceptMayCommit = new Promise<void>((resolve) => {
      releaseAccept = resolve;
    });
    const accept = db.transaction(async (tx) => {
      await tx
        .update(tripInvites)
        .set({ status: "accepted", acceptedBy: GUEST, acceptedAt: new Date() })
        .where(eq(tripInvites.id, invite.inviteId));
      const won = await grantMembership(tx, {
        tripId,
        userId: GUEST,
        role: "editor",
        invitedBy: OWNER,
        now: new Date().toISOString(),
      });
      if (!won) throw new Error("the accept should have taken the row uncontested");
      signalClaimed();
      await acceptMayCommit;
    });

    let revoking: ReturnType<typeof revokeInvite>;
    try {
      await accepted;
      revoking = revokeInvite(tripId, invite.inviteId);
      // Proves the ordering the bug needs: revoke really is contending for the
      // invite row the in-flight accept holds, not just running after it.
      await waitForABlockedBackend("trip_invites");
    } finally {
      // Always, or a thrown barrier leaves the accept's transaction open and
      // the pool one connection short for the rest of the file.
      releaseAccept();
    }
    await accept;

    const result = await revoking;
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.status).toBe("revoked");

    // The invariant the module's docstring claims: a revoked invite never
    // leaves a live membership behind.
    const detail = (await getTripDetail(tripId))!;
    expect(await effectiveMembers(db, tripId, detail.members)).toEqual([
      { userId: OWNER, role: "owner", travelling: true },
    ]);
    expect(
      (await executeTripCommand({ type: "AddDay", tripId, dayId: randomUUID() }, GUEST)).ok,
    ).toBe(false);
  });

  // The recovery path, and the reason the already-revoked branch re-asserts
  // the delete instead of returning early: revoking again is the ONLY way an
  // owner can clear a membership a lost race left behind. There is no
  // remove-member endpoint, and `revokeInvite` is `revokeMembership`'s only
  // caller.
  it("a second revoke clears a membership that was left behind", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    await acceptInvite(invite.token, GUEST);
    expect((await revokeInvite(tripId, invite.inviteId)).ok).toBe(true);

    // The leak, as the old race would have left it: invite revoked, membership
    // alive.
    await grantMembership(db, {
      tripId,
      userId: GUEST,
      role: "editor",
      invitedBy: OWNER,
      now: new Date().toISOString(),
    });

    const second = await revokeInvite(tripId, invite.inviteId);
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.value.status).toBe("revoked");

    const detail = (await getTripDetail(tripId))!;
    expect(await effectiveMembers(db, tripId, detail.members)).toEqual([
      { userId: OWNER, role: "owner", travelling: true },
    ]);
  });

  it("scopes revoke to the trip in the URL — another trip's invite is not found", async () => {
    const tripA = await seedTrip("A");
    const tripB = await seedTrip("B");
    const invite = await createInvite(tripA, OWNER, { email: null, role: "editor" });
    const result = await revokeInvite(tripB, invite.inviteId);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("not-found");
  });

  it("lowercases the invite email, so two spellings are one person", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: "Bob@Example.COM", role: "viewer" });
    expect(invite.email).toBe("bob@example.com");
  });

  it("lists invites newest first", async () => {
    const tripId = await seedTrip();
    const first = await createInvite(tripId, OWNER, { email: null, role: "viewer" }, "2026-01-01T00:00:00.000Z");
    const second = await createInvite(tripId, OWNER, { email: null, role: "editor" }, "2026-02-01T00:00:00.000Z");
    expect((await listInvites(tripId)).map((i) => i.inviteId)).toEqual([
      second.inviteId,
      first.inviteId,
    ]);
  });
});

describe("an invite by its token", () => {
  // The landing's read (`server/access/inviteLanding.ts`) is built on this, and the
  // look's authorization on the one after it. Both are Access's half only —
  // the row — and the tests of what the landing SAYS live beside the landing.
  it("returns the row without echoing the token back", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: "bob@example.com", role: "editor" });
    const found = await inviteByToken(invite.token);
    expect(found).toMatchObject({ tripId, role: "editor", status: "pending", email: "bob@example.com" });
    expect(found).not.toHaveProperty("token");
    expect(await inviteByToken("no-such-token")).toBeNull();
  });
});

describe("trips shared with me", () => {
  it("reports the trips reached through an accepted invite, and only those", async () => {
    const mine = await seedTrip("Mine");
    const theirs = await seedTrip("Theirs");
    const invite = await createInvite(theirs, OWNER, { email: null, role: "viewer" });
    await acceptInvite(invite.token, GUEST);

    expect(await sharedTripIds(GUEST)).toEqual([theirs]);
    expect(await sharedTripIds(OWNER)).toEqual([]);
    expect(mine).not.toBe(theirs);
  });
});

describe("member profiles", () => {
  it("joins Identity for display, and keeps a member with no user row", async () => {
    await db.insert(users).values({
      id: GUEST,
      email: "bob@example.com",
      name: "Bob",
      image: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const profiles = await withProfiles(
      [
        { userId: OWNER, role: "owner" },
        { userId: GUEST, role: "editor", travelling: false },
      ],
      OWNER,
    );
    // `travelling` explicit on every row: carried through, and travelling
    // where the member list did not say (travellers spec D2). Neither chose a
    // colour, so each shows their default as the trip resolves it (M38 D3).
    const colors = resolveTripColors([
      { userId: OWNER, color: null },
      { userId: GUEST, color: null },
    ]);
    expect(profiles).toEqual([
      { userId: OWNER, role: "owner", name: null, email: null, image: null, travelling: true, displayName: null, avatar: null, color: colors.get(OWNER), colorShifted: false },
      { userId: GUEST, role: "editor", name: "Bob", email: "bob@example.com", image: null, travelling: false, displayName: null, avatar: null, color: colors.get(GUEST), colorShifted: false },
    ]);
  });
});

// KI-53. `mode: "string"` columns echoed the write path's own ISO input and
// rendered Postgres's format ("2026-01-01 00:00:00+00") on the read path, so
// the same field had two shapes depending on which call you got it from.
// `mode: "date"` plus one `.toISOString()` in `toDto` is what makes these
// equal; asserting the ISO literal is what stops it silently coming back.
describe("invite timestamps have one shape", () => {
  const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

  it("returns the same createdAt from the write path and the read path", async () => {
    const tripId = await seedTrip();
    const created = await createInvite(
      tripId,
      OWNER,
      { email: null, role: "editor" },
      "2026-01-01T00:00:00.000Z",
    );
    expect(created.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect((await listInvites(tripId))[0]!.createdAt).toBe(created.createdAt);
  });

  it("returns the same revokedAt from the write path and the read path", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    const revoked = await revokeInvite(tripId, invite.inviteId, "2026-03-04T05:06:07.008Z");
    expect(revoked.ok).toBe(true);
    if (!revoked.ok) return;
    expect(revoked.value.revokedAt).toBe("2026-03-04T05:06:07.008Z");
    expect((await listInvites(tripId))[0]!.revokedAt).toBe(revoked.value.revokedAt);
  });

  it("renders acceptedAt in the same shape as the rest", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    await acceptInvite(invite.token, GUEST, "2026-02-03T04:05:06.007Z");
    const listed = (await listInvites(tripId))[0]!;
    expect(listed.acceptedAt).toBe("2026-02-03T04:05:06.007Z");
    expect(listed.createdAt).toMatch(ISO);
  });
});

// M65 decision 7: `invite-accepted` is sent once, for the person who accepted.
// Re-opening a spent link, a refusal and a second taker of a single-use link
// are not acceptances.
describe("accepting an invite sends invite-accepted (M65 decision 7)", () => {
  afterEach(() => vi.unstubAllEnvs());

  async function accepting(token: string, userId: string) {
    vi.stubEnv("UMAMI_ID_SECRET", "invites-secret");
    const capture = captureAnalytics();
    const result = await acceptInvite(token, userId);
    await capture.flush();
    const expectedId = distinctIdFor(userId);
    return { result, events: capture.events, expectedId };
  }

  it("sends one event, stitched to the guest and not the owner", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    const { result, events, expectedId } = await accepting(invite.token, GUEST);
    expect(result.ok).toBe(true);
    expect(events).toEqual([{ name: "invite-accepted", data: undefined, distinctId: expectedId }]);
  });

  it("sends nothing when the same guest opens the spent link again", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    await acceptInvite(invite.token, GUEST);
    const { result, events } = await accepting(invite.token, GUEST);
    expect(result.ok).toBe(true);
    expect(events).toEqual([]);
  });

  it("sends nothing for a refused accept (the owner's own link)", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    const { result, events } = await accepting(invite.token, OWNER);
    expect(result.ok).toBe(false);
    expect(events).toEqual([]);
  });

  it("sends nothing for a second taker of a spent single-use link", async () => {
    const tripId = await seedTrip();
    const invite = await createInvite(tripId, OWNER, { email: null, role: "editor" });
    await acceptInvite(invite.token, GUEST);
    const { result, events } = await accepting(invite.token, CARA);
    expect(result.ok).toBe(false);
    expect(events).toEqual([]);
  });
});
