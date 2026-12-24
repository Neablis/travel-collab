/**
 * The cache-key catalogue for client reads.
 *
 * Every key this app caches under is built here and nowhere else, for one
 * reason: a cache is only as good as an invalidation you can find. A key
 * spelled inline at the read site and spelled again — slightly differently —
 * at the write site is the classic way a cache goes quietly stale, and it is
 * not a bug any type checker catches.
 *
 * **These are also the SWR keys.** `useSWR(tripKeys.detail(id), () =>
 * fetchTripDetail(id))` is the whole migration for a call site; nothing in
 * this file changes when that happens. That is deliberate — see ADR-046.
 *
 * Keys are `:`-delimited strings, narrowest last, so a prefix names a family:
 * `invalidate(tripKeys.all(id))` drops the detail, the globals, the notebook
 * list and every page doc of that trip in one call. Trip ids are uuids, so a
 * trip's prefix cannot accidentally match another trip's key; the trailing
 * colon on `all()` makes that true by construction rather than by luck.
 */

export const tripKeys = {
  /**
   * The prefix covering everything cached about one trip. This is the argument
   * to `invalidate` after any write to the trip — a command, a page edit, a
   * page delete. Prefer it to invalidating one narrow key: a command can move
   * the notebook (the assistant inserts a playbook day) and a page write can
   * move the globals, so "this trip changed" is the honest granularity.
   */
  all: (tripId: string) => `trip:${tripId}:`,
  detail: (tripId: string) => `trip:${tripId}:detail`,
  history: (tripId: string) => `trip:${tripId}:history`,
  access: (tripId: string) => `trip:${tripId}:access`,
  globals: (tripId: string) => `trip:${tripId}:globals`,
  /**
   * One invite or guest inside the access list. Nothing is cached under these: a delete names one in
   * `removes`, and the access family's policy row takes it out of the list it keeps.
   */
  accessInvite: (tripId: string, inviteId: string) => `trip:${tripId}:access:invite:${inviteId}`,
  accessGuest: (tripId: string, guestId: string) => `trip:${tripId}:access:guest:${guestId}`,
  /**
   * A Today page's weather carries one point more than any other page's (the
   * route's `?today=1`, KI-2026-10-24-k), so it is its own entry: an
   * Overview's answer, without that point, must not be served to the Today
   * page opened next. Both sit under the `weather` prefix.
   */
  weather: (tripId: string, { today = false }: { today?: boolean } = {}) => `trip:${tripId}:weather${today ? ":today" : ""}`,
  pages: (tripId: string) => `trip:${tripId}:pages`,
  page: (tripId: string, pageId: string) => `trip:${tripId}:page:${pageId}`,
  /**
   * A notebook page as the page screen reads it: the page plus its public token
   * and the server's `publishable` verdict (`PageView`). Its own entry, not
   * `page`'s, because the two hold different shapes; both sit under `all`, so
   * a write to the trip drops both.
   */
  pageView: (tripId: string, pageId: string) => `trip:${tripId}:pageView:${pageId}`,
} as const;

/**
 * What belongs to the signed-in person and to no one trip. `trips` is Home's list (`GET /api/trips`);
 * outside `tripKeys`, so no write to one trip's prefix drops it from the device.
 */
export const accountKeys = {
  trips: "trips:list",
} as const;

/**
 * A trip's cover photo (M37), deliberately **outside** `tripKeys.all`'s family.
 * A cover is trip metadata with its own routes, not a command (M37 D1), so no
 * planning command or page edit can move it — and under `trip:<id>:` every
 * stop added would drop it, and Trip settings would draw its skeleton again on
 * the next open for a photo that had not changed. Its own writes invalidate it
 * (`CoverSection`).
 */
export const coverKeys = {
  trip: (tripId: string) => `cover:trip:${tripId}`,
  /** A playbook day's cover, which only its own writes move. */
  savedDay: (savedDayId: string) => `cover:saved-day:${savedDayId}`,
} as const;
