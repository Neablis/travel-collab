import { beforeEach, describe, expect, it } from "vitest";
import { tripDetailFixture } from "@tc/factories";
import { FIRST_DATA_OVERVIEW_ID, tripFirstDataFixture } from "@/test-support/tripFirstData";
import { seedFrom } from "@/lib/tripFirstData";
import { memoryAdapter, openDeviceStore, type StoreAdapter } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import { checkSaved } from "./readiness";

const TRIP = "11111111-1111-4111-8111-111111111111";
const view = tripKeys.pageView(TRIP, FIRST_DATA_OVERVIEW_ID);

/** A code set that is whole, holding `held` of the two files its list names. */
function codeSet(held: string[]): CacheStorage {
  const entries = new Map(held.map((path) => [path, ""]));
  entries.set("/offline-complete", "b1");
  entries.set("/offline-files.json", JSON.stringify({ build: "b1", files: ["/offline-trip", "/a.js"] }));
  const cache = { match: async (path: string) => (entries.has(path) ? new Response(entries.get(path)) : undefined) };
  return { keys: async () => ["caesura-code-b1"], open: async () => cache } as unknown as CacheStorage;
}
const whole = () => codeSet(["/offline-trip", "/a.js"]);

let adapter: StoreAdapter;

beforeEach(async () => {
  adapter = memoryAdapter();
  const store = await openDeviceStore("acct-a", adapter);
  const seed = seedFrom(tripFirstDataFixture({ trip: tripDetailFixture({ tripId: TRIP }) }));
  await store.write(tripKeys.detail(TRIP), seed.detail);
  await store.write(tripKeys.globals(TRIP), seed.globals);
  await store.write(tripKeys.access(TRIP), seed.access);
  await store.write(tripKeys.pages(TRIP), seed.pages);
  for (const page of seed.pages.pages) {
    await store.write(tripKeys.pageView(TRIP, page.id), { page: { ...seed.overview!, id: page.id }, publicToken: null, publishable: true });
  }
});

describe("checkSaved", () => {
  it("is nothing missing when every item reads back and every file is there", async () => {
    expect(await checkSaved(adapter, TRIP, whole())).toBeNull();
  });

  it("counts a listed page that is not there", async () => {
    await adapter.remove([view]);
    expect(await checkSaved(adapter, TRIP, whole())).toEqual({ trip: false, pages: 1, files: 0 });
  });

  it("says the trip is missing without its detail, or with one that no longer parses", async () => {
    await adapter.put({ key: tripKeys.detail(TRIP), value: { nonsense: true }, savedAt: 0, schemaVersion: 1 });
    expect(await checkSaved(adapter, TRIP, whole())).toEqual({ trip: true, pages: 0, files: 0 });
  });

  it("counts a code file the set has lost", async () => {
    expect(await checkSaved(adapter, TRIP, codeSet(["/offline-trip"]))).toEqual({ trip: false, pages: 0, files: 1 });
  });
});
