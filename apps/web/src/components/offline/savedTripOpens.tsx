"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { codeSets } from "@/lib/offline/codeSet";
import type { readSavedTrip } from "@/lib/offline/savedTrip";

// Its own file, naming the saved trip's reader by type alone: `global-error.tsx` imports this, so it
// is on every page, and the reader brings the contracts with it. Zod probes `eval` as a schema is
// built, which the CSP reports on pages that parse nothing.

/** A page load, so the service worker answers with the saved page: a client navigation would ask the server. */
export function OpenSavedTripButton() {
  return (
    <Button variant="secondary" size="sm" onClick={() => window.location.assign("/offline-trip")}>
      Open saved trip
    </Button>
  );
}

/**
 * Whether *Open saved trip* would open one: a trip on the device, and a whole set of the files that
 * draw it, without which the load ends on the browser's offline page. Asked only while `wanted`, and
 * `undefined` until the device has answered. `read` must be the same function at every render.
 */
export function useSavedTripOpens(wanted: boolean, read: typeof readSavedTrip): boolean | undefined {
  const [opens, setOpens] = useState<boolean>();
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    const whole = codeSets().then(
      (sets) => sets.some((set) => set.complete),
      () => false,
    );
    // A copy that cannot be read keeps the button: the saved page says why. A `read` that rejects is
    // code that did not load, and offers no button.
    void Promise.all([read(), whole]).then(
      ([trip, set]) => live && setOpens(trip.status !== "none" && set),
      () => live && setOpens(false),
    );
    return () => {
      live = false;
    };
  }, [wanted, read]);
  return opens;
}
