// **The two public library reads ask for no scope** (gap 9, Mitchell
// 2026-12-12). `GET /v1/cities` counts published days only and
// `GET /v1/discover/playbooks` lists published Playbooks only, so a grant
// that unticks `trips:read` and `library:read` still reads both, and a
// private Playbook stays out of both answers.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { SavedDay } from "@tc/contracts";
import { upsertUser } from "@/server/identity/users";
import { issueGrant } from "@/server/entitlements/grants";
import { livePlanVersion } from "@/server/entitlements/planVersions";
import { mintToken } from "@/server/api-tokens";

vi.mock("@/server/identity/auth", () => ({ auth: vi.fn(async () => null) }));

const { POST: CREATE } = await import("@/app/api/v1/playbooks/route");
const { PATCH } = await import("@/app/api/v1/playbooks/[playbookId]/route");
const { GET: CITIES } = await import("@/app/api/v1/cities/route");
const { GET: DISCOVER } = await import("@/app/api/v1/discover/playbooks/route");

const RUN = randomUUID().slice(0, 8);
const NO_PARAMS = { params: Promise.resolve({} as Record<string, string>) };
const P = (params: Record<string, string>) => ({ params: Promise.resolve(params) });

async function entitledToken(scopes: string[]): Promise<string> {
  const owner = `v1p-${RUN}-${randomUUID().slice(0, 8)}`;
  await upsertUser({ id: owner, email: `${owner}@example.test`, name: null, image: null });
  const premium = livePlanVersion("premium");
  await issueGrant({
    userId: owner,
    planId: premium.planId,
    planVersion: premium.version,
    source: "admin",
    grantedBy: "dev-operator",
    reason: "Gap 9 public-read fixture.",
    expiresAt: null,
  });
  const minted = await mintToken(owner, {
    name: "public-reads",
    scopes: scopes as Parameters<typeof mintToken>[1]["scopes"],
    tripIds: null,
    expiresInDays: 30,
  });
  if (!minted.ok) throw new Error("mint failed");
  return minted.created.secret;
}

const req = (secret: string, body?: unknown, method = "GET", url = "http://localhost/x") =>
  new Request(url, {
    method,
    headers: {
      authorization: `Bearer ${secret}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** A one-day Playbook touching `city`, published unless told otherwise. */
async function playbookIn(secret: string, city: string, publish: boolean): Promise<SavedDay> {
  const days = [
    {
      stops: [
        {
          title: "A stop",
          timeWindow: null,
          location: { name: `${city} centre`, city },
          notes: null,
          anchors: [],
          kind: "planned",
          tags: [],
          cost: null,
        },
      ],
    },
  ];
  const res = await CREATE(req(secret, { name: "Somewhere", days }, "POST"), NO_PARAMS);
  expect(res.status).toBe(201);
  const { playbook } = (await res.json()) as { playbook: SavedDay };
  if (publish) {
    const pub = await PATCH(req(secret, { visibility: "public" }, "PATCH"), P({ playbookId: playbook.savedDayId }));
    expect(pub.status).toBe(200);
  }
  return playbook;
}

describe("the public library reads", () => {
  /** A published and a private Playbook in one city, and a reader holding only `account:read`. */
  async function fixture(city: string) {
    const author = await entitledToken(["library:read", "library:write"]);
    const published = await playbookIn(author, city, true);
    const privateOne = await playbookIn(author, city, false);
    // A read-only grant with every library and trip scope unticked: only
    // `account:read` remains, which neither endpoint may ask for.
    const reader = await entitledToken(["account:read"]);
    return { published, privateOne, reader };
  }

  it("search_library_cities answers that grant, counting published days only", async () => {
    const city = `Publicville-${RUN}-cities`;
    const { reader } = await fixture(city);
    const res = await CITIES(
      req(reader, undefined, "GET", `http://localhost/api/v1/cities?q=${encodeURIComponent(city)}`),
      NO_PARAMS,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { city: string; days: number }[] };
    // One published day touches the city; the private one is not counted.
    expect(body.items).toEqual([{ city, days: 1 }]);
  });

  it("list_discover_playbooks answers that grant, listing published Playbooks only", async () => {
    const city = `Publicville-${RUN}-discover`;
    const { published, privateOne, reader } = await fixture(city);
    const res = await DISCOVER(
      req(reader, undefined, "GET", `http://localhost/api/v1/discover/playbooks?city=${encodeURIComponent(city)}`),
      NO_PARAMS,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { savedDayId: string; visibility: string }[] };
    expect(body.items.map((d) => d.savedDayId)).toEqual([published.savedDayId]);
    expect(body.items.map((d) => d.savedDayId)).not.toContain(privateOne.savedDayId);
    expect(body.items.every((d) => d.visibility === "public")).toBe(true);
  });
});
