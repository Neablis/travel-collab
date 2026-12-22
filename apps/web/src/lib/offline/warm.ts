import { useEffect, useSyncExternalStore } from "react";
import { fetchTripAccess, fetchTripDetail, fetchTripGlobals, fetchTrips } from "@/lib/apiClient";
import type { ApiResult } from "@/lib/net";
import { deviceCopy, deviceStore } from "@/lib/offline/device";
import { keepsTrip, offlinePolicy, policyFor } from "@/lib/offline/policy";
import { offlineStatus } from "@/lib/offline/status";
import type { DeviceStore } from "@/lib/offline/store";
import { fetchPages, fetchPageView } from "@/lib/pagesClient";
import { cachedRead, DEDUPE, isAttachedDeviceStore, isTripRefused } from "@/lib/queryCache";
import { accountKeys, tripKeys } from "@/lib/queryKeys";
import { useOnline } from "@/lib/useOnline";

/**
 * **Filling the device copy when a trip opens** (ADR-098 decision 4, D3). Run
 * once the trip has loaded online: if it is in the window the device keeps,
 * every policy row marked `warm` is read and written, which for a notebook is
 * its list and then each page, so the trip can be read with no signal.
 *
 * Each step reads with the SAME key, fetcher and window as the screen that
 * reads it later (`NotebookScreen`, `PageScreen`), so a warmed key is exactly
 * the key that screen asks the device for. `NotebookScreen.test.tsx` holds the
 * keys to each other. The window itself is the policy's (`keepsTrip`); nothing
 * here knows a screen.
 *
 * **Why the steps are not in the policy table.** A step holds a fetcher, the
 * fetchers import the cache (`apiClient`, `pagesClient`), and the cache imports
 * the table: a row carrying its fetcher would close a cycle. So a family is a
 * row and a step, and `warm.test.ts` fails if the two lists ever differ.
 */

export type WarmOutcome =
  /** Everything the policy fills was read and kept. */
  | "warmed"
  /** The trip is outside the window (not yet near, or ended long ago), so its copy was dropped. */
  | "dropped"
  /** Nothing to do: no signal, no copy attached for this account (or it was detached mid-warm), or the trip could not be read. */
  | "skipped"
  /** The device refused a write (full, blocked), or a read failed part-way: the copy is partial, so it is not stamped as saved. */
  | "stopped";

export type WarmOptions = {
  /** The copy to fill; the attached one when omitted. */
  store?: DeviceStore;
  now?: () => number;
};

/** What a warm step does for one read: read it through the cache, keep it on the device, hand the answer back. */
type Keep = <T>(key: string, fetcher: () => Promise<ApiResult<T>>, dedupeMs?: number, inMemory?: boolean) => Promise<ApiResult<T>>;

class DeviceRefused extends Error {}
/** The copy was detached (sign-out, another account) while the warm was running. */
class Detached extends Error {}
/** The server refused the trip while it was being warmed: access lost, or the trip deleted. */
class Refused extends Error {}

/**
 * One step per policy row marked `warm`, and no other (`warm.test.ts` holds the
 * two lists to each other); a step names no screen.
 */
export const warmSteps: Record<string, (tripId: string, keep: Keep) => Promise<void>> = {
  pages: async (tripId, keep) => void (await keep(tripKeys.pages(tripId), () => fetchPages(tripId), DEDUPE.DOCUMENT)),
  detail: async (tripId, keep) => void (await keep(tripKeys.detail(tripId), () => fetchTripDetail(tripId))),
  globals: async (tripId, keep) => void (await keep(tripKeys.globals(tripId), () => fetchTripGlobals(tripId), DEDUPE.DOCUMENT)),
  access: async (tripId, keep) => void (await keep(tripKeys.access(tripId), () => fetchTripAccess(tripId))),
  // Not the trip's own, but opening a trip is when it has to be there: Home is one tap away, and a person
  // who opened the app on a trip has never loaded it.
  trips: async (_tripId, keep) => void (await keep(accountKeys.trips, () => fetchTrips())),
  pageView: async (tripId, keep) => {
    const list = await keep(tripKeys.pages(tripId), () => fetchPages(tripId), DEDUPE.DOCUMENT);
    if (!list.ok) return;
    for (const entry of list.value.pages) {
      // Not held in memory: the whole notebook of every trip opened would otherwise stay until a reload.
      await keep(tripKeys.pageView(tripId, entry.id), () => fetchPageView(tripId, entry.id), DEDUPE.DOCUMENT, false);
    }
  },
};

/**
 * Warms in flight, so a remount or an online flip mid-warm joins the one running
 * rather than start a second. Only for the same copy: the next account's warm of
 * a trip both can see must not join one that is filling the last account's.
 */
const running = new Map<string, { owner: unknown; warm: Promise<WarmOutcome> }>();

/** Never rejects: a trip that cannot be warmed is a trip read from the network, as before. */
export async function warmTrip(tripId: string, options: WarmOptions = {}): Promise<WarmOutcome> {
  // Offline, a read is answered from the copy this would be writing: it would stamp old data with the time of now.
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "skipped";
  const device = options.store ?? (await deviceStore());
  if (device === null) return "skipped";
  const joined = running.get(tripId);
  if (joined !== undefined && joined.owner === device) return joined.warm;
  const warm = warmOnce(tripId, device, options).finally(() => {
    if (running.get(tripId) === entry) running.delete(tripId);
  });
  const entry = { owner: device, warm };
  running.set(tripId, entry);
  return warm;
}

async function warmOnce(tripId: string, device: DeviceStore, { store, now = Date.now }: WarmOptions): Promise<WarmOutcome> {
  // A sign-out wipes the copy this was filling; anything written after would sit on the disk with no owner.
  // A store handed in by a caller is theirs, not the app's attached one.
  const stillAttached = () => store !== undefined || isAttachedDeviceStore(device);

  // `authoritative`: warming is about what the SERVER says, never what the copy says.
  // `keepWith`: `keep` writes the answer, once, and is the write that can fail the warm. The
  // cache calls it only for an answer it took as current, so a read that a write overtook
  // is not kept under a fresh time. It records its failure for `keep` rather than throw. The
  // first two reads only judge the window, and keep nothing: a trip outside it is dropped.
  const written = new Set<string>();
  // `incomplete`: a read failed for any reason but the page or trip being gone, so the copy is partial.
  const state: { abort: Error | null; incomplete: boolean } = { abort: null, incomplete: false };
  const read = <T>(key: string, fetcher: () => Promise<ApiResult<T>>, dedupeMs?: number) =>
    cachedRead(key, fetcher, { dedupeMs, authoritative: true, keepWith: async () => undefined });
  const keep: Keep = async (key, fetcher, dedupeMs, inMemory = true) => {
    const result = await cachedRead(key, fetcher, {
      dedupeMs,
      authoritative: true,
      inMemory,
      keepWith: async (value) => {
        if (written.has(key) || state.abort !== null) return;
        // A screen's read can be refused while this one is out, or an older answer still be in memory.
        if (isTripRefused(tripId)) {
          state.abort = new Refused();
          return;
        }
        if (!stillAttached()) {
          state.abort = new Detached();
          return;
        }
        try {
          // Not written (another account's copy now) leaves the copy partial, so it is not stamped.
          if (await device.write(key, value)) written.add(key);
        } catch {
          state.abort = new DeviceRefused();
        }
      },
    });
    // A 403 on any key, or a 404 on a key that speaks for the whole trip, is the trip gone.
    if (!result.ok && (result.error.status === 403 || (result.error.status === 404 && policyFor(key)?.refusal !== "key"))) {
      state.abort = new Refused();
    }
    if (state.abort !== null) throw state.abort;
    // Read but not kept (a write overtook it) leaves the copy as partial as a read that failed.
    if (result.ok ? !written.has(key) : result.error.status !== 404) state.incomplete = true;
    return result;
  };

  try {
    const detail = await read(tripKeys.detail(tripId), () => fetchTripDetail(tripId));
    if (!detail.ok) return "skipped";
    const globals = await read(tripKeys.globals(tripId), () => fetchTripGlobals(tripId), DEDUPE.DOCUMENT);
    // The window is judged in the trip's zone, which the globals hold: without them it would be
    // judged in the device's, and a good copy at the edge of its window dropped.
    if (!globals.ok) return "skipped";
    const clock = { at: now(), deviceZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    if (!stillAttached()) return "skipped";
    if (!keepsTrip(detail.value, globals.value, clock)) {
      await device.dropTrip(tripId);
      offlineStatus.forget(tripId);
      return "dropped";
    }
    // So the browser does not clear the copy when the disk is short. A request, not a demand: it may be refused.
    requestPersistence();
    for (const row of offlinePolicy.filter((r) => r.warm)) await warmSteps[row.family]?.(tripId, keep);
    if (!stillAttached()) return "skipped";
    if (isTripRefused(tripId)) throw new Refused();
    if (state.incomplete) return "stopped";
    offlineStatus.noteSaved(tripId, now());
    return "warmed";
  } catch (error) {
    if (error instanceof Refused) {
      await device.dropTrip(tripId).catch(() => undefined);
      offlineStatus.forget(tripId);
      return "dropped";
    }
    return error instanceof Detached ? "skipped" : "stopped";
  }
}

function requestPersistence(): void {
  try {
    void navigator.storage?.persist?.()?.catch(() => undefined);
  } catch {
    // A browser that throws on asking is a browser that will not say yes.
  }
}

/**
 * Warms `tripId` once it is `ready`, and again when the signal comes back (D7:
 * the trip refreshes) or when the copy attaches, so a visit that opened before
 * the session was known is filled once it is.
 */
export function useWarmTrip(tripId: string, ready: boolean): void {
  const online = useOnline();
  const copy = useSyncExternalStore(deviceCopy.subscribe, deviceCopy.getVersion, () => 0);
  useEffect(() => {
    if (ready && online) void warmTrip(tripId);
  }, [tripId, ready, online, copy]);
}
