"use client";

import { usePathname } from "next/navigation";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { codeSets } from "@/lib/offline/codeSet";
import { readSavedTrip } from "@/lib/offline/savedTrip";
import { NO_TRIP, OFFLINE_BAR_RESIZED, offlineStatus } from "@/lib/offline/status";
import { useOnline } from "@/lib/useOnline";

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
 * `undefined` until the device has answered.
 */
export function useSavedTripOpens(wanted: boolean): boolean | undefined {
  const [opens, setOpens] = useState<boolean>();
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    const whole = codeSets().then(
      (sets) => sets.some((set) => set.complete),
      () => false,
    );
    // A copy that cannot be read keeps the button: the saved page says why.
    void Promise.all([readSavedTrip(), whole]).then(([read, set]) => live && setOpens(read.status !== "none" && set));
    return () => {
      live = false;
    };
  }, [wanted]);
  return opens;
}

/**
 * Publishes the bar's height as `--offline-bar-height`, which everything pinned under the app header
 * adds to its offset (`.below-app-header`, globals.css), so the bar stacks above it and covers nothing.
 */
function usePublishedHeight() {
  return useCallback((el: HTMLElement | null) => {
    if (el === null) return;
    const root = document.documentElement;
    const publish = () => {
      root.style.setProperty("--offline-bar-height", `${el.getBoundingClientRect().height}px`);
      window.dispatchEvent(new Event(OFFLINE_BAR_RESIZED));
    };
    publish();
    // Feature-detected: jsdom ships no ResizeObserver.
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(publish) : null;
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      root.style.removeProperty("--offline-bar-height");
      window.dispatchEvent(new Event(OFFLINE_BAR_RESIZED));
    };
  }, []);
}

/**
 * **The offline bar** (M70 D14, ADR-100 decision 6): *You're offline*, with a
 * button to the saved trip, from the moment the browser says it has no signal
 * until it has one again, and whenever a read was answered from the device copy,
 * which a browser that wrongly believes it is online can be doing. Nothing
 * switches by itself: only the button leaves the page.
 *
 * It says *That needs a connection* once a link has been held (`OfflineLinks`,
 * D16), and offers no button where no trip is saved. Mounted once, in the app
 * shell. It stays under the header while the page scrolls, so a tap low on a
 * page is answered where it can be seen.
 *
 * The status region is always mounted and only its text comes and goes: a live
 * region is announced for what changes inside it, and one that appears with its
 * text is often missed.
 */
export function OfflineBar() {
  const online = useOnline();
  const status = useSyncExternalStore(offlineStatus.subscribe, offlineStatus.getSnapshot, offlineStatus.getSnapshot);
  const pathname = usePathname() ?? "";
  const tripId = /^\/trips\/([^/]+)/.exec(pathname)?.[1] ?? null;
  // Whose copy this page shows: its trip's, or on Home the list's, which is no trip's.
  const subject = tripId ?? (pathname === "/home" ? NO_TRIP : null);
  // The browser says it has signal on a captive portal or weak data while every read still fails. A
  // read answered from the device copy is a copy shown, however `onLine` reads, and says so.
  const showing = !online || (subject !== null && status.served[subject] !== undefined);
  const kept = useSavedTripOpens(showing);
  const barRef = usePublishedHeight();
  // What was held belongs to the page it was tapped on.
  useEffect(() => offlineStatus.setHeld(false), [pathname]);
  return (
    // `data-offline-showing` turns pull-to-refresh off for the page (globals.css).
    <div role="status" data-offline-showing={showing || undefined} className={showing ? "sticky top-(--app-header-height) z-30" : undefined}>
      {!showing ? null : (
        // What is measured, padded rather than margined so the height holds the gap round the banner,
        // and filled so scrolled content does not show through it.
        <div ref={barRef} className="bg-paper px-3 py-2">
          {/* `role="none"`: the region above is the status, and a screen reader should not meet two. */}
          <Banner variant="warning" role="none" className="items-center" actions={kept ? <OpenSavedTripButton /> : null}>
            {[
              "You're offline.",
              status.held && !online ? "That needs a connection." : null,
              kept === false ? "No trip is saved on this phone." : null,
            ]
              .filter(Boolean)
              .join(" ")}
          </Banner>
        </div>
      )}
    </div>
  );
}
