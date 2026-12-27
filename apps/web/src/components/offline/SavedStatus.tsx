"use client";

import { useEffect, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { MenuItem } from "@/components/ui/menu";
import { Text } from "@/components/ui/text";
import { formatTripDate } from "@/lib/formatDate";
import { deviceCopy } from "@/lib/offline/device";
import { savesFrom } from "@/lib/offline/nextTrip";
import { offlineStatus, type Missing } from "@/lib/offline/status";
import { keepSavedTrip } from "@/lib/offline/warm";
import { localTodayIso } from "@/lib/today";
import { useMinuteClock } from "@/lib/useMinuteClock";
import { useOnline } from "@/lib/useOnline";

/** While the app is open and on screen (D4). */
export const KEEP_EVERY_MS = 5 * 60_000;

/**
 * Keeps the saved trip current from the app shell, whatever screen is open: when
 * the copy attaches (the app's start), on return, when the signal comes or goes,
 * and every `KEEP_EVERY_MS`. Renders nothing.
 */
export function KeepSavedTrip() {
  const online = useOnline();
  const copy = useSyncExternalStore(deviceCopy.subscribe, deviceCopy.getVersion, () => 0);
  useEffect(() => {
    const keep = () => {
      if (document.visibilityState !== "hidden") void keepSavedTrip();
    };
    keep();
    const timer = setInterval(keep, KEEP_EVERY_MS);
    document.addEventListener("visibilitychange", keep);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", keep);
    };
  }, [online, copy]);
  return null;
}

const DAY_MS = 86_400_000;

function age(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "just now";
  return minutes < 60 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} h ago`;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function lacks({ trip, pages, files, full }: Missing): string {
  if (full) return "this phone would not store it";
  const parts = [
    trip ? "trip details" : null,
    pages > 0 ? count(pages, "page", "pages") : null,
    files === "all" ? "the app's files" : files > 0 ? count(files, "app file", "app files") : null,
  ].filter((part) => part !== null);
  return `${parts.join(", ")} missing`;
}

/**
 * **Whether this trip is saved for offline** (M70 D5): saving, saved with its
 * age, or not saved with what is missing and *Retry*. A trip still too far off to
 * be saved says from which day it is, and one chosen by hand with no signal that
 * it waits for one. Nothing for any other trip. `inMenu` draws
 * *Retry* as an item of the menu it is in. `id` is for that menu to be described by.
 */
export function SavedStatus({ tripId, startDate, inMenu = false, id }: { tripId: string; startDate: string | null; inMenu?: boolean; id?: string }) {
  const { saved, chosen, saving } = useSyncExternalStore(offlineStatus.subscribe, offlineStatus.getSnapshot, offlineStatus.getSnapshot);
  const clock = useMinuteClock();
  const mine = chosen === tripId;
  // Nothing is known before the device has been read. A choice made on a phone that has saved nothing is.
  if (clock === null || (saved === null && !mine)) return null;

  let words: string | null = null;
  let retry = false;
  const whole = saved?.tripId === tripId && saved.confirmedAt !== null;
  if (saved?.target === tripId && saved.missing !== null) {
    words = `! Not saved for offline: ${lacks(saved.missing)}`;
    retry = true;
  } else if (whole) {
    const since = Math.max(0, clock.at - saved.confirmedAt!);
    const days = Math.floor(since / DAY_MS);
    words = days >= 1 ? `! Saved ${count(days, "day", "days")} ago${saving ? ". Updating…" : ""}` : `✓ Saved for offline · ${age(since)}`;
  } else if (saved?.target === tripId) {
    // A save can stop with everything counted present: a read failed in every pass.
    words = saving ? "Saving for offline…" : "! Not saved for offline";
    retry = !saving;
  } else if (mine) {
    // Chosen, and no save has got as far as this trip: it is waiting to reach the server.
    words = saving ? "Saving for offline…" : "Not saved yet. Open Caesura with a signal.";
  } else {
    const from = savesFrom(startDate, localTodayIso(new Date(clock.at)));
    if (from !== null) words = `Saves for offline when Caesura is opened from ${formatTripDate(from)}`;
  }
  if (words === null) return null;

  return (
    <div id={id} className={inMenu ? "flex max-w-64 flex-col px-2 py-1" : "flex flex-wrap items-center gap-x-2"}>
      <Text variant="muted">{words}</Text>
      {retry &&
        (inMenu ? (
          <MenuItem onSelect={() => void keepSavedTrip()}>Retry</MenuItem>
        ) : (
          <Button variant="ghost" size="sm" disabled={saving} onClick={() => void keepSavedTrip()}>
            Retry
          </Button>
        ))}
    </div>
  );
}
