import { splitByCurrency, stopTotals, type CurrencyTotals, type Money } from "@tc/contracts";
import type { TripState } from "./state";

/** What the days, the backlog and the trip come to, by currency. */
export interface CostRollups {
  dayCostSubtotals: number[];
  dayOtherCosts: Money[][];
  unscheduledCostSubtotal: number;
  unscheduledOtherCosts: Money[];
  tripCostTotal: number;
  tripOtherCosts: Money[];
}

/**
 * Integer money math in minor units. **Every total is in the trip's own currency** (ADR-008): what a
 * stop costs in another is listed beside it, never added in, because there is no rate to add it by.
 *
 * A stop's `cost` is per person (ADR-060), so what is summed is `stopTotal`, never the raw price.
 * `travellerCount` — who "everyone" is on a stop nobody picked — is a parameter rather than read off
 * `state.members` because the callers disagree on purpose: the projection passes the log's own members,
 * so rebuild equals stored (invariant 2), and the server's read-time overlay passes the effective
 * travellers, which the log does not hold (`recostDetail` in `detail.ts`) — and so does the decider,
 * when the server tells it that count (`DecideContext.travellerCount`).
 */
export function rollupCosts(
  state: Pick<TripState, "days" | "backlog" | "activities" | "currency">,
  travellerCount: number,
): CostRollups {
  const totalOf = (ids: readonly string[]): CurrencyTotals =>
    stopTotals(ids.flatMap((id) => state.activities[id] ?? []), travellerCount, state.currency);
  const days = state.days.map((d) => totalOf(d.activityIds));
  const unscheduled = totalOf(state.backlog);
  const all = [...days, unscheduled];
  return {
    dayCostSubtotals: days.map((d) => d.own),
    dayOtherCosts: days.map((d) => d.others),
    unscheduledCostSubtotal: unscheduled.own,
    unscheduledOtherCosts: unscheduled.others,
    tripCostTotal: all.reduce((sum, t) => sum + t.own, 0),
    tripOtherCosts: splitByCurrency(all.flatMap((t) => t.others), state.currency).others,
  };
}
