import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { foldEnvelopes, tripStatesEqual } from "@tc/domain";
import { executeTripCommand } from "./commands";
import { db } from "../db/client";
import { readStream } from "./eventStore";
import { getTripDetail } from "./projections";

// Migration 0084: a trip that switched currency before prices followed it gets the event it never had,
// and its stored copy the same currencies. Production never rebuilds (KI-2026-09-05-j).
const read = (name: string) => readFileSync(fileURLToPath(new URL(`../../../drizzle/${name}.sql`, import.meta.url)), "utf8");
const migration = read("0084_relabel_prices_after_currency_switch");
const again = read("0085_relabel_prices_edited_during_deploy");
const OWNER = "relabel-owner";
const usd = (amountMinor: number) => ({ amountMinor, currency: "USD" });
const eur = (amountMinor: number) => ({ amountMinor, currency: "EUR" });
const migrate = () => db.execute(sql.raw(migration));

async function trip() {
  const tripId = randomUUID();
  const run = async (command: object) => {
    const result = await executeTripCommand({ tripId, ...command }, OWNER);
    if (!result.ok) throw new Error(result.error.message);
  };
  await run({ type: "CreateTrip", name: "Rome" });
  return {
    tripId,
    run,
    async stop(cost?: { amountMinor: number; currency: string }) {
      const activityId = randomUUID();
      await run({ type: "AddActivity", activityId, title: "Stop", cost });
      return activityId;
    },
    // A switch, or its undo, as the log held it before: a currency, and no price named.
    async oldSwitch(currency: string) {
      await db.execute(sql`
        INSERT INTO events (stream_id, seq, type, version, payload, actor_id, occurred_at, batch_id, origin)
        SELECT stream_id, max(seq) + 1, 'TripCurrencySet', 1, jsonb_build_object('tripId', stream_id, 'currency', ${currency}::text),
          ${OWNER}, now(), gen_random_uuid(), '{"kind": "user"}' FROM events WHERE stream_id = ${tripId} GROUP BY stream_id`);
      await run({ type: "SetTripName", name: `Rome in ${currency}` });
    },
    log: () => readStream(db, tripId),
    async stored() {
      const detail = (await getTripDetail(tripId))!;
      return { detail, cost: (id: string) => detail.activities[id]?.cost };
    },
  };
}

describe("migration 0084", () => {
  it("moves what an old switch left behind, in the log and the stored copy, once", async () => {
    const t = await trip();
    const [hotel, tour, renamed, gone] = [await t.stop(usd(2000)), await t.stop({ amountMinor: 700, currency: "GBP" }), await t.stop(usd(900)), await t.stop(usd(100))];
    await t.stop();
    await t.run({ type: "SetTripBudget", budget: usd(90000) });
    await t.oldSwitch("EUR");
    // The editor sent the price with every save, so a rename wrote it again in dollars.
    await t.run({ type: "UpdateActivity", activityId: renamed, title: "Renamed", cost: usd(900) });
    const meant = await t.stop(usd(300));
    await t.run({ type: "RemoveActivity", activityId: gone });
    expect((await t.stored()).cost(hotel)).toEqual(usd(2000));
    const before = await t.log();

    await migrate();
    await migrate();

    const { detail, cost } = await t.stored();
    expect([hotel, tour, renamed, meant].map(cost)).toEqual([eur(2000), { amountMinor: 700, currency: "GBP" }, eur(900), usd(300)]);
    expect(detail.budget).toEqual(eur(90000));
    const log = await t.log();
    expect(log.slice(0, before.length)).toEqual(before);
    expect(log).toHaveLength(before.length + 1);
    const folded = foldEnvelopes(log)!;
    expect(folded.budget).toEqual(detail.budget);
    expect(Object.fromEntries(Object.entries(folded.activities).map(([id, a]) => [id, a.cost]))).toEqual(
      Object.fromEntries(Object.entries(detail.activities).map(([id, a]) => [id, a.cost])),
    );
    // The next command is taken as on any trip.
    await t.run({ type: "SetTripName", name: "Rome, later" });
    expect((await t.stored()).cost(hotel)).toEqual(eur(2000));
  });

  it("adds nothing to a trip whose old switch was taken back, or one that switched the new way", async () => {
    const back = await trip();
    const [own, tour] = [await back.stop(usd(2000)), await back.stop(eur(5000))];
    await back.oldSwitch("EUR");
    await back.run({ type: "UpdateActivity", activityId: tour, title: "Renamed", cost: eur(5000) });
    await back.oldSwitch("USD");
    const fresh = await trip();
    const priced = await fresh.stop(usd(2000));
    await fresh.run({ type: "SetTripCurrency", currency: "EUR" });
    const typed = await fresh.stop(usd(100));
    const states = [foldEnvelopes(await back.log())!, foldEnvelopes(await fresh.log())!];

    await migrate();

    expect(tripStatesEqual(foldEnvelopes(await back.log())!, states[0]!)).toBe(true);
    expect(tripStatesEqual(foldEnvelopes(await fresh.log())!, states[1]!)).toBe(true);
    expect([own, tour].map((await back.stored()).cost)).toEqual([usd(2000), eur(5000)]);
    expect([priced, typed].map((await fresh.stored()).cost)).toEqual([eur(2000), usd(100)]);
  });
});

describe("migration 0085", () => {
  it("moves what the old code wrote back after 0084, and adds nothing to a trip 0084 settled", async () => {
    const [edited, settled, late] = [await trip(), await trip(), await trip()];
    const [hotel, other, priced] = [await edited.stop(usd(2000)), await settled.stop(usd(2000)), await late.stop(usd(900))];
    await edited.oldSwitch("EUR");
    await settled.oldSwitch("EUR");
    await migrate();
    // The old code still held the price in dollars, and sent it with the rename.
    await edited.run({ type: "UpdateActivity", activityId: hotel, title: "Renamed", cost: usd(2000) });
    await late.oldSwitch("EUR");
    const [editedLog, settledLog] = [await edited.log(), await settled.log()];

    await db.execute(sql.raw(again));

    expect((await edited.stored()).cost(hotel)).toEqual(eur(2000));
    expect(foldEnvelopes(await edited.log())!.activities[hotel]?.cost).toEqual(eur(2000));
    expect(await edited.log()).toHaveLength(editedLog.length + 1);
    expect(await settled.log()).toEqual(settledLog);
    expect((await settled.stored()).cost(other)).toEqual(eur(2000));
    expect((await late.stored()).cost(priced)).toEqual(eur(900));
  });

  it("leaves a trip as it is where somebody undid what 0084 did", async () => {
    const t = await trip();
    const hotel = await t.stop(usd(2000));
    await t.oldSwitch("EUR");
    await migrate();
    await t.run({ type: "UndoLastChange" });
    expect((await t.stored()).cost(hotel)).toEqual(usd(2000));
    const before = await t.log();

    await db.execute(sql.raw(again));

    expect(await t.log()).toEqual(before);
    expect((await t.stored()).cost(hotel)).toEqual(usd(2000));
  });
});
