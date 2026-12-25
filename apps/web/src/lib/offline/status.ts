import { pageIsLeaving } from "./leaving";
import type { StoreAdapter } from "./store";

/**
 * What the offline bar reads (which copies are being shown from the device, and
 * whether a link was held), and which trip is saved on this device.
 *
 * A store of its own, beside `queryCache`, because it answers a different
 * question: the cache says what a read returns, this says what that answer was
 * worth. `getSnapshot` returns the same object until something changes, for
 * `useSyncExternalStore`.
 */
/** What the saved trip is missing, read back from the device (ADR-100 decision 9). */
export type Missing = {
  readonly trip: boolean;
  readonly pages: number;
  /** Code files lost from the set, or `"all"` with no whole set. */
  readonly files: number | "all";
  /** The device would not store what was read. */
  readonly full?: boolean;
};

/** What the device remembers about its saved trip, across restarts. */
export type SavedRecord = {
  /** The trip that should be saved (`savedTripOf`). */
  readonly target: string | null;
  /** The trip that is whole on the device, which the saved view opens. It stays until `target` is whole. */
  readonly tripId: string | null;
  /** When the server last confirmed `tripId`'s copy (ms since the epoch). */
  readonly confirmedAt: number | null;
  /** What `target` lacked at the last check, or `null`. */
  readonly missing: Missing | null;
};

export type OfflineSnapshot = {
  /** `null` until it has been read from the device or decided. */
  readonly saved: SavedRecord | null;
  /** The trip chosen by hand (`chosenTrip.ts`); `undefined` until it has been read from the device. */
  readonly chosen: string | null | undefined;
  /** A save is running. */
  readonly saving: boolean;
  /** Per trip: the OLDEST saved time among the entries answered from the device since the network last answered for it. */
  readonly served: Readonly<Record<string, number>>;
  /** A link was tapped with no signal and held, on the page still on screen. */
  readonly held: boolean;
};

/** The id `served` notes a key under when it is no trip's own: Home's list of trips. */
export const NO_TRIP = "";

/** A window event: the offline bar moved the pinned stack under it, which the trip header measured. */
export const OFFLINE_BAR_RESIZED = "tc:offline-bar-resized";

const EMPTY: OfflineSnapshot = { saved: null, chosen: undefined, saving: false, served: {}, held: false };

let snapshot: OfflineSnapshot = EMPTY;
/** Per trip, the keys being shown from the device and when each was saved: `served` is the oldest. */
const servedKeys = new Map<string, Map<string, number>>();
const listeners = new Set<() => void>();

function set(next: OfflineSnapshot): void {
  snapshot = next;
  listeners.forEach((listener) => listener());
}

export const offlineStatus = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot: (): OfflineSnapshot => snapshot,
  setSaved(saved: SavedRecord | null): void {
    set({ ...snapshot, saved });
  },
  setChosen(chosen: string | null): void {
    if (snapshot.chosen !== chosen) set({ ...snapshot, chosen });
  },
  setSaving(saving: boolean): void {
    if (snapshot.saving !== saving) set({ ...snapshot, saving });
  },
  /** Whether the device keeps this trip: the one to save, and until that is whole, the one before it. */
  keeps: (tripId: string): boolean => snapshot.saved?.target === tripId || snapshot.saved?.tripId === tripId,
  noteServed(tripId: string, savedAt: number, key = ""): void {
    // A read cut off by leaving the page says nothing about the signal.
    if (pageIsLeaving()) return;
    const keys = servedKeys.get(tripId) ?? new Map<string, number>();
    servedKeys.set(tripId, keys.set(key, savedAt));
    const known = snapshot.served[tripId];
    if (known !== undefined && known <= savedAt) return;
    set({ ...snapshot, served: { ...snapshot.served, [tripId]: savedAt } });
  },
  /** The network answered for `key` (every key, with none named); other keys may still be from the device. */
  clearServed(tripId: string, key?: string): void {
    const keys = servedKeys.get(tripId);
    if (key === undefined) keys?.clear();
    else keys?.delete(key);
    if (snapshot.served[tripId] === undefined) return;
    const served = { ...snapshot.served };
    if (keys === undefined || keys.size === 0) delete served[tripId];
    else served[tripId] = Math.min(...keys.values());
    if (served[tripId] !== snapshot.served[tripId]) set({ ...snapshot, served });
  },
  /** The signal is back: what was shown from the device may be read again from the network. */
  clearAllServed(): void {
    servedKeys.clear();
    if (Object.keys(snapshot.served).length > 0) set({ ...snapshot, served: {} });
  },
  setHeld(held: boolean): void {
    if (snapshot.held !== held) set({ ...snapshot, held });
  },
  /** The trip's copy is gone (a refusal, a sweep): what it said about itself goes too. */
  forget(tripId: string): void {
    servedKeys.delete(tripId);
    const kept = offlineStatus.keeps(tripId);
    if (!kept && snapshot.served[tripId] === undefined) return;
    const served = { ...snapshot.served };
    delete served[tripId];
    // It stays the one to save, so what is read of it once the person reaches it again is kept; the
    // keeper decides afresh from the list.
    let { saved } = snapshot;
    if (saved !== null && saved.tripId === tripId) saved = { ...saved, tripId: null, confirmedAt: null };
    set({ ...snapshot, saved, served });
  },
  /** Forget everything: sign-out, and a test's start. */
  reset(): void {
    servedKeys.clear();
    if (snapshot !== EMPTY) set(EMPTY);
  },
};

// A copy answered while there was no signal says nothing once there is one. Without this a screen
// that does not read again keeps the bar up. A browser wrong about being online is noted afresh by
// the next read the device answers.
if (typeof window !== "undefined") window.addEventListener("online", () => {
  offlineStatus.clearAllServed();
  offlineStatus.setHeld(false);
});

// The record is an entry of the device copy, so it is emptied with it (sign-out, another account). It is
// no family of the policy table's: nothing reads or writes it but these two.
const RECORD_KEY = "kept:trip";
const RECORD_VERSION = 1;

/** What this device last recorded about the trip it keeps, or `null`, as for a record of another version. */
export async function readSavedRecord(adapter: StoreAdapter): Promise<SavedRecord | null> {
  const entry = await adapter.get(RECORD_KEY);
  return entry?.schemaVersion === RECORD_VERSION ? (entry.value as SavedRecord) : null;
}

/** Replaces that record, in `account`'s copy. */
export async function writeSavedRecord(adapter: StoreAdapter, record: SavedRecord, account: string): Promise<void> {
  await adapter.put({ key: RECORD_KEY, value: record, savedAt: Date.now(), schemaVersion: RECORD_VERSION }, account);
}
