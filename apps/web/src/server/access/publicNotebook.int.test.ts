import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { newPageDoc, type PageNode } from "@tc/contracts";
import { executeTripCommand } from "../planning/commands";
import { executePageCommand } from "../planning/pageCommands";
import { getPage } from "../planning/pages";
import { getTripDetail } from "../planning/projections";
import { castVote, pollOnTrip } from "../polls/votes";
import { publicViewOf } from "./publicNotebook";

// The one place a stranger's poll counts are assembled (M58 decision 8):
// `publicViewOf` reads the shown polls' tallies and hands the page counts. The
// view's own unit test passes the tallies in by hand, so a wrong key or a
// missing trip filter here would show only in the browser.

const OWNER = `pubnb-owner-${randomUUID().slice(0, 8)}`;
const TODAY = new Date().toISOString().slice(0, 10);

async function seedTripWithPoll(pollId: string, hideWhenPublic = false) {
  const tripId = randomUUID();
  expect((await executeTripCommand({ type: "CreateTrip", tripId, name: "Public poll" }, OWNER)).ok).toBe(true);
  const pageId = randomUUID();
  const options = [{ id: "r", label: "Ramen" }, { id: "s", label: "Sushi" }];
  const poll = { type: "macro", attrs: { name: "poll", ...(hideWhenPublic ? { hideWhenPublic: true } : {}), params: { pollId, question: "Where to eat?", options } } };
  const paragraph = { type: "paragraph", content: [poll] };
  const created = await executePageCommand(
    { type: "CreatePage", tripId, pageId, title: "Notes", context: { tripId }, content: newPageDoc([paragraph as unknown as PageNode]) },
    OWNER,
  );
  expect(created.ok).toBe(true);
  return { tripId, pageId };
}

async function publicPollBlock(tripId: string, pageId: string) {
  const [trip, page] = [await getTripDetail(tripId), await getPage(pageId)];
  const view = await publicViewOf(trip!, page!);
  const paragraph = view.content[0] as unknown as { content: readonly { attrs: { outcome: unknown } }[] };
  return paragraph.content[0]!.attrs.outcome;
}

describe("publicViewOf, a poll", () => {
  it("hands a stranger this trip's counts for the poll, and none from another trip using its id", async () => {
    const pollId = randomUUID();
    const [mine, other] = [await seedTripWithPoll(pollId), await seedTripWithPoll(pollId)];
    for (const [tripId, user, option] of [[mine.tripId, "ann", "r"], [mine.tripId, "bob", "r"], [other.tripId, "cat", "s"]] as const) {
      const spec = (await pollOnTrip(tripId, pollId))!;
      expect(await castVote(tripId, user, spec, [option], TODAY)).toEqual({ ok: true });
    }
    expect(await publicPollBlock(mine.tripId, mine.pageId)).toMatchObject({
      status: "ok",
      rendered: { block: { kind: "poll", pollId: null, counts: { r: 2, s: 0 }, closed: false } },
    });
  });

  it("reads no tally for a poll hidden from the public page", async () => {
    const pollId = randomUUID();
    const hidden = await seedTripWithPoll(pollId, true);
    await castVote(hidden.tripId, "ann", (await pollOnTrip(hidden.tripId, pollId))!, ["r"], TODAY);
    expect(await publicPollBlock(hidden.tripId, hidden.pageId)).toEqual({ status: "not-shared" });
  });
});

// Stored by the version before totals were split by currency, and not edited since (KI-2026-09-24-p).
describe("publicViewOf, a trip stored with its currencies added together", () => {
  it("prints a sum per currency", async () => {
    const tripId = randomUUID();
    const pageId = randomUUID();
    const dayId = randomUUID();
    const run = async (command: object) => expect((await executeTripCommand({ tripId, ...command }, OWNER)).ok).toBe(true);
    await run({ type: "CreateTrip", name: "Mixed" });
    await run({ type: "AddDay", dayId });
    await run({ type: "AddActivity", activityId: randomUUID(), dayId, title: "Hotel", cost: { amountMinor: 2000, currency: "USD" } });
    await run({ type: "AddActivity", activityId: randomUUID(), dayId, title: "Tour", cost: { amountMinor: 5000, currency: "EUR" } });
    const rows = { type: "macro", attrs: { name: "day.rows", params: { dayId } } };
    const created = await executePageCommand(
      { type: "CreatePage", tripId, pageId, title: "Costs", context: { tripId }, content: newPageDoc([rows as unknown as PageNode]) },
      OWNER,
    );
    expect(created.ok).toBe(true);
    const detail = (await getTripDetail(tripId))!;
    const old = {
      ...detail, tripCostTotal: 7000, otherCosts: undefined,
      days: detail.days.map((day) => ({ ...day, costSubtotal: 7000, otherCosts: undefined })),
    };

    const shown = JSON.stringify((await publicViewOf(old, (await getPage(pageId))!)).content);
    expect(shown).toContain("$20.00 + €50.00");
    expect(shown).not.toContain("$70.00");
  });
});
