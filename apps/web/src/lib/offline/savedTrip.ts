import type { Page, PageListEntry, TripAccess, TripDetail, TripGlobals, TripWeather } from "@tc/contracts";
import type { NotebookList, PageView } from "@/lib/pagesClient";
import { policyFor } from "@/lib/offline/policy";
import { readSavedRecord } from "@/lib/offline/status";
import { defaultAdapter, SCHEMA_VERSION, type StoreAdapter } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import { hasSignedInHint } from "@/lib/sessionHint";

export type SavedTrip = {
  tripId: string;
  userId: string;
  detail: TripDetail;
  globals: TripGlobals | null;
  access: TripAccess | null;
  weather: TripWeather | null;
  weatherToday: TripWeather | null;
  pages: PageListEntry[];
  /** False when the list of notebooks was never kept, which is not a trip with none. */
  pagesKept: boolean;
  views: Map<string, Page>;
  /** When the server last confirmed the copy; for one not yet whole, when its plan was written. */
  savedAt: number;
  /** Never read back whole, or since found short: what is shown is not a saved trip. */
  incomplete: boolean;
};

/** `userId` is who the copy belongs to, for the lock; `null` when nothing is read out. */
export type SavedTripRead =
  | { status: "trip"; userId: string; trip: SavedTrip }
  | { status: "none"; userId: string | null }
  | { status: "unreadable"; userId: string | null };

/**
 * One read of the device copy for the saved view (ADR-100 decision 3). It asks
 * no server, and reads past `openDeviceStore`, which would wipe or drop what it
 * did not like. Each entry is parsed by its policy row; one that does not parse
 * is as good as absent.
 */
export async function readSavedTrip(adapter: StoreAdapter = defaultAdapter()): Promise<SavedTripRead> {
  // Sign-out clears the hint at once, and its wipe can fail or run out of time.
  if (!hasSignedInHint(document.cookie)) return { status: "none", userId: null };
  let userId: string | null = null;
  try {
    userId = await adapter.account();
    if (userId === null) return { status: "none", userId };
    return await read(adapter, userId);
  } catch {
    // No error text on screen (M70 D7).
    return { status: "unreadable", userId };
  }
}

async function read(adapter: StoreAdapter, userId: string): Promise<SavedTripRead> {
  async function kept<T>(key: string): Promise<{ value: T; savedAt: number } | null> {
    const entry = await adapter.get(key);
    if (entry === undefined || entry.schemaVersion !== SCHEMA_VERSION) return null;
    try {
      return { value: policyFor(key)!.parse(entry.value) as T, savedAt: entry.savedAt };
    } catch {
      return null;
    }
  }

  // The trip recorded as whole: with no signal the clock may name one that is not on the phone. With
  // none whole yet, what there is of the one being saved is better than nothing.
  const record = await readSavedRecord(adapter);
  const tripId = record?.tripId ?? record?.target;
  if (tripId == null) return { status: "none", userId };
  const detail = await kept<TripDetail>(tripKeys.detail(tripId));
  if (detail === null) {
    return (await adapter.get(tripKeys.detail(tripId))) === undefined ? { status: "none", userId } : { status: "unreadable", userId };
  }
  if (detail.value.status === "deleted") return { status: "none", userId };
  // `missing` is the target's. The app's files are not part of what this view shows.
  const short = record?.target === tripId ? record.missing : null;

  const value = async <T,>(key: string) => (await kept<T>(key))?.value ?? null;
  const list = await value<NotebookList>(tripKeys.pages(tripId));
  const pages = list?.pages ?? [];
  const views = await Promise.all(pages.map((page) => value<PageView>(tripKeys.pageView(tripId, page.id))));
  return {
    status: "trip",
    userId,
    trip: {
      tripId,
      userId,
      detail: detail.value,
      globals: await value<TripGlobals>(tripKeys.globals(tripId)),
      access: await value<TripAccess>(tripKeys.access(tripId)),
      weather: await value<TripWeather>(tripKeys.weather(tripId)),
      weatherToday: await value<TripWeather>(tripKeys.weather(tripId, { today: true })),
      pages,
      pagesKept: list !== null,
      views: new Map(views.flatMap((view) => (view === null ? [] : [[view.page.id, view.page] as const]))),
      incomplete: record?.tripId !== tripId || (short !== null && (short.trip || short.pages > 0)),
      savedAt: (record?.tripId === tripId ? record.confirmedAt : null) ?? detail.savedAt,
    },
  };
}
