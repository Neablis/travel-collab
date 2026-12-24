"use client";

import { useEffect, useState } from "react";
import { Heading } from "@/components/ui/heading";
import { PageContainer } from "@/components/ui/page-container";
import { Text } from "@/components/ui/text";
import { isStandalone } from "@/lib/installPrompt";
import { codeSetProgress, type CodeSetProgress } from "@/lib/offline/codeSet";
import { deviceReport, type DeviceReport, type SavedTrip, type WorkerReport } from "@/lib/offline/deviceReport";
import type { Failure } from "@/lib/offline/lastFailure";
import { isPastIdle, lastActiveAt, lockSetting } from "@/lib/pwaLock";
import { hasSignedInHint } from "@/lib/sessionHint";

const ASK_EVERY_MS = 2_000;

type Shown = { progress: CodeSetProgress; report: DeviceReport | null; locked: boolean };

/** The files open nothing without a worker that reads them: a missing one, or one from before it could say so. */
const workerReads = (report: DeviceReport | null) => report === null || typeof report.worker.build === "string";

function words({ saved, total, complete }: CodeSetProgress, report: DeviceReport | null): string {
  if (complete) return workerReads(report) ? "Offline files saved" : "Not ready yet: the files are saved, but the part that opens them is still being updated. Keep this page open.";
  // `ServiceWorkerRegistration` saves nothing until somebody has signed in here.
  if (!hasSignedInHint(document.cookie)) return "Nothing is being saved. Sign in on this device, then come back.";
  return total === 0 ? "Offline files not saved. Connect to see how far they are." : `${saved} of ${total} so far`;
}

const when = (ms: number) => new Date(ms).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "medium" });

function workerWords({ state, waiting, build }: WorkerReport): string {
  if (state === "none") return "Not installed, so nothing opens with no signal.";
  const opens =
    build === undefined ? "It did not say which build it opens with." : build === null ? "It has no build to open with." : `It opens with build ${build}.`;
  return `${state === "in control" ? "In control of this page." : "Installed, but not in control of this page."} ${opens}${waiting ? " A newer one is waiting." : ""}`;
}

function filesWords({ sets }: DeviceReport, { build, saved, total }: CodeSetProgress): string[] {
  const kept = sets.map((set) => `Build ${set.build}: ${set.files} files, ${set.complete ? "complete" : "not complete, so not used"}.`);
  const server = build === null ? "The server could not be asked which build is newest." : `Newest build on the server: ${build}, ${saved} of ${total} files saved.`;
  return [...(kept.length > 0 ? kept : ["No build is saved."]), server];
}

function tripWords(trip: SavedTrip, locked: boolean): string {
  const name = locked ? "Name hidden while the app is locked" : (trip.name ?? `Trip ${trip.id}, without its plan`);
  const dates = trip.from === null ? "no dates" : `${trip.from} to ${trip.to}`;
  return `${name}: ${dates}, ${trip.pages} notebook pages, ${trip.savedAt === null ? "plan not saved" : `saved ${when(trip.savedAt)}`}`;
}

const failureWords = (failure: Failure | null) => (failure === null ? "None noted." : `${failure.address}: ${failure.reason}, ${when(failure.at)}`);

function Section({ title, lines }: { title: string; lines: string[] }) {
  return (
    <section className="mt-5 flex flex-col gap-1">
      <Heading level={2}>{title}</Heading>
      <ul className="flex flex-col gap-1">
        {lines.map((line) => (
          <li key={line} className="text-sm break-words text-ink">
            {line}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * What this device would open with, and what last went wrong, in one screen a
 * person can photograph: the save itself is `ServiceWorkerRegistration`'s. A
 * stand-in until the offline status screen (M70 part 5).
 *
 * It is outside the app lock, so a locked app's trips are listed without their
 * names, and with nobody signed in nothing of the copy is read out.
 */
export function OfflineStatus() {
  const [shown, setShown] = useState<Shown | null>(null);
  useEffect(() => {
    let timer: number | undefined;
    let gone = false;
    const later = () => (timer = window.setTimeout(() => void ask(), ASK_EVERY_MS));
    const ask = async () => {
      // Nobody is looking: each ask fetches the file list and opens the caches.
      if (document.visibilityState === "hidden") return void later();
      const [progress, report] = await Promise.all([
        "caches" in window ? codeSetProgress().catch(() => null) : null,
        deviceReport().catch(() => null),
      ]);
      if (gone) return;
      const locked = isStandalone(window) && isPastIdle(lockSetting(), lastActiveAt(), Date.now());
      setShown({ progress: progress ?? { saved: 0, total: 0, complete: false, build: null }, report, locked });
      if (!progress?.complete || !workerReads(report)) later();
    };
    void ask();
    return () => {
      gone = true;
      window.clearTimeout(timer);
    };
  }, []);
  const report = shown?.report ?? null;
  return (
    <PageContainer as="main">
      <Text role="status">{shown === null ? "Checking…" : words(shown.progress, report)}</Text>
      {shown === null || report === null ? null : (
        <>
          <Section title="Service worker" lines={[workerWords(report.worker)]} />
          <Section title="App files" lines={filesWords(report, shown.progress)} />
          <Section
            title="Saved trips"
            lines={
              report.trips === null
                ? ["Nobody is signed in on this device."]
                : [
                    report.owner === null ? "This copy belongs to nobody yet." : `This copy belongs to ${shown.locked ? "an account hidden while the app is locked" : report.owner}.`,
                    ...(report.trips.length > 0 ? report.trips.map((trip) => tripWords(trip, shown.locked)) : ["No trip is saved."]),
                  ]
            }
          />
          <Section title="Last page that did not load" lines={[failureWords(report.page)]} />
          <Section title="Last request that got no answer" lines={[failureWords(report.request)]} />
        </>
      )}
    </PageContainer>
  );
}
