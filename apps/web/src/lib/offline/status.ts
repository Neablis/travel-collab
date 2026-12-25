import { pageIsLeaving } from "./leaving";

/**
 * What the offline bar reads (which copies are being shown from the device, and
 * whether a link was held), and when each trip's device copy was last written.
 *
 * A store of its own, beside `queryCache`, because it answers a different
 * question: the cache says what a read returns, this says what that answer was
 * worth. `getSnapshot` returns the same object until something changes, for
 * `useSyncExternalStore`.
 */
export type OfflineSnapshot = {
  /** Per trip: when the device copy was last written (ms since the epoch). */
  readonly savedAt: Readonly<Record<string, number>>;
  /** Per trip: the OLDEST saved time among the entries answered from the device since the network last answered for it. */
  readonly served: Readonly<Record<string, number>>;
  /** A link was tapped with no signal and held, on the page still on screen. */
  readonly held: boolean;
};

/** The id `served` notes a key under when it is no trip's own: Home's list of trips. */
export const NO_TRIP = "";

/** A window event: the offline bar moved the pinned stack under it, which the trip header measured. */
export const OFFLINE_BAR_RESIZED = "tc:offline-bar-resized";

const EMPTY: OfflineSnapshot = { savedAt: {}, served: {}, held: false };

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
  noteSaved(tripId: string, at: number): void {
    if (snapshot.savedAt[tripId] === at) return;
    set({ ...snapshot, savedAt: { ...snapshot.savedAt, [tripId]: at } });
  },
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
  /** The trip's copy is gone (a refusal, a sweep, a detach): what it said about itself goes too. */
  forget(tripId: string): void {
    servedKeys.delete(tripId);
    if (snapshot.savedAt[tripId] === undefined && snapshot.served[tripId] === undefined) return;
    const savedAt = { ...snapshot.savedAt };
    const served = { ...snapshot.served };
    delete savedAt[tripId];
    delete served[tripId];
    set({ ...snapshot, savedAt, served });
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
