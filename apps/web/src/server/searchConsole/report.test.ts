import { describe, expect, it, vi } from "vitest";
import { createMemoryClient } from "@/server/cache/memory";
import { createRedisCache } from "@/server/cache/redis";
import type { SearchAnalyticsRow } from "./client";
import { REPORT_TTL_SECONDS, searchPerformance } from "./report";

// Google's quota is daily and its data lags days, so the console must not ask
// on every load. The cache is the memory driver on an injected clock, the same
// store a local dev server uses, so expiry is the real code's.
const NOW = Date.UTC(2026, 10, 29, 12);
const HOUR = 3600 * 1000;

function setup() {
  let clock = NOW;
  const cache = createRedisCache(createMemoryClient(100, () => clock));
  const query = vi.fn(async (request: { dimensions?: string[] }): Promise<SearchAnalyticsRow[]> => {
    const row = (keys: string[], clicks: number): SearchAnalyticsRow => ({ keys, clicks, impressions: clicks * 10, ctr: 0.1, position: 5 });
    switch (request.dimensions?.[0]) {
      case "date":
        return [row(["2026-11-16"], 1), row(["2026-11-18"], 2), row(["2026-11-23"], 4)];
      case "query":
        return [row(["kyoto food"], 7)];
      case "page":
        return [row(["https://caesura.today/playbooks/city/kyoto"], 6), row(["https://caesura.today/playbooks/country/japan"], 3)];
      default:
        return [{ clicks: 9, impressions: 90, ctr: 0.1, position: 5 }];
    }
  });
  const deps = { cache, query: query as never, markers: async () => [{ date: "2026-11-20", note: "seo change" }], now: () => clock };
  return { deps, query, advance: (ms: number) => (clock += ms) };
}

describe("searchPerformance", () => {
  it("serves from the cache within six hours and asks Google again after", async () => {
    const { deps, query, advance } = setup();
    await searchPerformance(deps);
    const asked = query.mock.calls.length;
    expect(asked).toBeGreaterThan(0);

    advance(REPORT_TTL_SECONDS * 1000 - HOUR);
    await searchPerformance(deps);
    expect(query).toHaveBeenCalledTimes(asked);

    advance(2 * HOUR);
    await searchPerformance(deps);
    expect(query.mock.calls.length).toBe(asked * 2);
  });

  it("weeks the daily series on Mondays, groups pages by kind and carries the markers", async () => {
    const { deps } = setup();
    const report = await searchPerformance(deps);
    if (report.unavailable) throw new Error("expected a report");
    expect(report.weekly).toEqual([
      { week: "2026-11-16", clicks: 3, impressions: 30 },
      { week: "2026-11-23", clicks: 4, impressions: 40 },
    ]);
    expect(report.kinds.map(({ kind, clicks }) => [kind, clicks])).toEqual([
      ["country", 3],
      ["city", 6],
    ]);
    expect(report.markers).toEqual([{ date: "2026-11-20", note: "seo change" }]);
    expect(report.current.totals.clicks).toBe(9);
  });

  it("answers unavailable on a Google error, and does not cache it", async () => {
    const { deps, query } = setup();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    query.mockRejectedValueOnce(new Error("Search Console answered 500"));
    await expect(searchPerformance(deps)).resolves.toEqual({ unavailable: true });
    const report = await searchPerformance(deps);
    expect(report.unavailable).toBe(false);
  });
});
