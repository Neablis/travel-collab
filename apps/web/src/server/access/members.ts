import { and, eq, exists, inArray, or, sql, type Column, type SQL } from "drizzle-orm";
import {
  AvatarKey,
  PersonColor,
  type InviteRole,
  type TripMember,
  type TripMemberProfile,
  type TripRole,
  type TripSummaryMember,
} from "@tc/contracts";
import { db, type Queryable } from "../db/client";
import { memberRole, RANK } from "../platform/accessPolicy";
import { tripAccessRevs, tripMemberships, tripTravellers, users } from "../db/schema";
import { isUuid } from "../platform/ids";
import { isDemoTripId } from "@/lib/demoTrip";
import { withTripColors } from "./personaColors";
// **Access & Membership reads a boolean out of Entitlements, never the other
// way round** (ADR-045 rule 5). This import is the direction the module map
// allows: the gate lives here, because this module is the one that knows an
// invite is a collaboration; `trip.collaborators` is an opaque capability
// string on the other side of the call.
import { accountCan, can, entitlementsForMany } from "../entitlements/resolver";

// Declared in `db/client.ts` since a second module needed it (the referral
// loop). Re-exported here so this file's own callers are unaffected.
export type { Queryable };

/**
 * The one place the two halves of a trip's member list meet.
 *
 * `projected` is what the planning log says — `TripCreated` mints exactly one
 * `owner` and no planning command ever adds to it. `granted` is what the
 * Access module says: one row per accepted invite. Keeping them separate is
 * what lets ADR-003 hold in both directions — no membership row is needed for
 * the eight milestones of trips that predate this table, and no planning event
 * had to be invented to carry an invite.
 *
 * Pure, and deliberately total over disagreement: if a userId appears on both
 * sides (an owner who somehow also holds a granted row), the HIGHER rank wins.
 * A trip's owner losing ownership because a stray `viewer` row exists is the
 * one failure mode here that cannot be undone through the UI.
 */
export function mergeMembers(
  projected: readonly TripMember[],
  granted: readonly TripMember[],
): TripMember[] {
  const byUser = new Map<string, TripMember>();
  for (const member of [...projected, ...granted]) {
    const existing = byUser.get(member.userId);
    if (existing === undefined || RANK[member.role] > RANK[existing.role]) {
      byUser.set(member.userId, member);
    }
  }
  // Projection order first (the owner stays the head of the list, which is
  // what TimelineLens reads as `detail.members[0]`), then grant order.
  return [...byUser.values()].sort((a, b) => rankOfSource(projected, a) - rankOfSource(projected, b));
}

function rankOfSource(projected: readonly TripMember[], member: TripMember): number {
  const index = projected.findIndex((m) => m.userId === member.userId);
  return index === -1 ? Number.MAX_SAFE_INTEGER : index;
}

/** Accepted-invite memberships for one trip, as planning-shaped members. */
export async function grantedMembers(tx: Queryable, tripId: string): Promise<TripMember[]> {
  return (await grantedMembersByTrip(tx, [tripId])).get(tripId) ?? [];
}

/**
 * `grantedMembers` for many trips in ONE round trip.
 *
 * The home grid needs the effective member list for every card it renders
 * (the avatar stack counts travellers), and doing that per trip is an N+1 that
 * grows with how many trips you are on — measurable enough by M11 that it
 * widened the e2e flake window (PR #71 review §6). Trips with no accepted
 * invite are simply absent from the map; callers read `?? []`.
 *
 * Ordered, where the unordered per-trip query it replaced was not: a batched
 * read can interleave trips arbitrarily, and the avatar stack jumping between
 * refreshes for no reason is a real regression. `createdAt` is invite-accept
 * order; `userId` only breaks ties within a single transaction.
 */
export async function grantedMembersByTrip(
  tx: Queryable,
  tripIds: readonly string[],
): Promise<Map<string, TripMember[]>> {
  const byTrip = new Map<string, TripMember[]>();
  if (tripIds.length === 0) return byTrip;
  const rows = await tx
    .select()
    .from(tripMemberships)
    .where(inArray(tripMemberships.tripId, [...tripIds]))
    .orderBy(tripMemberships.createdAt, tripMemberships.userId);
  for (const r of rows) {
    const list = byTrip.get(r.tripId);
    const member: TripMember = { userId: r.userId, role: r.role as TripRole };
    if (list === undefined) byTrip.set(r.tripId, [member]);
    else list.push(member);
  }
  return byTrip;
}

/**
 * The Access module's half of "may this user see this trip?", as SQL.
 *
 * A predicate rather than a list of ids, so the caller can push it into its
 * own query instead of loading every row and filtering in JS — one dropped
 * `.filter()` there is a full cross-tenant dump (project review L3). EXISTS,
 * not a join: a trip is visible if EITHER source names the user, and an inner
 * join over `trip_memberships` alone would drop the owner-only trips that
 * predate this table entirely (see `mergeMembers` above for why the two
 * sources exist).
 *
 * `tripIdColumn` is passed in because Access does not know the shape of the
 * planning read models it narrows — only its own table.
 */
export function hasMembershipRow(tripIdColumn: Column, userId: string): SQL {
  return exists(
    db
      .select({ one: sql<number>`1` })
      .from(tripMemberships)
      .where(and(eq(tripMemberships.tripId, tripIdColumn), eq(tripMemberships.userId, userId))),
  );
}

/**
 * The member list every authorization decision and every read DTO should use.
 *
 * `projected` comes from the caller because the caller already has it — either
 * folded state inside the command transaction, or the stored `trip_details`
 * doc — and re-reading it here would double the I/O on the command path.
 */
export async function effectiveMembers(
  tx: Queryable,
  tripId: string,
  projected: readonly TripMember[],
): Promise<TripMember[]> {
  const granted = await grantedMembers(tx, tripId);
  const merged = mergeMembers(projected, await capGrantedOnLapse(projected, granted));
  return withTravelling(merged, await travellingByUser(tx, tripId));
}

/**
 * Every member with `travelling` set EXPLICITLY, the owner included (spec W1):
 * the contract leaves it optional so the log's `{ userId, role }` members stay
 * valid, which makes this overlay the one place that must never leave it out.
 * A member with no `trip_travellers` row is travelling (D2).
 */
export function withTravelling(
  members: readonly TripMember[],
  travelling: ReadonlyMap<string, boolean>,
): TripMember[] {
  return members.map((m) => ({ ...m, travelling: travelling.get(m.userId) ?? true }));
}

/** The trip's `trip_travellers` rows, by user. Keyed by user, not membership: the owner has none. */
export async function travellingByUser(tx: Queryable, tripId: string): Promise<Map<string, boolean>> {
  return (await travellingByTrip(tx, [tripId])).get(tripId) ?? new Map();
}

/**
 * `travellingByUser` for many trips in ONE round trip, for the home grid
 * (`grantedMembersByTrip`'s reason). A trip with no rows is absent, and every
 * member of it is travelling (D2).
 */
export async function travellingByTrip(
  tx: Queryable,
  tripIds: readonly string[],
): Promise<Map<string, Map<string, boolean>>> {
  const byTrip = new Map<string, Map<string, boolean>>();
  if (tripIds.length === 0) return byTrip;
  const rows = await tx
    .select({ tripId: tripTravellers.tripId, userId: tripTravellers.userId, travelling: tripTravellers.travelling })
    .from(tripTravellers)
    .where(inArray(tripTravellers.tripId, [...tripIds]));
  for (const r of rows) {
    const trip = byTrip.get(r.tripId) ?? new Map<string, boolean>();
    trip.set(r.userId, r.travelling);
    byTrip.set(r.tripId, trip);
  }
  return byTrip;
}

/** Record whether `userId` is travelling on this trip. The caller authorises and bumps the rev. */
export async function writeTravelling(
  tx: Queryable,
  input: { tripId: string; userId: string; travelling: boolean; updatedBy: string; now: string },
): Promise<void> {
  const { tripId, userId, travelling, updatedBy, now } = input;
  await tx
    .insert(tripTravellers)
    .values({ tripId, userId, travelling, updatedBy, updatedAt: now })
    .onConflictDoUpdate({
      target: [tripTravellers.tripId, tripTravellers.userId],
      set: { travelling, updatedBy, updatedAt: now },
    });
}

/**
 * Forget whether someone who is leaving the trip was travelling, so that if
 * they are invited again the new invite's choice is what they join with.
 */
export async function forgetTravelling(tx: Queryable, tripId: string, userId: string): Promise<void> {
  await tx
    .delete(tripTravellers)
    .where(and(eq(tripTravellers.tripId, tripId), eq(tripTravellers.userId, userId)));
}

/**
 * Bump the trip's access revision (spec D11, W5). Called inside the same
 * transaction as the write it reports, so a rolled-back write never moves it
 * and a committed one always does. Every Access write calls this; a new one
 * that forgets is a client that never notices it.
 */
export async function bumpAccessRev(tx: Queryable, tripId: string): Promise<void> {
  await tx
    .insert(tripAccessRevs)
    .values({ tripId, rev: 1 })
    .onConflictDoUpdate({ target: tripAccessRevs.tripId, set: { rev: sql`${tripAccessRevs.rev} + 1` } });
}

/**
 * The events poll's `accessRev`: opaque, and only ever compared for equality.
 * One primary-key read. "0" for a trip no Access write has touched yet.
 *
 * Not moved by a billing lapse: the collaboration gate caps roles on read and
 * writes nothing (`capGranted`), so a lapse shows up on the next full read
 * rather than through this.
 */
export async function accessRevFor(tripId: string): Promise<string> {
  const rows = await db
    .select({ rev: tripAccessRevs.rev })
    .from(tripAccessRevs)
    .where(eq(tripAccessRevs.tripId, tripId));
  return String(rows[0]?.rev ?? 0);
}

/**
 * `TripAccess.accessRev`: the revision to serve beside a member list
 * (KI-2026-10-05-g, spec W22).
 *
 * **Call it before reading the members and invites, never after.** A rev read
 * first is never newer than the list it is served with. A client that takes it
 * as its baseline therefore re-reads on any write the list missed. A rev read
 * after the list could include a write the list does not show, and the client
 * would treat that write as already seen.
 *
 * Undefined, not a throw, for the demo trip (served without the database), for
 * an id that cannot name a trip, and when the read fails. The field is optional
 * and the client falls back to its first poll, so a failure here costs the
 * client its baseline, not the response.
 */
export async function accessRevForRead(tripId: string): Promise<string | undefined> {
  if (isDemoTripId(tripId) || !isUuid(tripId)) return undefined;
  return accessRevFor(tripId).catch((error: unknown) => {
    console.error("access read: accessRev query failed", { tripId, error });
    return undefined;
  });
}

/**
 * Who pays for this trip's collaboration.
 *
 * The trip's owner — `members[0]` out of the projection, which `TripCreated`
 * mints and no planning command ever reorders. Not the reader: an editor
 * reading a premium owner's trip is collaborating on something that is paid
 * for, and keying on whoever happens to be looking would make a trip's member
 * list different for each of them.
 */
function billingSubject(projected: readonly TripMember[]): string | null {
  return projected[0]?.userId ?? null;
}

/**
 * **The collaboration gate, applied on READ** (M20 link 6).
 *
 * On lapse, granted memberships cap at `viewer`. Three things follow, and they
 * are the whole reason for the read-boundary form rather than a write:
 *
 *   * **Resubscribing restores every collaborator with zero writes** and no
 *     re-invite. The rows never changed, so there is nothing to put back.
 *   * **A billing lapse cannot corrupt membership data.** The worst a lapse can
 *     do is narrow what a read reports.
 *   * `members.ts`'s standing rule — *"Changing a role stays the owner's
 *     operation — revoke and re-invite"* — is not violated, because nothing
 *     changes a role. The read caps it.
 *
 * **The owner is untouched by construction.** This caps GRANTED memberships
 * only; the owner's role comes from the projection and never appears in this
 * list. So solo planning stays free with no special case, which is the
 * milestone's most important negative.
 *
 * Pure over the boolean. The one I/O is asking Entitlements, and the question
 * it asks is `can(account, "trip.collaborators")` — **Entitlements never learns
 * that this is about invites** (ADR-045 rule 5). The gate lives here, in Access
 * & Membership, and reads a boolean out of that module.
 */
export function capGranted(granted: readonly TripMember[], entitled: boolean): TripMember[] {
  if (entitled) return [...granted];
  return granted.map((member) => ({ ...member, role: "viewer" as TripRole }));
}

async function capGrantedOnLapse(
  projected: readonly TripMember[],
  granted: readonly TripMember[],
): Promise<TripMember[]> {
  // Nothing granted, nothing to cap — and, more to the point, nothing to ask
  // Entitlements about. A solo trip is the overwhelming majority of reads, and
  // this is what keeps the gate off that path entirely.
  if (granted.length === 0) return [...granted];
  return capGranted(granted, await collaboratorsEntitled(projected));
}

/**
 * Whether this trip's owner may have collaborators right now — the boolean the
 * lapse turns on, for a module that gates something other than roles on it
 * (the trip chat: readable after a lapse, but nobody may post, ADR-073 §3).
 *
 * `members` is the planning log's list or the effective one; both start with
 * the owner. A trip with no owner on its list is answered entitled, as
 * `capGrantedOnLapse` has always answered it.
 */
export async function collaboratorsEntitled(members: readonly TripMember[]): Promise<boolean> {
  const owner = billingSubject(members);
  if (owner === null) return true;
  return accountCan(owner, "trip.collaborators");
}

/** Trip ids this user reaches through an accepted invite (not the ones they own). */
export async function sharedTripIds(userId: string): Promise<string[]> {
  const rows = await db
    .select({ tripId: tripMemberships.tripId })
    .from(tripMemberships)
    .where(eq(tripMemberships.userId, userId));
  return rows.map((r) => r.tripId);
}

/**
 * Establish a membership. Returns false when one already existed.
 *
 * `onConflictDoNothing`, NOT `onConflictDoUpdate`, and that is the whole
 * safety property. `acceptInvite`'s guard reads the member list and refuses
 * anyone already on the trip — but that read cannot be serialized against a
 * concurrent one by moving it inside a transaction: under READ COMMITTED two
 * simultaneous accepts of two DIFFERENT tokens both see no membership, both
 * claim their own token (no row conflict), and both arrive here. An upsert let
 * the loser of that race overwrite the winner's role, which put role selection
 * back in the recipient's hands by another door (CodeRabbit, PR #70).
 *
 * The primary key on (tripId, userId) is the only real serialization point, so
 * the decision is made HERE: first grant wins, later ones report that they
 * changed nothing, and the caller rolls its transaction back. Changing a role
 * stays the owner's operation — `changeMemberRole`, never a second grant.
 */
export async function grantMembership(
  tx: Queryable,
  input: { tripId: string; userId: string; role: TripRole; invitedBy: string; now: string },
): Promise<boolean> {
  const inserted = await tx
    .insert(tripMemberships)
    .values({
      tripId: input.tripId,
      userId: input.userId,
      role: input.role,
      invitedBy: input.invitedBy,
      createdAt: input.now,
    })
    .onConflictDoNothing({ target: [tripMemberships.tripId, tripMemberships.userId] })
    .returning();
  return inserted.length > 0;
}

/**
 * Revoking an ACCEPTED invite takes the membership away too — otherwise
 * "revoke" would only stop a link being reused and leave the person it already
 * let in exactly where they were, which is not what the word means.
 *
 * Returns whether a row was actually deleted, the same way `grantMembership`
 * reports whether it actually inserted one. `revokeInvite` ignores it (it
 * re-asserts the delete unconditionally, which is what makes a second revoke
 * the recovery path for a lost race); `removeMember` below is the caller that
 * needs to tell "there was a membership and it is gone" from "there was never
 * one", because those are a 200 and a 404.
 */
export async function revokeMembership(
  tx: Queryable,
  tripId: string,
  userId: string,
): Promise<boolean> {
  const deleted = await tx
    .delete(tripMemberships)
    .where(and(eq(tripMemberships.tripId, tripId), eq(tripMemberships.userId, userId)))
    .returning();
  return deleted.length > 0;
}

/** What `removeMember` did, for the route to turn into a status code. */
export type RemoveMemberOutcome = "removed" | "not-a-member" | "owner";

/**
 * Take a person off a trip (KI-65).
 *
 * Until this existed, `revokeMembership` had exactly one production caller —
 * `revokeInvite` — so an owner's only lever on membership was the invite that
 * created it. That covers the case it was built for (the revoke/accept race:
 * revoking a second time re-asserts the delete) and nothing else. A row from
 * any OTHER cause — a direct `grantMembership`, a future non-invite join path,
 * a bad migration, an operator's hand-written row — had no API removal at all
 * and could only be cleared with SQL.
 *
 * THE POLICY, stated here rather than in the route, so a second caller cannot
 * quietly get a different one. Three decisions the entry called out as
 * non-mechanical, each taken the narrow way — widening later is additive,
 * narrowing is a breaking change:
 *
 * 1. **Who may remove whom: the owner, and only the owner.** The route asks
 *    `requireTripAccess(tripId, "owner")`, matching invite creation and
 *    revocation (ADR-026) — the other two levers on who is on a trip. "May an
 *    editor remove an editor" is deliberately answered NO for now: an editor
 *    edits the plan, and nothing in ADR-026 puts the guest list in their hands.
 * 2. **The owner cannot be removed, by anyone including themselves.** Their
 *    membership is not a `trip_memberships` row at all — it comes from the
 *    planning log's `TripCreated` (see `mergeMembers`) — so a delete here
 *    would silently no-op while reporting success. Refused explicitly instead.
 *    "Leave a trip" is not this rule bent: an owner-only endpoint cannot
 *    express it, so it is its own route (`DELETE .../membership`, M26 link
 *    6b), which calls this function with the caller as `userId` — and this
 *    rule is what refuses the owner there too.
 * 3. **Removal is not in the trip's history.** Access is CRUD, not
 *    event-sourced (ADR-003, invariant 1) — revoking an invite is not an event
 *    either, and inventing a planning event to carry a membership change is
 *    the boundary smell AGENTS.md names.
 *
 * The removed person's in-flight optimistic queue needs nothing here: their
 * next write 403s at the access seam, and the send queue already retains,
 * counts and surfaces a refused send rather than discarding it (KI-36).
 *
 * `projected` is the PLANNING LOG's member list — `getTripDetail(...).members`,
 * the one `mergeMembers` calls `projected` — and NOT the effective list. That
 * distinction is the whole of rule 2 and it was wrong here first (CodeRabbit,
 * PR #85): checking the merged role protects anyone whose *effective* rank is
 * owner, which includes a granted `trip_memberships` row carrying `role:
 * "owner"`. Such a row is not the trip's owner — it is a stray row, which is
 * the exact thing this endpoint exists to clear, and it was the one row it
 * refused to. Nothing mints one today (`InviteRole` is `viewer | suggester |
 * editor`, never `owner`), but `grantMembership` takes a full `TripRole`, and
 * "a bad migration or an operator's hand-written row" is KI-65's own list of
 * causes.
 *
 * Removing such a row cannot cost the real owner anything: their ownership
 * comes from `TripCreated`, and `mergeMembers` gives the higher rank to
 * whichever source names them.
 */
export async function removeMember(
  tripId: string,
  userId: string,
  projected: readonly TripMember[],
): Promise<RemoveMemberOutcome> {
  if (memberRole(userId, [...projected]) === "owner") return "owner";
  return db.transaction(async (tx) => {
    if (!(await revokeMembership(tx, tripId, userId))) return "not-a-member";
    await forgetTravelling(tx, tripId, userId);
    await bumpAccessRev(tx, tripId);
    return "removed";
  });
}

/** What `changeRole` did, for the route to turn into a status code. */
export type ChangeRoleOutcome = "changed" | "not-a-member" | "owner";

/**
 * Change a member's role in place (travellers spec D8) — the owner's
 * operation, so a new role needs no revoke and re-invite. The caller has already
 * established that the actor IS the owner; this decides who may be changed.
 *
 * `projected`, not the effective list, for exactly `removeMember`'s reason:
 * the owner is the log's, has no row, and is refused explicitly rather than
 * silently no-op'd. Someone with no `trip_memberships` row (an actor known only
 * from the log) has nothing to change, and says so. `InviteRole` keeps
 * `owner` out of reach (D9). No lapse cap here: the cap is applied on read
 * (`capGranted`), so the stored role is the one resubscribing restores.
 */
export async function changeMemberRole(
  tx: Queryable,
  tripId: string,
  userId: string,
  role: InviteRole,
  projected: readonly TripMember[],
): Promise<ChangeRoleOutcome> {
  if (memberRole(userId, [...projected]) === "owner") return "owner";
  const updated = await tx
    .update(tripMemberships)
    .set({ role })
    .where(and(eq(tripMemberships.tripId, tripId), eq(tripMemberships.userId, userId)))
    .returning();
  if (updated.length === 0) return "not-a-member";
  await bumpAccessRev(tx, tripId);
  return "changed";
}

/**
 * The Identity join, done here rather than in a planning read model: the
 * People section wants names and avatars, and `TripMember` must stay
 * `{ userId, role }` so the planning domain keeps knowing nothing about people.
 *
 * A member with no `users` row (an actor id from before M11 link 1, or the
 * non-person `'system'` actor) still appears, with null profile fields — the
 * list showing a bare id is much better than a traveler silently vanishing.
 *
 * **An email goes only to the OWNER, and to each person for their own row**
 * (KI-2026-09-05-f item 3, F-A04). A viewer can be a stranger: an invite link
 * is a bearer token (ADR-026), and whoever accepts one is on the trip, so
 * sending every traveller's address to every reader was a leak. The owner
 * invited people by address and needs it to tell two unnamed travellers apart;
 * everyone else gets `null`, which `displayNameFor` already falls through to
 * the name or the handle. `viewerId` is required so no caller
 * can forget to decide.
 *
 * **"The owner" is `members[0]`, the projection's head — never the viewer's
 * ROLE** (PR #220 review). `mergeMembers` keeps a member's highest role and
 * leaves the projection's owner at the head, so a stray granted `owner` row
 * would make `requireTripAccess` report "owner" for someone who is not; keying
 * on the role would hand them every address. Same head `billingSubject` reads.
 *
 * `members` is one trip's, in join order, so each `color` comes back as this
 * trip's (`withTripColors`, M38 D3).
 */
export async function withProfiles(
  members: readonly TripMember[],
  viewerId: string,
): Promise<TripMemberProfile[]> {
  const ids = members.map((m) => m.userId);
  const rows = ids.length === 0 ? [] : await db.select().from(users).where(inArray(users.id, ids));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const viewerIsOwner = members[0]?.userId === viewerId;
  return withTripColors(
    members.map((m) => {
      const profile = byId.get(m.userId);
      const mayReadEmail = viewerIsOwner || viewerId === m.userId;
      return {
        userId: m.userId,
        role: m.role,
        email: mayReadEmail ? (profile?.email ?? null) : null,
        image: profile?.image ?? null,
        travelling: m.travelling ?? true,
        ...personaOf(profile),
      };
    }),
  );
}

type Persona = Pick<TripSummaryMember, "name" | "displayName" | "avatar" | "color">;

/**
 * A `users` row as a trip shows the person (M38): the sign-in name and the
 * persona, for both `withProfiles` and the trips list. The keys are
 * re-validated as `toPreferences` does — the columns are plain text, and a key
 * outside the set reads as unset. No row reads as nobody chose anything.
 */
function personaOf(
  profile: Pick<typeof users.$inferSelect, "name" | "displayName" | "avatar" | "color"> | undefined,
): Persona {
  return {
    name: profile?.name ?? null,
    displayName: profile?.displayName ?? null,
    avatar: AvatarKey.safeParse(profile?.avatar).data ?? null,
    color: PersonColor.safeParse(profile?.color).data ?? null,
  };
}

/**
 * **The trips list's members** for `GET /v1/trips`: each summary's projected
 * members merged with the granted ones, capped on the owner's lapse as the
 * trip's own reads cap them, and who is travelling — and no persona.
 * `/v1` does not name co-members (M38, Mitchell's decision 2026-10-07): a
 * token is a third party's, and this is the read that would tell it who else
 * is on every trip at once. `withListedMembers` is this plus the names.
 *
 * One batched read of each for the whole list, run together — never one per
 * trip (M37 D5). A read overlay: the stored projection keeps the log's bare
 * `TripMember` and nothing here writes back (invariant 2). `ByTrip` because
 * `trip-access.ts`'s `withEffectiveMembers` is a different overlay, of one
 * `TripDetail`.
 */
export async function withEffectiveMembersByTrip<T extends { tripId: string; members: TripMember[] }>(
  tx: Queryable,
  rows: readonly T[],
): Promise<(Omit<T, "members"> & { members: TripMember[] })[]> {
  if (rows.length === 0) return [];
  const tripIds = rows.map((r) => r.tripId);
  const [granted, travelling] = await Promise.all([grantedMembersByTrip(tx, tripIds), travellingByTrip(tx, tripIds)]);
  const capped = await capGrantedOnLapseByTrip(rows, granted);
  return rows.map((r) => ({
    ...r,
    members: withTravelling(mergeMembers(r.members, capped.get(r.tripId) ?? []), travelling.get(r.tripId) ?? new Map()),
  }));
}

/**
 * `capGrantedOnLapse` for a whole list (KI-2026-10-05-f): without it the trip
 * lists reported a lapsed owner's collaborators at their stored role while the
 * trip's own reads capped them to `viewer`. Each trip's owner is asked about
 * once, in one batched Entitlements read for every owner on the page, and only
 * owners of a trip with something granted are asked, so a list of solo trips
 * never reaches the gate — `capGrantedOnLapse`'s rule.
 */
async function capGrantedOnLapseByTrip(
  rows: readonly { tripId: string; members: readonly TripMember[] }[],
  granted: ReadonlyMap<string, TripMember[]>,
): Promise<Map<string, TripMember[]>> {
  const ownerOf = new Map<string, string>();
  for (const r of rows) {
    const owner = billingSubject(r.members);
    if (owner !== null && (granted.get(r.tripId)?.length ?? 0) > 0) ownerOf.set(r.tripId, owner);
  }
  if (ownerOf.size === 0) return new Map(granted);
  const accounts = await entitlementsForMany([...ownerOf.values()]);
  return new Map(
    [...granted].map(([tripId, members]) => {
      const owner = ownerOf.get(tripId);
      const account = owner === undefined ? undefined : accounts.get(owner);
      // A trip with no owner on its list is answered entitled, as `collaboratorsEntitled` answers it.
      const entitled = account === undefined || can(account.entitlements, "trip.collaborators");
      return [tripId, capGranted(members, entitled)];
    }),
  );
}

/**
 * **The trips list's members** for `GET /api/trips`: `withEffectiveMembersByTrip`,
 * plus each person's persona so a card can name them (M38 part 3), with each
 * trip's colours resolved over that trip's members (`withTripColors`).
 *
 * Still one batched read of each for the whole list, run together — the route's
 * statement-count test pins it. The persona read covers both halves of every
 * member list in one statement: the projected ids are known up front, and the
 * granted ones are a subquery over the same `trip_memberships` rows
 * `grantedMembersByTrip` reads. It selects no email: a card is read by everyone
 * on the trip.
 */
export async function withListedMembers<T extends { tripId: string; members: TripMember[] }>(
  tx: Queryable,
  rows: readonly T[],
): Promise<(Omit<T, "members"> & { members: TripSummaryMember[] })[]> {
  if (rows.length === 0) return [];
  const tripIds = rows.map((r) => r.tripId);
  const projectedIds = [...new Set(rows.flatMap((r) => r.members.map((m) => m.userId)))];
  const [merged, profiles] = await Promise.all([
    withEffectiveMembersByTrip(tx, rows),
    tx
      .select({ id: users.id, name: users.name, displayName: users.displayName, avatar: users.avatar, color: users.color })
      .from(users)
      .where(
        or(
          inArray(users.id, projectedIds),
          inArray(
            users.id,
            tx.select({ userId: tripMemberships.userId }).from(tripMemberships).where(inArray(tripMemberships.tripId, tripIds)),
          ),
        ),
      ),
  ]);
  const byId = new Map(profiles.map((p) => [p.id, p]));
  return merged.map((r) => ({
    ...r,
    members: withTripColors(r.members.map((m) => ({ ...m, ...personaOf(byId.get(m.userId)) }))),
  }));
}
