import { afterEach, describe, expect, it, vi } from "vitest";
import type { Metadata } from "next";
import type { SavedDay } from "@tc/contracts";
import type { SharedDayView } from "@/lib/sharedDayView";
import { MIN_INDEXED_PLACE_DAYS } from "@/lib/playbookUrls";
import { NOINDEX_FOLLOW } from "@/lib/siteMetadata";

const dayPageViewMock = vi.fn();
const authMock = vi.fn(async () => ({ user: { id: "dev-reader" } }));
vi.mock("@/server/identity/auth", () => ({ auth: () => authMock() }));
// A place nobody published in, unless a test says otherwise.
const placeForMock = vi.fn(async (..._a: unknown[]): Promise<unknown> => null);
vi.mock("@/server/library/publicLibrary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/library/publicLibrary")>()),
  dayPageView: (...a: unknown[]) => dayPageViewMock(...a),
  placeFor: (...a: unknown[]) => placeForMock(...a),
}));

import { metadata as boardMetadata } from "./board/page";
import { generateMetadata as dayMetadata } from "./day/[savedDayId]/page";
import { generateMetadata as discoverMetadata } from "./(discover)/page";
import { generateMetadata as profileMetadata } from "./profile/[userId]/page";

// Spec 2026-10-02 §2.7, "Link previews": which card each Playbooks page points
// og:image at. The `meta` routes are stubbed — what they answer is
// `app/api/og/playbooks/routes.int.test.ts`. The day page asks no route: it
// reads the day itself, and that read is stubbed instead.

const DAY_ID = "aa000000-0000-4000-8000-000000000001";
const DAY: SavedDay = {
  savedDayId: DAY_ID,
  ownerId: "dev-alice",
  name: "Castle and canals",
  stops: [],
  dayCount: 2,
  cities: ["Osaka", "Kyoto"],
  visibility: "public",
  authorKind: "human",
  adds: 0,
  sourceTripId: "00000000-0000-4000-8000-00000000f000",
  sourceTripName: "Japan",
  createdAt: "2026-08-04T00:00:00.000Z",
  version: 1,
  summary: null,
};

const SITE_IMAGE = "/opengraph-image.png";
const PLAYBOOKS_IMAGE = "/api/og/playbooks";

function stubMeta(response: Response | Error) {
  const fetchMock = vi.fn(async (_url: URL | string) => {
    if (response instanceof Error) throw response;
    return response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function ogImageUrls(metadata: Metadata): string[] {
  const images = metadata.openGraph?.images;
  const list = images === undefined ? [] : Array.isArray(images) ? images : [images];
  return list.map((image) => (typeof image === "string" || image instanceof URL ? String(image) : String(image.url)));
}

// The live copy unless a test says otherwise: the one that reads the query and
// the session, as every one of these pages did before the cached copy existed.
// The cached copy is the same page handed `copy` by its route (`[copy]`).
const LIVE = {} as const;
const as = (copy?: string) => (copy === undefined ? LIVE : { copy });

const discover = (params: Record<string, string | string[]>, copy?: string) =>
  discoverMetadata({ params: Promise.resolve(as(copy)), searchParams: Promise.resolve(params) });

afterEach(() => {
  vi.unstubAllGlobals();
  authMock.mockClear();
  dayPageViewMock.mockReset();
  placeForMock.mockReset();
});

describe("/playbooks metadata", () => {
  it("points og:image at one city's card for exactly one ?city=", async () => {
    const fetchMock = stubMeta(Response.json({ title: "Kyoto playbooks", description: "7 days" }));

    const metadata = await discover({ city: "Kyoto", sort: "newest" });

    expect(ogImageUrls(metadata)).toEqual(["/api/og/playbooks/city/Kyoto", SITE_IMAGE]);
    expect(metadata.openGraph?.title).toBe("Kyoto playbooks");
    // M53 static-copy PROPOSAL: the tab keeps the page's own words, not the
    // card's, so a city card still leaves the proposed Playbooks title.
    expect(metadata.title).toBe("Days from real trips, ready to borrow");
    expect(String(fetchMock.mock.calls[0]?.[0])).toMatch(/\/api\/og\/playbooks\/city\/Kyoto\/meta$/);
  });

  it("encodes the city into one path segment", async () => {
    stubMeta(Response.json({ title: "São Paulo playbooks", description: "2 days" }));

    const metadata = await discover({ city: "São Paulo/x" });

    expect(ogImageUrls(metadata)[0]).toBe("/api/og/playbooks/city/S%C3%A3o%20Paulo%2Fx");
  });

  it.each([
    ["no city", {}],
    ["two cities", { city: ["Kyoto", "Osaka"] }],
    ["a city and a country", { city: "Kyoto", country: "JP" }],
  ])("keeps the static Playbooks card, and asks nothing, for %s", async (_case, params) => {
    const fetchMock = stubMeta(new Error("must not be called"));

    const metadata = await discover(params);

    expect(ogImageUrls(metadata)).toEqual([PLAYBOOKS_IMAGE, SITE_IMAGE]);
    // M53 static-copy PROPOSAL (the words in `page.tsx`'s PLAYBOOKS_PROPOSAL):
    // the generic card no longer says "Playbooks on Caesura".
    expect(metadata.openGraph?.title).toBe("Days from real trips, ready to borrow");
    expect(metadata.title).toBe("Days from real trips, ready to borrow");
    expect(metadata.openGraph?.url).toBe("/playbooks");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back to the static Playbooks card when the city lookup fails", async () => {
    stubMeta(new Error("connection refused"));

    expect(ogImageUrls(await discover({ city: "Kyoto" }))).toEqual([PLAYBOOKS_IMAGE, SITE_IMAGE]);
  });
});

describe("/playbooks canonical", () => {
  // The place each search would be canonical to, when it is that place alone.
  const place = (kind: "city" | "country", slug: string, days: number) => ({
    kind,
    slug,
    name: slug,
    cities: [],
    countries: [],
    days,
  });

  it.each([
    ["one city", { city: "Kyoto" }, place("city", "kyoto", MIN_INDEXED_PLACE_DAYS), "/playbooks/city/kyoto"],
    ["one country", { country: "jp" }, place("country", "japan", MIN_INDEXED_PLACE_DAYS), "/playbooks/country/japan"],
  ])("is the place's page for %s, when that page is indexed", async (_case, params, found, canonical) => {
    stubMeta(new Error("no card needed"));
    placeForMock.mockResolvedValue(found);

    const metadata = await discover(params);

    expect(placeForMock).toHaveBeenCalledWith(found.kind, found.slug);
    expect(metadata.alternates?.canonical).toBe(canonical);
    // M53: og:url matches the canonical on the page that has one.
    expect(metadata.openGraph?.url).toBe(canonical);
  });

  // A canonical naming a `noindex` page, or a 404, would hand a crawler
  // nothing to index for either URL.
  it.each([
    ["a city below the threshold", place("city", "kyoto", MIN_INDEXED_PLACE_DAYS - 1)],
    ["a city with no page", null],
  ])("is Discover for %s", async (_case, found) => {
    stubMeta(new Error("no card needed"));
    placeForMock.mockResolvedValue(found);

    expect((await discover({ city: "Kyoto" })).alternates?.canonical).toBe("/playbooks");
  });

  it.each([
    ["no place", {}],
    ["two cities", { city: ["Kyoto", "Osaka"] }],
    ["a city and a country", { city: "Kyoto", country: "JP" }],
    ["a city and a sort", { city: "Kyoto", sort: "newest" }],
    ["a country and a rating", { country: "JP", rating: "4" }],
  ])("is Discover, and asks for no place, for %s", async (_case, params) => {
    stubMeta(new Error("no card needed"));
    placeForMock.mockResolvedValue(place("city", "kyoto", MIN_INDEXED_PLACE_DAYS));

    const metadata = await discover(params);
    expect(metadata.alternates?.canonical).toBe("/playbooks");
    expect(metadata.openGraph?.url).toBe("/playbooks");
    expect(placeForMock).not.toHaveBeenCalled();
  });

  // M42 part 5: a page after the first starts at a card, and the ranking
  // moves, so it is neither indexed nor folded into page one by a canonical.
  it("leaves a later page out of the index, with no canonical, and its links followed", async () => {
    stubMeta(new Error("no card needed"));
    placeForMock.mockResolvedValue(place("city", "kyoto", MIN_INDEXED_PLACE_DAYS));

    const metadata = await discover({ city: "Kyoto", after: DAY_ID });

    expect(metadata.robots).toEqual(NOINDEX_FOLLOW);
    expect(metadata.alternates?.canonical).toBeUndefined();
  });
});

describe("/playbooks/day/<slug>-<id> metadata", () => {
  // The day page reads in-process (SEO pass, D5); the read itself is covered
  // through `api/saved-days/[savedDayId]/route.int.test.ts`,
  // `server/sharedDayView.test.ts` and `server/publicLibrary.int.test.ts`.
  // Here: what the <head> says about each answer.
  const view = (over: { day?: Partial<SavedDay>; moderation?: SharedDayView["moderation"] } = {}) => ({
    view: {
      day: { ...DAY, ...over.day },
      isAuthor: false,
      author: { userId: "dev-alice", displayName: "Alice C.", playbooksShared: 1, adds: 0, reviewsReceived: 0, averageRating: null },
      pinning: false,
      publishedAt: null,
      moderation: over.moderation ?? null,
      cover: null,
      description: null,
      tags: [],
      namedTags: [],
      linkedTags: [],
    } satisfies SharedDayView,
    rating: { rating: null, reviewCount: 0 },
  });
  const head = (segment: string = DAY_ID) => dayMetadata({ params: Promise.resolve({ savedDayId: segment }) });

  it("names the tab for the day and its first city, the card for the day alone", async () => {
    dayPageViewMock.mockResolvedValue(view());

    const metadata = await head(`an-old-name-${DAY_ID}`);

    expect(dayPageViewMock).toHaveBeenCalledWith(DAY_ID, "dev-reader");
    expect(metadata.title).toBe("Castle and canals · Osaka");
    expect(metadata.openGraph?.title).toBe("Castle and canals");
    expect(ogImageUrls(metadata)).toEqual([`/api/og/playbooks/day/${DAY_ID}`, SITE_IMAGE]);
    // The canonical is built from the day, not from the segment asked for.
    expect(metadata.alternates?.canonical).toBe(`/playbooks/day/castle-and-canals-${DAY_ID}`);
    expect(metadata.robots).toBeUndefined();
  });

  it("describes it with the facts line, or the author's summary when there is one", async () => {
    dayPageViewMock.mockResolvedValue(view());
    expect((await head()).description).toBe("Osaka, Kyoto · 2 days · 0 stops · by Alice C.");

    dayPageViewMock.mockResolvedValue(view({ day: { summary: "Moats, then boats." } }));
    expect((await head()).description).toBe("Moats, then boats.");
  });

  it("leaves the city out of the tab for a day that names none", async () => {
    dayPageViewMock.mockResolvedValue(view({ day: { cities: [] } }));
    expect((await head()).title).toBe("Castle and canals");
  });

  it.each([
    ["the author's own private day", { day: { visibility: "private" as const } }],
    ["a published day an operator hid, on its author's read", { moderation: { moderatedAt: "2026-09-23T00:00:00.000Z", moderationNote: null } }],
  ])("keeps %s out of the index", async (_case, over) => {
    dayPageViewMock.mockResolvedValue(view(over));
    expect((await head()).robots).toEqual({ index: false, follow: false });
  });

  it("gives every miss the one generic card, and reads nothing for a segment with no id", async () => {
    dayPageViewMock.mockResolvedValue(null);

    const unreadable = await head(`castle-and-canals-${DAY_ID}`);
    const junk = await head("not-a-day");

    expect(unreadable).toEqual(junk);
    expect(ogImageUrls(junk)).toEqual([PLAYBOOKS_IMAGE, SITE_IMAGE]);
    expect(junk.title).toBe("A playbook");
    expect(dayPageViewMock).toHaveBeenCalledTimes(1);
  });
});

describe("/playbooks/profile/<id> metadata", () => {
  // Copilot, PR #293: the one playbook page whose mapping had no test.
  it("points og:image at the profile's card, asking its meta, keeping the page's own tab title", async () => {
    const fetchMock = stubMeta(Response.json({ title: "Traveler a1b2c3's playbooks", description: "3 playbooks" }));

    const metadata = await profileMetadata({ params: Promise.resolve({ ...LIVE, userId: "dev-alice" }) });

    expect(ogImageUrls(metadata)).toEqual(["/api/og/playbooks/profile/dev-alice", SITE_IMAGE]);
    expect(String(fetchMock.mock.calls[0]?.[0])).toMatch(/\/api\/og\/playbooks\/profile\/dev-alice\/meta$/);
    expect(metadata.openGraph?.title).toBe("Traveler a1b2c3's playbooks");
    expect(metadata.title).toBe("A traveler's playbooks");
    // Out of the index but followed, on its own path. Asserted here because a
    // preview's site-wide noindex hides the route's own value from e2e (Copilot, PR #295).
    expect(metadata.robots).toEqual(NOINDEX_FOLLOW);
    expect(metadata.alternates?.canonical).toBe("/playbooks/profile/dev-alice");
  });

  it("decodes the id as the page body does, then encodes it into one path segment", async () => {
    stubMeta(Response.json({ title: "x", description: "y" }));

    const metadata = await profileMetadata({ params: Promise.resolve({ ...LIVE, userId: "a%2Fb" }) });

    expect(ogImageUrls(metadata)[0]).toBe("/api/og/playbooks/profile/a%2Fb");
  });

  it("falls back to the static Playbooks card when the lookup fails", async () => {
    stubMeta(new Error("connection refused"));

    const metadata = await profileMetadata({ params: Promise.resolve({ ...LIVE, userId: "dev-alice" }) });

    expect(ogImageUrls(metadata)).toEqual([PLAYBOOKS_IMAGE, SITE_IMAGE]);
    expect(metadata.title).toBe("A traveler's playbooks");
  });
});

describe("/playbooks/board metadata", () => {
  it("points og:image at the board's static card", () => {
    expect(ogImageUrls(boardMetadata)).toEqual([`${PLAYBOOKS_IMAGE}?board=1`, SITE_IMAGE]);
    expect(boardMetadata.openGraph?.title).toBe("Who shares the most");
    expect(boardMetadata.robots).toEqual(NOINDEX_FOLLOW);
    expect(boardMetadata.alternates?.canonical).toBe("/playbooks/board");
  });
});

// The copy `proxy.ts` sends a reader with no session and no query to
// (`lib/playbooksReader.ts`). It renders in ISR mode, so it must ask nobody who
// is reading and read no query: either one fails the render there
// (`DYNAMIC_SERVER_USAGE`, a 500; ADR-077). So these say what it reads.
describe("the cached copy", () => {
  const dayHead = (copy: string) => dayMetadata({ params: Promise.resolve({ copy, savedDayId: DAY_ID }) });

  it("reads the day as nobody, never asking for a session", async () => {
    dayPageViewMock.mockResolvedValue(null);

    await dayHead("cached");

    expect(authMock).not.toHaveBeenCalled();
    expect(dayPageViewMock).toHaveBeenCalledWith(DAY_ID, null);
  });

  it("reads Discover's query only in the live copy", async () => {
    stubMeta(new Error("no card needed"));
    placeForMock.mockResolvedValue({ kind: "city", slug: "kyoto", name: "Kyoto", cities: [], countries: [], days: MIN_INDEXED_PLACE_DAYS });

    const cached = await discover({ city: "Kyoto" }, "cached");

    expect(placeForMock).not.toHaveBeenCalled();
    expect(cached.alternates?.canonical).toBe("/playbooks");
    expect((await discover({ city: "Kyoto" })).alternates?.canonical).toBe("/playbooks/city/kyoto");
  });

  it("is a 404 under any copy proxy.ts does not write", async () => {
    await expect(dayHead("live")).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404/);
    expect(dayPageViewMock).not.toHaveBeenCalled();
  });
});

// A tag's page lists the days a description names it in and `?tag=` the days
// whose card shows it, so one is no canonical for the other (ADR-070 §4).
describe("Discover's canonical", () => {
  it("is the place's page for a place alone, and its own once a tag is asked for", async () => {
    placeForMock.mockResolvedValue({ kind: "city", slug: "kyoto", name: "Kyoto", days: MIN_INDEXED_PLACE_DAYS });
    stubMeta(new Response("{}", { status: 404 }));
    const canonical = async (query: Record<string, string | string[]>) => (await discover(query)).alternates?.canonical;
    expect(await canonical({ city: "Kyoto" })).toBe("/playbooks/city/kyoto");
    expect(await canonical({ city: "Kyoto", tag: "meal" })).toBe("/playbooks");
    expect(await canonical({ tag: "meal" })).toBe("/playbooks");
    placeForMock.mockResolvedValue(null);
  });
});
