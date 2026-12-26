"use client";

import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MenuItem } from "@/components/ui/menu";
import { tripHasEnded } from "@/lib/homeTripOrder";
import { chooseTrip, useChosenTrip } from "@/lib/offline/chosenTrip";

/**
 * ***Keep offline*** (M70 D15), ticked when this trip is the one chosen by hand;
 * pressing it again goes back to the automatic choice. `as` is the shape of where
 * it sits: an item of the trip's `⋯` menu, or a button beside the saved status.
 * Not drawn for a trip that has ended.
 */
export function KeepOffline({
  tripId,
  endDate,
  as,
}: {
  tripId: string;
  endDate: string | null;
  as: "menuItem" | "button";
}) {
  const chosen = useChosenTrip();
  if (chosen === undefined || tripHasEnded({ endDate }, new Date())) return null;
  const ticked = chosen === tripId;
  const toggle = () => void chooseTrip(ticked ? null : tripId);
  if (as === "menuItem") {
    return (
      <MenuItem role="menuitemcheckbox" aria-checked={ticked} onSelect={toggle}>
        Keep offline
        {/* After the words and only when ticked: an empty slot before them indented the label off the other items'. */}
        {ticked && <Check aria-hidden className="ml-auto size-4" />}
      </MenuItem>
    );
  }
  return (
    <Button variant="ghost" size="sm" aria-pressed={ticked} className="gap-2" onClick={toggle}>
      Keep offline
      {/* After the words, as in the menu: ticking it must not move them, and unticked holds no slot. */}
      {ticked && <Check aria-hidden className="size-4" />}
    </Button>
  );
}
