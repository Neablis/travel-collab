import { describe, expect, it } from "vitest";
import type { Guest, Money, TripDetail } from "@tc/contracts";
import { tripDetailFactory } from "@tc/factories";
import { renderMacro } from "../../registry";
import type { Rendered, WidgetContext } from "../../registry-types";
import { personNames } from "./balances";

// "Who owes what" and "What one person is in for" (M19 part 2). The split itself
// is `balances` in `@tc/contracts`, property-tested there; what is tested here
// is what the widgets add — names instead of ids, the rows and the sentence,
// the trip's currency only, the filters, and that the two cannot disagree.

const MEMBERS = ["u-ana", "u-ben", "u-cy"];
const PEOPLE = { "u-ana": "Ana", "u-ben": "Ben", "u-cy": "Cy" };
const usd = (amountMinor: number): Money => ({ amountMinor, currency: "USD" });

/** Two dated days of two stops, nothing priced, three members, in USD. */
function tripOf(): TripDetail {
  const trip = tripDetailFactory.build(
    { members: MEMBERS.map((userId, i) => ({ userId, role: i === 0 ? "owner" : "editor" })) },
    { transient: { dayCount: 2, activitiesPerDay: 2, unscheduledCount: 0 } },
  );
  trip.currency = "USD";
  return trip;
}

/** Price stop `slot` of day `day`, and say who is in it and who booked it. */
function price(trip: TripDetail, day: number, slot: number, cost: Money | null, participants: string[], bookedBy: string | null) {
  const id = trip.days[day]!.activityIds[slot]!;
  trip.activities[id] = { ...trip.activities[id]!, cost, participants, bookedBy };
}

/** Mark one member as not travelling (travellers spec D1), as the access overlay would. */
function notTravelling(trip: TripDetail, userId: string): TripDetail {
  trip.members = trip.members.map((m) => (m.userId === userId ? { ...m, travelling: false } : m));
  return trip;
}

/** A guest record, as `listGuests` would hand it to `personNames`. */
function guestOf(guestId: string, name: string): Guest {
  return {
    guestId,
    tripId: "t",
    name,
    travelling: true,
    linkedUserId: null,
    createdBy: "u-ana",
    createdAt: new Date().toISOString(),
  };
}

const ctx = (trip: TripDetail | undefined, people: WidgetContext["people"] = PEOPLE, guests?: Guest[]): WidgetContext => ({
  trip, page: { tripId: trip?.tripId ?? "t" }, user: null, globals: null, today: null, people, guests: guests ?? null,
});

/** The table as plain strings, row by row: lead, then each cell's text. */
function tableOf(trip: TripDetail, params: Record<string, unknown> = {}, people?: WidgetContext["people"], guests?: Guest[]): string[][] {
  const outcome = renderMacro(ctx(trip, people, guests), "cost.balances", params);
  if (outcome.status !== "ok" || outcome.rendered.kind !== "rows") throw new Error(`expected rows, got ${JSON.stringify(outcome)}`);
  return outcome.rendered.rows.map((row) => [row.lead.map((s) => s.text).join(""), ...row.cells.map((c) => c.map((s) => s.text).join(""))]);
}

const said = (rendered: Rendered) => (rendered.kind === "inline" ? rendered.segs.map((s) => s.text).join("") : "");

function sentenceOf(trip: TripDetail, who: string, params: Record<string, unknown> = {}, guests?: Guest[]): string {
  const outcome = renderMacro(ctx(trip, undefined, guests), "person.share", { who, ...params });
  if (outcome.status !== "ok") throw new Error(`expected a sentence, got ${JSON.stringify(outcome)}`);
  return said(outcome.rendered);
}

describe("cost.balances — Who owes what", () => {
  it("lists every member's share, what they paid and their balance, then what nobody has paid", () => {
    const trip = tripOf();
    // Dinner for all three at $30 a head, booked by Ana: she paid $90.
    price(trip, 0, 0, usd(30_00), [], "u-ana");
    // A $50 ticket for Cy alone, booked by Ben.
    price(trip, 0, 1, usd(50_00), ["u-cy"], "u-ben");
    // A $20 tour for Ana and Ben that nobody has booked.
    price(trip, 1, 0, usd(20_00), ["u-ana", "u-ben"], null);

    expect(tableOf(trip)).toEqual([
      ["Ana", "$50.00", "$90.00", "is owed $40.00"],
      ["Ben", "$50.00", "$50.00", "even"],
      ["Cy", "$80.00", "", "owes $80.00"],
      ["Not paid yet", "$40.00", "", "nobody booked it"],
    ]);
  });

  it("heads its columns, so a reader can tell a share from a payment", () => {
    const trip = tripOf();
    price(trip, 0, 0, usd(10_00), [], "u-ana");
    const outcome = renderMacro(ctx(trip), "cost.balances", {});
    expect(outcome.status === "ok" && outcome.rendered.kind === "rows" ? outcome.rendered.headings : null).toEqual([
      "Who", "Share", "Paid", "Balance",
    ]);
  });

  it("counts only the trip's currency, and names what it left out", () => {
    const trip = tripOf();
    price(trip, 0, 0, usd(10_00), ["u-ana"], "u-ana");
    price(trip, 0, 1, { amountMinor: 5000, currency: "EUR" }, ["u-ben"], "u-cy");
    const table = tableOf(trip);
    // Ben's euro ticket is in nobody's balance…
    expect(table.find((r) => r[0] === "Ben")).toEqual(["Ben", "", "", "even"]);
    // …and is named rather than silently dropped.
    expect(table.at(-1)).toEqual(["Not counted", "€50.00 in other currencies", "", ""]);
  });

  it("is empty with nothing priced, and says so when everything is in another currency", () => {
    const trip = tripOf();
    expect(renderMacro(ctx(trip), "cost.balances", {}).status).toBe("empty");
    price(trip, 0, 0, { amountMinor: 5000, currency: "EUR" }, [], "u-ana");
    // €50 for each of the three going, as every total counts it.
    expect(renderMacro(ctx(trip), "cost.balances", {})).toEqual({ status: "empty", because: "only priced in other currencies: €150.00" });
  });

  it("narrows to the stops its filters select, as every cost widget does", () => {
    const trip = tripOf();
    price(trip, 0, 0, usd(30_00), [], "u-ana");
    price(trip, 1, 0, usd(20_00), ["u-ben"], "u-ben");
    // Day 2 only: Ana's dinner is not in it.
    expect(tableOf(trip, { day: { kind: "index", index: 1 } })[0]).toEqual(["Ana", "", "", "even"]);
  });

  it("keeps someone who left the trip, so the money still adds up", () => {
    const trip = tripOf();
    price(trip, 0, 0, usd(10_00), ["u-ana", "u-gone"], "u-ana");
    expect(tableOf(trip).find((r) => r[0] === "Former member")).toEqual(["Former member", "$10.00", "", "owes $10.00"]);
  });

  // Travellers spec D1/D7: a stop nobody picked is split across the
  // travellers, and Cy — not travelling — still gets a row and can pay.
  it("splits a stop nobody picked across the travellers, and keeps a non-traveller who paid", () => {
    const trip = notTravelling(tripOf(), "u-cy");
    price(trip, 0, 0, usd(30_00), [], "u-cy");
    expect(tableOf(trip)).toEqual([
      ["Ana", "$30.00", "", "owes $30.00"],
      ["Ben", "$30.00", "", "owes $30.00"],
      ["Cy", "", "$60.00", "is owed $60.00"],
    ]);
  });

  // KI-2026-10-05-e (Mitchell, 2026-10-25): with nobody travelling, a stop
  // nobody picked is priced at zero — so the total says nothing and "Who owes
  // what" credits nobody for it, even its Booked by. A picked stop keeps its
  // price, and the total and the table agree on it.
  it("agrees with the total when nobody is travelling: a stop nobody picked costs nothing and is owed by nobody", () => {
    const trip = MEMBERS.reduce(notTravelling, tripOf());
    price(trip, 0, 0, usd(30_00), [], "u-ana");
    expect(renderMacro(ctx(trip), "cost", {}).status).toBe("empty");
    expect(renderMacro(ctx(trip), "cost.balances", {}).status).toBe("empty");

    price(trip, 0, 1, usd(50_00), ["u-cy"], "u-ben");
    const total = renderMacro(ctx(trip), "cost", {});
    if (total.status !== "ok") throw new Error(`expected a total, got ${JSON.stringify(total)}`);
    expect(said(total.rendered)).toBe("$50.00");
    expect(tableOf(trip)).toEqual([
      ["Ana", "", "", "even"],
      ["Ben", "", "$50.00", "is owed $50.00"],
      ["Cy", "$50.00", "", "owes $50.00"],
    ]);
  });

  // Guests spec P2: a travelling guest is in a stop nobody picked the same as
  // a travelling member, with their own balance line (Mitchell: guests are
  // cost centers, split equally) — the same divisor the board's overlay uses.
  it("splits a stop nobody picked across members plus travelling guests, with a row for each guest", () => {
    const trip = tripOf();
    trip.members = trip.members.slice(0, 2);
    const baby = guestOf("guest_1", "Baby");
    // $100 a head (ADR-060: a price is per person), three travellers.
    price(trip, 0, 0, usd(100_00), [], null);
    expect(tableOf(trip, {}, undefined, [baby])).toEqual([
      ["Ana", "$100.00", "", "owes $100.00"],
      ["Ben", "$100.00", "", "owes $100.00"],
      ["Baby", "$100.00", "", "owes $100.00"],
      ["Not paid yet", "$300.00", "", "nobody booked it"],
    ]);
  });

  // Guests spec P3: a linked guest IS their member — one headcount, never two.
  // Picking the linked guest in Who-is-in lands on the member's row; the
  // guest id itself gets no row.
  it("merges a picked linked guest into the member's row, never a second row", () => {
    const trip = tripOf();
    trip.members = trip.members.slice(0, 2);
    const baby = { ...guestOf("guest_1", "Baby"), linkedUserId: "u-ben" };
    // Baby picked in a $60 stop booked by Ana: one headcount, Ben's share.
    price(trip, 0, 0, usd(60_00), ["guest_1"], "u-ana");
    expect(tableOf(trip, {}, undefined, [baby])).toEqual([
      ["Ana", "", "$60.00", "is owed $60.00"],
      ["Ben", "$60.00", "", "owes $60.00"],
    ]);
  });
});

describe("person.share — What one person is in for", () => {
  it("says one member's share, what they paid and where that leaves them", () => {
    const trip = tripOf();
    price(trip, 0, 0, usd(30_00), [], "u-ana");
    price(trip, 0, 1, usd(50_00), ["u-cy"], "u-ben");
    expect(sentenceOf(trip, "u-ana")).toBe("Ana is in for $30.00 across 1 stop, has paid $90.00 and is owed $60.00");
    expect(sentenceOf(trip, "u-cy")).toBe("Cy is in for $80.00 across 2 stops and owes $80.00");
    expect(sentenceOf(trip, "u-ben")).toBe("Ben is in for $30.00 across 1 stop, has paid $50.00 and is owed $20.00");
  });

  it("says the same as that person's row of Who owes what, for every member", () => {
    // One `balances` call behind both, so they cannot disagree; this pins it.
    const trip = tripOf();
    price(trip, 0, 0, usd(30_00), [], "u-ana");
    price(trip, 0, 1, usd(50_00), ["u-cy"], "u-ben");
    price(trip, 1, 0, usd(20_00), ["u-ana", "u-ben"], null);
    for (const [name, share, , standing] of tableOf(trip).slice(0, MEMBERS.length)) {
      const userId = MEMBERS[Object.values(PEOPLE).indexOf(name!)]!;
      const sentence = sentenceOf(trip, userId);
      expect(sentence, name).toContain(`is in for ${share}`);
      expect(sentence, name).toContain(standing === "even" ? "is even" : standing);
    }
  });

  it("asks who it is about before saying anything", () => {
    const outcome = renderMacro(ctx(tripOf()), "person.share", {});
    expect(outcome).toMatchObject({ status: "unbound", needs: "person" });
  });

  it("is empty for a member in nothing priced, and for an id that is not on the trip", () => {
    const trip = tripOf();
    price(trip, 0, 0, usd(10_00), ["u-ana"], "u-ana");
    expect(renderMacro(ctx(trip), "person.share", { who: "u-cy" })).toEqual({ status: "empty" });
    expect(renderMacro(ctx(trip), "person.share", { who: "u-stranger" })).toEqual({ status: "empty", because: "not on this trip" });
  });

  // Travellers spec D6: Cy is not travelling, so the dinner nobody picked is
  // not his — the ticket he was picked for is.
  it("counts a non-traveller only in the stops they were picked for", () => {
    const trip = notTravelling(tripOf(), "u-cy");
    price(trip, 0, 0, usd(30_00), [], "u-ana");
    price(trip, 0, 1, usd(50_00), ["u-cy"], "u-ben");
    expect(sentenceOf(trip, "u-cy")).toBe("Cy is in for $50.00 across 1 stop and owes $50.00");
    expect(sentenceOf(trip, "u-ana")).toBe("Ana is in for $30.00 across 1 stop, has paid $60.00 and is owed $30.00");
  });

  // Guests spec P2: a guest is a cost center, split equally — the sentence is
  // theirs to have, not "not on this trip".
  it("answers for a guest, with their share of the stops they are in", () => {
    const trip = tripOf();
    trip.members = trip.members.slice(0, 2);
    const baby = guestOf("guest_1", "Baby");
    price(trip, 0, 0, usd(100_00), [], null);
    expect(sentenceOf(trip, "guest_1", {}, [baby])).toBe("Baby is in for $100.00 across 1 stop and owes $100.00");
  });

  // Guests spec P3: a linked guest IS their member, so the sentence reads off
  // the member's row — Baby's name, Ben's money — and cannot disagree with
  // the table.
  it("reads a linked guest's share off the member's row", () => {
    const trip = tripOf();
    trip.members = trip.members.slice(0, 2);
    const baby = { ...guestOf("guest_1", "Baby"), linkedUserId: "u-ben" };
    price(trip, 0, 0, usd(60_00), ["guest_1"], "u-ana");
    expect(sentenceOf(trip, "guest_1", {}, [baby])).toBe("Baby is in for $60.00 across 1 stop and owes $60.00");
  });
});

describe("personNames", () => {
  it("uses the name it was handed, then the member's place in the trip, never the id", () => {
    const trip = tripOf();
    expect([...personNames(trip, { "u-ben": "Ben" }, MEMBERS).values()]).toEqual(["Traveler 1", "Ben", "Traveler 3"]);
    expect([...personNames(trip, null, ["u-cy"]).values()]).toEqual(["Traveler 3"]);
  });

  it("numbers former members only when there is more than one, so two rows never read as one person", () => {
    const trip = tripOf();
    expect([...personNames(trip, PEOPLE, ["u-x"]).values()]).toEqual(["Former member"]);
    expect([...personNames(trip, PEOPLE, ["u-ana", "u-x", "u-y"]).values()]).toEqual(["Ana", "Former member 1", "Former member 2"]);
  });

  // Guests spec P2: a guest id resolves to the name on its record — the name
  // IS the record — and a guest on the trip is never "Former member".
  it("resolves a guest id to the guest's name", () => {
    const trip = tripOf();
    const guests: Guest[] = [guestOf("guest_1", "Baby")];
    expect([...personNames(trip, PEOPLE, ["guest_1"], guests).values()]).toEqual(["Baby"]);
    // An explicit handed-in name still wins over the record, as for members.
    expect([...personNames(trip, { "guest_1": "Little One" }, ["guest_1"], guests).values()]).toEqual(["Little One"]);
    // A guest id with no record is unknown, not former — the record is the source.
    expect([...personNames(trip, PEOPLE, ["guest_9"], guests).values()]).toEqual(["Former member"]);
    // Guests do not disturb the former-member numbering.
    expect([...personNames(trip, PEOPLE, ["u-x", "guest_1", "u-y"], guests).values()]).toEqual([
      "Former member 1",
      "Baby",
      "Former member 2",
    ]);
  });
});
