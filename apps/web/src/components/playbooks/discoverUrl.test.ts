import { describe, expect, it } from "vitest";
import { DISCOVER_URL_DEFAULTS, discoverQueryString, parseDiscoverQuery, parseDiscoverUrl } from "./discoverUrl";

const fromQuery = (query: string) =>
  parseDiscoverUrl(
    Object.fromEntries(
      [...new URLSearchParams(query).keys()].map((key) => [key, new URLSearchParams(query).getAll(key)]),
    ),
  );

describe("Discover's state as a URL", () => {
  // The round trip is the property the page relies on: what the screen writes
  // after a change is exactly what a reload of that URL seeds it with.
  it("reads back what it writes", () => {
    const state = {
      cities: ["Kyoto", "Mexico City"],
      countries: ["MX", "JP"],
      scope: "yours" as const,
      sort: "highest-rated" as const,
      lengths: ["one" as const, "four-six" as const],
      rating: "4.5" as const,
      tags: ["nightlife" as const, "beach" as const],
      visibility: "private" as const,
      after: "0b0c3e5e-8f8a-4c39-9f64-2d1f1c1b9a77",
    };
    expect(fromQuery(discoverQueryString(state))).toEqual(state);
  });

  it("writes nothing for an untouched Discover", () => {
    expect(discoverQueryString(DISCOVER_URL_DEFAULTS)).toBe("");
  });

  // M61 decision 7: `top` is the default, so the old implicit default, a
  // `?sort=most-added` link, has to be spelled out and still read as itself.
  it("defaults to top, and a most-added link still asks for most-added", () => {
    expect(DISCOVER_URL_DEFAULTS.sort).toBe("top");
    expect(fromQuery("").sort).toBe("top");
    expect(fromQuery("sort=most-added").sort).toBe("most-added");
    expect(discoverQueryString({ ...DISCOVER_URL_DEFAULTS, sort: "most-added" })).toBe("sort=most-added");
  });

  // The place page (`placeCanonical`) canonicalises only a link that differs
  // from these defaults in no field but its places; a most-added link does.
  it("reads a most-added link as asking for something, so it stays off the place page", () => {
    // The page's own test, over the fields it compares (everything but the places).
    const asks = (query: string) => {
      return discoverQueryString({ ...fromQuery(query), cities: [], countries: [] }) !== "";
    };
    expect(asks("city=Kyoto&sort=most-added")).toBe(true);
    expect(asks("city=Kyoto")).toBe(false);
  });

  // A hand-edited or stale URL falls back per field rather than failing the
  // page — and a country code is normalised to the stored upper case.
  it("drops what it cannot read and keeps the rest", () => {
    expect(fromQuery("sort=best&rating=5&country=jp&country=Japan&city=Kyoto")).toEqual({
      ...DISCOVER_URL_DEFAULTS,
      cities: ["Kyoto"],
      countries: ["JP"],
    });
  });

  // ADR-070 §2 and §4: Ticketed and Lodging are tags no description names, so
  // neither is a filter value, and a hand-typed one asks for nothing.
  it("reads no tag filter from a tag that has no page", () => {
    expect(fromQuery("tag=ticketed").tags).toEqual([]);
    expect(fromQuery("tag=lodging").tags).toEqual([]);
    expect(fromQuery("tag=beach").tags).toEqual(["beach"]);
  });

  // A link saved when each took one value still means what it did, and the
  // same picks in any order are one URL, which is also one cache key.
  it("reads several tags and lengths, in one order whatever the link's", () => {
    expect(fromQuery("length=any&tag=any")).toEqual(DISCOVER_URL_DEFAULTS);
    expect(discoverQueryString(fromQuery("length=four-six&length=one&length=one"))).toBe("length=one&length=four-six");
    expect(discoverQueryString(fromQuery("tag=beach&tag=meal"))).toBe(discoverQueryString(fromQuery("tag=meal&tag=beach")));
    expect(fromQuery("tag=beach&tag=meal").tags).toHaveLength(2);
  });

  // Yours' public / private question rides the URL, so a reload or a back
  // link lands on the same half of Yours; a value it does not know asks nothing.
  it("reads the public / private question, and nothing from a value it does not know", () => {
    expect(fromQuery("scope=yours&visibility=private").visibility).toBe("private");
    expect(fromQuery("scope=yours&visibility=secret").visibility).toBe("all");
    expect(discoverQueryString({ ...DISCOVER_URL_DEFAULTS, visibility: "all" })).toBe("");
  });

  // The route trims and dedupes; the page seeds the server's first search from
  // this parse, so it must agree or the wrong list hydrates and stays.
  it("trims, drops blanks and dedupes cities as the API does", () => {
    expect(fromQuery("city=%20Kyoto&city=Kyoto&city=%20&city=Osaka").cities).toEqual(["Kyoto", "Osaka"]);
  });

  // CodeRabbit, PR #297: a padded `?country=%20jp` was dropped here and kept by
  // the API, so the server's first paint was unfiltered.
  it("trims and dedupes countries as the API does", () => {
    expect(fromQuery("country=%20jp%20").countries).toEqual(["JP"]);
    expect(fromQuery("country=jp&country=JP&country=pt").countries).toEqual(["JP", "PT"]);
  });

  // A back link's `?discover=` is a query anyone can paste (CodeQL, PR 628).
  it("reads a raw query, repeated cities kept, and no name it does not know", () => {
    expect(parseDiscoverQuery("?city=Kyoto&city=Uji&scope=yours")).toEqual({
      ...DISCOVER_URL_DEFAULTS,
      cities: ["Kyoto", "Uji"],
      scope: "yours",
    });
    const polluted = parseDiscoverQuery("__proto__=x&constructor=y&toString=z&scope=saved");
    expect(polluted.scope).toBe("saved");
    // Exactly the state's own fields: no name the query chose became a key.
    expect(Object.keys(polluted).sort()).toEqual(Object.keys(DISCOVER_URL_DEFAULTS).sort());
    expect(Object.getPrototypeOf(polluted)).toBe(Object.prototype);
  });
});
