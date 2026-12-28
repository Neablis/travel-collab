// **The OAuth actor, through `route()`** (ADR-083 §7), as real HTTP against a
// real database: a `tco_` token resolves only inside an MCP dispatch, honours
// its grant's scopes there, reaches the owner's trips, and on a lapse keeps
// reading while its Premium scopes wait for the plan to return.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { executeTripCommand } from "@/server/planning/commands";
import { db } from "@/server/db/client";
import { oauthTokens } from "@/server/db/schema";
import { allGrantsFor, issueGrant, revokeGrant } from "@/server/entitlements/grants";
import { livePlanVersion } from "@/server/entitlements/planVersions";
import { runInMcpDispatch } from "@/server/oauth/dispatchContext";
import { grantOf } from "@/server/oauth/grants";
import { oauthIssuer } from "@/server/oauth/metadata";
import { keyedDigest } from "@/server/secrets/keyedDigest";
import { connectForTest as connect } from "@/server/test-support/oauthConnection";
import { upsertUser } from "@/server/identity/users";

vi.mock("@/server/identity/auth", () => ({ auth: vi.fn(async () => null) }));

const { GET: ACCOUNT } = await import("@/app/api/v1/account/route");
const { POST: CREATE_TRIP } = await import("@/app/api/v1/trips/route");
const { GET: GET_TRIP } = await import("@/app/api/v1/trips/[tripId]/route");

async function entitle(userId: string) {
  const premium = livePlanVersion("premium");
  await issueGrant({
    userId,
    planId: premium.planId,
    planVersion: premium.version,
    source: "admin",
    grantedBy: "dev-operator",
    reason: "M55 OAuth actor fixture.",
    expiresAt: null,
  });
}

async function entitled(): Promise<string> {
  const id = `oauth-actor-${randomUUID().slice(0, 8)}`;
  await upsertUser({ id, email: `${id}@example.test`, name: null, image: null });
  await entitle(id);
  return id;
}

const bearer = (secret: string) => new Request("http://localhost/x", { headers: { authorization: `Bearer ${secret}` } });
const NO_PARAMS = { params: Promise.resolve({} as Record<string, string>) };
const account = (secret: string) => ACCOUNT(bearer(secret), NO_PARAMS);
const inDispatch = <T>(fn: () => Promise<T>) => runInMcpDispatch(fn);

describe("a tco_ token outside an MCP dispatch", () => {
  // The audience binding: the token is minted for /api/mcp (RFC 8707), and the
  // tools reach the very handlers this calls, so only the dispatch marker
  // tells the two apart.
  // The challenge names v1's own metadata (the domain's), not /api/mcp's: an agent that
  // followed the latter would ask for a resource this grant is not for.
  it("is 401 on a bare /v1/account call, with the resource_metadata challenge, though it is valid", async () => {
    const { access } = await connect(await entitled(), ["account:read"]);
    const res = await account(access);
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe("unauthenticated");
    expect(res.headers.get("WWW-Authenticate")).toMatch(
      /^Bearer resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource", error="invalid_token"$/,
    );
    expect((await inDispatch(() => account(access))).status).toBe(200);
  });
});

describe("a tco_ token inside an MCP dispatch", () => {
  it("holds its grant's scopes and no others", async () => {
    const owner = await entitled();
    const narrow = await connect(owner, ["trips:read"]);
    const refused = await inDispatch(() => account(narrow.access));
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toEqual(expect.objectContaining({ code: "insufficient-scope", details: { required: "account:read" } }));

    const wide = await connect(owner, ["account:read"]);
    const allowed = await inDispatch(() => account(wide.access));
    expect(allowed.status).toBe(200);
    expect((await allowed.json()).userId).toBe(owner);
  });

  it("reaches any trip its owner can, and records the grant as used", async () => {
    const owner = await entitled();
    const tripId = randomUUID();
    expect((await executeTripCommand({ type: "CreateTrip", tripId, name: "Kyoto" }, owner)).ok).toBe(true);
    const { grant, access } = await connect(owner, ["trips:read"]);
    const res = await inDispatch(() => GET_TRIP(bearer(access), { params: Promise.resolve({ tripId }) }));
    expect(res.status).toBe(200);
    await vi.waitFor(async () => expect((await grantOf(grant.id))!.lastUsedAt).not.toBeNull());
  });

  // A client already calling /api/mcp gains nothing from being told to call
  // /api/mcp: a token made for another deployment needs a fresh connection.
  it("is 401 with its own reason when its token was made for another server", async () => {
    const { access } = await connect(await entitled(), ["account:read"]);
    // The audience lives on the token, not the grant: rewrite the token's own
    // resource, as if it had been minted elsewhere.
    const { digest } = keyedDigest(access);
    await db.update(oauthTokens).set({ resource: "https://elsewhere.example/api/mcp" }).where(eq(oauthTokens.tokenHash, digest));
    const res = await inDispatch(() => account(access));
    expect(res.status).toBe(401);
    expect((await res.json()).error.message).toBe("This token was issued for a different server. Connect again.");
  });

  // A lapse disables Premium scopes rather than revoking (decision 10): the
  // grant stays, reading keeps working for free, a write answers a 402 tool
  // error (no OAuth challenge, so MCP does not treat it as a dead credential),
  // and the same access token writes again once the plan is back.
  it("keeps reading on a lapse, answers a write with 402, and writes again on re-subscribe", async () => {
    const owner = await entitled();
    const { access } = await connect(owner, ["account:read", "trips:write"]);
    const create = () =>
      inDispatch(() =>
        CREATE_TRIP(
          new Request("http://localhost/api/v1/trips", {
            method: "POST",
            headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
            body: JSON.stringify({ name: "Lisbon" }),
          }),
          NO_PARAMS,
        ),
      );
    expect((await inDispatch(() => account(access))).status).toBe(200);
    expect((await create()).status).toBe(201);

    const [plan] = await allGrantsFor(owner);
    expect(await revokeGrant(plan!.id, "dev-operator")).toBe(true);
    expect((await inDispatch(() => account(access))).status).toBe(200);
    const lapsed = await create();
    expect(lapsed.status).toBe(402);
    expect(lapsed.headers.get("WWW-Authenticate")).toBeNull();
    const body = await lapsed.json();
    expect(body.error.code).toBe("not-entitled");
    expect(body.error.details).toMatchObject({ required: "trips:write", premium: true });

    await entitle(owner);
    expect((await create()).status).toBe(201);
  });
});

// **Two audiences, one token kind** (ADR-089 decision 4, Poppy 4.5 and 7): a
// grant made for the domain is the v1 API's, and one made for `/api/mcp` is the
// connector's. Each is refused at the other, so a token never works at an
// endpoint it was not issued for.
describe("a tco_ token's audience", () => {
  it("is accepted on v1 when the grant was made for the domain, and refused inside an MCP dispatch", async () => {
    const { access } = await connect(await entitled(), ["account:read"], new Date(), oauthIssuer());
    expect((await account(access)).status).toBe(200);
    const inMcp = await inDispatch(() => account(access));
    expect(inMcp.status).toBe(401);
    expect(inMcp.headers.get("WWW-Authenticate")).toMatch(/error="invalid_token"/);
  });

  it("is refused on v1 when the grant was made for /api/mcp, and accepted inside the dispatch", async () => {
    const { access } = await connect(await entitled(), ["account:read"]);
    expect((await account(access)).status).toBe(401);
    expect((await inDispatch(() => account(access))).status).toBe(200);
  });
});

// **A Personal Agent's token meets every gate `route()` applies** (M60, KI-2026-11-14-b):
// the cases above for an MCP dispatch, sent as a direct v1 call with a token made
// for the domain. The gates are shared code, and this is what stops a branch on
// the audience from quietly skipping one of them.
describe("a domain-audience tco_ token on v1", () => {
  const forDomain = (owner: string, scopes: Parameters<typeof connect>[1]) => connect(owner, scopes, new Date(), oauthIssuer());

  it("holds its grant's scopes and no others", async () => {
    const owner = await entitled();
    const { access } = await forDomain(owner, ["trips:read"]);
    const refused = await account(access);
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toEqual(expect.objectContaining({ code: "insufficient-scope", details: { required: "account:read" } }));
    expect(refused.headers.get("WWW-Authenticate")).toBe('Bearer error="insufficient_scope", scope="account:read"');
  });

  it("keeps reading while the owner's plan has lapsed, as the MCP audience does", async () => {
    const owner = await entitled();
    const { access } = await forDomain(owner, ["account:read"]);
    expect((await account(access)).status).toBe(200);

    const [plan] = await allGrantsFor(owner);
    expect(await revokeGrant(plan!.id, "dev-operator")).toBe(true);
    expect((await account(access)).status).toBe(200);

    await entitle(owner);
    expect((await account(access)).status).toBe(200);
  });

  // 403 and not 404, as for a `tc_` token: `tripAccessFor` answers `forbidden` to a
  // stranger and to an under-privileged member alike.
  it("reaches its owner's trip and is refused one its owner is not on", async () => {
    const owner = await entitled();
    const stranger = await entitled();
    const mine = randomUUID();
    const theirs = randomUUID();
    expect((await executeTripCommand({ type: "CreateTrip", tripId: mine, name: "Kyoto" }, owner)).ok).toBe(true);
    expect((await executeTripCommand({ type: "CreateTrip", tripId: theirs, name: "Lisbon" }, stranger)).ok).toBe(true);
    const { access } = await forDomain(owner, ["trips:read"]);
    const trip = (tripId: string) => GET_TRIP(bearer(access), { params: Promise.resolve({ tripId }) });

    expect((await trip(mine)).status).toBe(200);
    const refused = await trip(theirs);
    expect(refused.status).toBe(403);
    expect((await refused.json()).error.code).toBe("forbidden");
  });
});
