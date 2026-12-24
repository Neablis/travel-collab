import type { Page, PageListEntry, TripAccess, TripDetail, TripGlobals, TripWeather } from "@tc/contracts";
import { orderHomeTrips } from "@/lib/homeTripOrder";
import type { NotebookList, PageView } from "@/lib/pagesClient";
import { policyFor, tripIdOf } from "@/lib/offline/policy";
import { defaultAdapter, SCHEMA_VERSION, type StoreAdapter } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import { hasSignedInHint } from "@/lib/sessionHint";
import { localTodayIso } from "@/lib/today";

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
  /** When the plan was last written to this device. */
  savedAt: number;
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
export async function readSavedTrip(adapter: StoreAdapter = defaultAdapter(), now: number = Date.now()): Promise<SavedTripRead> {
  // Sign-out clears the hint at once, and its wipe can fail or run out of time.
  if (!hasSignedInHint(document.cookie)) return { status: "none", userId: null };
  let userId: string | null = null;
  try {
    userId = await adapter.account();
    if (userId === null) return { status: "none", userId };
    return await read(adapter, userId, now);
  } catch {
    // No error text on screen (M70 D7); `/offline-status` says why.
    return { status: "unreadable", userId };
  }
}

async function read(adapter: StoreAdapter, userId: string, now: number): Promise<SavedTripRead> {
  const keys = await adapter.keys();
  async function kept<T>(key: string): Promise<{ value: T; savedAt: number } | null> {
    const entry = await adapter.get(key);
    if (entry === undefined || entry.schemaVersion !== SCHEMA_VERSION) return null;
    try {
      return { value: policyFor(key)!.parse(entry.value) as T, savedAt: entry.savedAt };
    } catch {
      return null;
    }
  }

  const ids = [...new Set(keys.map(tripIdOf).filter((id) => id !== null))].filter((id) => keys.includes(tripKeys.detail(id)));
  const details = await Promise.all(ids.map((id) => kept<TripDetail>(tripKeys.detail(id))));
  if (ids.length > 0 && details.every((entry) => entry === null)) {
    return { status: "unreadable", userId };
  }
  const trips = details.flatMap((entry) => {
    if (entry === null || entry.value.status === "deleted") return [];
    const dates = entry.value.days.flatMap((day) => day.date ?? []);
    return [{ ...entry, startDate: dates[0] ?? null, endDate: dates.at(-1) ?? null }];
  });
  const first = orderHomeTrips(trips, localTodayIso(new Date(now)))[0];
  if (first === undefined) return { status: "none", userId };

  const tripId = first.value.tripId;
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
      detail: first.value,
      globals: await value<TripGlobals>(tripKeys.globals(tripId)),
      access: await value<TripAccess>(tripKeys.access(tripId)),
      weather: await value<TripWeather>(tripKeys.weather(tripId)),
      weatherToday: await value<TripWeather>(tripKeys.weather(tripId, { today: true })),
      pages,
      pagesKept: list !== null,
      views: new Map(views.flatMap((view) => (view === null ? [] : [[view.page.id, view.page] as const]))),
      savedAt: first.savedAt,
    },
  };
}
