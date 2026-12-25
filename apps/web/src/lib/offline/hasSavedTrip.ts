import { readSavedRecord } from "@/lib/offline/status";
import { defaultAdapter } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import { hasSignedInHint } from "@/lib/sessionHint";

/**
 * Whether the device holds a trip for the saved view to draw, without parsing it.
 *
 * `global-error.tsx` imports this statically: a chunk fetched once the signal is gone never arrives,
 * and `savedTrip.ts` would put the contracts and zod on every page, where the CSP reports zod's
 * `eval` probe. So, unlike `readSavedTrip`, a deleted or unreadable copy answers true, and the saved
 * page says what it finds.
 */
export async function hasSavedTrip(): Promise<boolean> {
  if (!hasSignedInHint(document.cookie)) return false;
  try {
    const adapter = defaultAdapter();
    if ((await adapter.account()) === null) return false;
    const record = await readSavedRecord(adapter);
    const tripId = record?.tripId ?? record?.target;
    return tripId != null && (await adapter.get(tripKeys.detail(tripId))) !== undefined;
  } catch {
    // A copy that cannot be read keeps the button: the saved page says why.
    return true;
  }
}
