import { useSyncExternalStore } from "react";
import { deviceStore } from "@/lib/offline/device";
import { offlineStatus } from "@/lib/offline/status";
import { keepSavedTripAfresh } from "@/lib/offline/warm";

/**
 * **The trip chosen by hand to keep offline** (M70 D11, D15). It belongs to this
 * phone and account: kept beside the copy's owner (`store.ts`) and emptied with
 * it. This is the one place a person's choice is written; the save forgets it
 * when the trip is over, deleted or left (`warm.ts`). Never rejects: a choice the
 * device would not keep is not ticked, and the warning stays.
 */
export async function chooseTrip(tripId: string | null): Promise<void> {
  try {
    const device = await deviceStore();
    const adapter = device?.adapter;
    const account = await adapter?.account();
    if (!adapter || !account) return;
    await adapter.setChosen(tripId, account);
    offlineStatus.setChosen(tripId);
    await keepSavedTripAfresh();
  } catch {
    // Nothing to add: the screens read the choice back from `offlineStatus`.
  }
}

const read = () => offlineStatus.getSnapshot().chosen;

/** The chosen trip's id, `null` with none, `undefined` until the device has been read. */
export function useChosenTrip(): string | null | undefined {
  return useSyncExternalStore(offlineStatus.subscribe, read, () => undefined);
}
