"use client";

import type { TripSummary } from "@tc/contracts";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { chooseTrip, useChosenTrip } from "@/lib/offline/chosenTrip";
import { unsavedTripDue } from "@/lib/offline/nextTrip";

/**
 * Home's line for a trip under way or about to start that is not the one kept
 * offline (M70 D11), with the button that chooses it. No dismiss: it goes when
 * that trip is the one kept, or is over. `today` is `null` before the reader's
 * day is known.
 */
export function UnsavedTripWarning({ trips, today }: { trips: readonly TripSummary[]; today: string | null }) {
  const chosen = useChosenTrip();
  if (chosen === undefined || today === null) return null;
  const due = unsavedTripDue(trips, today, chosen);
  if (due === null) return null;
  const { trip, startsIn, after } = due;
  const starts = startsIn === 0 ? "starts today" : `starts in ${startsIn} ${startsIn === 1 ? "day" : "days"}`;
  const words =
    after !== null
      ? `${trip.name} ${starts}. It saves after ${after.name} ends, when Caesura is opened.`
      : `${trip.name} ${startsIn > 0 || trip.endDate === null ? starts : "is under way"} and isn't saved for offline.`;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Text variant="secondary">{`! ${words}`}</Text>
      <Button variant="ghost" size="sm" onClick={() => void chooseTrip(trip.tripId)}>
        Save it instead
      </Button>
    </div>
  );
}
