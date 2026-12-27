import { missingCodeFiles } from "@/lib/offline/codeSet";
import { policyFor } from "@/lib/offline/policy";
import type { Missing } from "@/lib/offline/status";
import { SCHEMA_VERSION, type StoreAdapter } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import type { NotebookList } from "@/lib/pagesClient";

/**
 * **Saved is a checked fact** (ADR-100 decision 9): every item the saved view
 * reads of the trip is read back and parsed, and every code file is looked for.
 * `null` when nothing is missing. It asks no server.
 */
export async function checkSaved(adapter: StoreAdapter, tripId: string, store?: CacheStorage): Promise<Missing | null> {
  async function kept(key: string): Promise<unknown> {
    try {
      const entry = await adapter.get(key);
      return entry?.schemaVersion === SCHEMA_VERSION ? policyFor(key)!.parse(entry.value) : undefined;
    } catch {
      return undefined;
    }
  }
  const [detail, globals, access, list] = await Promise.all(
    [tripKeys.detail(tripId), tripKeys.globals(tripId), tripKeys.access(tripId), tripKeys.pages(tripId)].map(kept),
  );
  let pages = 0;
  for (const page of (list as NotebookList | undefined)?.pages ?? []) {
    if ((await kept(tripKeys.pageView(tripId, page.id))) === undefined) pages += 1;
  }
  // A browser that cannot say what it holds has not got it.
  const files = await missingCodeFiles(store).catch(() => "all" as const);
  const trip = [detail, globals, access, list].includes(undefined);
  return trip || pages > 0 || files !== 0 ? { trip, pages, files } : null;
}
