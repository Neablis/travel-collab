"use client";

import type { TripSummary } from "@tc/contracts";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { chooseTrip, useChosenTrip } from "@/lib/offline/chosenTrip";
import { unsavedTripDue } from "@/lib/offline/nextTrip";
import { offlineStatus } from "@/lib/offline/status";

/**
 * Home's line for a trip under way or about to start that is not the one kept
 * offline (M70 D11), with the button that chooses it. No dismiss: it goes when
 * that trip is the one kept, or is over. `today` is `null` before the reader's
 * day is known.
 *
 * The button goes with its line, so once the choice is taken focus moves to a
 * line for a screen reader in the same place, rather than fall to the page.
 */
export function UnsavedTripWarning({ trips, today }: { trips: readonly TripSummary[]; today: string | null }) {
  const chosen = useChosenTrip();
  const [pressed, setPressed] = useState<{ tripId: string; name: string } | null>(null);
  const status = useRef<HTMLDivElement>(null);
  const taken = pressed !== null && chosen === pressed.tripId;
  useEffect(() => {
    if (taken) status.current?.focus();
  }, [taken]);
  if (chosen === undefined || today === null) return null;
  const due = unsavedTripDue(trips, today, chosen);
  // `sr-only` is out of flow, so it adds no gap to the column it is in.
  const said = taken && (
    <div ref={status} tabIndex={-1} className="sr-only" onBlur={() => setPressed(null)}>
      {`Keeping ${pressed.name} offline.`}
    </div>
  );
  if (due === null) return <>{said}</>;
  const { trip, startsIn, after } = due;
  const starts = startsIn === 0 ? "starts today" : `starts in ${startsIn} ${startsIn === 1 ? "day" : "days"}`;
  const words =
    after !== null
      ? `${trip.name} ${starts}. It saves after ${after.name} ends, when Caesura is opened.`
      : `${trip.name} ${startsIn > 0 || trip.endDate === null ? starts : "is under way"} and isn't saved for offline.`;
  const save = () => {
    setPressed({ tripId: trip.tripId, name: trip.name });
    // A press the device refused is forgotten, or choosing this trip from its
    // card later would pull focus up here.
    void chooseTrip(trip.tripId).then(() => {
      if (offlineStatus.getSnapshot().chosen === trip.tripId) return;
      setPressed((last) => (last?.tripId === trip.tripId ? null : last));
    });
  };
  return (
    <>
      {said}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Text variant="secondary">{`! ${words}`}</Text>
        <Button variant="ghost" size="sm" onClick={save}>
          Save it instead
        </Button>
      </div>
    </>
  );
}
