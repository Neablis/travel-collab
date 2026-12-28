import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { locationFactory } from "@tc/factories";
import type { PlaceMatch } from "@/lib/cities";
import type { DiscoverResponse } from "@/lib/playbooks";
import { executeTripCommand } from "@/server/planning/commands";
import { forgetCitySearches } from "@/server/library/cities";
import { db } from "@/server/db/client";
import { externalDataCache, savedDays } from "@/server/db/schema";
import type { PlaceSuggestion } from "@/server/geocoding";
import { forgetCountrySearches, WORLD_CACHE_PREFIX } from "@/server/library/places";
import { dailyPolicy, peekQuota, worldPlaceSearchQuota } from "@/server/entitlements/quota";

// Place search (M12 link 7), against the real index and the real save path —
// so `countries` here is whatever `newSavedDayRow` derived, not a value the
// test wrote.
//
// **Countries cannot be minted fresh the way `cities/route.int.test.ts` mints
// city names** — there are only so many ISO codes, and the index is cumulative
// across every file in the run. So every country count below is a DELTA from a
// reading taken inside the same test. The int lane runs files one at a time
// (`fileParallelism: false`), which is what makes a delta exact.
const RUN = randomUUID().slice(0, 8);
const AUTHOR = `places-author-${RUN}`;

let currentUserId = AUTHOR;

vi.mock("@/server/identity/auth", () => ({
  auth: vi.fn(async () => (currentUserId ? { user: { id: currentUserId } } : null)),
}));

// `after` needs a request scope; the tasks it was given are run by the test.
const deferred = vi.hoisted(() => [] as (() => Promise<void>)[]);
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => Promise<void>) => void deferred.push(task),
}));

// The vendor seam (ADR-007), replaced wholesale, never the real LocationIQ.
// Each query answers two places named after it, so a test can tell which
// query reached the vendor, and the first collides with a library city.
const autocomplete = vi.fn(async (q: string): Promise<PlaceSuggestion[]> => [
  { id: `osm:relation:${q}`, name: q, detail: `${q}, Somewhere`, countryCode: "PT", lat: 38.7, lng: -9.1 },
  { id: `osm:node:${q}-heights`, name: `${q} Heights`, detail: `${q} Heights, Elsewhere`, lat: 1, lng: 2 },
]);
vi.mock("@/server/geocoding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/geocoding")>()),
  geocoderConfigured: () => true,
  getGeocoder: () => ({ forward: vi.fn(), forwardAddress: vi.fn(), autocomplete }),
}));

const { GET } = await import("./route");
const { GET: DISCOVER } = await import("../playbooks/route");
const { POST: SAVE } = await import("../saved-days/route");
const { POST: PUBLISH } = await import("../saved-days/[savedDayId]/publish/route");

type Place = { city: string; countryCode: string };

/** A saved day with one timed stop per place, in order, owned by whoever is signed in. */
async function saveDayAt(places: Place[]): Promise<string> {
  const tripId = randomUUID();
  const dayId = randomUUID();
  await executeTripCommand({ type: "CreateTrip", tripId, name: "Source" }, currentUserId);
  await executeTripCommand({ type: "AddDay", tripId, dayId }, currentUserId);
  for (const [i, { city, countryCode }] of places.entries()) {
    await executeTripCommand(
      {
        type: "AddActivity",
        tripId,
        activityId: randomUUID(),
        dayId,
        title: `Stop in ${city}`,
        timeWindow: { start: `${String(i + 8).padStart(2, "0")}:00`, end: `${String(i + 9).padStart(2, "0")}:00` },
        location: locationFactory.build({ name: `Somewhere in ${city}`, city, countryCode }),
      },
      currentUserId,
    );
  }
  const res = await SAVE(
    new Request("http://test/x", {
      method: "POST",
      body: JSON.stringify({ name: `Day ${randomUUID()}`, tripId, dayIds: [dayId] }),
    }),
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { savedDay: { savedDayId: string } }).savedDay.savedDayId;
}

async function publish(savedDayId: string): Promise<void> {
  const res = await PUBLISH(new Request("http://test/x", { method: "POST" }), {
    params: Promise.resolve({ savedDayId }),
  });
  expect(res.status).toBe(200);
}

/** `world`: ask for the world as New trip's Where page does (`world=1`); Discover never does. */
async function search(q: string, world = false): Promise<{ status: number; places: PlaceMatch[] }> {
  const { status, places } = await searchBody(q, world);
  return { status, places };
}

/** `search`, with the whole body: `worldLimited` as well as the places. */
async function searchBody(q: string, world = false): Promise<{ status: number; places: PlaceMatch[]; worldLimited?: boolean }> {
  const res = await GET(new Request(`http://test/api/places?q=${encodeURIComponent(q)}${world ? "&world=1" : ""}`));
  const body = (await res.json().catch(() => ({}))) as { places?: PlaceMatch[]; worldLimited?: boolean };
  return { status: res.status, places: body.places ?? [], ...(body.worldLimited !== undefined && { worldLimited: body.worldLimited }) };
}

/** How many published days the index says touch country `code`, 0 when it is absent. */
async function countryDays(q: string, code: string): Promise<number> {
  const hit = (await search(q)).places.find(
    (p): p is Extract<PlaceMatch, { kind: "country" }> => p.kind === "country" && p.countryCode === code,
  );
  return hit?.days ?? 0;
}

async function discover(query: string): Promise<string[]> {
  const res = await DISCOVER(new Request(`http://test/api/playbooks?${query}`));
  expect(res.status).toBe(200);
  return ((await res.json()) as DiscoverResponse).days.map((d) => d.savedDayId);
}

beforeEach(() => {
  currentUserId = AUTHOR;
  autocomplete.mockClear();
  deferred.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** What the world search has charged `userId` today. */
const worldUsed = async (userId: string) => (await peekQuota(dailyPolicy(worldPlaceSearchQuota()), userId)).used;

describe("GET /api/places", () => {
  // ADR-061: Discover's search box works for a reader with no account. Their
  // own IP, for `publicLibraryLimit.ts`'s per-IP count. D3: that reader gets
  // the library and nothing from the vendor, which only an account is charged
  // for, even when the request asks for the world.
  it("answers a reader with no account from the library only, and never asks the world", async () => {
    const city = `Anoncity${RUN}`;
    await publish(await saveDayAt([{ city, countryCode: "PT" }]));

    currentUserId = "";
    const res = await GET(
      new Request(`http://test/api/places?q=${city}&world=1`, { headers: { "x-forwarded-for": `anon-${RUN}` } }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { places: PlaceMatch[] }).places).toEqual([
      { kind: "city", city, days: 1, hasPlaybooks: true },
    ]);
    expect(autocomplete).not.toHaveBeenCalled();
  });

  // Mitchell, 2026-10-30: the world is opt-in. Discover's box never sends
  // `world=1`, so it stays library-only and spends none of the account's world
  // quota, signed in or not.
  it("does not ask the world for a signed-in reader who did not ask for it", async () => {
    currentUserId = `places-no-world-${RUN}`;
    const { status, places } = await search(`Quiettown${RUN}`);
    expect(status).toBe(200);
    expect(places).toEqual([]);
    expect(autocomplete).not.toHaveBeenCalled();
    expect(await worldUsed(currentUserId)).toBe(0);
  });

  // D3 and ADR-084 §7: a signed-in reader also gets the world, after the
  // library, and a world place the library already holds is offered once, as
  // the library's, labelled.
  it("answers a signed-in reader with world places after the library's, the library's labelled", async () => {
    const city = `Worldcity${RUN}`;
    await publish(await saveDayAt([{ city, countryCode: "PT" }]));

    const { status, places } = await search(city, true);
    expect(status).toBe(200);
    expect(places).toEqual([
      { kind: "city", city, days: 1, hasPlaybooks: true },
      {
        kind: "world",
        id: `osm:node:${city}-heights`,
        name: `${city} Heights`,
        detail: `${city} Heights, Elsewhere`,
        lat: 1,
        lng: 2,
        hasPlaybooks: false,
      },
    ]);
  });

  // ADR-052 decision 8, which `readThrough` holds: the quota is charged on a
  // miss only, so the second search, answered from the cache, costs nothing.
  it("answers a repeated world search from the cache, and charges it once", async () => {
    currentUserId = `places-cache-${RUN}`;
    const q = `Cachedtown${RUN}`;
    expect(await worldUsed(currentUserId)).toBe(0);
    const first = await search(q, true);
    expect(first.places.filter((p) => p.kind === "world")).toHaveLength(2);
    expect(await worldUsed(currentUserId)).toBe(1);

    const second = await search(q.toLowerCase(), true);
    expect(second.places).toEqual(first.places);
    expect(autocomplete).toHaveBeenCalledTimes(1);
    expect(await worldUsed(currentUserId)).toBe(1);
  });

  // KI-2026-10-30-a: a typed query's row is never overwritten, so a search that
  // spent a call sometimes sweeps the ended ones, after its response.
  it("sweeps ended world rows after a search that asked the vendor, and not after one the cache answered", async () => {
    currentUserId = `places-sweep-${RUN}`;
    vi.spyOn(Math, "random").mockReturnValue(0);
    const key = `${WORLD_CACHE_PREFIX}ended-${RUN}`;
    const past = new Date(Date.now() - 60_000);
    await db.insert(externalDataCache).values({
      key, payload: [], fetchedAt: past, expiresAt: past, lastModified: null, sourceUpdatedAt: null, backoffUntil: null,
    });
    await search(`Sweeptown${RUN}`, true);
    expect(deferred).toHaveLength(1);
    await deferred.pop()!();
    expect(await db.select().from(externalDataCache).where(eq(externalDataCache.key, key))).toEqual([]);

    await search(`Sweeptown${RUN}`, true);
    expect(deferred).toEqual([]);
  });

  // The per-account limit: past it the vendor is not asked, and the library
  // still answers, so the box falls back to what an anonymous reader sees.
  it("stops asking the world past the account's daily limit, and still answers from the library", async () => {
    currentUserId = `places-limited-${RUN}`;
    vi.stubEnv("WORLD_PLACE_SEARCH_RATE_LIMIT_PER_USER_DAILY", "1");
    expect((await search(`Firsttown${RUN}`, true)).places.filter((p) => p.kind === "world")).toHaveLength(2);

    const city = `Limitcity${RUN}`;
    await publish(await saveDayAt([{ city, countryCode: "PT" }]));
    const refused = await searchBody(city, true);
    expect(refused.status).toBe(200);
    expect(refused.places).toEqual([{ kind: "city", city, days: 1, hasPlaybooks: true }]);
    // KI-2026-10-30-b: the refusal is said, so the Where page does not word
    // it as "no such place".
    expect(refused.worldLimited).toBe(true);
    expect(autocomplete).toHaveBeenCalledTimes(1);
  });

  // KI-2026-10-30-b: a world that was asked and answered with nothing new is
  // not limited; one whose vendor failed is, like a refusal.
  it("says the world was not answered when the vendor fails, and not when it answers with nothing", async () => {
    currentUserId = `places-world-limited-${RUN}`;
    autocomplete.mockImplementationOnce(async () => []);
    expect(await searchBody(`Emptytown${RUN}`, true)).toEqual({ status: 200, places: [] });

    autocomplete.mockImplementationOnce(async () => {
      throw new Error("vendor down");
    });
    expect(await searchBody(`Failtown${RUN}`, true)).toEqual({ status: 200, places: [], worldLimited: true });
  });

  // KI-2026-10-30-c: the vendor matches "New York" by a word inside its name,
  // which the library's prefix index does not, so the library's row is not in
  // the list to claim it. The world row's name is looked up exactly, and the
  // place comes back as the library's, labelled, however it was typed.
  it("offers a library place the vendor matched mid-name as the library's, labelled", async () => {
    const word = `Yorkmid${RUN}`;
    const city = `New ${word}`;
    await publish(await saveDayAt([{ city, countryCode: "US" }]));
    const vendor = async () => [
      { id: `osm:relation:${word}`, name: city, detail: "New York, United States", countryCode: "US", lat: 40.7, lng: -74 },
      { id: `osm:relation:${word}-uk`, name: word, detail: "England, United Kingdom", countryCode: "GB", lat: 53.9, lng: -1.1 },
    ];
    autocomplete.mockImplementationOnce(vendor);

    const { places } = await search(word, true);
    expect(places).toEqual([
      { kind: "city", city, days: 1, hasPlaybooks: true },
      {
        kind: "world",
        id: `osm:relation:${word}-uk`,
        name: word,
        detail: "England, United Kingdom",
        countryCode: "GB",
        lat: 53.9,
        lng: -1.1,
        hasPlaybooks: false,
      },
    ]);
  });

  // The same for a country, matched by name and code as `notInLibrary` does:
  // `guinea` is not a prefix of "Papua New Guinea", which the vendor matches.
  it("offers a library country the vendor matched mid-name as the library's, labelled", async () => {
    await publish(await saveDayAt([{ city: `Port Moresby ${RUN}`, countryCode: "PG" }]));
    forgetCountrySearches();
    autocomplete.mockImplementationOnce(async () => [
      { id: "osm:relation:png", name: "Papua New Guinea", detail: "Oceania", countryCode: "PG", lat: -6.3, lng: 143.9 },
    ]);

    const { places } = await search(`Guinea${RUN}`, true);
    expect(places).toEqual([
      { kind: "country", countryCode: "PG", name: "Papua New Guinea", days: expect.any(Number), hasPlaybooks: true },
    ]);
  });

  // A library Paris must not hide every other Paris (PR 639's review). The
  // vendor's top-ranked namesake is taken as the library's own place; a second
  // namesake, with its own region line, is another place a trip can go to.
  it("keeps a world place that shares a library city's name but is another place", async () => {
    const city = `Paris${RUN}`;
    await publish(await saveDayAt([{ city, countryCode: "FR" }]));
    autocomplete.mockImplementationOnce(async () => [
      { id: `osm:relation:${city}-fr`, name: city, detail: "Île-de-France, France", countryCode: "FR", lat: 48.85, lng: 2.35 },
      { id: `osm:relation:${city}-tx`, name: city, detail: "Texas, United States", countryCode: "US", lat: 33.66, lng: -95.55 },
    ]);

    const { places } = await search(city, true);
    expect(places).toEqual([
      { kind: "city", city, days: 1, hasPlaybooks: true },
      {
        kind: "world",
        id: `osm:relation:${city}-tx`,
        name: city,
        detail: "Texas, United States",
        countryCode: "US",
        lat: 33.66,
        lng: -95.55,
        hasPlaybooks: false,
      },
    ]);
  });

  // A library country claims a world row by name AND code (PR 639's review):
  // the vendor ranking the US state first must not spend the country's claim,
  // or the state is hidden and the country is offered twice.
  it("keeps a world place that shares a library country's name but not its code", async () => {
    await publish(await saveDayAt([{ city: "Tbilisi", countryCode: "GE" }]));
    forgetCountrySearches();
    autocomplete.mockImplementationOnce(async () => [
      { id: "osm:relation:georgia-us", name: "Georgia", detail: "United States", countryCode: "US", lat: 32.68, lng: -83.22 },
      { id: "osm:relation:georgia-ge", name: "Georgia", detail: "Georgia", countryCode: "GE", lat: 41.68, lng: 44.03 },
    ]);

    const { places } = await search("Georgia", true);
    expect(places.filter((p) => p.kind !== "world")).toContainEqual(expect.objectContaining({ kind: "country", countryCode: "GE" }));
    expect(places.filter((p) => p.kind === "world").map((p) => p.id)).toEqual(["osm:relation:georgia-us"]);
  });

  // One vendor row that fits no `WorldPlaceMatch` (an empty name, a missing
  // coordinate) is dropped, so the library and the vendor's good rows still
  // reach the searcher rather than a 500 (PR 639's review).
  it("drops a malformed vendor row and still answers with the library and the good rows", async () => {
    const city = `Badrowcity${RUN}`;
    await publish(await saveDayAt([{ city, countryCode: "PT" }]));
    autocomplete.mockImplementationOnce(async () => [
      { id: "osm:node:empty-name", name: "", detail: "Nowhere", lat: 1, lng: 2 },
      { id: "osm:node:no-lat", name: `${city} Vale`, detail: "Nowhere", lat: Number.NaN, lng: 2 },
      { id: "osm:node:good", name: `${city} Heights`, detail: "Elsewhere", lat: 1, lng: 2 },
    ]);

    const { status, places } = await search(city, true);
    expect(status).toBe(200);
    expect(places).toEqual([
      { kind: "city", city, days: 1, hasPlaybooks: true },
      { kind: "world", id: "osm:node:good", name: `${city} Heights`, detail: "Elsewhere", lat: 1, lng: 2, hasPlaybooks: false },
    ]);
  });

  it("answers an empty or blank query with an empty list, not everything", async () => {
    expect(await search("")).toEqual({ status: 200, places: [] });
    expect(await search("   ")).toEqual({ status: 200, places: [] });
  });

  // The exit gate's box: "a country's day count equals the published days that
  // touch it, counted once per day however many of that country's cities the
  // day visits". Three stops in two Mexican cities, one of them twice, is one
  // day — a count of 3 (stop-hits) or 2 (city-hits) is the defect.
  it("counts a multi-city day once for its country", async () => {
    const before = await countryDays("Mexico", "MX");
    await publish(
      await saveDayAt([
        { city: "Mexico City", countryCode: "MX" },
        { city: "Puebla", countryCode: "MX" },
        { city: "Mexico City", countryCode: "MX" },
      ]),
    );
    expect(await countryDays("Mexico", "MX")).toBe(before + 1);

    await publish(await saveDayAt([{ city: "Oaxaca", countryCode: "MX" }]));
    expect(await countryDays("Mexico", "MX")).toBe(before + 2);
  });

  // The index is public, so only published, live, unmoderated days count — the
  // `searchCities` rule, plus moderation (D5).
  it("does not count a private day or a moderated one", async () => {
    const before = await countryDays("Monaco", "MC");
    await saveDayAt([{ city: "Monte Carlo", countryCode: "MC" }]); // left private
    expect(await countryDays("Monaco", "MC")).toBe(before);

    const moderated = await saveDayAt([{ city: "Monte Carlo", countryCode: "MC" }]);
    await publish(moderated);
    expect(await countryDays("Monaco", "MC")).toBe(before + 1);
    await db.update(savedDays).set({ moderatedAt: new Date() }).where(eq(savedDays.id, moderated));
    // That update writes straight to the table, bypassing the moderation
    // path that owns index invalidation — so drop both place memos here,
    // the way every service write does, or the next read answers from the
    // pre-moderation memo and this assertion fails.
    forgetCitySearches();
    forgetCountrySearches();
    expect(await countryDays("Monaco", "MC")).toBe(before);
  });

  // Matched on the name, never on the code (see `searchPlaces`): `mc` is not a
  // prefix of "Monaco", so it must not find Monaco.
  it("matches a country by its name's prefix, case-insensitively, and not by its code", async () => {
    await publish(await saveDayAt([{ city: "Monte Carlo", countryCode: "MC" }]));
    const country = (q: string) =>
      search(q).then((r) => r.places.filter((p) => p.kind === "country" && p.countryCode === "MC"));
    expect(await country("mona")).toEqual([{ kind: "country", countryCode: "MC", name: "Monaco", days: expect.any(Number), hasPlaybooks: true }]);
    expect(await country("mc")).toEqual([]);
  });

  // The collision link 7 is about. `Mexic` must offer the country and the city
  // as two DIFFERENT, labelled things — and choosing each must filter Discover
  // differently: the country's set holds a day the city's does not.
  it("offers the country Mexico and the city Mexico City for `Mexic`, and each filters Discover differently", async () => {
    const inTheCity = await saveDayAt([
      { city: "Mexico City", countryCode: "MX" },
      { city: "Puebla", countryCode: "MX" },
    ]);
    const elsewhereInMexico = await saveDayAt([{ city: "Oaxaca", countryCode: "MX" }]);
    await publish(inTheCity);
    await publish(elsewhereInMexico);

    const { status, places } = await search("Mexic");
    expect(status).toBe(200);
    const country = places.find((p) => p.kind === "country");
    const city = places.find((p) => p.kind === "city" && p.city === "Mexico City");
    expect(country).toMatchObject({ kind: "country", countryCode: "MX", name: "Mexico" });
    expect(city).toMatchObject({ kind: "city", city: "Mexico City" });
    // A country's days are a superset of its cities', so it leads the list.
    expect(places.indexOf(country!)).toBeLessThan(places.indexOf(city!));

    const byCity = await discover(`city=${encodeURIComponent("Mexico City")}`);
    const byCountry = await discover("country=MX");
    expect(byCity).toContain(inTheCity);
    expect(byCity).not.toContain(elsewhereInMexico);
    expect(byCountry).toContain(inTheCity);
    expect(byCountry).toContain(elsewhereInMexico);
  });

  it("puts an exact country name first", async () => {
    await publish(await saveDayAt([{ city: "Mexico City", countryCode: "MX" }]));
    const { places } = await search("mexico");
    expect(places[0]).toMatchObject({ kind: "country", countryCode: "MX" });
  });
});

describe("GET /api/playbooks?country=", () => {
  // Every other parameter's rule: an unusable value stops narrowing rather
  // than breaking the page. Measured against a fresh city so "stops narrowing"
  // has a set to compare with.
  it("uppercases a code and drops one that is not two letters", async () => {
    const city = `Guadalajara${RUN}`;
    const day = await saveDayAt([{ city, countryCode: "MX" }]);
    await publish(day);

    // Beside a city the day is NOT in, so a dropped `mx` would leave a filter
    // this day fails, rather than an unfiltered browse it would pass anyway.
    expect(await discover(`city=Nowhere${RUN}&country=mx`)).toContain(day);
    expect(await discover(`city=${city}&country=Mexico`)).toEqual(await discover(`city=${city}`));
  });

  // D7: a day matches ANY selected place, and each selected place it touches
  // counts one towards `matched_count`, whichever kind. Asking for one city and
  // two countries: a day across both countries scores two, a day in the city
  // scores one — so the two-country day leads, although the city day is newer
  // and would win the most-added tiebreak (`created_at desc`). A day touching
  // none of the three is not in the set at all. Belize and Guatemala because
  // no other test here publishes there; `scope=yours` keeps the set to this
  // author's days.
  it("ORs cities with countries and ranks by places matched across both kinds", async () => {
    const tag = `Tlaxcala${RUN}`;
    const twoCountries = await saveDayAt([
      { city: `Belmopan${RUN}`, countryCode: "BZ" },
      { city: `Flores${RUN}`, countryCode: "GT" },
    ]);
    const oneCity = await saveDayAt([{ city: tag, countryCode: "PE" }]);
    const neither = await saveDayAt([{ city: `Lima${RUN}`, countryCode: "PE" }]);
    for (const id of [twoCountries, oneCity, neither]) await publish(id);

    const ids = await discover(`city=${tag}&country=BZ&country=GT&scope=yours`);
    expect(ids).toEqual([twoCountries, oneCity]);
  });
});
