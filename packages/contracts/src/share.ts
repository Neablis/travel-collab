import { z } from "zod";
import { ActivityView, OtherCosts } from "./detail.ts";
import { Money } from "./money.ts";

// Pinned read-only shares (M11 link 4, ADR-027).
//
// A share stores the trip's event `seq` at the moment it was created, and the
// read REPLAYS `seq <= n` rather than serving the materialized `trip_details`
// projection. That is the whole feature: click Share, keep planning, and the
// link still shows the trip as it was when you shared it. A snapshot would
// have been a copy, and a copy is not "share this point in history".

/** The owner's view of a share they created — includes the token to re-copy. */
export const TripShare = z.object({
  shareId: z.string().guid(),
  tripId: z.string().guid(),
  token: z.string().min(1),
  // The pin. 1-based, matching `events.seq`: a share at seq N replays the
  // first N events. Never mutated — re-pinning is a new share, so a link you
  // handed out cannot change under you.
  seq: z.number().int().min(1),
  createdBy: z.string().min(1),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
});
export type TripShare = z.infer<typeof TripShare>;

/**
 * A public notebook's link (M58, ADR-088): one live page, readable at
 * `/n/<token>` by anyone holding it. Unlike `TripShare` there is no pin: the
 * read is the page as it is now. `revokedAt` set means the token is dead for
 * good; publishing again is a new row and a new token.
 */
export const PageShare = z.object({
  shareId: z.string().guid(),
  tripId: z.string().guid(),
  pageId: z.string().guid(),
  token: z.string().min(1),
  createdBy: z.string().min(1),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
});
export type PageShare = z.infer<typeof PageShare>;

/**
 * What a stranger holding the link is served.
 *
 * Deliberately NOT `TripDetail`. Three things are dropped rather than
 * filtered downstream, because a public read is the one place a field leaks
 * to people the trip's owner never chose:
 *
 * - `members` — actor ids identify real people. `travellerCount` says the one
 *   thing the view actually needs ("4 travellers") without naming anyone.
 * - `conflicts` / `dismissedConflictIds` — planning advice for whoever is
 *   editing. A shared plan is finished as far as its reader is concerned.
 * - `status` — a deleted trip's share is refused outright, so there is no
 *   status a served view could be in other than active.
 */
export const SharedTripView = z.object({
  tripId: z.string().guid(),
  name: z.string(),
  startDate: z.string().nullable(),
  currency: z.string(),
  budget: Money.nullable(),
  days: z.array(
    z.object({
      dayId: z.string().guid(),
      activityIds: z.array(z.string().guid()),
      date: z.string().nullable(),
      costSubtotal: z.number().int(),
      otherCosts: OtherCosts,
    }),
  ),
  backlog: z.array(z.string().guid()),
  activities: z.record(z.string(), ActivityView),
  unscheduledCostSubtotal: z.number().int(),
  tripCostTotal: z.number().int(),
  // As on `TripDetail`: what is priced in other currencies.
  unscheduledOtherCosts: OtherCosts,
  otherCosts: OtherCosts,
  // 0 is real: the owner can be not travelling (travellers spec D5). A stop
  // nobody picked is then priced at zero (2026-10-25) — the page says so.
  travellerCount: z.number().int().nonnegative(),
  // The pin, surfaced so the page can say what it is showing. `sharedAt` is
  // when the link was created; `seq` is the point in history it is pinned to.
  seq: z.number().int().min(1),
  sharedAt: z.string(),
  // True when the trip has moved on since the link was created — the page
  // says so, because a reader who is also a traveller should know the plan
  // they are looking at is not the current one.
  stale: z.boolean(),
});
export type SharedTripView = z.infer<typeof SharedTripView>;
