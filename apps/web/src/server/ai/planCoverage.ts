// Whether a plan turn has planned every day it was asked to (M68 decision 6,
// ADR-095 section 4), and the tight transfers its own plan carries (decision 8).
//
// **Both are read off the trip AS THE TURN SEES IT**: the saved trip with the
// waiting card's changes applied (`detail`, from `applyDraft`), then the
// commands this turn has collected so far. A check against the saved trip
// alone would call a day missing that the draft already planned, and would
// miss a rushed hop the model has only just proposed. The commands are
// predicted through the same decider every write uses, so a call the trip
// refuses counts for nothing here, as it does on the card.
import type { BatchableCommand, TripDetail } from "@tc/contracts";
import { predictBatch } from "@tc/domain/predict";

/**
 * How every coverage note a plan turn is sent begins. It reaches the model as
 * a user message, so it says whose it is; and the replay harness reads a turn's
 * steps off the conversation, so it needs to tell a note from the person.
 */
export const PLAN_NOTE_PREFIX = "Coverage check (from the server, not the person):";

/** The trip with the turn's collected commands applied; `detail` itself when there are none or the trip refuses them. */
function withBuffer(detail: TripDetail, buffer: readonly BatchableCommand[]): TripDetail {
  if (buffer.length === 0) return detail;
  const predicted = predictBatch(detail, [...buffer], { skipNoOps: true });
  return predicted.ok ? predicted.detail : detail;
}

/**
 * The days a plan turn is about, 1-based and ascending: the days its request
 * named (`requested`), or every day when it named none, less the days the trip
 * does not have, the days already past and the days it keeps free (`keptFree`).
 * `firstOpenDay` is today's number on an under-way trip (today is still open),
 * one past the last day on an ended one, and 1 before the trip starts. Empty
 * when every named day is outside it.
 */
export function planScope(dayCount: number, requested: readonly number[] | null, firstOpenDay: number, keptFree: readonly number[] = []): number[] {
  const all = Array.from({ length: dayCount }, (_, index) => index + 1);
  return (requested === null ? all : all.filter((day) => requested.includes(day))).filter(
    (day) => day >= firstOpenDay && !keptFree.includes(day),
  );
}

/**
 * The 1-based numbers of the days in `scope` (every day when null) that have no
 * timed activity: a stop with a window that is not a transit leg, which is what
 * "planned" means on a day. A stop with no pin yet (`pending`) counts: an AddActivity
 * without a place is stored as one, and it is still a stop the person will do.
 * A day whose every stop is a transit leg is a travel day, planned by the leg
 * (decision 7's fixed point), so it is not missing either: asking for more on
 * it would push the model to invent a stop.
 */
export function missingDays(detail: TripDetail, buffer: readonly BatchableCommand[], scope: readonly number[] | null): number[] {
  const seen = withBuffer(detail, buffer);
  const missing: number[] = [];
  seen.days.forEach((day, index) => {
    const number = index + 1;
    if (scope !== null && !scope.includes(number)) return;
    const stops = day.activityIds.flatMap((id) => seen.activities[id] ?? []);
    const travelDay = stops.length > 0 && stops.every((stop) => stop.kind === "transit");
    const planned = stops.some((stop) => stop.timeWindow !== null && stop.kind !== "transit");
    if (!planned && !travelDay) missing.push(number);
  });
  return missing;
}

/**
 * The descriptions of the tight transfers on the days in `scope` (every day
 * when null), as `detectConflicts` words them. Scoped because a turn fixes its
 * own days (decision 8), not a hop the person made on a day it was not asked about.
 */
export function tightTransfers(detail: TripDetail, buffer: readonly BatchableCommand[], scope: readonly number[] | null): string[] {
  const seen = withBuffer(detail, buffer);
  const dismissed = new Set(seen.dismissedConflictIds);
  const days = scope === null ? seen.days : scope.flatMap((number) => seen.days[number - 1] ?? []);
  const inScope = new Set(days.flatMap((day) => day.activityIds));
  return seen.conflicts
    .filter((c) => c.kind === "tight-transfer" && !dismissed.has(c.id) && c.subjects.some((id) => inScope.has(id)))
    .map((c) => c.description);
}
