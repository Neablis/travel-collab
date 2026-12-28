import { describe, expect, it, vi } from "vitest";
import type { TripDetail } from "@tc/contracts";
import { tripDetailFactory } from "@tc/factories";
import type { CacheRow, CacheStore } from "../cache";
import { pointText } from "../roundedPoint";
import metComplete from "./fixtures/met-complete.json";
import { parseComplete } from "./met-norway";
import { renderMacro, type WidgetContext } from "@tc/pages";
import { buildTripGlobals } from "../../platform/tripGlobals";
import { buildTripWeather, forecastDayOf, weatherPointsOf, type WeatherDeps } from "./tripWeather";
import type { Climate, Fetched, Forecast, ForecastSeries, MonthlyNormals } from "./ports";

// The service behind the weather route (ADR-052 decision 3): the points come
// from the trip, the days are cut in the place's zone, the horizon is read
// from the data, and calls are deduped, bounded and optional. The cache here
// is in memory; `cache.int.test.ts` holds the real table to the same path.

const NOW = new Date("2026-09-24T09:30:00Z");
const OSLO = { lat: 59.913868, lng: 10.752245, city: "Oslo" };
const BERGEN = { lat: 60.39299, lng: 5.32415, city: "Bergen" };
const SERIES: ForecastSeries = parseComplete(metComplete as never, null, NOW);

type Stop = { lat?: number; lng?: number; city?: string; start?: string };

/** A trip whose days carry the given dates and stops, from the factory. */
function tripOf(days: { date: string | null; stops: Stop[] }[]): TripDetail {
  const most = Math.max(1, ...days.map((d) => d.stops.length));
  const built = tripDetailFactory.build({}, { transient: { dayCount: days.length, activitiesPerDay: most } });
  const activities = { ...built.activities };
  const outDays = built.days.map((day, i) => {
    const spec = days[i]!;
    const ids = day.activityIds.slice(0, spec.stops.length);
    ids.forEach((id, j) => {
      const stop = spec.stops[j]!;
      activities[id] = {
        ...activities[id]!,
        location: stop.lat === undefined ? null : { name: "a stop", lat: stop.lat, lng: stop.lng, ...(stop.city ? { city: stop.city } : {}) },
        timeWindow: stop.start ? { start: stop.start, end: stop.start } : null,
      } as never;
    });
    return { ...day, date: spec.date, activityIds: ids };
  });
  return { ...built, days: outDays, activities };
}

function memoryStore(): CacheStore & { rows: Map<string, CacheRow> } {
  const rows = new Map<string, CacheRow>();
  return {
    rows,
    read: async (key) => rows.get(key) ?? null,
    readMany: async (keys) => new Map(keys.flatMap((key) => (rows.has(key) ? [[key, rows.get(key)!] as const] : []))),
    write: async (row) => void rows.set(row.key, row),
  };
}

/** A quota with `headroom` units left: it admits that many of a run, and records what is given back. */
function quotaOf(headroom = Infinity) {
  const giveBack = vi.fn(async (_unused: number) => {});
  const charge = vi.fn(async (count: number) => ({ admitted: Math.min(count, headroom), giveBack }));
  return { charge, giveBack };
}

const NORMALS: MonthlyNormals = {
  months: Array.from({ length: 12 }, (_, i) => ({ month: i + 1, highC: 10 + i, lowC: i, precipitationMmPerDay: 2 })),
  period: { fromYear: 2001, throughYear: 2020 },
};
const fresh = <T,>(value: T): Fetched<T> => ({
  kind: "fresh", value, expiresAt: new Date(NOW.getTime() + 3_600_000), lastModified: null, sourceUpdatedAt: null,
});

function deps(over: Partial<WeatherDeps> = {}) {
  const forecast = { forecast: vi.fn(async () => fresh(SERIES)) } satisfies Forecast;
  const climate = { normals: vi.fn(async () => fresh(NORMALS)) } satisfies Climate;
  const { charge } = quotaOf();
  return {
    forecast, climate, charge,
    deps: { forecast, climate, charge, store: memoryStore(), now: NOW, outOfTime: () => false, ...over } as WeatherDeps,
  };
}

describe("weatherPointsOf — the server derives the points", () => {
  it("gives each dated day a point per city, at that city's first stop in time order, rounded", () => {
    const trip = tripOf([
      // The 10:00 stop is stored first; the 08:00 one is where the day starts.
      { date: "2026-09-24", stops: [{ ...OSLO, lat: 59.95, start: "10:00" }, { ...OSLO, start: "08:00" }] },
      { date: "2026-09-25", stops: [{ ...OSLO, start: "08:00" }, { ...BERGEN, start: "18:00" }] },
    ]);
    const points = weatherPointsOf(trip).map((p) => ({ date: p.date, city: p.city, at: pointText(p.point), zone: p.zone }));
    expect(points).toEqual([
      { date: "2026-09-24", city: "Oslo", at: { lat: "59.91", lng: "10.75" }, zone: "Europe/Oslo" },
      { date: "2026-09-25", city: "Oslo", at: { lat: "59.91", lng: "10.75" }, zone: "Europe/Oslo" },
      { date: "2026-09-25", city: "Bergen", at: { lat: "60.39", lng: "5.32" }, zone: "Europe/Oslo" },
    ]);
  });

  it("gives a located day with no city one point, and a day with no place or no date none", () => {
    const trip = tripOf([
      { date: "2026-09-24", stops: [{ lat: 59.91, lng: 10.75 }] },
      { date: "2026-09-25", stops: [{ city: "Oslo" }] },
      { date: null, stops: [OSLO] },
    ]);
    expect(weatherPointsOf(trip).map((p) => [p.date, p.city])).toEqual([["2026-09-24", null]]);
  });
});

describe("forecastDayOf — a local day cut from MET's series", () => {
  it("cuts today at the place from the hours still to come", () => {
    expect(forecastDayOf(SERIES, "2026-09-24", "Europe/Oslo", NOW)).toEqual({
      source: "met-norway",
      asOf: "2026-09-24T09:10:44.000Z",
      highC: 14.6,
      lowC: 12.3,
      precipitationMm: 0.8,
      // Oslo's local noon is the 10:00 UTC step.
      symbol: "cloudy",
      hours: [
        { at: "2026-09-24T10:00:00.000Z", tempC: 12.3, precipitationMm: 0, symbol: "cloudy" },
        { at: "2026-09-24T11:00:00.000Z", tempC: 13.1, precipitationMm: 0.3, symbol: "lightrain" },
        { at: "2026-09-24T12:00:00.000Z", tempC: 14.6, precipitationMm: 0.5, symbol: "lightrain" },
      ],
    });
  });

  it("drops the hours already gone, keeping the one under way as now", () => {
    const later = new Date("2026-09-24T11:30:00Z");
    expect(forecastDayOf(SERIES, "2026-09-24", "Europe/Oslo", later)?.hours.map((h) => h.tempC)).toEqual([13.1, 14.6]);
    expect(forecastDayOf(SERIES, "2026-09-24", "Europe/Oslo", new Date("2026-09-24T23:00:00Z"))).toBeNull();
  });

  it("reads six-hourly days, and the day's sky from nearest local noon", () => {
    // High and low are the six-hour windows' own extremes, not the two
    // instants' 16.8 and 11.2: past ~2.5 days a step is 6 h apart, and four
    // instants miss the afternoon peak (New York's 3 pm, most days) — M14
    // PART 3 review, finding 4.
    expect(forecastDayOf(SERIES, "2026-09-27", "Europe/Oslo", NOW)).toMatchObject({
      highC: 18.9, lowC: 9.7, precipitationMm: 0, symbol: "clearsky_day",
    });
  });

  it("is null for a day the series does not cover to its end — the horizon, read from the data", () => {
    // The last step is 2026-10-04T00:00Z, 02:00 in Oslo: the 4th has begun and not ended.
    expect(forecastDayOf(SERIES, "2026-10-04", "Europe/Oslo", NOW)).toBeNull();
    expect(forecastDayOf(SERIES, "2026-10-12", "Europe/Oslo", NOW)).toBeNull();
  });
});

describe("buildTripWeather", () => {
  const trip = () =>
    tripOf([
      { date: "2026-09-23", stops: [OSLO] },
      { date: "2026-09-24", stops: [OSLO] },
      { date: "2026-09-27", stops: [OSLO] },
      { date: "2026-10-20", stops: [OSLO] },
    ]);

  it("asks once per rounded point, forecasts only inside the horizon, normals for every point", async () => {
    const { forecast, climate, charge, deps: d } = deps();
    const weather = await buildTripWeather(trip(), d);
    expect(forecast.forecast).toHaveBeenCalledOnce();
    expect(climate.normals).toHaveBeenCalledOnce();
    // Both misses in one charge, not one charge each.
    expect(charge).toHaveBeenCalledExactlyOnceWith(2);
    expect(weather.points.map((p) => [p.date, "unavailable" in p.forecast ? p.forecast.unavailable : "forecast"])).toEqual([
      ["2026-09-23", "not-in-horizon"], // in the asked-for window, but not in the series
      ["2026-09-24", "forecast"],
      ["2026-09-27", "forecast"],
      ["2026-10-20", "not-in-horizon"],
    ]);
    expect(weather.points[3]!.typical).toMatchObject({ source: "nasa-power", month: 10, highC: 19, lowC: 9 });
  });

  it("a second request inside the rows' lifetime calls nothing and charges nothing", async () => {
    const { forecast, charge, deps: d } = deps();
    await buildTripWeather(trip(), d);
    forecast.forecast.mockClear();
    charge.mockClear();
    await buildTripWeather(trip(), d);
    expect(forecast.forecast).not.toHaveBeenCalled();
    expect(charge).not.toHaveBeenCalled();
  });

  it("a failing forecast leaves the horizon's days `source`, with typical still there", async () => {
    const { deps: d } = deps({ forecast: { forecast: () => Promise.reject(new Error("MET Norway: 503")) } });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const weather = await buildTripWeather(trip(), d);
    expect(weather.points[1]).toMatchObject({ forecast: { unavailable: "source" }, typical: { source: "nasa-power", month: 9 } });
    expect(weather.points[3]).toMatchObject({ forecast: { unavailable: "not-in-horizon" } });
  });

  it("out of time, calls nothing and answers with what the cache has", async () => {
    const { forecast, climate, deps: d } = deps({ outOfTime: () => true });
    const weather = await buildTripWeather(trip(), d);
    expect(forecast.forecast).not.toHaveBeenCalled();
    expect(climate.normals).not.toHaveBeenCalled();
    expect(weather.points.every((p) => "unavailable" in p.typical)).toBe(true);
  });

  it("runs at most four calls at once", async () => {
    let inFlight = 0;
    let most = 0;
    const slow = async <T,>(value: T) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return fresh(value);
    };
    const many = tripOf(
      Array.from({ length: 8 }, (_, i) => ({ date: "2026-09-24", stops: [{ lat: 40 + i, lng: 10, city: `City ${i}` }] })),
    );
    const { deps: d } = deps({ forecast: { forecast: () => slow(SERIES) }, climate: { normals: () => slow(NORMALS) } });
    const weather = await buildTripWeather(many, d);
    expect(weather.points).toHaveLength(8);
    expect(most).toBe(4);
  });

  // Sentry's N+1: a read and a charge per key was up to ~60 statements on one
  // page load. Eight cities are sixteen keys; the store is asked once.
  it("reads every key's row in one readMany and charges the misses in one run", async () => {
    const many = tripOf(
      Array.from({ length: 8 }, (_, i) => ({ date: "2026-09-24", stops: [{ lat: 40 + i, lng: 10, city: `City ${i}` }] })),
    );
    const store = memoryStore();
    const readMany = vi.spyOn(store, "readMany");
    const read = vi.spyOn(store, "read");
    const { charge, deps: d } = deps({ store });
    await buildTripWeather(many, d);
    expect(readMany).toHaveBeenCalledOnce();
    expect(readMany.mock.calls[0]![0]).toHaveLength(16);
    expect(read).not.toHaveBeenCalled();
    expect(charge).toHaveBeenCalledExactlyOnceWith(16);
  });

  it("makes only the calls the quota admitted, and serves the refused point what the cache has", async () => {
    const quota = quotaOf(1);
    const { forecast, climate, deps: d } = deps({ charge: quota.charge });
    const weather = await buildTripWeather(trip(), d);
    expect(forecast.forecast.mock.calls.length + climate.normals.mock.calls.length).toBe(1);
    expect(quota.giveBack).not.toHaveBeenCalled();
    const refused = forecast.forecast.mock.calls.length === 1 ? "typical" : "forecast";
    expect(weather.points[1]![refused]).toEqual({ unavailable: "source" });
  });

  it("gives back the units of calls never started because the request ran out of time", async () => {
    let started = 0;
    const counted = async <T,>(value: T) => {
      started += 1;
      return fresh(value);
    };
    const many = tripOf(
      Array.from({ length: 8 }, (_, i) => ({ date: "2026-09-24", stops: [{ lat: 40 + i, lng: 10, city: `City ${i}` }] })),
    );
    const quota = quotaOf();
    const { deps: d } = deps({
      charge: quota.charge,
      forecast: { forecast: () => counted(SERIES) },
      climate: { normals: () => counted(NORMALS) },
      // The budget is spent once four calls have started: the first lane-full.
      outOfTime: () => started >= 4,
    });
    await buildTripWeather(many, d);
    expect(quota.charge).toHaveBeenCalledExactlyOnceWith(16);
    expect(quota.giveBack).toHaveBeenCalledExactlyOnceWith(12);
  });
});

// KI-2026-09-27-c. Which row is "Today" is the date AT THE PLACE, not the
// reader's (Mitchell, 2026-09-27: *"Location that a trip should be in in that
// day, not the readers current location"*). Walked through the route's service
// and the resolver together, because the defect was the seam between them: the
// server knew the place's zone and the resolver chose from the reader's date.
// 16:03 UTC on the 27th is 01:03 on the 28th in Kyoto and 06:03 on the 27th in
// Honolulu.
// Mitchell, 2026-10-24: a Today page shows today's weather before and after
// the trip too, at the place of the trip day nearest today (`nearestTripDay`).
// The route adds that one point for a Today page's request; a page without a
// Today scope never reads it, and does not ask for it.
describe("today's point off the trip's dates", () => {
  const TODAY_PAGE = { today: true };
  const datesAndForecast = (weather: Awaited<ReturnType<typeof buildTripWeather>>) =>
    weather.points.map((p) => [p.date, p.city, "unavailable" in p.forecast ? p.forecast.unavailable : "forecast"]);

  // KI-2026-10-24-k: only a Today page reads that point, so only a Today page's
  // request has it. Any other page's must not fetch, or charge, a forecast for a
  // trip whose own days are all out of the forecast's horizon.
  it("is left out, and its forecast neither called nor charged, when the page is not a Today page", async () => {
    const before = tripOf([{ date: "2026-10-20", stops: [OSLO] }, { date: "2026-10-21", stops: [BERGEN] }]);
    const { forecast, charge, deps: d } = deps();
    expect(datesAndForecast(await buildTripWeather(before, d))).toEqual([
      ["2026-10-20", "Oslo", "not-in-horizon"],
      ["2026-10-21", "Bergen", "not-in-horizon"],
    ]);
    expect(forecast.forecast).not.toHaveBeenCalled();
    // The two cities' normals, and nothing else.
    expect(charge).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("is today at day 1's place before the trip, forecast, beside the trip's own days", async () => {
    const before = tripOf([{ date: "2026-10-20", stops: [OSLO] }, { date: "2026-10-21", stops: [BERGEN] }]);
    expect(datesAndForecast(await buildTripWeather(before, deps().deps, TODAY_PAGE))).toEqual([
      ["2026-10-20", "Oslo", "not-in-horizon"],
      ["2026-10-21", "Bergen", "not-in-horizon"],
      ["2026-09-24", "Oslo", "forecast"],
    ]);
  });

  it("is today at the last day's place after it", async () => {
    const after = tripOf([{ date: "2026-08-01", stops: [OSLO] }, { date: "2026-08-02", stops: [BERGEN] }]);
    expect(datesAndForecast(await buildTripWeather(after, deps().deps, TODAY_PAGE)).at(-1)).toEqual(["2026-09-24", "Bergen", "forecast"]);
  });

  it("is not added while today is one of the trip's days, nor for a nearest day with no place", async () => {
    const during = tripOf([{ date: "2026-09-24", stops: [OSLO] }]);
    expect(datesAndForecast(await buildTripWeather(during, deps().deps, TODAY_PAGE))).toEqual([["2026-09-24", "Oslo", "forecast"]]);
    const unplaced = tripOf([{ date: "2026-10-20", stops: [] }, { date: "2026-10-21", stops: [BERGEN] }]);
    expect(datesAndForecast(await buildTripWeather(unplaced, deps().deps, TODAY_PAGE))).toEqual([["2026-10-21", "Bergen", "not-in-horizon"]]);
  });

  // PR 542's preview: the sunrise was at home and the weather in Tokyo. Day 1
  // opens with a located stop naming no city (a flight out of the home
  // airport), and the sun took the day's first located stop while the weather
  // took its first city's.
  it("puts today's sun and today's weather at the same place before the trip", async () => {
    const HOME = { lat: 42.3806, lng: -76.8733, start: "06:00" };
    const TOKYO = { lat: 35.6812, lng: 139.7671, city: "Tokyo", start: "18:00" };
    const trip = tripOf([{ date: "2026-10-20", stops: [HOME, TOKYO] }, { date: "2026-10-21", stops: [TOKYO] }]);
    const ctx: WidgetContext = {
      trip, page: { tripId: trip.tripId, dateScope: "today" }, user: null, globals: buildTripGlobals(trip), today: "2026-09-24",
      now: { at: NOW.getTime(), deviceZone: "America/New_York" },
      external: { weather: { state: "ready", value: await buildTripWeather(trip, deps().deps, TODAY_PAGE) } },
    };
    const cities = (name: string) => {
      const outcome = renderMacro(ctx, name, {});
      if (outcome.status !== "ok" || outcome.rendered.kind !== "block") throw new Error(`expected a block, got ${JSON.stringify(outcome)}`);
      const { block } = outcome.rendered;
      return block.kind === "sun" || block.kind === "weather" ? block.rows.map((row) => row.city) : [];
    };
    expect({ sun: cities("day.sun"), weather: cities("day.weather") }).toEqual({ sun: ["Tokyo"], weather: ["Tokyo"] });
  });
});

describe("the place's today, not the reader's (KI-2026-09-27-c)", () => {
  const AT = new Date("2026-09-27T16:03:00Z");
  const KYOTO = { lat: 35.0116, lng: 135.7681, city: "Kyoto" };
  const HONOLULU = { lat: 21.3069, lng: -157.8583, city: "Honolulu" };
  // Hourly from midnight UTC on the 27th for eleven days: the place's today
  // and its next week are fully covered, wherever it is.
  const hourly: ForecastSeries = {
    updatedAt: "2026-09-27T15:40:00Z",
    steps: Array.from({ length: 11 * 24 + 1 }, (_, h) => ({
      at: new Date(Date.parse("2026-09-27T00:00:00Z") + h * 3_600_000).toISOString(),
      tempC: 10 + (h % 24),
      symbol: "rain",
      precipitationMm: 0.5,
      windowHours: h === 11 * 24 ? 0 : 1,
    })),
  };

  async function rowsFor(stop: Stop, dates: string[], readerToday: string) {
    const trip = tripOf(dates.map((date) => ({ date, stops: [stop] })));
    const { deps: d } = deps({ now: AT, forecast: { forecast: vi.fn(async () => fresh(hourly)) } });
    const weather = await buildTripWeather(trip, d);
    const ctx: WidgetContext = {
      trip, page: { tripId: trip.tripId }, user: null, globals: null, today: readerToday,
      external: { weather: { state: "ready", value: weather } },
    };
    const outcome = renderMacro(ctx, "day.weather", {});
    if (outcome.status !== "ok" || outcome.rendered.kind !== "block" || outcome.rendered.block.kind !== "weather") {
      throw new Error(`expected a weather block, got ${JSON.stringify(outcome)}`);
    }
    return outcome.rendered.block.rows.map((r) => [r.label, r.modeText, r.now]);
  }

  it("a reader in UTC sees Kyoto's 28th as Today, with a Now — Kyoto is already past midnight", async () => {
    expect(await rowsFor(KYOTO, ["2026-09-27", "2026-09-28", "2026-09-29"], "2026-09-27")).toEqual([
      ["Day 1", "Past day · Sep avg", null],
      ["Day 2", "Today", "26°C"],
      ["Day 3", "Forecast", null],
    ]);
  });

  it("a reader in Tokyo sees Honolulu's 27th as Today — Honolulu has not reached the 28th", async () => {
    expect(await rowsFor(HONOLULU, ["2026-09-27", "2026-09-28"], "2026-09-28")).toEqual([
      ["Day 1", "Today", "26°C"],
      ["Day 2", "Forecast", null],
    ]);
  });
});
