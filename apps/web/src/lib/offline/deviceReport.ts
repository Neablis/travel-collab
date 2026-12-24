import { codeSets } from "@/lib/offline/codeSet";
import { lastFailure, type Failure } from "@/lib/offline/lastFailure";
import { defaultAdapter, type StoreAdapter } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import { hasSignedInHint } from "@/lib/sessionHint";

const WORKER_WAIT_MS = 2_000;
const COPY_WAIT_MS = 2_000;

/** `build` is the one the worker would open with; `undefined` where it did not say, which a worker from before the question does not. */
export type WorkerReport = { state: "in control" | "installed, not in control" | "none"; waiting: boolean; build?: string | null };
export type SavedTrip = { id: string; name: string | null; from: string | null; to: string | null; pages: number; savedAt: number | null };
/** What `/offline-status` shows. With nobody signed in `trips` is `null` and no address is given: nothing is read out. `undefined` is a copy that could not be read. */
export type DeviceReport = {
  worker: WorkerReport;
  sets: Awaited<ReturnType<typeof codeSets>>;
  owner: string | null;
  trips: SavedTrip[] | null | undefined;
  page: Failure | null;
  copy: Failure | null;
  request: Failure | null;
};

async function workerReport(): Promise<WorkerReport> {
  if (!("serviceWorker" in navigator)) return { state: "none", waiting: false };
  const registration = await navigator.serviceWorker.getRegistration().catch(() => undefined);
  const { controller } = navigator.serviceWorker;
  const waiting = Boolean(registration?.waiting);
  const worker = controller ?? registration?.active;
  if (!worker) return { state: "none", waiting };
  const build = await new Promise<string | null | undefined>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => resolve(undefined), WORKER_WAIT_MS);
    port1.onmessage = (event: MessageEvent<{ build: string | null }>) => {
      clearTimeout(timer);
      port1.close();
      resolve(event.data.build);
    };
    worker.postMessage("which-build", [port2]);
  });
  return { state: controller ? "in control" : "installed, not in control", waiting, build };
}

/** The trips with anything kept. Read past `openDeviceStore`, which would wipe a copy that is not the reader's. */
async function savedTrips(adapter: StoreAdapter): Promise<SavedTrip[]> {
  const keys = await adapter.keys();
  const ids = new Set(keys.flatMap((key) => /^trip:([^:]+):/.exec(key)?.[1] ?? []));
  return Promise.all(
    [...ids].map(async (id) => {
      const detail = await adapter.get(tripKeys.detail(id));
      const value = detail?.value as { name?: string; days?: { date: string | null }[] } | undefined;
      const dates = (value?.days ?? []).flatMap((day) => day.date ?? []);
      return {
        id,
        name: value?.name ?? null,
        from: dates[0] ?? null,
        to: dates.at(-1) ?? null,
        pages: keys.filter((key) => key.startsWith(tripKeys.pageView(id, ""))).length,
        savedAt: detail?.savedAt ?? null,
      };
    }),
  );
}

// Once: each IndexedDB adapter holds a connection of its own, and the status page asks every 2 seconds.
let kept: StoreAdapter | undefined;

/** `work`, or `undefined` where it fails or does not answer in time: a blocked database answers nothing. */
function inTime<T>(work: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), COPY_WAIT_MS);
    const done = (value?: T) => {
      clearTimeout(timer);
      resolve(value);
    };
    work.then(done, () => done());
  });
}

/** Reads what this device would open with, asking no server. */
export async function deviceReport(adapter: StoreAdapter = (kept ??= defaultAdapter())): Promise<DeviceReport> {
  const signedIn = hasSignedInHint(document.cookie);
  const noted = (kind: "page" | "copy" | "request") => (signedIn ? lastFailure(kind) : null);
  const [worker, sets, copied, page, copy, request] = await Promise.all([
    workerReport(),
    "caches" in window ? codeSets().catch(() => []) : [],
    signedIn ? inTime(Promise.all([adapter.account(), savedTrips(adapter)])) : null,
    noted("page"),
    noted("copy"),
    noted("request"),
  ]);
  const owner = copied?.[0] ?? null;
  const trips = copied === null ? null : copied?.[1];
  return { worker, sets, owner, trips, page, copy, request };
}
