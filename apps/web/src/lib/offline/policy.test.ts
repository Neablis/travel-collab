import { afterEach, describe, expect, it } from "vitest";
import { pageFixture, tripDetailFixture, uuidFrom } from "@tc/factories";
import { KEEP_DAYS_AFTER_END, keepsTrip, keepsUnsent, offlinePolicy, policyFor, registerPolicyRow, tripIdOf, writeModeFor } from "@/lib/offline/policy";
import { tripKeys } from "@/lib/queryKeys";

const TRIP = "11111111-1111-4111-8111-111111111111";
const PAGE = "33333333-3333-4333-8333-333333333333";

describe("policyFor", () => {
  it("names a row for every family the device keeps, and none for one it does not", () => {
    const kept = [
      tripKeys.detail(TRIP),
      tripKeys.globals(TRIP),
      tripKeys.access(TRIP),
      tripKeys.pages(TRIP),
      tripKeys.page(TRIP, PAGE),
      tripKeys.pageView(TRIP, PAGE),
    ];
    for (const key of kept) expect(policyFor(key)?.persist, key).toBe(true);
    // A history grows without bound, so it is not kept.
    expect(policyFor(tripKeys.history(TRIP))?.persist).toBe(false);
    // The last weather read is kept for the saved trip (M70 D7), and never fetched for it.
    expect(policyFor(tripKeys.weather(TRIP, { today: true }))).toMatchObject({ persist: true, warm: false, refusal: "key" });
    expect(policyFor("somewhere:else")).toBeNull();
  });

  it("lets a notebook page's writes queue and the board's refuse (D4)", () => {
    expect(policyFor(tripKeys.pageView(TRIP, PAGE))?.writes).toBe("queue");
    expect(policyFor(tripKeys.detail(TRIP))?.writes).toBe("refuse");
  });

  it("gives every persisted row a parse, so nothing is read back unchecked", () => {
    for (const row of offlinePolicy.filter((r) => r.persist)) expect(typeof row.parse, row.family).toBe("function");
  });

  it("refuses a value of the wrong shape and accepts the right one", () => {
    const row = policyFor(tripKeys.detail(TRIP))!;
    expect(() => row.parse({ nonsense: true })).toThrow();
    expect(row.parse(tripDetailFixture({ tripId: TRIP }))).toMatchObject({ tripId: TRIP });
  });
});

describe("writeModeFor: what a write does with no signal", () => {
  it("queues a write that changes a notebook page, under that page's key", () => {
    expect(writeModeFor("page", [tripKeys.page(TRIP, PAGE), tripKeys.pageView(TRIP, PAGE)])).toEqual({
      mode: "queue",
      key: tripKeys.page(TRIP, PAGE),
    });
  });

  // The board's units name no key; which row speaks for them is the table's say, not a line of code.
  it("answers for the units from the board's row", () => {
    const row = policyFor(tripKeys.detail(TRIP))!;
    row.writes = "queue";
    try {
      expect(writeModeFor("units", [])).toEqual({ mode: "queue", key: null });
    } finally {
      row.writes = "refuse";
    }
  });

  it("refuses a write that names only board keys, and the board's units, which name none", () => {
    expect(writeModeFor("trip", [tripKeys.detail(TRIP)])).toEqual({ mode: "refuse", key: tripKeys.detail(TRIP) });
    expect(writeModeFor("units", [])).toEqual({ mode: "refuse", key: null });
  });

  it("says nothing of a write the table has no row for: it fails as it always did", () => {
    expect(writeModeFor("account", [])).toBeNull();
    expect(writeModeFor("chat", [tripKeys.history(TRIP)])).toBeNull();
    expect(writeModeFor(undefined, [])).toBeNull();
  });
});

describe("keepsUnsent", () => {
  // Kept until the server answers, and still refused as a new edit with no signal (D8).
  it("keeps the board's units on the device without letting them be made offline", () => {
    expect(keepsUnsent("units")).toBe(true);
    expect(writeModeFor("units", [])?.mode).toBe("refuse");
    expect(keepsUnsent("chat")).toBe(false);
  });
});

describe("tripIdOf", () => {
  it("reads the trip out of any key under a trip's prefix", () => {
    expect(tripIdOf(tripKeys.pageView(TRIP, PAGE))).toBe(TRIP);
    expect(tripIdOf(tripKeys.detail(TRIP))).toBe(TRIP);
    expect(tripIdOf("cover:trip:abc")).toBeNull();
  });
});

describe("registerPolicyRow: one row is enough", () => {
  let remove: (() => void) | null = null;
  afterEach(() => remove?.());

  it("makes a new family kept, with the mode its row names, and takes it back out", () => {
    const key = `trip:${TRIP}:chat`;
    expect(policyFor(key)).toBeNull();
    remove = registerPolicyRow({
      family: "chat",
      matches: (k) => k.startsWith("trip:") && k.endsWith(":chat"),
      persist: true,
      warm: true,
      writes: "refuse",
      parse: (v) => v,
    });
    expect(policyFor(key)).toMatchObject({ family: "chat", persist: true, writes: "refuse" });
    remove();
    remove = null;
    expect(policyFor(key)).toBeNull();
  });
});

describe("keepsTrip: the window of D3", () => {
  const clockOn = (date: string) => ({ at: Date.parse(`${date}T12:00:00Z`), deviceZone: "UTC" });
  const dated = (first: string, last: string) =>
    tripDetailFixture({
      days: [
        { dayId: uuidFrom(1), activityIds: [], date: first, costSubtotal: 0 },
        { dayId: uuidFrom(2), activityIds: [], date: last, costSubtotal: 0 },
      ],
    });

  it("keeps a trip starting within 3 days, one under way, and one that ended within 3 days", () => {
    const trip = dated("2027-06-10", "2027-06-12");
    expect(keepsTrip(trip, null, clockOn("2027-06-07"))).toBe(true); // 3 days to go
    expect(keepsTrip(trip, null, clockOn("2027-06-11"))).toBe(true); // under way
    expect(keepsTrip(trip, null, clockOn(`2027-06-${12 + KEEP_DAYS_AFTER_END}`))).toBe(true); // 3 days after
  });

  it("leaves a trip further off than that, one ended longer ago, and an undated one", () => {
    const trip = dated("2027-06-10", "2027-06-12");
    expect(keepsTrip(trip, null, clockOn("2027-06-06"))).toBe(false); // 4 days to go
    expect(keepsTrip(trip, null, clockOn(`2027-06-${12 + KEEP_DAYS_AFTER_END + 1}`))).toBe(false);
    expect(keepsTrip(tripDetailFixture(), null, clockOn("2027-06-11"))).toBe(false);
  });

  // The warm and the sweep ask this and nothing else, so a deleted trip opened again is not copied again.
  it("leaves a deleted trip, though its dates are under way", () => {
    const trip = { ...dated("2027-06-10", "2027-06-12"), status: "deleted" as const };
    expect(keepsTrip(trip, null, clockOn("2027-06-11"))).toBe(false);
  });
});

describe("the notebook list's refill", () => {
  // PR 898 review: the kept list showed the old first line under the new time.
  it("drops the first line of a notebook that changed, and keeps an unchanged one's", () => {
    const page = pageFixture({ id: PAGE, tripId: TRIP, updatedAt: "2027-06-02T00:00:00.000Z" });
    const entry = { ...page, updatedAt: "2027-06-01T00:00:00.000Z", preview: { text: "old", widgets: 0 } };
    const other = { ...page, id: uuidFrom(9), preview: { text: "kept", widgets: 0 } };
    const next = policyFor(tripKeys.pages(TRIP))!.refill!(
      { pages: [entry, other], viewerId: null },
      { answer: { page }, removed: [] },
      tripKeys.pages(TRIP),
    ) as { pages: { preview?: unknown }[] };
    expect(next.pages.map((p) => p.preview)).toEqual([undefined, other.preview]);
  });
});
