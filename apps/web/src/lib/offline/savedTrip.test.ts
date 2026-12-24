// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scenarios } from "@tc/factories";
import { memoryAdapter, SCHEMA_VERSION, type StoreAdapter } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import { readSavedTrip } from "./savedTrip";

const NOW = Date.parse("2027-06-01T12:00:00");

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
  it("reads the trip Home would show first of those kept", async () => {
    const read = await readSavedTrip(await copy({ id: ENDED, start: "2027-05-20" }, { id: SOON, start: "2027-06-03" }), NOW);
    expect(read).toMatchObject({ status: "trip", userId: "dev-alice", trip: { tripId: SOON, savedAt: 5 } });
  });

  it.each([
    ["no copy", async () => memoryAdapter()],
    ["only what waits to be sent", async () => {
      const adapter = await copy();
      await adapter.put({ key: "outbox:1", value: {}, savedAt: 0, schemaVersion: SCHEMA_VERSION });
      return adapter;
    }],
  ])("says nothing is saved with %s", async (_name, make) => {
    expect((await readSavedTrip(await make(), NOW)).status).toBe("none");
  });

  it("reads nothing out once nobody is signed in", async () => {
    document.cookie = "tc_signed_in=; Path=/; Max-Age=0";
    expect(await readSavedTrip(await copy({ id: SOON, start: "2027-06-03" }), NOW)).toEqual({ status: "none", userId: null });
  });

  it("says the copy could not be read, with the store's reason, rather than that nothing is saved", async () => {
    const adapter = await copy({ id: SOON, start: "2027-06-03" });
    adapter.keys = () => Promise.reject(new DOMException("tc-device did not answer in 5s (opening)", "TimeoutError"));
    expect(await readSavedTrip(adapter, NOW)).toEqual({
      status: "unreadable", userId: "dev-alice", reason: "TimeoutError: tc-device did not answer in 5s (opening)",
    });
  });

  it("says it could not be read when a trip is kept in a form this build does not parse", async () => {
    const adapter = await copy();
    await adapter.put({ key: tripKeys.detail(SOON), value: { nonsense: true }, savedAt: 0, schemaVersion: SCHEMA_VERSION });
    expect((await readSavedTrip(adapter, NOW)).status).toBe("unreadable");
  });
});
