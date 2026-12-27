import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { executeTripCommand } from "./commands";
import { db } from "./db/client";
import { getTripDetail } from "./projections";

// Migration 0084 brings the stored copy of a trip that switched currency before prices followed it to
// what its log now folds to. Production never rebuilds (KI-2026-09-05-j), so nothing else would, until
// somebody edits the trip.
const migration = readFileSync(
  fileURLToPath(new URL("../../drizzle/0084_relabel_prices_after_currency_switch.sql", import.meta.url)),
  "utf8",
);
const OWNER = "relabel-owner";
const run = async (command: object) => {
  const result = await executeTripCommand(command, OWNER);
  if (!result.ok) throw new Error(result.error.message);
};

async function pricedTrip(switches: string[]) {
  const [tripId, hotel, tour, late] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const stop = (activityId: string, currency: string) =>
    run({ type: "AddActivity", tripId, activityId, title: "Stop", cost: { amountMinor: 2000, currency } });
  await run({ type: "CreateTrip", tripId, name: "Rome" });
  await stop(hotel, "USD");
  await stop(tour, "GBP");
  await run({ type: "AddActivity", tripId, activityId: randomUUID(), title: "Free" });
  await run({ type: "SetTripBudget", tripId, budget: { amountMinor: 90000, currency: "USD" } });
  for (const currency of switches) await run({ type: "SetTripCurrency", tripId, currency });
  await stop(late, "USD");
  return { tripId, hotel, tour, late };
}

describe("migration 0084", () => {
  it("gives a stored trip the currencies its log folds to, and touches no other trip", async () => {
    const switched = await pricedTrip(["EUR", "JPY"]);
    const plain = await pricedTrip([]);
    const [wanted, untouched] = [await getTripDetail(switched.tripId), await getTripDetail(plain.tripId)];
    // As it was stored before the change: every price still as typed.
    await db.execute(sql`
      UPDATE trip_details SET doc = jsonb_set(jsonb_set(doc, ${`{activities,${switched.hotel},cost,currency}`}::text[], '"USD"'), '{budget,currency}', '"USD"')
      WHERE trip_id = ${switched.tripId}`);
    expect((await getTripDetail(switched.tripId))?.activities[switched.hotel]?.cost?.currency).toBe("USD");

    await db.execute(sql.raw(migration));
    await db.execute(sql.raw(migration));

    const stored = await getTripDetail(switched.tripId);
    expect(stored).toEqual(wanted);
    expect([switched.hotel, switched.tour, switched.late].map((id) => stored?.activities[id]?.cost?.currency)).toEqual(["JPY", "GBP", "USD"]);
    expect(stored?.budget).toEqual({ amountMinor: 90000, currency: "JPY" });
    expect(await getTripDetail(plain.tripId)).toEqual(untouched);
  });
});
