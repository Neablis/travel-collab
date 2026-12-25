// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scenarios } from "@tc/factories";
import { writeSavedRecord } from "@/lib/offline/status";
import { memoryAdapter, SCHEMA_VERSION, type StoreAdapter } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import { readSavedTrip } from "./savedTrip";

/** Records which trip is whole, and which is being saved. */
const record = (adapter: StoreAdapter, target: string | null, tripId: string | null = target, confirmedAt: number | null = null) =>
  writeSavedRecord(adapter, { target, tripId, confirmedAt, missing: null }, "dev-alice");

async function copy(...trips: { id: string; start: string }[]): Promise<StoreAdapter> {
  const adapter = memoryAdapter();
  await adapter.setAccount("dev-alice");
  for (const { id, start } of trips) {
    const built = scenarios.threeDayTrip({ tripId: id });
    const days = built.days.map((day, i) => ({ ...day, date: `${start.slice(0, 8)}${String(Number(start.slice(8)) + i).padStart(2, "0")}` }));
    const detail = { ...built, days };
    await adapter.put({ key: tripKeys.detail(id), value: detail, savedAt: 5, schemaVersion: SCHEMA_VERSION });
  }
  return adapter;
}

const ENDED = "00000000-0000-4000-8000-000000000001";
const SOON = "00000000-0000-4000-8000-000000000002";

beforeEach(() => void (document.cookie = "tc_signed_in=1; Path=/"));
afterEach(() => void (document.cookie = "tc_signed_in=; Path=/; Max-Age=0"));

describe("readSavedTrip", () => {
  // With no signal the day may name a trip that never reached the phone.
  it("reads the trip recorded as whole, not the one Home would show first, with the age the server confirmed", async () => {
    const adapter = await copy({ id: ENDED, start: "2027-05-20" }, { id: SOON, start: "2027-06-03" });
    await record(adapter, SOON, ENDED, 9);
    expect(await readSavedTrip(adapter)).toMatchObject({ status: "trip", userId: "dev-alice", trip: { tripId: ENDED, savedAt: 9, pagesKept: false } });
  });

  it("reads what there is of the trip being saved, with none whole yet", async () => {
    const adapter = await copy({ id: SOON, start: "2027-06-03" });
    await record(adapter, SOON, null);
    expect(await readSavedTrip(adapter)).toMatchObject({ status: "trip", trip: { tripId: SOON, savedAt: 5 } });
  });

  it.each([
    ["no copy", async () => memoryAdapter()],
    ["only what waits to be sent", async () => {
      const adapter = await copy();
      await adapter.put({ key: "outbox:1", value: {}, savedAt: 0, schemaVersion: SCHEMA_VERSION });
      return adapter;
    }],
  ])("says nothing is saved with %s", async (_name, make) => {
    expect((await readSavedTrip(await make())).status).toBe("none");
  });

  it("reads nothing out once nobody is signed in", async () => {
    document.cookie = "tc_signed_in=; Path=/; Max-Age=0";
    expect(await readSavedTrip(await copy({ id: SOON, start: "2027-06-03" }))).toEqual({ status: "none", userId: null });
  });

  it("says the copy could not be read, rather than that nothing is saved", async () => {
    const adapter = await copy({ id: SOON, start: "2027-06-03" });
    await record(adapter, SOON);
    adapter.get = () => Promise.reject(new DOMException("tc-device did not answer in 5s (opening)", "TimeoutError"));
    expect(await readSavedTrip(adapter)).toEqual({ status: "unreadable", userId: "dev-alice" });
  });

  it("says it could not be read when a trip is kept in a form this build does not parse", async () => {
    const adapter = await copy();
    await record(adapter, SOON);
    await adapter.put({ key: tripKeys.detail(SOON), value: { nonsense: true }, savedAt: 0, schemaVersion: SCHEMA_VERSION });
    expect((await readSavedTrip(adapter)).status).toBe("unreadable");
  });

  // PR 916 review: with nothing whole yet the copy being saved is shown, which is not a saved trip.
  it.each([
    ["no trip was ever whole", null, null, true],
    ["the whole one has since lost pages", SOON, { trip: false, pages: 2, files: 0 }, true],
    ["only the app's files are short", SOON, { trip: false, pages: 0, files: 1 }, false],
  ] as const)("says whether the copy is incomplete when %s", async (_name, tripId, missing, incomplete) => {
    const adapter = await copy({ id: SOON, start: "2027-06-03" });
    await writeSavedRecord(adapter, { target: SOON, tripId, confirmedAt: tripId && 9, missing }, "dev-alice");
    expect(await readSavedTrip(adapter)).toMatchObject({ status: "trip", trip: { incomplete } });
  });
});
