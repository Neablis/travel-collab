import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { newPageDoc } from "@tc/contracts";
import { executeTripCommand } from "@/server/planning/commands";
import { executePageCommand } from "@/server/planning/pageCommands";
import { getPage } from "@/server/planning/pages";
import { acceptInvite, createInvite } from "@/server/access/invites";
import { db } from "@/server/db/client";
import { apiIdempotencyKeys } from "@/server/db/schema";
import { requestHash, reserveKey } from "@/server/public-api/idempotency";
import { getTripCover } from "@/server/library/tripCovers";
import { getTripDetail } from "@/server/planning/projections";
import { entitleAccounts } from "@/server/test-support/entitledAccount";

// A write whose answer was lost is sent again with its first `Idempotency-Key`. By then somebody else
// may have written since, and the repeat must not put the older value back (KI-2026-12-22-b).

process.env.EXTERNAL_DATA_OFFLINE = "true";
let me = "";
vi.mock("@/server/identity/auth", () => ({ auth: vi.fn(async () => ({ user: { id: me } })) }));
const listInvites = vi.hoisted(() => vi.fn());
vi.mock("@/server/access/invites", async (original) => {
  const real = await original<typeof import("@/server/access/invites")>();
  listInvites.mockImplementation(real.listInvites);
  return { ...real, listInvites };
});
// The Unsplash ping runs after the response, which needs a Next request scope.
vi.mock("next/server", async (original) => ({ ...(await original<typeof import("next/server")>()), after: () => undefined }));

const pageRoute = await import("@/app/api/trips/[tripId]/pages/[pageId]/route");
const memberRoute = await import("@/app/api/trips/[tripId]/members/[userId]/route");
const coverRoute = await import("@/app/api/trips/[tripId]/cover/route");
const commandRoute = await import("@/app/api/trips/[tripId]/commands/route");
const batchRoute = await import("@/app/api/trips/[tripId]/commands/batch/route");
const coverSearch = await import("@/app/api/trips/[tripId]/cover/search/route");

let owner = "";
let guest = "";
let tripId = "";
let pageId = "";

beforeEach(async () => {
  const run = randomUUID().slice(0, 8);
  owner = `dev-repeat-owner-${run}`;
  guest = `dev-repeat-guest-${run}`;
  me = owner;
  tripId = randomUUID();
  pageId = randomUUID();
  await entitleAccounts([owner]);
  await executeTripCommand({ type: "CreateTrip", tripId, name: "Kyoto" }, owner);
  await executePageCommand({ type: "CreatePage", tripId, pageId, title: "First", context: { tripId }, content: newPageDoc() }, owner);
});

const request = (method: string, body: unknown, key?: string, account?: string) =>
  new Request("http://test/api/write", {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(key === undefined ? {} : { "Idempotency-Key": key }),
      ...(account === undefined ? {} : { "X-Expected-Account": account }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const rename = (title: string, key?: string, account?: string) =>
  pageRoute.PATCH(request("PATCH", { title }, key, account), { params: Promise.resolve({ tripId, pageId }) });
const title = async () => (await getPage(pageId))?.title;

describe("a notebook rename sent twice", () => {
  it("answers the repeat without renaming again over a newer title", async () => {
    const key = randomUUID();
    const first = await rename("Mine", key);
    expect((await rename("Somebody else's", randomUUID())).status).toBe(200);

    const again = await rename("Mine", key);

    expect(await title()).toBe("Somebody else's");
    expect(again.status).toBe(200);
    // The page as it is now, and no copy of it kept for the answer.
    expect(await first.json()).toMatchObject({ page: { title: "Mine" } });
    expect(await again.json()).toMatchObject({ page: { title: "Somebody else's" } });
    const [row] = await db.select().from(apiIdempotencyKeys).where(eq(apiIdempotencyKeys.key, key));
    expect(row).toMatchObject({ statusCode: 200, response: null });
  });

  it("asks a repeat to try again while the first is still being saved, and writes nothing", async () => {
    const key = randomUUID();
    const path = "/api/write";
    await reserveKey(owner, key, { method: "PATCH", path, requestHash: requestHash({ title: "Mine" }) }, new Date());
    expect((await rename("Mine", key)).status).toBe(503);
    expect(await title()).toBe("First");
  });

  it("refuses a key already used for another change, and changes nothing", async () => {
    const key = randomUUID();
    await rename("Mine", key);
    expect((await rename("Different", key)).status).toBe(400);
    expect(await title()).toBe("Mine");
  });
});

describe("a member change sent twice", () => {
  const params = () => ({ params: Promise.resolve({ tripId, userId: guest }) });
  const role = async (to: string, key: string) => memberRoute.PATCH(request("PATCH", { role: to }, key), params());
  type Access = { access: { members: { userId: string; role: string }[]; invites: unknown[] } };
  const roleIn = (answer: Access) => answer.access.members.find((m) => m.userId === guest)?.role;
  const join = async () => {
    const invite = await createInvite(tripId, owner, { email: null, role: "viewer" });
    expect((await acceptInvite(invite.token, guest)).ok).toBe(true);
  };

  it("leaves a newer role standing, and answers the repeat with the people as they are now", async () => {
    await join();
    const key = randomUUID();
    await role("editor", key);
    await role("suggester", randomUUID());

    const again = await role("editor", key);

    expect(again.status).toBe(200);
    expect(roleIn((await again.json()) as Access)).toBe("suggester");
  });

  it("counts a change as made though its answer could not be built", async () => {
    await join();
    const key = randomUUID();
    listInvites.mockRejectedValueOnce(new Error("the list broke"));
    await expect(role("editor", key)).rejects.toThrow("the list broke");
    await role("suggester", randomUUID());

    expect(roleIn((await (await role("editor", key)).json()) as Access)).toBe("suggester");
  });

  it("does not remove somebody who has joined again since", async () => {
    await join();
    const key = randomUUID();
    const remove = () => memberRoute.DELETE(request("DELETE", undefined, key), params());
    expect((await remove()).status).toBe(200);
    await join();

    const again = await remove();

    expect(again.status).toBe(200);
    expect(roleIn((await again.json()) as Access)).toBe("viewer");
  });
});

describe("a cover change sent twice", () => {
  const params = () => ({ params: Promise.resolve({ tripId }) });
  const pick = async (index: number, key: string) => {
    const found = await coverSearch.GET(new Request("http://test/x?q=kyoto"), params());
    const { results } = (await found.json()) as { results: unknown[] };
    return coverRoute.PUT(request("PUT", { candidate: results[index] }, key), params());
  };
  const move = (position: number, key: string) => coverRoute.PATCH(request("PATCH", { position }, key), params());

  it("does not keep a refusal: the same change goes through once it can", async () => {
    const key = randomUUID();
    expect((await move(10, key)).status).toBe(404);
    await pick(0, randomUUID());
    expect((await move(10, key)).status).toBe(200);
    expect((await getTripCover(tripId))?.position).toBe(10);
  });

  it("leaves a newer pick, a newer position and a newer cover standing", async () => {
    const [picked, moved, cleared] = [randomUUID(), randomUUID(), randomUUID()];
    expect((await pick(0, picked)).status).toBe(200);
    expect((await pick(1, randomUUID())).status).toBe(200);
    const newer = await getTripCover(tripId);
    expect((await pick(0, picked)).status).toBe(200);
    expect(await getTripCover(tripId)).toEqual(newer);

    await move(10, moved);
    await move(90, randomUUID());
    expect((await move(10, moved)).status).toBe(200);
    expect((await getTripCover(tripId))?.position).toBe(90);

    const clear = () => coverRoute.DELETE(request("DELETE", undefined, cleared), params());
    await clear();
    await pick(0, randomUUID());
    expect((await clear()).status).toBe(200);
    expect(await getTripCover(tripId)).not.toBeNull();
  });
});

// The device sends what one person typed; a browser signed in as another since must not write it (KI-2026-12-22-d).
describe("a queued write that arrives under another account", () => {
  it("is refused on every route a queued write goes to, before anything is written", async () => {
    const command = { type: "SetTripName", tripId, name: "Osaka" };
    const params = { params: Promise.resolve({ tripId }) };
    const answers = [
      await rename("Mine", randomUUID(), guest),
      await commandRoute.POST(request("POST", command, randomUUID(), guest), params),
      await batchRoute.POST(request("POST", { units: [{ key: randomUUID(), commands: [command] }] }, undefined, guest), params),
    ];
    expect(answers.map((a) => a.status)).toEqual([401, 401, 401]);
    expect(await title()).toBe("First");
    expect((await getTripDetail(tripId))?.name).toBe("Kyoto");
  });

  it("goes through under the account that made it", async () => {
    expect((await rename("Mine", randomUUID(), owner)).status).toBe(200);
  });
});
