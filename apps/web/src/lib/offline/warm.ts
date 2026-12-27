import { fetchTripAccess, fetchTripDetail, fetchTripGlobals, fetchTrips } from "@/lib/apiClient";
import type { ApiResult } from "@/lib/net";
import { saveCodeSet } from "@/lib/offline/codeSet";
import { deviceStore } from "@/lib/offline/device";
import { choiceHolds, savedTripOf } from "@/lib/offline/nextTrip";
import { offlinePolicy, policyFor } from "@/lib/offline/policy";
import { checkSaved } from "@/lib/offline/readiness";
import { offlineStatus, readSavedRecord, writeSavedRecord, type Missing, type SavedRecord } from "@/lib/offline/status";
import type { DeviceStore } from "@/lib/offline/store";
import { fetchPages, fetchPageView, type PageView } from "@/lib/pagesClient";
import { cachedRead, DEDUPE, inDeviceOrder, isAttachedDeviceStore, isTripRefused, readsSettled } from "@/lib/queryCache";
import { accountKeys, tripKeys } from "@/lib/queryKeys";
import { localTodayIso } from "@/lib/today";

/**
 * **Saving the trip** (ADR-100 decision 7, D4). From the app shell, on whatever
 * screen is open: `keepSavedTrip` asks which trip the device saves
 * (`savedTripOf`), reads every policy row marked `warm` of it into the copy,
 * which for a notebook is its list and then each page that has moved, and then
 * reads it all back (`checkSaved`). Only a trip read back whole takes the place
 * of the one before.
 *
 * Each step reads with the SAME key, fetcher and window as the screen that
 * reads it later (`NotebookScreen`, `PageScreen`), so a warmed key is exactly
 * the key that screen asks the device for. `NotebookScreen.test.tsx` holds the
 * keys to each other.
 *
 * **Why the steps are not in the policy table.** A step holds a fetcher, the
 * fetchers import the cache (`apiClient`, `pagesClient`), and the cache imports
 * the table: a row carrying its fetcher would close a cycle. So a family is a
 * row and a step, and `warm.test.ts` fails if the two lists ever differ.
 */

export type WarmOutcome =
  /** Everything the policy fills was read and kept. */
  | "warmed"
  /** The server refused the trip, or says it is deleted, so its copy was dropped. */
  | "dropped"
  /** Nothing to do: no signal, or no copy attached for this account (or it was detached mid-warm). */
  | "skipped"
  /** A read failed part-way, so the copy is partial. */
  | "stopped"
  /** The device refused a write (full, blocked). */
  | "full";

export type WarmOptions = {
  /** Between two passes over a trip that did not come whole. */
  pauseMs?: number;
  /** The copy to fill; the attached one when omitted. */
  store?: DeviceStore;
  now?: () => number;
};

/** What a warm step does for one read: read it through the cache, keep it on the device, hand the answer back. */
type Keep = <T>(key: string, fetcher: () => Promise<ApiResult<T>>, dedupeMs?: number, inMemory?: boolean) => Promise<ApiResult<T>>;
/** What the copy already holds under a key. */
type Kept = (key: string) => Promise<unknown>;

class DeviceRefused extends Error {}
/** The copy was detached (sign-out, another account) while the warm was running. */
class Detached extends Error {}
/** The server refused the trip while it was being warmed: access lost, or the trip deleted. */
class Refused extends Error {}

/**
 * One step per policy row marked `warm`, and no other (`warm.test.ts` holds the
 * two lists to each other); a step names no screen.
 */
export const warmSteps: Record<string, (tripId: string, keep: Keep, kept: Kept) => Promise<void>> = {
  pages: async (tripId, keep) => void (await keep(tripKeys.pages(tripId), () => fetchPages(tripId), DEDUPE.DOCUMENT)),
  detail: async (tripId, keep) => void (await keep(tripKeys.detail(tripId), () => fetchTripDetail(tripId))),
  globals: async (tripId, keep) => void (await keep(tripKeys.globals(tripId), () => fetchTripGlobals(tripId), DEDUPE.DOCUMENT)),
  access: async (tripId, keep) => void (await keep(tripKeys.access(tripId), () => fetchTripAccess(tripId))),
  // Not the trip's own, but which trip is saved is worked out from it, with no signal too.
  trips: async (_tripId, keep) => void (await keep(accountKeys.trips, () => fetchTrips())),
  pageView: async (tripId, keep, kept) => {
    const list = await keep(tripKeys.pages(tripId), () => fetchPages(tripId), DEDUPE.DOCUMENT);
    if (!list.ok) return;
    for (const entry of list.value.pages) {
      const held = (await kept(tripKeys.pageView(tripId, entry.id))) as PageView | undefined;
      // Only a page that has moved since it was kept is read again.
      if (held?.page.updatedAt === entry.updatedAt) continue;
      // Not held in memory: the whole notebook would otherwise stay until a reload.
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

async function warmOnce(tripId: string, device: DeviceStore, { store }: WarmOptions): Promise<WarmOutcome> {
  // A sign-out wipes the copy this was filling; anything written after would sit on the disk with no owner.
  // A store handed in by a caller is theirs, not the app's attached one.
  const stillAttached = () => store !== undefined || isAttachedDeviceStore(device);

  // `authoritative`: warming is about what the SERVER says, never what the copy says.
  // `keepWith`: `keep` writes the answer, once, and is the write that can fail the warm. The
  // cache calls it only for an answer it took as current, so a read that a write overtook
  // is not kept under a fresh time. It records its failure for `keep` rather than throw.
  const written = new Set<string>();
  // `incomplete`: a read failed for any reason but the page or trip being gone, so the copy is partial.
  const state: { abort: Error | null; incomplete: boolean } = { abort: null, incomplete: false };
  const keep: Keep = async (key, fetcher, dedupeMs, inMemory = true) => {
    // Behind whatever the screen is waiting for, and one at a time.
    await readsSettled();
    const result = await cachedRead(key, fetcher, {
      dedupeMs,
      authoritative: true,
      inMemory,
      keepWith: async (value) => {
        if (written.has(key) || state.abort !== null) return;
        // Behind the changes a screen has already asked of the copy, or an older one still waiting lands over this.
        await inDeviceOrder(tripId, async () => {
          // Asked once its turn has come: a refusal or a sign-out can overtake the read, or the wait. An
          // older answer can also still be in memory.
          if (isTripRefused(tripId) || policyFor(key)?.gone?.(value)) {
            state.abort = new Refused();
            return;
          }
          if (!stillAttached()) {
            state.abort = new Detached();
            return;
          }
          try {
            // Not written (another account's copy now) leaves the copy partial.
            if (await device.write(key, value)) written.add(key);
          } catch {
            state.abort = new DeviceRefused();
          }
        });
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
  const kept: Kept = async (key) => (await device.read(key))?.value;

  try {
    // So the browser does not clear the copy when the disk is short. A request, not a demand: it may be refused.
    requestPersistence();
    for (const row of offlinePolicy.filter((r) => r.warm)) await warmSteps[row.family]?.(tripId, keep, kept);
    if (!stillAttached()) return "skipped";
    if (isTripRefused(tripId)) throw new Refused();
    return state.incomplete ? "stopped" : "warmed";
  } catch (error) {
    if (error instanceof Refused) {
      await device.dropTrip(tripId).catch(() => undefined);
      offlineStatus.forget(tripId);
      return "dropped";
    }
    if (error instanceof Detached) return "skipped";
    return error instanceof DeviceRefused ? "full" : "stopped";
  }
}

function requestPersistence(): void {
  try {
    void navigator.storage?.persist?.()?.catch(() => undefined);
  } catch {
    // A browser that throws on asking is a browser that will not say yes.
  }
}

/** A trip's first open writes to it (the notebook it is given), which overtakes reads: it is read again. */
const PASSES = 3;
const PASS_AGAIN_MS = 2_000;

let keeping: { owner: DeviceStore; done: Promise<void> } | null = null;

/** As `keepSavedTrip`, but never joining a save that began before now: for a choice just made. */
export async function keepSavedTripAfresh(options: WarmOptions = {}): Promise<void> {
  await keeping?.done;
  return keepSavedTrip(options);
}

/** Saves the trip this device keeps, and says how that went (`offlineStatus`). Never rejects. */
export async function keepSavedTrip(options: WarmOptions = {}): Promise<void> {
  const device = options.store ?? (await deviceStore());
  if (device === null) return;
  if (keeping?.owner === device) return keeping.done;
  const done = keepOnce(device, options)
    .catch(() => undefined)
    .finally(() => {
      offlineStatus.setSaving(false);
      if (keeping?.done === done) keeping = null;
    });
  keeping = { owner: device, done };
  return done;
}

async function keepOnce(device: DeviceStore, options: WarmOptions): Promise<void> {
  const { adapter } = device;
  if (adapter === undefined) return;
  const account = await adapter.account();
  if (account === null) return;
  const now = options.now ?? Date.now;
  const attached = () => options.store !== undefined || isAttachedDeviceStore(device);
  const say = async (record: SavedRecord) => {
    if (!attached()) return;
    offlineStatus.setSaved(record);
    // A full disk is said on screen all the same.
    await writeSavedRecord(adapter, record, account).catch(() => undefined);
  };
  const prior = await readSavedRecord(adapter);

  let chosen = await adapter.chosen();
  if (attached()) offlineStatus.setChosen(chosen);

  // With the server out of reach nothing is read, and what is there is checked again. A refusal to
  // store still stands: the older copy being all there is not the newer one saved.
  const recheck = async () => {
    if (prior === null) return;
    const whole = prior.tripId != null && prior.tripId === prior.target && !prior.missing?.full;
    await say(whole ? { ...prior, missing: await checkSaved(adapter, prior.tripId!) } : prior);
  };
  if (navigator.onLine === false) return recheck();

  // Said from here, so a choice just made reads as saving and not as waiting for a signal, and a
  // trip not yet whole does not read as not saved while the list is out.
  offlineStatus.setSaving(true);
  await readsSettled();
  const list = await cachedRead(accountKeys.trips, () => fetchTrips(), {
    authoritative: true,
    keepWith: (value) =>
      inDeviceOrder(null, async () => void (attached() && (await device.write(accountKeys.trips, value).catch(() => false)))),
  });
  // `onLine` is true on a weak signal and behind a captive portal.
  if (!list.ok) return recheck();
  if (!attached()) return;
  // Read again: a choice made while the list was out is the one to judge, not the one before it.
  chosen = await adapter.chosen();
  offlineStatus.setChosen(chosen);
  const today = localTodayIso(new Date(now()));
  // Ended, deleted or left, as the server's own list says: the choice is forgotten.
  if (chosen !== null && !list.value.some((trip) => trip.tripId === chosen && choiceHolds(trip, today))) {
    chosen = null;
    await adapter.setChosen(null, account);
    offlineStatus.setChosen(null);
  }
  const target = savedTripOf(list.value, today, chosen)?.tripId ?? null;
  const dropOthers = async (...stay: (string | null)[]) => {
    for (const tripId of await device.tripIds()) {
      if (!stay.includes(tripId)) await device.dropTrip(tripId);
    }
  };
  if (target === null) {
    await say({ target: null, tripId: null, confirmedAt: null, missing: null });
    return dropOthers();
  }
  const earlier = list.value.some((trip) => trip.tripId === prior?.tripId) ? (prior?.tripId ?? null) : null;
  const before: SavedRecord = {
    target,
    tripId: earlier,
    confirmedAt: earlier === null ? null : (prior?.confirmedAt ?? null),
    missing: prior?.target === target ? prior.missing : null,
  };
  // Said before the reads, so that what a screen reads of this trip meanwhile is kept too.
  await say(before);
  await dropOthers(target, earlier);

  // Left to the registration on a page with no caches to fill.
  const code = typeof caches === "undefined" ? Promise.resolve() : saveCodeSet().then(() => undefined);
  let outcome: WarmOutcome = "stopped";
  let missing: Missing | null = null;
  for (let pass = 1; pass <= PASSES; pass += 1) {
    outcome = await warmTrip(target, options);
    if (outcome === "skipped" || outcome === "dropped") break;
    await code;
    missing = await checkSaved(adapter, target);
    if (outcome === "full" || (outcome === "warmed" && missing === null)) break;
    if (pass < PASSES) await new Promise((resolve) => setTimeout(resolve, options.pauseMs ?? PASS_AGAIN_MS));
  }
  if (outcome === "skipped") return;
  // The refused copy is gone, so nothing is claimed of it; another trip recorded as whole stays.
  if (outcome === "dropped") {
    const gone = before.tripId === target ? { tripId: null, confirmedAt: null } : {};
    return say({ ...before, ...gone, target: null, missing: null });
  }
  // What the device would not store is not saved, though an older copy of it is all there. A
  // volatile copy (no IndexedDB) is gone with the page.
  if (outcome === "full" || adapter.volatile) return say({ ...before, missing: { trip: false, pages: 0, files: 0, ...missing, full: true } });
  if (missing !== null) return say({ ...before, missing });
  // Everything is there, and a read failed: the age stays the last time the server confirmed it all.
  if (outcome !== "warmed") return say({ ...before, missing: null });
  await say({ target, tripId: target, confirmedAt: now(), missing: null });
  await dropOthers(target);
}
