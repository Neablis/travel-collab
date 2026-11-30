// The shape of the console's *Search performance* section (M65 decision 16),
// in `lib/` so the component and the server's report share one definition
// without the component importing server code (the lint wall). Built by
// `server/searchConsole/report.ts`; drawn by `components/admin/SearchPerformance.tsx`.

export type Totals = { clicks: number; impressions: number; ctr: number; position: number };
export type QueryRow = Totals & { query: string };
export type PageRow = Totals & { page: string };
export type KindRow = Totals & { kind: string; label: string; pages: number };
export type WeekPoint = { week: string; clicks: number; impressions: number };
/** One Umami annotation: a day and what shipped. */
export type ReleaseMarker = { date: string; note: string };

export type SearchPerformance =
  | { unavailable: true }
  | {
      unavailable: false;
      /** The two 28-day windows, `YYYY-MM-DD`, inclusive. */
      current: { start: string; end: string; totals: Totals };
      previous: { start: string; end: string; totals: Totals };
      /** One point per complete week, the week's Monday, over the 16 months. */
      weekly: WeekPoint[];
      markers: ReleaseMarker[];
      queries: QueryRow[];
      pages: PageRow[];
      kinds: KindRow[];
      /** The page list hit Google's row cap, so `kinds` counts only the top pages by clicks. */
      kindsTruncated: boolean;
    };

/** The Monday of `day`'s week (`YYYY-MM-DD`, UTC, as Google dates are): how the weekly series and its markers are keyed. */
export function weekOf(day: string): string {
  const at = Date.parse(day);
  return new Date(at - ((new Date(at).getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
}
