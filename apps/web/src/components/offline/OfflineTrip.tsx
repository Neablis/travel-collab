"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { isOverviewPage, tripNow } from "@tc/pages";
import { useTimeFormat } from "@/components/account/preferencesContext";
import { PwaLockGate } from "@/components/PwaLockGate";
import { SavedDays } from "@/components/offline/SavedDays";
import { SavedNotebook } from "@/components/offline/SavedNotebook";
import { Heading } from "@/components/ui/heading";
import { PageContainer } from "@/components/ui/page-container";
import { Text } from "@/components/ui/text";
import { UnderlineTabs, tabId, tabPanelId } from "@/components/ui/underline-tabs";
import { formatTripDate } from "@/lib/formatDate";
import { readSavedTrip, type SavedTrip, type SavedTripRead } from "@/lib/offline/savedTrip";
import { pickOverviewPage } from "@/lib/overviewPage";
import { toClockLabel } from "@/lib/time";
import { localTodayIso } from "@/lib/today";
import { useMinuteClock } from "@/lib/useMinuteClock";

const TABS = [
  { value: "overview", label: "Overview" },
  { value: "days", label: "Days" },
  { value: "notebooks", label: "Notebooks" },
] as const;
type Tab = (typeof TABS)[number]["value"];

const DAY_MS = 86_400_000;

// The tab and the open notebook are in the address's `#`, so the phone's Back
// walks them. A `#` change carries no history state, which Next's router leaves alone.
function onHashChange(listener: () => void): () => void {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}
const useHash = () => useSyncExternalStore(onHashChange, () => window.location.hash, () => "");

/**
 * **The saved trip** (M70 D13, ADR-100 decisions 2 and 3): the overview, days
 * and notebooks of the trip kept on this device, for reading. No app chrome,
 * router, session or request: everything is read from the device copy.
 */
export function OfflineTrip() {
  // `undefined` until the device has been read, so the first client render is the static one.
  const [opened, setOpened] = useState<{ read: SavedTripRead; at: number }>();
  useEffect(() => {
    void readSavedTrip().then((read) => setOpened({ read, at: Date.now() }));
  }, []);
  if (opened === undefined) return null;
  const { read, at } = opened;
  return (
    <PwaLockGate signedIn={read.userId !== null} userId={read.userId}>
      <PageContainer as="main">
        {read.status === "trip" ? (
          <Saved trip={read.trip} openedAt={at} />
        ) : read.status === "none" ? (
          <Text variant="secondary">No trip is saved on this phone. Open Caesura with a signal to save one.</Text>
        ) : (
          <>
            <Text variant="secondary">The saved trip could not be read on this phone.</Text>
            <Text variant="muted">{read.reason}</Text>
          </>
        )}
      </PageContainer>
    </PwaLockGate>
  );
}

/** "saved 6:17 AM" today, "saved Tue 6:02 PM" before that, and a warning after 24 hours. */
function useSavedWords(savedAt: number, now: number): string {
  const format = useTimeFormat();
  const days = Math.floor((now - savedAt) / DAY_MS);
  if (days >= 1) return `Offline · Saved ${days} ${days === 1 ? "day" : "days"} ago. It may be out of date.`;
  const at = new Date(savedAt);
  const time = toClockLabel(`${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`, format);
  const today = localTodayIso(at) === localTodayIso(new Date(now));
  return `Offline · saved ${today ? "" : `${at.toLocaleDateString("en-US", { weekday: "short" })} `}${time}`;
}

function Saved({ trip, openedAt }: { trip: SavedTrip; openedAt: number }) {
  const clock = useMinuteClock() ?? { at: openedAt, deviceZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  const now = tripNow(trip.detail, trip.globals, clock);
  const [, first = "", open] = /^#([^/]*)(?:\/(.+))?/.exec(useHash()) ?? [];
  const tab: Tab = TABS.find((t) => t.value === first)?.value ?? (now.phase === "underway" ? "days" : "overview");
  const dates = trip.detail.days.flatMap((day) => day.date ?? []);
  const saved = useSavedWords(trip.savedAt, clock.at);
  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <Text variant="muted">{saved}</Text>
        <Heading level={1}>{trip.detail.name}</Heading>
        {dates.length === 0 ? null : <Text variant="secondary">{`${formatTripDate(dates[0]!)} – ${formatTripDate(dates.at(-1)!)}`}</Text>}
      </header>
      <UnderlineTabs
        aria-label="Saved trip"
        idPrefix="saved"
        hasPanel
        value={tab}
        options={TABS}
        onValueChange={(next) => void (window.location.hash = next)}
      />
      <div role="tabpanel" id={tabPanelId("saved", tab)} aria-labelledby={tabId("saved", tab)} className="flex flex-col gap-3">
        {tab === "days" ? (
          <SavedDays trip={trip} todayId={now.dayId} />
        ) : tab === "overview" ? (
          <Overview trip={trip} phase={now.phase} />
        ) : open === undefined ? (
          <NotebookList trip={trip} />
        ) : (
          <>
            <a href="#notebooks" className="self-start text-sm text-brand underline">
              All notebooks
            </a>
            <SavedNotebook key={open} trip={trip} pageId={open} />
          </>
        )}
      </div>
    </div>
  );
}

function Overview({ trip, phase }: { trip: SavedTrip; phase: ReturnType<typeof tripNow>["phase"] }) {
  const pick = pickOverviewPage(trip.pages, null, phase);
  return pick.ok ? <SavedNotebook trip={trip} pageId={pick.page.id} /> : <Text variant="secondary">{pick.message}</Text>;
}

/** Every notebook but the Overview, which has its own tab. */
function NotebookList({ trip }: { trip: SavedTrip }) {
  const pages = trip.pages.filter((page) => !isOverviewPage(page));
  if (pages.length === 0) return <Text variant="secondary">No notebooks are saved.</Text>;
  return (
    <ul className="flex flex-col">
      {pages.map((page) => (
        <li key={page.id} className="border-b border-hairline">
          <a href={`#notebooks/${page.id}`} className="flex min-h-11 items-center text-base text-ink">
            {page.title}
          </a>
        </li>
      ))}
    </ul>
  );
}
