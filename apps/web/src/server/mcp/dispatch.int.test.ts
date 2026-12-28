// **A tool call is its v1 request** (ADR-083 §8, M55 D2 and D11), against a
// real database: a retried create keeps one Playbook, a published Playbook's
// days answer with the way through, publishing answers the public URL, a
// cover set and moved through a tool is the one the app then reads, and a trip
// the caller cannot read answers as one that does not exist.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import type { ApiScope } from "@tc/contracts";
import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { dayPath } from "@/lib/playbookUrls";
import { grantMembership } from "@/server/access/members";
import { executeTripCommand } from "@/server/planning/commands";
import { db } from "@/server/db/client";
import { apiIdempotencyKeys, tripDetails } from "@/server/db/schema";
import { issueGrant } from "@/server/entitlements/grants";
import { livePlanVersion } from "@/server/entitlements/planVersions";
import type { Fetcher } from "@/server/external/remoteImage/fetchImage";
import type { Resolve } from "@/server/external/remoteImage/guard";
import { mcpResource } from "@/server/oauth/metadata";
import { getSavedDayCover } from "@/server/library/savedDayCovers";
import { deleteSavedDay } from "@/server/library/savedDays";
import { connectForTest } from "@/server/test-support/oauthConnection";
import { getTripCover } from "@/server/library/tripCovers";
import { upsertUser } from "@/server/identity/users";

vi.mock("@/server/identity/auth", () => ({ auth: vi.fn(async () => null) }));

// A test may hold `forgetKey` to order two overlapping calls; otherwise it passes through.
const held = vi.hoisted(() => ({ forget: null as null | ((forget: () => Promise<void>) => Promise<void>) }));
vi.mock("@/server/public-api/idempotency", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/public-api/idempotency")>();
  return {
    ...real,
    forgetKey: (...args: Parameters<typeof real.forgetKey>) =>
      held.forget === null ? real.forgetKey(...args) : held.forget(() => real.forgetKey(...args)),
  };
});

// A test may make the dispatch's re-check throw. v1's gate asks a trip tool's
// own role, so a throw on `viewer` alone reaches only the re-check of an editor tool.
const recheck = vi.hoisted(() => ({ throws: false }));
vi.mock("@/server/access/trip-access", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/access/trip-access")>();
  return {
    ...real,
    tripAccessFor: async (...args: Parameters<typeof real.tripAccessFor>) => {
      if (recheck.throws && args[2] === "viewer") throw new Error("connection terminated");
      return real.tripAccessFor(...args);
    },
  };
});

// The real guarded fetcher, given a fake network, as `public-api/cover.int.test.ts` gives it:
// a cover URL's set-time check runs, and no request leaves the machine.
const IMAGE_URL = "https://cdn.example.com/harbour.png";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
vi.mock("@/server/external/remoteImage/fetchImage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/external/remoteImage/fetchImage")>();
  const resolve: Resolve = async () => [{ address: "93.184.216.34", family: 4 }];
  const fetch: Fetcher = async (url) => {
    if (url.href === IMAGE_URL) return new Response(PNG, { headers: { "content-type": "image/png" } });
    throw new Error(`unexpected fetch of ${url.href}`);
  };
  return {
    ...actual,
    fetchRemoteImage: (url: string, limits?: Parameters<typeof actual.fetchRemoteImage>[1]) =>
      actual.fetchRemoteImage(url, limits, { fetch, resolve }),
  };
});

const { callTool } = await import("./dispatch");
const { TOOLS } = await import("@/app/api/mcp/tools");

/** A connected client of a new premium account: a tool caller spending its access token. */
async function connect(scopes: ApiScope[] = ["library:read", "library:write"]) {
  return (await connectAs(scopes)).call;
}

/** `connect`, and the account it acts as. */
async function connectAs(scopes: ApiScope[] = ["library:read", "library:write"]) {
  const ownerId = `mcp-dispatch-${randomUUID().slice(0, 8)}`;
  await upsertUser({ id: ownerId, email: `${ownerId}@example.test`, name: null, image: null });
  const premium = livePlanVersion("premium");
  await issueGrant({
    userId: ownerId,
    planId: premium.planId,
    planVersion: premium.version,
    source: "admin",
    grantedBy: "dev-operator",
    reason: "M55 MCP dispatch fixture.",
    expiresAt: null,
  });
  const { grant, access } = await connectForTest(ownerId, scopes);
  const request = new Request(mcpResource(), { method: "POST", headers: { authorization: `Bearer ${access}` } });
  const call = async (name: string, input: Record<string, unknown>) => {
    const tool = TOOLS.find((t) => t.name === name);
    if (tool === undefined) throw new Error(`There is no tool named ${name}.`);
    const result = await callTool(tool, input, {
      request,
      userId: ownerId,
      grantId: grant.id,
      scopes: new Set(scopes),
      premium: true,
    });
    const text = (result.content[0] as { text: string }).text;
    return { isError: result.isError === true, text, json: () => JSON.parse(text), result };
  };
  return { call, ownerId };
}

/** One stop written inline, as `playbooks.int.test.ts` writes them. */
function stop(title: string) {
  return {
    title,
    timeWindow: { start: "09:00", end: "10:00" },
    location: { name: title, city: "Lisbon", countryCode: "PT" },
    notes: null,
    anchors: [],
    kind: "planned",
    tags: [],
    cost: { amountMinor: 0, currency: "EUR" },
  };
}

const TWO_DAYS = {
  name: `Two days in Lisbon ${randomUUID().slice(0, 6)}`,
  summary: "From the Lisbon tourism board's guide.",
  days: [{ stops: [stop("Belém Tower")] }, { stops: [stop("Alfama")] }],
};

describe("create_playbook", () => {
  it("returns the same Playbook when a call is retried, rather than keeping it twice", async () => {
    const call = await connect();
    const first = await call("create_playbook", TWO_DAYS);
    expect(first.isError, first.text).toBe(false);
    const again = await call("create_playbook", TWO_DAYS);
    expect(again.json().playbook.playbookId).toBe(first.json().playbook.playbookId);
    const mine = await call("list_my_playbooks", {});
    expect(mine.json().items.filter((p: { name: string }) => p.name === TWO_DAYS.name)).toHaveLength(1);
  });

  // The key is derived from the input, so a model cannot mint a new one: a
  // replay of something no longer true would answer it for a day.
  it("makes the Playbook again when the one it made has since been deleted", async () => {
    const { call, ownerId } = await connectAs();
    const first = (await call("create_playbook", TWO_DAYS)).json().playbook;
    expect(await deleteSavedDay(first.playbookId, ownerId)).toBe("deleted");
    const again = await call("create_playbook", TWO_DAYS);
    expect(again.isError, again.text).toBe(false);
    expect(again.json().playbook.playbookId).not.toBe(first.playbookId);
    expect((await call("get_playbook", { playbookId: again.json().playbook.playbookId })).isError).toBe(false);
  });

  it("runs again rather than replaying a refusal it kept", async () => {
    const { call, ownerId } = await connectAs();
    const first = (await call("create_playbook", TWO_DAYS)).json().playbook;
    // What a create from a trip the caller had not yet joined would have kept.
    await db
      .update(apiIdempotencyKeys)
      .set({ statusCode: 404, response: { error: { code: "not-found", message: "No such trip." } } })
      .where(eq(apiIdempotencyKeys.userId, ownerId));
    const again = await call("create_playbook", TWO_DAYS);
    expect(again.isError, again.text).toBe(false);
    expect(again.json().playbook.playbookId).not.toBe(first.playbookId);
  });

  // A kept 5xx came after the handler's writes (ADR-051): running again would keep the Playbook twice.
  it("replays a 5xx it kept rather than running again", async () => {
    const { call, ownerId } = await connectAs();
    expect((await call("create_playbook", TWO_DAYS)).isError).toBe(false);
    await db
      .update(apiIdempotencyKeys)
      .set({ statusCode: 500, response: { error: { code: "internal", message: "The answer failed its schema." } } })
      .where(eq(apiIdempotencyKeys.userId, ownerId));
    expect((await call("create_playbook", TWO_DAYS)).isError).toBe(true);
    const mine = await call("list_my_playbooks", {});
    expect(mine.json().items.filter((p: { name: string }) => p.name === TWO_DAYS.name)).toHaveLength(1);
  });

  // Two identical calls that both replayed a stale answer: the first forgets it
  // and makes the Playbook; the second must replay that, not forget it as well.
  it("keeps one Playbook when two overlapping calls both replayed an answer they forget", async () => {
    const { call, ownerId } = await connectAs();
    const first = (await call("create_playbook", TWO_DAYS)).json().playbook;
    expect(await deleteSavedDay(first.playbookId, ownerId)).toBe("deleted");
    let arrived = 0;
    let bothReplayed!: () => void;
    const barrier = new Promise<void>((resolve) => (bothReplayed = resolve));
    const calls: Promise<Awaited<ReturnType<typeof call>>>[] = [];
    // Both wait here until both have replayed; the second then waits for the first call to finish.
    held.forget = async (forget) => {
      const second = ++arrived === 2;
      if (second) bothReplayed();
      await barrier;
      if (second) await Promise.race(calls);
      await forget();
    };
    try {
      calls.push(call("create_playbook", TWO_DAYS), call("create_playbook", TWO_DAYS));
      const [a, b] = await Promise.all(calls);
      expect(arrived).toBe(2);
      expect(b!.json().playbook.playbookId).toBe(a!.json().playbook.playbookId);
    } finally {
      held.forget = null;
    }
    const mine = await call("list_my_playbooks", {});
    expect(mine.json().items.filter((p: { name: string }) => p.name === TWO_DAYS.name)).toHaveLength(1);
  });
});

describe("every Playbook answer carries its url", () => {
  it("create, get, update, a full list and a summary list, each from the one dayPath", async () => {
    const call = await connect();
    const { playbook } = (await call("create_playbook", TWO_DAYS)).json();
    const url = `${deploymentOrigin()}${dayPath(playbook)}`;
    expect(playbook.url).toBe(url);
    expect((await call("get_playbook", { playbookId: playbook.playbookId })).json().url).toBe(url);
    const edit = await call("update_playbook", { playbookId: playbook.playbookId, expectedVersion: 1, name: `${TWO_DAYS.name} (v2)` });
    expect(edit.json().url).toMatch(/\/playbooks\/day\/two-days-in-lisbon-.*-v2-/);
    const unpublished = await call("unpublish_playbook", { playbookId: playbook.playbookId });
    expect(unpublished.json().url).toBe(unpublished.json().playbook.url);
    const full = await call("list_my_playbooks", {});
    expect(full.json().items.every((p: { url?: string }) => typeof p.url === "string")).toBe(true);
    const summary = await call("list_my_playbooks", { q: "lisbon", view: "summary" });
    expect(summary.isError, summary.text).toBe(false);
    const found = summary.json().items.find((p: { savedDayId: string }) => p.savedDayId === playbook.playbookId);
    expect(found).toMatchObject({ dayCount: 2, cities: ["Lisbon"], version: 2 });
    expect(found).not.toHaveProperty("stops");
  });

  it("creates from a stop holding only a title and a location", async () => {
    const call = await connect();
    const made = await call("create_playbook", {
      name: `Bare ${randomUUID().slice(0, 6)}`,
      days: [{ stops: [{ title: "Belém Tower", location: { name: "Belém Tower", city: "Lisbon", countryCode: "PT" } }] }],
    });
    expect(made.isError, made.text).toBe(false);
    expect(made.json().playbook.sourceKind).toBe("inline");
  });
});

describe("update_playbook", () => {
  it("answers a published Playbook's new days with unpublish, edit, republish", async () => {
    const call = await connect();
    const { playbook } = (await call("create_playbook", TWO_DAYS)).json();
    expect((await call("publish_playbook", { playbookId: playbook.playbookId })).isError).toBe(false);
    const edit = await call("update_playbook", {
      playbookId: playbook.playbookId,
      expectedVersion: playbook.version,
      days: [{ stops: [stop("Sintra")] }],
    });
    expect(edit.isError).toBe(true);
    expect(edit.text).toBe(
      "This Playbook is published, so its days cannot change. Call unpublish_playbook, then update_playbook " +
        "with the new days, then publish_playbook again.",
    );
  });

  it("does not publish because a model sent visibility it was never offered", async () => {
    const call = await connect();
    const { playbook } = (await call("create_playbook", TWO_DAYS)).json();
    const edit = await call("update_playbook", {
      playbookId: playbook.playbookId,
      expectedVersion: playbook.version,
      name: `${TWO_DAYS.name} (edited)`,
      visibility: "public",
    });
    expect(edit.isError, edit.text).toBe(false);
    expect(edit.json().playbook.visibility).toBe("private");
  });
});

describe("publish_playbook", () => {
  it("answers the Playbook's public URL", async () => {
    const call = await connect();
    const { playbook } = (await call("create_playbook", TWO_DAYS)).json();
    const published = (await call("publish_playbook", { playbookId: playbook.playbookId })).json();
    expect(published.playbook.visibility).toBe("public");
    expect(published.url).toBe(`${deploymentOrigin()}${dayPath(published.playbook)}`);
    expect(published.url).toMatch(/\/playbooks\/day\/two-days-in-lisbon-/);
  });
});

describe("the cover tools", () => {
  const COVER = { url: IMAGE_URL, alt: "The harbour at dusk", credit: { name: "Port of Leith" }, position: 30 };

  it("set a Playbook's cover from a URL and move it, as the app then reads it", async () => {
    const call = await connect();
    const { playbook } = (await call("create_playbook", TWO_DAYS)).json();
    const set = await call("set_playbook_cover", { playbookId: playbook.playbookId, ...COVER });
    expect(set.isError, set.text).toBe(false);
    const moved = await call("move_playbook_cover", { playbookId: playbook.playbookId, position: 80 });
    expect(moved.isError, moved.text).toBe(false);
    expect(await getSavedDayCover(playbook.playbookId)).toMatchObject({ source: "url", url: IMAGE_URL, position: 80 });
  });

  it("set a trip's cover from a URL and move it, as the app then reads it", async () => {
    const { call, ownerId } = await connectAs(["trips:read", "trips:write"]);
    const tripId = randomUUID();
    expect((await executeTripCommand({ type: "CreateTrip", tripId, name: "Leith" }, ownerId)).ok).toBe(true);
    const set = await call("set_trip_cover", { tripId, ...COVER });
    expect(set.isError, set.text).toBe(false);
    const moved = await call("move_trip_cover", { tripId, position: 15 });
    expect(moved.isError, moved.text).toBe(false);
    expect(await getTripCover(tripId)).toMatchObject({ source: "url", url: IMAGE_URL, position: 15 });
  });
});

describe("a trip the caller cannot read", () => {
  const ALL: ApiScope[] = ["trips:read", "trips:write", "notebook:read", "notebook:write"];

  /** A private trip of another account's, and that account. */
  async function strangersTrip() {
    const ownerId = `mcp-stranger-${randomUUID().slice(0, 8)}`;
    await upsertUser({ id: ownerId, email: `${ownerId}@example.test`, name: null, image: null });
    const tripId = randomUUID();
    expect((await executeTripCommand({ type: "CreateTrip", tripId, name: "Private" }, ownerId)).ok).toBe(true);
    return { ownerId, tripId };
  }

  // v1 answers a stranger `forbidden` (M22); over MCP that would tell a model
  // the trip exists (M55's *Two gates hold*), so it answers as a missing id.
  it.each([
    ["get_trip", (tripId: string) => ({ tripId })],
    ["list_notebook_pages", (tripId: string) => ({ tripId })],
    ["get_notebook_page", (tripId: string) => ({ tripId, pageId: randomUUID() })],
    ["update_notebook_page", (tripId: string) => ({ tripId, pageId: randomUUID(), title: "Mine now" })],
    ["set_trip_cover", (tripId: string) => ({ tripId, url: IMAGE_URL, alt: "The harbour", position: 30 })],
    ["move_trip_cover", (tripId: string) => ({ tripId, position: 15 })],
    // Its trip is in the body, where v1 gates it.
    ["create_playbook", (tripId: string) => ({ name: "Kept", source: { tripId, days: [{ dayId: randomUUID() }] } })],
  ])("%s answers a stranger's trip as it answers an id that does not exist", async (name, input) => {
    const call = await connect([...ALL, "library:write"]);
    const { tripId } = await strangersTrip();
    const missing = await call(name, input(randomUUID()));
    expect(missing).toMatchObject({ isError: true, text: "No such trip. (not-found)" });
    const stranger = await call(name, input(tripId));
    expect(stranger.result).toEqual(missing.result);
  });

  // A broken stored doc used to fail before membership was asked, so a stranger
  // got v1's 500 where a missing id gets not-found (KI-2026-10-28-c).
  it("answers a stranger's trip that will not parse as it answers an id that does not exist", async () => {
    const call = await connect(ALL);
    const { tripId } = await strangersTrip();
    const [row] = await db.select().from(tripDetails).where(eq(tripDetails.tripId, tripId));
    await db
      .update(tripDetails)
      .set({ doc: { ...row!.doc, name: 7 } as never })
      .where(eq(tripDetails.tripId, tripId));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const missing = await call("get_trip", { tripId: randomUUID() });
      const stranger = await call("get_trip", { tripId });
      expect(stranger.result).toEqual(missing.result);
    } finally {
      errors.mockRestore();
    }
  });

  // A member short of the role can read the trip, so it learns nothing new and keeps the reason.
  it("still tells a viewer it may not edit the trip", async () => {
    const { call, ownerId: viewer } = await connectAs(ALL);
    const { ownerId, tripId } = await strangersTrip();
    await grantMembership(db, { tripId, userId: viewer, role: "viewer", invitedBy: ownerId, now: new Date().toISOString() });
    const moved = await call("move_trip_cover", { tripId, position: 15 });
    expect(moved).toMatchObject({ isError: true, text: "You do not have access to this trip. (forbidden)" });
  });

  // The re-check as viewer reaches the parse a stranger never does: a member
  // whose trip will not parse is still a member, and is not told it is missing.
  it("still tells a viewer it may not edit a trip that will not parse", async () => {
    const { call, ownerId: viewer } = await connectAs(ALL);
    const { ownerId, tripId } = await strangersTrip();
    const now = new Date().toISOString();
    await grantMembership(db, { tripId, userId: viewer, role: "viewer", invitedBy: ownerId, now });
    // A role no `TripRole` names fails only the overlay's parse, after the role
    // check. The owner is premium, or the lapse cap would make it a viewer.
    const premium = livePlanVersion("premium");
    await issueGrant({
      userId: ownerId,
      planId: premium.planId,
      planVersion: premium.version,
      source: "admin",
      grantedBy: "dev-operator",
      reason: "M55 MCP dispatch fixture.",
      expiresAt: null,
    });
    const odd = `mcp-odd-${randomUUID().slice(0, 8)}`;
    await upsertUser({ id: odd, email: `${odd}@example.test`, name: null, image: null });
    await grantMembership(db, { tripId, userId: odd, role: "bogus" as never, invitedBy: ownerId, now });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const moved = await call("move_trip_cover", { tripId, position: 15 });
    errors.mockRestore();
    expect(moved).toMatchObject({ isError: true, text: "You do not have access to this trip. (forbidden)" });
  });

  // A re-check that throws answers as v1's own gate does when it throws, so a
  // model branching on `server-error` sees this one too.
  it("answers a re-check that throws as v1's server-error", async () => {
    const call = await connect(ALL);
    const { tripId } = await strangersTrip();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    recheck.throws = true;
    try {
      const moved = await call("move_trip_cover", { tripId, position: 15 });
      expect(moved.result).toEqual({
        content: [{ type: "text", text: "Something went wrong. The failure has been logged. (server-error)" }],
        structuredContent: {
          error: { code: "server-error", message: "Something went wrong. The failure has been logged." },
        },
        isError: true,
      });
    } finally {
      recheck.throws = false;
      errors.mockRestore();
    }
  });

  // The scope gate runs first, and its 403 is not the trip's: it names the scope to grant.
  it("still answers a missing scope as insufficient-scope", async () => {
    const call = await connect(["library:read"]);
    const { tripId } = await strangersTrip();
    const refused = await call("get_trip", { tripId });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/^This token does not hold the "trips:read" scope\. \(insufficient-scope\)/);
  });
});

describe("the trip and Notebook tools", () => {
  const WRITE: ApiScope[] = ["trips:read", "trips:write", "notebook:read", "notebook:write", "library:read", "library:write"];
  const NAMES = [
    "create_trip",
    "update_trip",
    "add_day",
    "add_stop",
    "update_stop",
    "apply_playbook_to_trip",
    "undo_trip_change",
    "create_notebook_page",
  ];

  it("offers each of the eight, and no tool that deletes", () => {
    const names = TOOLS.map((t) => t.name);
    for (const name of NAMES) expect(names, name).toContain(name);
    expect(names.filter((n) => /^(remove|delete)_/.test(n))).toEqual([]);
  });

  it("builds a trip, edits it and undoes the edit, as the app then reads it", async () => {
    const call = await connect(WRITE);
    const created = await call("create_trip", { name: "Lisbon", startDate: "2027-05-01", endDate: "2027-05-02" });
    expect(created.isError, created.text).toBe(false);
    const tripId = created.json().tripId as string;

    const renamed = await call("update_trip", { tripId, name: "Lisbon and Sintra" });
    expect(renamed.isError, renamed.text).toBe(false);
    expect(renamed.json().name).toBe("Lisbon and Sintra");

    const withDay = await call("add_day", { tripId });
    expect(withDay.isError, withDay.text).toBe(false);
    const days = withDay.json().days as { dayId: string }[];
    expect(days).toHaveLength(3);

    const added = await call("add_stop", {
      tripId,
      dayId: days[0]!.dayId,
      title: "Belém Tower",
      location: { name: "Belém Tower", lat: 38.6916, lng: -9.216, city: "Lisbon", countryCode: "PT" },
    });
    expect(added.isError, added.text).toBe(false);
    const activityId = added.json().days[0].activityIds[0] as string;
    expect(added.json().activities[activityId].title).toBe("Belém Tower");

    const moved = await call("update_stop", { tripId, activityId, dayId: days[1]!.dayId });
    expect(moved.isError, moved.text).toBe(false);
    expect(moved.json().days[1].activityIds).toEqual([activityId]);

    // Undo takes back the move only: the stop is still on the first day.
    const undone = await call("undo_trip_change", { tripId });
    expect(undone.isError, undone.text).toBe(false);
    expect(undone.json().days[0].activityIds).toEqual([activityId]);
    expect(undone.json().days[1].activityIds).toEqual([]);
  });

  it("applies a Playbook to a trip and writes a Notebook page on it", async () => {
    const call = await connect(WRITE);
    const playbook = await call("create_playbook", TWO_DAYS);
    const playbookId = playbook.json().playbook.playbookId as string;
    const tripId = (await call("create_trip", { name: "Applied" })).json().tripId as string;
    const applied = await call("apply_playbook_to_trip", { tripId, playbookId });
    expect(applied.isError, applied.text).toBe(false);
    expect(applied.json().dayIds).toHaveLength(2);

    const page = await call("create_notebook_page", {
      tripId,
      title: "Ideas",
      context: { tripId },
      content: { type: "doc", content: [] },
    });
    expect(page.isError, page.text).toBe(false);
    const listed = await call("list_notebook_pages", { tripId });
    expect(listed.json().items.map((p: { title: string }) => p.title)).toContain("Ideas");
  });

  // The derived key dedupes a true retry, but an application the caller has
  // since undone is no longer true: replaying its kept answer would report
  // days the trip no longer has, for ADR-051's 24 hours.
  it("applies again after the first application was undone, and still dedupes a retry", async () => {
    const call = await connect(WRITE);
    const playbookId = (await call("create_playbook", TWO_DAYS)).json().playbook.playbookId as string;
    const tripId = (await call("create_trip", { name: "Applied, undone, applied" })).json().tripId as string;
    const dayCount = async () => ((await call("get_trip", { tripId })).json().days as unknown[]).length;
    const before = await dayCount();

    const first = await call("apply_playbook_to_trip", { tripId, playbookId });
    expect(first.isError, first.text).toBe(false);
    expect(await dayCount()).toBe(before + 2);

    // A retry of the same call replays: same days, nothing appended twice.
    const retry = await call("apply_playbook_to_trip", { tripId, playbookId });
    expect(retry.isError, retry.text).toBe(false);
    expect(retry.json().dayIds).toEqual(first.json().dayIds);
    expect(await dayCount()).toBe(before + 2);

    const undone = await call("undo_trip_change", { tripId });
    expect(undone.isError, undone.text).toBe(false);
    expect(await dayCount()).toBe(before);

    const again = await call("apply_playbook_to_trip", { tripId, playbookId });
    expect(again.isError, again.text).toBe(false);
    expect(again.json().dayIds).not.toEqual(first.json().dayIds);
    expect(await dayCount()).toBe(before + 2);
  });

  // The tools are the scope the handler declares: a caller who may only read is
  // refused each write, naming the scope to grant.
  it.each([
    ["create_trip", () => ({ name: "Nope" }), "trips:write"],
    ["update_trip", (tripId: string) => ({ tripId, name: "Nope" }), "trips:write"],
    ["add_day", (tripId: string) => ({ tripId }), "trips:write"],
    ["add_stop", (tripId: string) => ({ tripId, title: "Nope" }), "trips:write"],
    ["update_stop", (tripId: string) => ({ tripId, activityId: randomUUID(), title: "Nope" }), "trips:write"],
    ["apply_playbook_to_trip", (tripId: string) => ({ tripId, playbookId: randomUUID() }), "trips:write"],
    ["undo_trip_change", (tripId: string) => ({ tripId }), "trips:write"],
    [
      "create_notebook_page",
      (tripId: string) => ({ tripId, title: "Nope", context: { tripId }, content: { type: "doc", content: [] } }),
      "notebook:write",
    ],
  ])("%s refuses a caller who holds only the read scopes", async (name, input, scope) => {
    const call = await connect(["trips:read", "notebook:read"]);
    const refused = await call(name, input(randomUUID()));
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(`This token does not hold the "${scope}" scope.`);
  });
});
