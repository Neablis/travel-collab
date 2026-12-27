"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { codeSets } from "@/lib/offline/codeSet";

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
 * `undefined` until the device has answered. `read` says whether there is a trip, and must be the same
 * function at every render. It is passed in so that `global-error.tsx`, on every page, does not
 * import the contracts.
 */
export function useSavedTripOpens(wanted: boolean, read: () => Promise<boolean>): boolean | undefined {
  const [opens, setOpens] = useState<boolean>();
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    const whole = codeSets().then(
      (sets) => sets.some((set) => set.complete),
      () => false,
    );
    void Promise.all([read(), whole]).then(
      ([trip, set]) => live && setOpens(trip && set),
      () => live && setOpens(false),
    );
    return () => {
      live = false;
    };
  }, [wanted, read]);
  return opens;
}
