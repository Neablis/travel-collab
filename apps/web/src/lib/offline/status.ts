/**
 * What the offline bar (part 8) reads: when each trip's device copy was saved,
 * and, while the network is failing, how old the copy being shown is.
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
};

const EMPTY: OfflineSnapshot = { savedAt: {}, served: {} };

let snapshot: OfflineSnapshot = EMPTY;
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
  noteServed(tripId: string, savedAt: number): void {
    const known = snapshot.served[tripId];
    if (known !== undefined && known <= savedAt) return;
    set({ ...snapshot, served: { ...snapshot.served, [tripId]: savedAt } });
  },
  clearServed(tripId: string): void {
    if (snapshot.served[tripId] === undefined) return;
    const rest = { ...snapshot.served };
    delete rest[tripId];
    set({ ...snapshot, served: rest });
  },
  /** The trip's copy is gone (a refusal, a sweep, a detach): what it said about itself goes too. */
  forget(tripId: string): void {
    if (snapshot.savedAt[tripId] === undefined && snapshot.served[tripId] === undefined) return;
    const savedAt = { ...snapshot.savedAt };
    const served = { ...snapshot.served };
    delete savedAt[tripId];
    delete served[tripId];
    set({ savedAt, served });
  },
  /** Forget everything: sign-out, and a test's start. */
  reset(): void {
    if (snapshot !== EMPTY) set(EMPTY);
  },
};
