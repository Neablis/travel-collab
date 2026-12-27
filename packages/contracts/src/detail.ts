import { z } from "zod";
import { Conflict } from "./conflict.ts";
import { TripLineage, TripMember, TripPace, TripStatus } from "./trip.ts";
import { ActivityMode, ActivitySnapshot, COST_DOC, StoredActivityKind, ActivityTag, ActivityTagDescribed, Anchor, Location, PendingReason, TimeWindow } from "./activity.ts";
import { Money } from "./money.ts";

export const ActivityView = z.object({
  activityId: z.string().guid(),
  title: z.string(),
  timeWindow: TimeWindow.nullable(),
  location: Location.nullable(),
  notes: z.string().nullable(),
  anchors: z.array(Anchor),
  // Defaulted, not required, for the same reason `forkedFrom` below is:
  // `trip_details.doc` is stored jsonb, and since KI-2026-09-05-r
  // `getTripDetail` parses it against this schema at the source rather than
  // handing it back raw for the read route to parse. Every document written
  // before M18 added these two fields has neither key, and a row is only
  // rewritten when its trip next changes — so a required `kind` 500s the
  // board for any trip nobody has touched since, which is exactly what it did
  // on the #71 preview (GET /api/trips/… → ZodError, `kind` Required).
  // Parsing at the source makes these defaults MORE load-bearing, not less:
  // they are now what lets an untouched pre-M18 row be read back at all.
  //
  // These are the same zero values the rest of the stack already agrees on:
  // `AddActivity.kind` is optional and documented "omitted = planned",
  // `ActivityAddedV1.payload` and `ActivityUpdatedV1.payload` both carry
  // `.default("planned")` and `.default([])`, and `state.ts` calls "planned"
  // the zero value outright. The read model was the one place that did not
  // apply them.
  kind: StoredActivityKind.default("planned"), // a retired kind in an old row reads as its replacement (ADR-054)
  tags: z.array(ActivityTag).default([]),
  cost: Money.nullable().describe(COST_DOC),
  // M13 link 5, added by hand because this model is deliberately not derived —
  // the guard below forced the KEY and this line is the answer to it.
  //
  // **Looser than the snapshot's, on purpose, and that is this model's whole
  // rule**: a `bookedBy` naming somebody who has since left the trip, or a
  // `participants` entry that is no longer a member, must still READ. Those are
  // ordinary outcomes of membership changing under a stored document, and the
  // read path's job is to render the trip, not to re-litigate who belongs to
  // it. Membership is checked where it can be acted on — the command decider.
  bookedBy: z.string().nullable().default(null),
  participants: z.array(z.string()).default([]),
  // M51 decision 8a: who added the stop. Not a snapshot field and in no
  // payload: it is the `actorId` of the `ActivityAdded` envelope, so the whole
  // log already carries it, and an undo or revert that re-adds a stop names
  // whoever undid. Defaulted for every document written before it; loose like
  // `bookedBy`, since the person may since have left.
  addedBy: z.string().nullable().default(null),
  // M24. Defaulted for every document written before them, and — this model's
  // rule again — NOT held to "transit only" on read: a stored contradiction
  // must still render. The decider is where the rule is enforced.
  mode: ActivityMode.nullable().default(null),
  endLocation: Location.nullable().default(null),
  // ADR-055, on M24's terms: defaulted, and not held to "pending only" on read.
  pendingReason: PendingReason.nullable().default(null),
  // M52 decision 5, on M24's terms: defaulted, and not held to "transit only" on read.
  flightNumber: z.string().nullable().default(null),
  // M44 decision 1: defaulted, and on any kind. Same shape as the event's.
  booking: ActivitySnapshot.shape.booking,
});
export type ActivityView = z.infer<typeof ActivityView>;

// KI-2026-09-05-o's compile-forcing, applied to the read model WITHOUT
// deriving it.
//
// `ActivityView` is deliberately not `ActivitySnapshot.shape` spread into an
// id. Deriving it would carry the snapshot's WRITE-path bounds — `title`
// 1..200, `notes` <=2000 — onto a model that parses `trip_details.doc`
// straight out of jsonb, where a stored value violating one does not fail a
// write, it 500s the board on read. That is the #71 shape (a required `kind`
// taking out every untouched pre-M18 trip), one field later, and the comment
// on `kind`/`tags` above is the record of paying for it once. The read model
// stays permissive on purpose. Decided by Mitchell, 2026-09-21.
//
// What the derivation WOULD have bought is bought here instead: add a ninth
// field to `ActivitySnapshot` without adding it below, and this alias stops
// satisfying its constraint and names this file. It is weaker than derivation
// in exactly one way, stated so nobody assumes otherwise — it forces the KEY
// to exist, not that its type matches the contract's. That is the price of
// keeping the read model loose, and it still turns the silent omission this
// KI is about into a build failure.
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type AssertTrue<T extends true> = T;
export type ActivityViewCoversSnapshot = AssertTrue<
  // `addedBy` is the log's attribution, not planning state, so no snapshot
  // carries it.
  Exact<keyof ActivitySnapshot, Exclude<keyof ActivityView, "activityId" | "addedBy">>
>;

/**
 * What a total leaves out: the sum in each currency other than the trip's (`splitByCurrency`), never
 * converted. Absent when there is none, so a stored document from before it reads the same.
 */
export const OtherCosts = z.array(Money).optional().describe("What is priced in other currencies, one sum each. Not part of the total beside it.");

// The board read model: one document per trip, conflicts included.
export const TripDetail = z.object({
  tripId: z.string().guid(),
  name: z.string(),
  status: TripStatus,
  startDate: z.string().nullable(),
  currency: z.string(), // ISO-4217, from state (default "USD")
  budget: Money.nullable(),
  members: z.array(TripMember).min(1),
  // Null for a trip that started from nothing (M11 link 5). Deliberately NOT
  // on TripSummary: the home grid's card says nothing about provenance, and
  // adding it there would mean a `trip_summaries` column and a migration for
  // a line of text the trip's own settings sheet already carries.
  //
  // `.default(null)` is what makes this additive against a LIVE database:
  // every `trip_details.doc` written before this change has no such key, and
  // those rows are only rewritten when their trip next changes. Without the
  // default, `TripDetail.parse` in the read route would 500 on every existing
  // trip until someone remembered to rebuild the projections.
  forkedFrom: TripLineage.nullable().default(null),
  // M56 D4, `SetTripStyle`. Defaulted for `forkedFrom`'s reason: a stored doc
  // written before them has neither key.
  pace: TripPace.nullable().default(null),
  tags: z.array(ActivityTagDescribed).default([]),
  days: z.array(
    z.object({
      dayId: z.string().guid(),
      activityIds: z.array(z.string().guid()),
      date: z.string().nullable(),        // M3
      costSubtotal: z.number().int(),     // M4 (minor units), of the trip's currency only
      otherCosts: OtherCosts,
    }),
  ),
  backlog: z.array(z.string().guid()),
  // M41 D6: for each parked stop whose last move left a day, that day's id.
  // Derived in replay from `ActivityMoved.fromDayId`, so a stop parked before
  // M41, or by a revert, has no entry and shows no origin rather than a wrong
  // one. Optional: a stored doc written before it has no such key, and
  // absent reads as empty.
  parkedFrom: z.record(z.string(), z.string().guid()).optional(),
  activities: z.record(z.string(), ActivityView),
  conflicts: z.array(Conflict),
  dismissedConflictIds: z.array(z.string()), // sorted; ids are content-derived
  createdAt: z.string(), // ISO 8601, from the first envelope
  // Of the trip's currency only, as `costSubtotal` is; the budget is held against `tripCostTotal`.
  unscheduledCostSubtotal: z.number().int(),
  unscheduledOtherCosts: OtherCosts,
  tripCostTotal: z.number().int(),
  otherCosts: OtherCosts,
  budgetRemaining: z.number().int().nullable(), // budget − total, null if no budget (may be negative)
});
export type TripDetail = z.infer<typeof TripDetail>;
