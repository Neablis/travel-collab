"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type Ref } from "react";
import { isOverviewPage, tripNow } from "@tc/pages";
import { useTimeFormat } from "@/components/account/preferencesContext";
import { PwaLockGate } from "@/components/PwaLockGate";
import { SavedDays } from "@/components/offline/SavedDays";
import { SavedNotebook } from "@/components/offline/SavedNotebook";
import { Button } from "@/components/ui/button";
import { Heading } from "@/components/ui/heading";
import { PageContainer } from "@/components/ui/page-container";
import { Text } from "@/components/ui/text";
import { UnderlineTabs, tabId, tabPanelId } from "@/components/ui/underline-tabs";
import { formatTripDate } from "@/lib/formatDate";
import { send } from "@/lib/net";
import { readSavedTrip, type SavedTrip, type SavedTripRead } from "@/lib/offline/savedTrip";
import { pickOverviewPage } from "@/lib/overviewPage";
import { toClockLabel } from "@/lib/time";
import { localTodayIso } from "@/lib/today";
import { useMinuteClock } from "@/lib/useMinuteClock";
import { useOnline } from "@/lib/useOnline";

const TABS = [
  { value: "overview", label: "Overview" },
  { value: "days", label: "Days" },
  { value: "notebooks", label: "Notebooks" },
] as const;
type Tab = (typeof TABS)[number]["value"];

const DAY_MS = 86_400_000;
const NOT_KEPT = "The notebooks are not saved on this phone.";

// The tab and the open notebook are in the address's `#`. A link to a notebook
// adds a history entry, which the phone's Back walks; a tab change replaces the
// one there is, or arrowing along the strip would leave a step for every tab.
function onHashChange(listener: () => void): () => void {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}
function showTab(tab: Tab): void {
  window.history.replaceState(window.history.state, "", `#${tab}`);
  // `replaceState` fires nothing itself.
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}
const useHash = () => useSyncExternalStore(onHashChange, () => window.location.hash, () => "");

/** How long Try again waits to hear anything, as the worker waits for a page. */
const ANSWER_WAIT_MS = 5_000;
/** How long the worker has to take note: one from before the question never replies. */
const WORKER_WAIT_MS = 500;

/** The two ways out of the page, held here so a test can watch them. */
export const savedPage = {
  reload: () => window.location.reload(),
  go: (address: string) => window.location.assign(address),
};

/** Why a page load would not reach the app, or `undefined`: a gateway's answer is one the worker covers over too. */
async function whyNoApp(): Promise<string | undefined> {
  try {
    const { status } = await send({ path: "/api/health", cache: "no-store", signal: AbortSignal.timeout(ANSWER_WAIT_MS) });
    return status < 502 || status > 504 ? undefined : `Caesura's server is not available just now (${status}).`;
  } catch {
    return navigator.onLine ? "Caesura did not answer. The connection may be too weak." : "Still no connection.";
  }
}

/** Has the worker give the next page load all the time it needs: without this a slow signal gets this page again. */
async function askToWait(): Promise<void> {
  const worker = navigator.serviceWorker?.controller;
  if (!worker) return;
  await new Promise<void>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const done = () => {
      clearTimeout(timer);
      port1.close();
      resolve();
    };
    const timer = setTimeout(done, WORKER_WAIT_MS);
    port1.onmessage = done;
    worker.postMessage("wait-for-page", [port2]);
  });
}

/**
 * **The way back to the app** (M70 part 4). The worker answers any app address
 * with this page, so loading the address again is loading the app; at
 * `/offline-trip` itself it would only draw this again, so the trip is opened.
 * Nothing moves by itself when the signal returns (D14).
 */
function WayBack({ tripId }: { tripId?: string }) {
  const online = useOnline();
  const [lost, setLost] = useState(false);
  const [asking, setAsking] = useState(false);
  const [why, setWhy] = useState<string>();
  const [was, setWas] = useState(online);
  if (!online && !lost) setLost(true);
  // A change of signal is newer than what the last press found.
  if (was !== online) {
    setWas(online);
    setWhy(undefined);
  }
  const back = online && lost;
  // Back from the page it left for, as a browser keeps it: the button is good again.
  useEffect(() => {
    const restored = () => setAsking(false);
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);
  async function leave() {
    setAsking(true);
    setWhy(undefined);
    const failed = await whyNoApp();
    if (failed !== undefined) {
      setWhy(failed);
      return setAsking(false);
    }
    await askToWait();
    if (window.location.pathname === "/offline-trip") savedPage.go(tripId === undefined ? "/home" : `/trips/${tripId}`);
    else savedPage.reload();
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <div role="status">
        {asking || why !== undefined || back ? <Text variant="secondary">{asking ? "Checking…" : (why ?? "You're back online.")}</Text> : null}
      </div>
      <Button variant="ghost" size="sm" disabled={asking} onClick={() => void leave()}>
        {back ? "Open Caesura" : "Try again"}
      </Button>
    </div>
  );
}

/**
 * **The saved trip** (M70 D13, ADR-100 decisions 2 and 3): the overview, days
 * and notebooks of the trip kept on this device, for reading. No app chrome,
 * router or session, and nothing on screen waits on the network: everything is
 * read from the device copy. It asks the network only when Try again is pressed;
 * in an installed app the lock in front of it may ask for passkeys.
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
    <PwaLockGate signedIn={read.userId !== null} userId={read.userId} opensOnDevice>
      <PageContainer as="main">
        {read.status === "trip" ? (
          <Saved trip={read.trip} openedAt={at} />
        ) : (
          <>
            <WayBack />
            <Text variant="secondary">
              {read.status === "none"
                ? "No trip is saved on this phone. Open Caesura with a signal to save one."
                : "The saved trip could not be read on this phone."}
            </Text>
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
  // Following a link takes the link away with it, and no `#` names an element:
  // focus and scroll are moved to what opened, or they are left where they fell.
  const arrival = useRef<HTMLHeadingElement & HTMLUListElement>(null);
  const shown = useRef(open);
  useEffect(() => {
    if (shown.current === open) return;
    shown.current = open;
    if (tab !== "notebooks") return;
    arrival.current?.focus({ preventScroll: true });
    arrival.current?.scrollIntoView?.({ block: "start" });
  }, [tab, open]);
  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center justify-between gap-x-3">
          <Text variant="muted">{trip.incomplete ? "Offline · Not fully saved. Some of it may be missing or out of date." : saved}</Text>
          <WayBack tripId={trip.tripId} />
        </div>
        <Heading level={1}>{trip.detail.name}</Heading>
        {dates.length === 0 ? null : <Text variant="secondary">{`${formatTripDate(dates[0]!)} – ${formatTripDate(dates.at(-1)!)}`}</Text>}
      </header>
      <UnderlineTabs
        aria-label="Saved trip"
        idPrefix="saved"
        hasPanel
        value={tab}
        options={TABS}
        onValueChange={showTab}
      />
      <div role="tabpanel" id={tabPanelId("saved", tab)} aria-labelledby={tabId("saved", tab)} className="flex flex-col gap-3">
        {tab === "days" ? (
          <SavedDays trip={trip} todayId={now.dayId} />
        ) : tab === "overview" ? (
          <Overview trip={trip} phase={now.phase} />
        ) : open === undefined ? (
          <NotebookList trip={trip} listRef={arrival} />
        ) : (
          <>
            <a href="#notebooks" className="self-start text-sm text-brand underline">
              All notebooks
            </a>
            <SavedNotebook key={open} trip={trip} pageId={open} headingRef={arrival} />
          </>
        )}
      </div>
    </div>
  );
}

function Overview({ trip, phase }: { trip: SavedTrip; phase: ReturnType<typeof tripNow>["phase"] }) {
  if (!trip.pagesKept) return <Text variant="secondary">{NOT_KEPT}</Text>;
  const pick = pickOverviewPage(trip.pages, null, phase);
  return pick.ok ? <SavedNotebook trip={trip} pageId={pick.page.id} /> : <Text variant="secondary">{pick.message}</Text>;
}

/** Every notebook but the Overview, which has its own tab. */
function NotebookList({ trip, listRef }: { trip: SavedTrip; listRef: Ref<HTMLUListElement> }) {
  if (!trip.pagesKept) return <Text variant="secondary">{NOT_KEPT}</Text>;
  const pages = trip.pages.filter((page) => !isOverviewPage(page));
  if (pages.length === 0) return <Text variant="secondary">No notebooks are saved.</Text>;
  return (
    <ul ref={listRef} tabIndex={-1} className="flex flex-col">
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
