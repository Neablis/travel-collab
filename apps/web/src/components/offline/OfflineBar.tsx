"use client";

import { usePathname } from "next/navigation";
import { useSyncExternalStore } from "react";
import { Banner } from "@/components/ui/banner";
import { offlineStatus, type OfflineSnapshot } from "@/lib/offline/status";
import { useOnline } from "@/lib/useOnline";

/**
 * **The offline bar** (M69 D7): *Offline — showing your trip as saved at HH:MM*,
 * from the moment the browser says it has no signal until it has one again, and
 * whenever a read was answered from the device copy, which a browser that wrongly
 * believes it is online can be doing.
 *
 * It reads two things and decides nothing else: `useOnline`, and what the
 * shared read path has noted in `offlineStatus`. Which screens can be read is
 * the policy table's and the read cache's; a screen draws no offline state of
 * its own. Mounted once, in the app shell, so the notebook index (which draws
 * no trip header) has it too.
 *
 * The time is that of the trip the page is on: the oldest copy actually being
 * shown, if a read has been answered from the device (the honest answer: part of
 * a screen may be older than the rest); otherwise when this browser last saved
 * it. With neither, or on a page that is no trip's (Home, Account), it says only
 * that there is no signal, rather than name a trip or a time it does not know.
 *
 * The status region is always mounted and only its text comes and goes: a live
 * region is announced for what changes inside it, and one that appears with its
 * text is often missed.
 */
export function OfflineBar() {
  const online = useOnline();
  const status = useSyncExternalStore(offlineStatus.subscribe, offlineStatus.getSnapshot, offlineStatus.getSnapshot);
  const tripId = /^\/trips\/([^/]+)/.exec(usePathname() ?? "")?.[1] ?? null;
  const savedAt = tripId === null ? null : shownSavedAt(status, tripId);
  // The browser says it has signal on a captive portal or weak data while every read still fails. A
  // read answered from the device copy is a copy shown, however `onLine` reads, and says so.
  const showing = !online || (tripId !== null && status.served[tripId] !== undefined);
  return (
    // `data-offline-saved-at` is for the e2e spec, which asserts the bar and its time without parsing prose.
    // `data-offline-showing` turns pull-to-refresh off for the page (globals.css).
    <div role="status" data-offline-showing={showing || undefined} data-offline-saved-at={showing ? (savedAt ?? undefined) : undefined}>
      {!showing ? null : (
        // `role="none"`: the region above is the status, and a screen reader should not meet two.
        <Banner variant="warning" role="none" className="mx-3 mt-2">
          {savedAt === null ? "Offline — you have no signal" : `Offline — showing your trip as saved at ${clockTime(savedAt)}`}
        </Banner>
      )}
    </div>
  );
}

function shownSavedAt({ savedAt, served }: OfflineSnapshot, tripId: string): number | null {
  return served[tripId] ?? savedAt[tripId] ?? null;
}

/** `HH:MM` on the device's clock, whatever the locale's habit (the bar's wording is fixed). */
function clockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}
