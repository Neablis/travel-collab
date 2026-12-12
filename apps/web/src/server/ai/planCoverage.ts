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

/** The trip with the turn's collected commands applied; `detail` itself when there are none or the trip refuses them. */
function withBuffer(detail: TripDetail, buffer: readonly BatchableCommand[]): TripDetail {
  if (buffer.length === 0) return detail;
  const predicted = predictBatch(detail, [...buffer], { skipNoOps: true });
  return predicted.ok ? predicted.detail : detail;
}

/**
 * The 1-based numbers of the days in `scope` (every day when null) that have no
 * timed activity: a stop with a window that is not a transit leg, which is what
 * "planned" means on a day. A stop with no pin yet (`pending`) counts: an AddActivity
 * without a place is stored as one, and it is still a stop the person will do.
 */
export function missingDays(detail: TripDetail, buffer: readonly BatchableCommand[], scope: readonly number[] | null): number[] {
  const seen = withBuffer(detail, buffer);
  const missing: number[] = [];
  seen.days.forEach((day, index) => {
    const number = index + 1;
    if (scope !== null && !scope.includes(number)) return;
    const planned = day.activityIds.some((id) => {
      const stop = seen.activities[id];
      return stop !== undefined && stop.timeWindow !== null && stop.kind !== "transit";
    });
    if (!planned) missing.push(number);
  });
  return missing;
}

/** The descriptions of the tight transfers the turn's own plan leaves, as `detectConflicts` words them. */
export function tightTransfers(detail: TripDetail, buffer: readonly BatchableCommand[]): string[] {
  const seen = withBuffer(detail, buffer);
  const dismissed = new Set(seen.dismissedConflictIds);
  return seen.conflicts.filter((c) => c.kind === "tight-transfer" && !dismissed.has(c.id)).map((c) => c.description);
}
