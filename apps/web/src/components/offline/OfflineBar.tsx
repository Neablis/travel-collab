"use client";

import { useSyncExternalStore } from "react";
import { Banner } from "@/components/ui/banner";
import { offlineStatus, type OfflineSnapshot } from "@/lib/offline/status";
import { useOnline } from "@/lib/useOnline";

/**
 * **The offline bar** (M69 D7): *Offline — showing your trip as saved at HH:MM*,
 * from the moment the browser says it has no signal until it has one again.
 *
 * It reads two things and decides nothing else: `useOnline`, and what the
 * shared read path has noted in `offlineStatus`. Which screens can be read is
 * the policy table's and the read cache's; a screen draws no offline state of
 * its own. Mounted once, in the app shell, so the notebook index (which draws
 * no trip header) has it too.
 *
 * The time is the oldest copy actually being shown, if a read has been answered
 * from the device (the honest answer: part of a screen may be older than the
 * rest); otherwise when this browser last saved a trip. With neither, it says
 * only that there is no signal, rather than name a time it does not know.
 */
export function OfflineBar() {
  const online = useOnline();
  const status = useSyncExternalStore(offlineStatus.subscribe, offlineStatus.getSnapshot, offlineStatus.getSnapshot);
  if (online) return null;
  const savedAt = shownSavedAt(status);
  return (
    // `data-offline-saved-at` is for the e2e spec, which asserts the bar and its time without parsing prose.
    <Banner variant="warning" className="mx-3 mt-2" data-offline-saved-at={savedAt ?? undefined}>
      {savedAt === null ? "Offline — you have no signal" : `Offline — showing your trip as saved at ${clockTime(savedAt)}`}
    </Banner>
  );
}

function shownSavedAt({ savedAt, served }: OfflineSnapshot): number | null {
  const answered = Object.values(served);
  if (answered.length > 0) return Math.min(...answered);
  const saved = Object.values(savedAt);
  return saved.length > 0 ? Math.max(...saved) : null;
}

/** `HH:MM` on the device's clock, whatever the locale's habit (the bar's wording is fixed). */
function clockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}
