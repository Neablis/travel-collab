"use client";

import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MenuItem } from "@/components/ui/menu";
import { cn } from "@/lib/cn";
import { tripHasEnded } from "@/lib/homeTripOrder";
import { chooseTrip, useChosenTrip } from "@/lib/offline/chosenTrip";

/**
 * ***Keep offline*** (M70 D15), ticked when this trip is the one chosen by hand;
 * pressing it again goes back to the automatic choice. `as` is the shape of where
 * it sits: an item of the `Menu` primitive, an item of Home's popover menu (which
 * `onDone` closes), or a button beside the saved status. Not drawn for a trip
 * that has ended.
 */
export function KeepOffline({
  tripId,
  endDate,
  as,
  onDone,
}: {
  tripId: string;
  endDate: string | null;
  as: "menuItem" | "popoverItem" | "button";
  onDone?: () => void;
}) {
  const chosen = useChosenTrip();
  if (chosen === undefined || tripHasEnded({ endDate }, new Date())) return null;
  const ticked = chosen === tripId;
  const toggle = () => {
    onDone?.();
    void chooseTrip(ticked ? null : tripId);
  };
  const label = (
    <>
      <Check aria-hidden className={cn("size-4", !ticked && "invisible")} />
      Keep offline
    </>
  );
  if (as === "menuItem") {
    return (
      <MenuItem role="menuitemcheckbox" aria-checked={ticked} onSelect={toggle}>
        {label}
      </MenuItem>
    );
  }
  return (
    <Button
      variant="ghost"
      {...(as === "popoverItem" ? { role: "menuitemcheckbox", "aria-checked": ticked } : { size: "sm", "aria-pressed": ticked })}
      className={cn("gap-2", as === "popoverItem" && "justify-start")}
      onClick={toggle}
    >
      {label}
    </Button>
  );
}
