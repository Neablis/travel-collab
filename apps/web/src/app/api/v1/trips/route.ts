import { randomUUID } from "node:crypto";
import { z } from "zod";
import { TripDetail, TripMember, TripSummary } from "@tc/contracts";
import { db } from "@/server/db/client";
import { withEffectiveMembersByTrip } from "@/server/access/members";
import { listTripSummariesPage } from "@/server/projections";
import { activeTripsPage, currentTripsPage, tripKeyOf } from "@/server/public-api/activeTrips";
import { actorIsCurrentOnly } from "@/server/public-api/current";
import { orThrow, runCreation, tripDatesCommand } from "@/server/public-api/commands";
import { route } from "@/server/public-api/route";
import { sendEventForAccount } from "@/server/analytics/sendForAccount";

// **Pilot endpoint 1 of 2** (M22 Phase 2) — a collection, so it is the one that
// exercises pagination, and the whole of its pagination cost is the `cursorOf`
// line below.
//
// A trip as `/v1` lists it: `TripSummary` with the bare planning members it
// published in 1.9.0, not the app's `TripSummaryMember`. **`/v1` does not name
// co-members** (M38, Mitchell's decision 2026-10-07): a token is a third
// party's, and the list is the read that would tell it who else is on every
// trip at once. Derived from the contract, so every other field stays the
// app's; the handler builds members without a persona rather than trusting
// this schema to strip one, because the wrapper validates items and sends what
// the handler returned.
const PublicTripSummary = TripSummary.extend({ members: z.array(TripMember).min(1) });
type PublicTripSummary = z.infer<typeof PublicTripSummary>;

// Everything this file does NOT contain is the point: no `auth()`, no bearer
// parsing, no scope check, no 401 shape, no `WWW-Authenticate`, no rate limit,
// no `last_used_at`, no error envelope, no `?limit=` bounds, no cursor
// round-trip, no response validation. All of that is `route()`, once, for every
// endpoint that will ever exist.
export const { GET, POST } = route({
  GET: {
    summary: "List the trips you own or are a member of",
    scope: "trips:read",
    orScope: "current:read",
    query: z.object({
      active: z
        .enum(["true", "false"])
        .optional()
        .describe("`true` lists only the trips under way today, by each trip's own zone. An undated trip is never under way. A page may be short, or empty, and still give a cursor to the next one: the scan stops after a fixed number of rows. Keep paging until the cursor is null. A token holding only `current:read` always lists the current trips — under way now or starting soon — with or without this."),
    }),
    collection: {
      item: PublicTripSummary,
      // Keyset, matching `listTripSummariesPage`'s ORDER BY. `tripId` is in the
      // key because `createdAt` alone ties, and a tied order is a pager that
      // silently loses rows.
      cursorOf: (trip: PublicTripSummary) => tripKeyOf(trip),
    },
    handle: async ({ actor, page, query }) => {
      // A current:-only credential sees only the current trips, whatever it
      // asked for: the filter is forced server-side, and `?active=` cannot
      // widen it back to the whole list.
      if (actorIsCurrentOnly(actor, "trips:read", "current:read")) {
        const current = await currentTripsPage(actor.userId, page, Date.now());
        return { ...current, items: await withEffectiveMembersByTrip(db, current.items) };
      }
      if ((query as { active?: "true" | "false" }).active === "true") {
        const active = await activeTripsPage(actor.userId, page, Date.now());
        return { ...active, items: await withEffectiveMembersByTrip(db, active.items) };
      }
      const rows = await listTripSummariesPage(actor.userId, page);
      // **The member overlay is kept, deviating from the design.** The design
      // called for *"a reshaped `GET /v1/trips`"* on the grounds that today's
      // version overlays members *"purely so the Home avatar stack renders"* —
      // true about its motive, and not a reason to publish a members list that
      // omits real members. This query already returns trips someone reaches
      // through a `trip_memberships` row; answering those with an owner-only
      // `members` array would be a wrong answer rather than a lean one. It is
      // `GET /api/trips`' merge, batched for the whole page, not per trip, with
      // who is travelling (travellers spec W21) — and without the personas.
      return withEffectiveMembersByTrip(db, rows);
    },
  },
  // **The first planning write, and the shape every other one follows.**
  //
  // What it costs beyond a read: one mapping — this body becomes a `CreateTrip`
  // — and nothing else. The server mints the id rather than taking one, because
  // a caller choosing its own primary key can collide with another account's
  // and can probe for which ids exist.
  //
  // **No trip dimension**, so a trip-scoped token is refused: creating a NEW
  // trip from a credential confined to two existing ones is a widening.
  POST: {
    summary: "Create a new trip that you own, optionally with a start date or a start and end date",
    scope: "trips:write",
    // `startDate`/`endDate` mean exactly what they mean on `PATCH
    // /v1/trips/{tripId}` — `tripDatesCommand` is that mapping, shared. Not
    // nullable: a trip being created has no dates to clear.
    body: z.object({
      name: z.string().min(1).max(200),
      startDate: z.string().optional(),
      endDate: z.string().optional(),
    }),
    response: TripDetail,
    handle: async ({ actor, body }) => {
      const { name, startDate, endDate } = body as {
        name: string;
        startDate?: string;
        endDate?: string;
      };
      const tripId = randomUUID();
      // Throws the same 400 as PATCH for a date that is not on the calendar,
      // before anything is written.
      const dates = tripDatesCommand(tripId, { startDate, endDate }, { startDate: null, dayCount: 0 });
      // **One transaction, the trip and its dates** (KI-2026-09-19-f). The dates
      // command is decided against the trip `CreateTrip` has just made, inside
      // the same transaction, so every refusal it could give — an end date with
      // no start, an end before the start — is a 400 with the domain's own
      // message and no trip afterwards, not even a deleted one; and so is a
      // failure the caller did not send.
      const created = orThrow(
        await runCreation(actor, { type: "CreateTrip", tripId, name }, dates === undefined ? [] : [dates]),
      );
      // Only a trip that committed: `orThrow` has already thrown for a refusal.
      sendEventForAccount({ name: "trip-created", data: { source: "api" } }, actor.userId);
      return created;
    },
  },
});
