import { TripEvent, type EventEnvelope, type TripDetail,
  isPageEventType, travellerIds,
} from "@tc/contracts";
import { detectConflicts, DEFAULT_CONFLICT_CONTEXT, overBudgetConflicts, sortConflicts, type ConflictContext } from "./conflicts";
import { rollupCosts, type CostRollups } from "./costs";
import { deriveDayDates } from "./dates";
import { evolveTripEnvelope } from "./evolve";
import type { TripState } from "./state";

// A list of other-currency sums is written only when it holds something, as `parkedFrom` is optional:
// a document with none reads the same as one stored before the lists existed.
function dayCosts(costs: CostRollups, i: number): Pick<TripDetail["days"][number], "costSubtotal" | "otherCosts"> {
  const others = costs.dayOtherCosts[i]!;
  return { costSubtotal: costs.dayCostSubtotals[i]!, ...(others.length > 0 ? { otherCosts: others } : {}) };
}

function tripCosts(
  costs: CostRollups,
  budget: TripDetail["budget"],
): Pick<TripDetail, "unscheduledCostSubtotal" | "unscheduledOtherCosts" | "tripCostTotal" | "otherCosts" | "budgetRemaining"> {
  const { unscheduledCostSubtotal, unscheduledOtherCosts, tripCostTotal, tripOtherCosts } = costs;
  return {
    unscheduledCostSubtotal,
    ...(unscheduledOtherCosts.length > 0 ? { unscheduledOtherCosts } : {}),
    tripCostTotal,
    ...(tripOtherCosts.length > 0 ? { otherCosts: tripOtherCosts } : {}),
    budgetRemaining: budget ? budget.amountMinor - tripCostTotal : null,
  };
}

// The single state → document definition. The live pipeline and the rebuild
// both call this, so "rebuild equals stored" holds by construction.
export function tripDetailFromState(
  state: TripState,
  createdAt: string,
  ctx: ConflictContext = DEFAULT_CONFLICT_CONTEXT,
): TripDetail {
  const dayDates = deriveDayDates(state.startDate, state.days.length);
  // The log's members carry no `travelling`, so this is all of them — see
  // `budgetRule`, which must read the same count.
  const costs = rollupCosts(state, travellerIds(state.members).length);
  return {
    tripId: state.tripId,
    name: state.name,
    status: state.status,
    startDate: state.startDate,
    currency: state.currency,
    budget: state.budget,
    members: state.members,
    forkedFrom: state.forkedFrom,
    pace: state.pace ?? null,
    tags: [...(state.tags ?? [])],
    days: state.days.map((d, i) => ({
      dayId: d.dayId,
      activityIds: [...d.activityIds],
      date: dayDates[i]!,
      ...dayCosts(costs, i),
    })),
    backlog: [...state.backlog],
    parkedFrom: { ...(state.parkedFrom ?? {}) },
    activities: Object.fromEntries(
      Object.entries(state.activities).map(([id, a]) => [
        id,
        {
          activityId: id,
          title: a.title,
          timeWindow: a.timeWindow,
          location: a.location,
          notes: a.notes,
          anchors: a.anchors,
          kind: a.kind,
          tags: a.tags,
          cost: a.cost,
          bookedBy: a.bookedBy,
          participants: a.participants,
          addedBy: state.addedBy?.[id] ?? null,
          mode: a.mode,
          endLocation: a.endLocation,
          pendingReason: a.pendingReason,
          flightNumber: a.flightNumber,
          booking: a.booking,
        },
      ]),
    ),
    conflicts: detectConflicts(state, ctx),
    dismissedConflictIds: [...state.dismissedConflictIds],
    createdAt,
    ...tripCosts(costs, state.budget),
  };
}

/**
 * The same detail with every cost rollup recomputed for `travellerCount`
 * people: each day's `costSubtotal`, `unscheduledCostSubtotal`,
 * `tripCostTotal`, what each leaves out in other currencies, `budgetRemaining`,
 * and the over-budget conflict that reads
 * them.
 *
 * For the read boundary (ADR-060 decision 4). Who is on a trip, and which of
 * them is travelling, is Access & Membership data, not planning data, so a
 * stop nobody picked costs more the moment a traveller joins — with no event.
 * The stored projection keeps the log's answer; the server applies this
 * wherever it overlays the effective member list, so the totals a reader sees
 * match the travellers they see. Only the budget rule depends on the count;
 * every other conflict is kept as stored.
 */
export function recostDetail(detail: TripDetail, travellerCount: number): TripDetail {
  const costs = rollupCosts(detail, travellerCount);
  // Dropped first: what was in another currency may not be now, and an absent list is not written.
  const { otherCosts: _others, unscheduledOtherCosts: _unscheduled, ...rest } = detail;
  void _others;
  void _unscheduled;
  return {
    ...rest,
    days: detail.days.map(({ dayId, activityIds, date }, i) => ({ dayId, activityIds, date, ...dayCosts(costs, i) })),
    ...tripCosts(costs, detail.budget),
    conflicts: sortConflicts([
      ...detail.conflicts.filter((c) => c.kind !== "over-budget"),
      ...overBudgetConflicts(detail, costs.tripCostTotal),
    ]),
  };
}

export function projectTripDetails(
  envelopes: EventEnvelope[],
  ctx: ConflictContext = DEFAULT_CONFLICT_CONTEXT,
): TripDetail[] {
  const streams = new Map<string, { state: TripState | null; createdAt: string }>();
  for (const env of envelopes) {
    // The other aggregate's events, skipped by name — see `foldEnvelopes` and
    // `projectTripSummaries` for the same guard and why it is by name.
    if (isPageEventType(env.type)) continue;
    const event = TripEvent.parse({ type: env.type, version: env.version, payload: env.payload });
    const entry = streams.get(env.streamId) ?? { state: null, createdAt: env.occurredAt };
    entry.state = evolveTripEnvelope(entry.state, event, env);
    streams.set(env.streamId, entry);
  }
  const details: TripDetail[] = [];
  for (const { state, createdAt } of streams.values()) {
    if (state !== null) details.push(tripDetailFromState(state, createdAt, ctx));
  }
  return details;
}
