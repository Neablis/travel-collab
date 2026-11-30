import { seoReleaseMarkers } from "@/server/analytics/annotations";
import { weekOf, type KindRow, type ReleaseMarker, type SearchPerformance, type Totals, type WeekPoint } from "@/lib/adminSearchPerformance";
import { getCache, type CachePort } from "@/server/cache/redis";
import { searchPerformanceKey } from "@/server/cache/keys";
import { querySearchAnalytics, type SearchAnalyticsRow } from "./client";
import { pageKindOf, PAGE_KINDS, PAGE_KIND_LABEL, type PageKind } from "./pageKind";

// **The console's *Search performance* section, read live from Google and
// cached on the server for six hours** (M65 decision 16). Google's data lags two
// to three days and `searchanalytics.query` has a daily quota, so a faster
// refresh buys nothing. The cache is the app's expendable Redis (ADR-059): no
// table, no migration, and a miss only costs the queries again.
//
// **A failure is never cached.** Any error, a missing key included, answers
// `{ unavailable: true }` so the tab renders without the section; caching that
// would keep it dark for six hours after the cause was fixed. The same goes for
// release markers that could not be read: the report is shown without them, but
// not kept.

/** How long a report is served before Google is asked again. */
export const REPORT_TTL_SECONDS = 6 * 60 * 60;

/** Google's newest complete day is two to three days back. */
const LAG_DAYS = 3;
const WINDOW_DAYS = 28;
/** Google keeps 16 months. */
const HISTORY_MONTHS = 16;
const TOP_ROWS = 10;
/** Enough pages that the kind totals are the property's, not just its top ten. */
const KIND_ROW_LIMIT = 1000;

export type ReportDeps = {
  cache?: CachePort;
  query?: typeof querySearchAnalytics;
  markers?: () => Promise<ReleaseMarker[] | null>;
  now?: () => number;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const totalsOf = (row: SearchAnalyticsRow | undefined): Totals => ({
  clicks: row?.clicks ?? 0,
  impressions: row?.impressions ?? 0,
  ctr: row?.ctr ?? 0,
  position: row?.position ?? 0,
});

/**
 * One point per week that is whole inside `[from, to]`. The first and last weeks
 * of the window are usually partial (Google's newest day is mid-week), and drawn
 * they read as a rise from nothing or a dip that never happened.
 */
function weekly(rows: SearchAnalyticsRow[], from: string, to: string): WeekPoint[] {
  const weeks = new Map<string, WeekPoint>();
  for (const row of rows) {
    const day = row.keys?.[0];
    if (day === undefined) continue;
    const week = weekOf(day);
    const point = weeks.get(week) ?? { week, clicks: 0, impressions: 0 };
    point.clicks += row.clicks;
    point.impressions += row.impressions;
    weeks.set(week, point);
  }
  return [...weeks.values()]
    .filter((point) => point.week >= from && isoDay(Date.parse(point.week) + 6 * DAY_MS) <= to)
    .sort((a, b) => a.week.localeCompare(b.week));
}

/** Pages summed by kind; a kind's position is weighted by impressions, as Google's own totals are. */
function byKind(rows: SearchAnalyticsRow[]): KindRow[] {
  const sums = new Map<PageKind, { pages: number; clicks: number; impressions: number; positionWeight: number }>();
  for (const row of rows) {
    const page = row.keys?.[0];
    if (page === undefined) continue;
    const kind = pageKindOf(page);
    const sum = sums.get(kind) ?? { pages: 0, clicks: 0, impressions: 0, positionWeight: 0 };
    sum.pages += 1;
    sum.clicks += row.clicks;
    sum.impressions += row.impressions;
    sum.positionWeight += row.position * row.impressions;
    sums.set(kind, sum);
  }
  return PAGE_KINDS.flatMap((kind) => {
    const sum = sums.get(kind);
    if (sum === undefined) return [];
    return [
      {
        kind,
        label: PAGE_KIND_LABEL[kind],
        pages: sum.pages,
        clicks: sum.clicks,
        impressions: sum.impressions,
        ctr: sum.impressions === 0 ? 0 : sum.clicks / sum.impressions,
        position: sum.impressions === 0 ? 0 : sum.positionWeight / sum.impressions,
      },
    ];
  });
}

async function build(query: typeof querySearchAnalytics, markers: () => Promise<ReleaseMarker[] | null>, now: number) {
  const end = now - LAG_DAYS * DAY_MS;
  const currentStart = end - (WINDOW_DAYS - 1) * DAY_MS;
  const previousEnd = currentStart - DAY_MS;
  const previousStart = previousEnd - (WINDOW_DAYS - 1) * DAY_MS;
  const historyStart = new Date(end);
  historyStart.setUTCMonth(historyStart.getUTCMonth() - HISTORY_MONTHS);
  const current = { startDate: isoDay(currentStart), endDate: isoDay(end) };
  const previous = { startDate: isoDay(previousStart), endDate: isoDay(previousEnd) };

  const [currentRows, previousRows, series, queryRows, pageRows, marks] = await Promise.all([
    query(current),
    query(previous),
    query({ startDate: isoDay(historyStart.getTime()), endDate: isoDay(end), dimensions: ["date"], rowLimit: 600 }),
    query({ ...current, dimensions: ["query"], rowLimit: TOP_ROWS }),
    query({ ...current, dimensions: ["page"], rowLimit: KIND_ROW_LIMIT }),
    markers(),
  ]);

  const report: SearchPerformance = {
    unavailable: false,
    current: { start: current.startDate, end: current.endDate, totals: totalsOf(currentRows[0]) },
    previous: { start: previous.startDate, end: previous.endDate, totals: totalsOf(previousRows[0]) },
    weekly: weekly(series, isoDay(historyStart.getTime()), current.endDate),
    markers: marks ?? [],
    queries: queryRows.map((row) => ({ query: row.keys?.[0] ?? "", ...totalsOf(row) })),
    pages: pageRows.slice(0, TOP_ROWS).map((row) => ({ page: row.keys?.[0] ?? "", ...totalsOf(row) })),
    kinds: byKind(pageRows),
    kindsTruncated: pageRows.length >= KIND_ROW_LIMIT,
  };
  return { report, complete: marks !== null };
}

/**
 * The section's data: the cached report within six hours of building it, else
 * a fresh one, else `{ unavailable: true }`. Read behind `requireAdmin` only.
 */
export async function searchPerformance({
  cache = getCache(),
  query = querySearchAnalytics,
  markers = seoReleaseMarkers,
  now = Date.now,
}: ReportDeps = {}): Promise<SearchPerformance> {
  const key = searchPerformanceKey();
  const hit = await cache.get<SearchPerformance>(key);
  if (hit !== null) return hit;
  try {
    const { report, complete } = await build(query, markers, now());
    if (complete) await cache.set(key, report, REPORT_TTL_SECONDS);
    return report;
  } catch (error) {
    console.warn("[search-console] unavailable:", error instanceof Error ? error.message : "unknown error");
    return { unavailable: true };
  }
}
