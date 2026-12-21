import { useEffect, useSyncExternalStore } from "react";
import { fetchTripAccess, fetchTripDetail, fetchTripGlobals } from "@/lib/apiClient";
import type { ApiResult } from "@/lib/net";
import { deviceCopy, deviceStore } from "@/lib/offline/device";
import { keepsTrip, offlinePolicy } from "@/lib/offline/policy";
import { offlineStatus } from "@/lib/offline/status";
import type { DeviceStore } from "@/lib/offline/store";
import { fetchPages, fetchPageView } from "@/lib/pagesClient";
import { cachedRead, DEDUPE, isDeviceStore } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";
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
  /** The device refused a write (full, blocked): warming stops rather than keep reading what cannot be kept. */
  | "stopped";

export type WarmOptions = {
  /** The copy to fill; the attached one when omitted. */
  store?: DeviceStore;
  now?: () => number;
};

/** What a warm step does for one read: read it through the cache, keep it on the device, hand the answer back. */
type Keep = <T>(key: string, fetcher: () => Promise<ApiResult<T>>, dedupeMs?: number) => Promise<ApiResult<T>>;

class DeviceRefused extends Error {}
/** The copy was detached (sign-out, another account) while the warm was running. */
class Detached extends Error {}

/**
 * One step per policy row marked `warm`, and no other (`warm.test.ts` holds the
 * two lists to each other); a step names no screen.
 */
export const warmSteps: Record<string, (tripId: string, keep: Keep) => Promise<void>> = {
  pages: async (tripId, keep) => void (await keep(tripKeys.pages(tripId), () => fetchPages(tripId), DEDUPE.DOCUMENT)),
  detail: async (tripId, keep) => void (await keep(tripKeys.detail(tripId), () => fetchTripDetail(tripId))),
  globals: async (tripId, keep) => void (await keep(tripKeys.globals(tripId), () => fetchTripGlobals(tripId), DEDUPE.DOCUMENT)),
  access: async (tripId, keep) => void (await keep(tripKeys.access(tripId), () => fetchTripAccess(tripId))),
  pageView: async (tripId, keep) => {
    const list = await keep(tripKeys.pages(tripId), () => fetchPages(tripId), DEDUPE.DOCUMENT);
    if (!list.ok) return;
    for (const entry of list.value.pages) {
      await keep(tripKeys.pageView(tripId, entry.id), () => fetchPageView(tripId, entry.id), DEDUPE.DOCUMENT);
    }
  },
};

/** Warms in flight, so a remount or an online flip mid-warm joins the one running rather than start a second. */
const running = new Map<string, Promise<WarmOutcome>>();

/** Never rejects: a trip that cannot be warmed is a trip read from the network, as before. */
export function warmTrip(tripId: string, options: WarmOptions = {}): Promise<WarmOutcome> {
  const joined = running.get(tripId);
  if (joined !== undefined) return joined;
  const warm = warmOnce(tripId, options).finally(() => running.delete(tripId));
  running.set(tripId, warm);
  return warm;
}

async function warmOnce(tripId: string, { store, now = Date.now }: WarmOptions): Promise<WarmOutcome> {
  // Offline, a read is answered from the copy this would be writing: it would stamp old data with the time of now.
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "skipped";
  const device = store ?? (await deviceStore());
  if (device === null) return "skipped";
  // A sign-out wipes the copy this was filling; anything written after would sit on the disk with no owner.
  // A store handed in by a caller is theirs, not the app's attached one.
  const stillAttached = () => store !== undefined || isDeviceStore(device);

  // `authoritative`: warming is about what the SERVER says, never what the copy says.
  // `keptByCaller`: `keep` writes it, once, and is the write that can fail the warm.
  const read = <T>(key: string, fetcher: () => Promise<ApiResult<T>>, dedupeMs?: number) =>
    cachedRead(key, fetcher, { dedupeMs, authoritative: true, keptByCaller: true });
  const written = new Set<string>();
  const keep: Keep = async (key, fetcher, dedupeMs) => {
    const result = await read(key, fetcher, dedupeMs);
    if (!result.ok || written.has(key)) return result;
    if (!stillAttached()) throw new Detached();
    try {
      await device.write(key, result.value);
    } catch {
      throw new DeviceRefused();
    }
    written.add(key);
    return result;
  };

  try {
    const detail = await read(tripKeys.detail(tripId), () => fetchTripDetail(tripId));
    if (!detail.ok) return "skipped";
    const globals = await read(tripKeys.globals(tripId), () => fetchTripGlobals(tripId), DEDUPE.DOCUMENT);
    const clock = { at: now(), deviceZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    if (!stillAttached()) return "skipped";
    if (!keepsTrip(detail.value, globals.ok ? globals.value : null, clock)) {
      await device.dropTrip(tripId);
      return "dropped";
    }
    // So the browser does not clear the copy when the disk is short. A request, not a demand: it may be refused.
    requestPersistence();
    for (const row of offlinePolicy.filter((r) => r.warm)) await warmSteps[row.family]?.(tripId, keep);
    if (!stillAttached()) return "skipped";
    offlineStatus.noteSaved(tripId, now());
    return "warmed";
  } catch (error) {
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
