import { isCommittedCost, stopHeadcount, stopTotal, stopTotals, travellerIds, type ActivityView, type Money, type TripDetail } from "@tc/contracts";
import { formatMoney } from "@/lib/formatMoney";

// Every amount here but `others` is in the trip's own currency, which is what a
// budget is held against. What stops cost in another is a sum of its own per
// currency (ADR-008: there is no rate to add it by), said beside the total.
//
// `total` and `remaining` are READ from the projection, not recomputed, in
// BOTH functions below: TripDetail.tripCostTotal/.budgetRemaining and each
// day's own `days[].costSubtotal` are all summed server-side by
// rollupCosts() (packages/domain/src/trip/costs.ts; the fields themselves are
// packages/contracts/src/detail.ts:33,41-42), and a second client-side sum
// could silently disagree with the figure the rest of the app trusts even
// though it happens to agree today. Only `unpriced` has no server-side
// field to read (nothing counts "activities with no cost" for us) — that
// one is legitimately derived here by iterating activities. So is `estimated`
// (ADR-060 decision 5): the part of the total that is a pending stop's guess.
// It sums `stopTotals`, the one per-person rule the server's total is built
// from, over the travellers among `detail.members` — the effective list the
// server has already recosted that total for — so the two cannot be priced for
// different people.
export type TripSpend = {
  total: number;
  /** The part of `total` that is still an estimate: pending stops. `total − estimated` is committed. */
  estimated: number;
  unpriced: number;
  budget: number | null;
  remaining: number | null;
  over: boolean;
  /** What the total leaves out: a sum per currency that is not the trip's. Absent when there is none. */
  others?: Money[];
};

// ActivityView.cost (packages/contracts/src/detail.ts:14) is Money.nullable() —
// an unpriced activity is always `null` there. `undefined` only shows up here
// because `detail.activities` is a Record<string, ActivityView>: looking up an
// id via `?.` (daySpend, for an id that isn't in the map) types as `| undefined`
// too, so this guard covers both without assuming they mean the same thing.
function isUnpriced(cost: { amountMinor: number } | null | undefined): cost is null | undefined {
  return cost === undefined || cost === null;
}

export function tripSpend(detail: TripDetail): TripSpend {
  const activities = Object.values(detail.activities);
  const unpriced = activities.filter((a) => isUnpriced(a.cost)).length;
  const pending = activities.filter((a) => !isCommittedCost(a.kind));
  const estimated = stopTotals(pending, travellerIds(detail.members).length, detail.currency).own;
  return {
    total: detail.tripCostTotal,
    estimated,
    unpriced,
    budget: detail.budget?.amountMinor ?? null,
    remaining: detail.budgetRemaining,
    over: detail.budgetRemaining !== null && detail.budgetRemaining < 0,
    ...(detail.otherCosts ? { others: detail.otherCosts } : {}),
  };
}

/** A total and what it leaves out, a sum per currency: "$20.00 + €50.00". */
export function totalText(own: number, others: readonly Money[] | undefined, currency: string): string {
  const said = others ?? [];
  return [...(own === 0 && said.length > 0 ? [] : [{ amountMinor: own, currency }]), ...said]
    .map((money) => formatMoney(money.amountMinor, money.currency))
    .join(" + ");
}

/** ", plus €50.00" after a line about the budget, which only the trip's own currency counts against. */
export function plusOthers(others: readonly Money[] | undefined, currency: string): string {
  return others === undefined || others.length === 0 ? "" : `, plus ${totalText(0, others, currency)}`;
}

// "{planned} planned of {budget}" (or the honest "No budget yet") — the one
// formatting path for the line: NextTripHero passes its own trip's TripSpend,
// and page.tsx passes each grid trip's `ListedTripSummary.spend` figures, which
// the server computed with tripSpend() (Task 4.1/M10 Phase 4). Takes only the
// two numbers it reads, so both callers fit without a TripDetail.
export function plannedOfBudgetLine(spend: Pick<TripSpend, "total" | "budget" | "others">, currency: string): string {
  return spend.budget === null
    ? "No budget yet"
    : `${formatMoney(spend.total, currency)} planned of ${formatMoney(spend.budget, currency)}${plusOthers(spend.others, currency)}`;
}

/**
 * "¥… committed · ¥… estimated" when part of the total is a pending stop's
 * guess, or null when none of it is — a total with nothing to split says what
 * it said before.
 */
export function committedLine(spend: TripSpend, currency: string): string | null {
  if (spend.estimated === 0) return null;
  return `${formatMoney(spend.total - spend.estimated, currency)} committed · ${formatMoney(spend.estimated, currency)} estimated`;
}

export function daySpend(detail: TripDetail, dayId: string): { total: number; unpriced: number } {
  const day = detail.days.find((d) => d.dayId === dayId);
  if (day === undefined) return { total: 0, unpriced: 0 };

  let unpriced = 0;
  for (const activityId of day.activityIds) {
    if (isUnpriced(detail.activities[activityId]?.cost)) unpriced += 1;
  }
  return { total: day.costSubtotal, unpriced };
}

// ADR-060: a per-person price is wrong for a shared room, so the editor makes
// the total visible where the price is typed, rather than leaving it to be
// discovered on the budget line.
/**
 * "× 3 people = ¥9,000": a stop's per-person price times its headcount, for the
 * stop editor and a viewer's read-only sheet. Null for a stop with no cost —
 * there is nothing to multiply.
 */
export function stopTotalLine(
  stop: Pick<ActivityView, "cost" | "participants">,
  travellerCount: number,
): string | null {
  if (stop.cost === null) return null;
  const people = stopHeadcount(stop, travellerCount);
  return `× ${people} ${people === 1 ? "person" : "people"} = ${formatMoney(stopTotal(stop, travellerCount), stop.cost.currency)}`;
}
