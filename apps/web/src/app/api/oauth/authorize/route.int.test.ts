// **The consent decision**, against a real database. The gates (a session
// on this origin, and Premium for Premium scopes) and amendment A: every
// answer that goes back to the client carries `iss`, Allow and Deny alike.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { db } from "@/server/db/client";
import { oauthCodes, users } from "@/server/db/schema";
import { issueGrant } from "@/server/entitlements/grants";
import { livePlanVersion } from "@/server/entitlements/planVersions";
import { registerClient, resolveClient } from "@/server/oauth/clients";
import { listGrants } from "@/server/oauth/grants";
import { mcpResource, oauthIssuer } from "@/server/oauth/metadata";
import { makeTestAgent } from "@/server/poppy/testAgent";
import { keyedDigest } from "@/server/secrets/keyedDigest";
import { upsertUser } from "@/server/identity/users";

let currentUserId: string | null = null;
// What the session says about its second factor; empty for the account that has none.
let claims: { mfaAt?: number; signedInAt?: number } = {};
vi.mock("@/server/identity/auth", () => ({
  auth: vi.fn(async () => (currentUserId === null ? null : { user: { id: currentUserId }, ...claims })),
}));
// Real, except where a test has a metadata document change between the page and the click.
vi.mock("@/server/oauth/clients", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/oauth/clients")>();
  return { ...actual, resolveClient: vi.fn(actual.resolveClient) };
});

const { POST } = await import("./route");

const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const REDIRECT = "https://example.com/cb";

async function account(premium: boolean): Promise<string> {
  const id = `oauth-${randomUUID()}`;
  await upsertUser({ id, email: `${id}@example.test`, name: null, image: null });
  if (premium) {
    const plan = livePlanVersion("premium");
    await issueGrant({
      userId: id,
      planId: plan.planId,
      planVersion: plan.version,
      source: "admin",
      grantedBy: "dev-operator",
      reason: "M55 part 2 fixture.",
      expiresAt: null,
    });
  }
  return id;
}

async function authorizeParams(): Promise<Record<string, string>> {
  const registered = await registerClient({ client_name: "Test", redirect_uris: [REDIRECT] }, randomUUID());
  return {
    client_id: registered.ok ? String(registered.body.client_id) : "",
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "s-1",
    scope: "trips:read notebook:write",
    resource: mcpResource(),
  };
}

const decide = (body: unknown, origin: string | null = oauthIssuer()) =>
  POST(
    new Request(`${oauthIssuer()}/api/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(origin === null ? {} : { origin }) },
      body: JSON.stringify(body),
    }),
  );

describe("POST /api/oauth/authorize", () => {
  // Amendment N: the person copies it to another device, which takes more than a minute.
  it.each([
    ["five minutes for a loopback app on another device", "http://127.0.0.1:8931/cb", true, 5],
    ["one minute for a loopback app on this device", "http://127.0.0.1:8931/cb", false, 1],
    ["one minute for a website, whatever the page says", REDIRECT, true, 1],
  ])("gives a code %s", async (_, redirect, carried, minutes) => {
    currentUserId = await account(true);
    const registered = await registerClient({ client_name: "Test", redirect_uris: [redirect] }, randomUUID());
    if (!registered.ok) throw new Error("not registered");
    const params = { ...(await authorizeParams()), client_id: String(registered.body.client_id), redirect_uri: redirect };
    const res = await decide({ params, decision: "allow", scopes: ["trips:read"], clientName: "Test", carried });
    const code = new URL((await res.json()).redirectTo).searchParams.get("code")!;
    const [row] = await db.select().from(oauthCodes).where(eq(oauthCodes.codeHash, keyedDigest(code).digest));
    expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBe(minutes * 60_000);
  });

  it("answers Allow with a code, the state and iss", async () => {
    currentUserId = await account(true);
    const res = await decide({
      params: await authorizeParams(),
      decision: "allow",
      scopes: ["trips:read"],
      clientName: "Test",
    });
    expect(res.status).toBe(200);
    const target = new URL((await res.json()).redirectTo);
    expect(`${target.origin}${target.pathname}`).toBe(REDIRECT);
    expect(target.searchParams.get("code")).toMatch(/^tcc_/);
    expect(target.searchParams.get("state")).toBe("s-1");
    expect(target.searchParams.get("iss")).toBe(oauthIssuer());
  });

  it("answers Deny with access_denied, the state and iss", async () => {
    currentUserId = await account(true);
    const res = await decide({ params: await authorizeParams(), decision: "deny" });
    const target = new URL((await res.json()).redirectTo);
    expect(target.searchParams.get("error")).toBe("access_denied");
    expect(target.searchParams.get("state")).toBe("s-1");
    expect(target.searchParams.get("iss")).toBe(oauthIssuer());
    expect(target.searchParams.has("code")).toBe(false);
  });

  describe("while two-step sign-in is on", () => {
    async function allow() {
      return decide({ params: await authorizeParams(), decision: "allow", scopes: ["trips:read"], clientName: "Test" });
    }
    async function accountWithMfa(): Promise<string> {
      const id = await account(true);
      await db.update(users).set({ mfaEnabledAt: new Date() }).where(eq(users.id, id));
      return id;
    }

    it("refuses Allow with 403 and grants nothing unless a second factor passed in the last ten minutes", async () => {
      currentUserId = await accountWithMfa();
      claims = { signedInAt: Date.now(), mfaAt: Date.now() - 11 * 60 * 1000 };
      const res = await allow();
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "fresh-check-required" });
      expect(await listGrants(currentUserId)).toHaveLength(0);
    });

    it("allows once it has, and still lets Deny through without one", async () => {
      currentUserId = await accountWithMfa();
      claims = { mfaAt: Date.now() - 60 * 1000 };
      expect((await allow()).status).toBe(200);
      claims = {};
      const denied = await decide({ params: await authorizeParams(), decision: "deny" });
      expect(denied.status).toBe(200);
    });

    it("asks nothing of an account with two-step sign-in off", async () => {
      currentUserId = await account(true);
      claims = {};
      expect((await allow()).status).toBe(200);
    });
  });

  // Decision 10: a free account consents to reading. A Premium scope in the
  // choice is refused whole, never silently dropped from the grant.
  it("lets a free account allow reading, and refuses it a Premium scope with 402", async () => {
    currentUserId = await account(false);
    const refused = await decide({
      params: await authorizeParams(),
      decision: "allow",
      scopes: ["trips:read", "notebook:write"],
      clientName: "Test",
    });
    expect(refused.status).toBe(402);
    expect(await refused.json()).toEqual({ error: "api-not-entitled", premiumScopes: ["notebook:write"] });
    expect(await listGrants(currentUserId)).toEqual([]);

    const res = await decide({
      params: await authorizeParams(),
      decision: "allow",
      scopes: ["trips:read"],
      clientName: "Test",
    });
    expect(res.status).toBe(200);
    const grants = await listGrants(currentUserId);
    expect(grants).toHaveLength(1);
    expect(grants[0]!.scopes).toEqual(["trips:read"]);
  });

  it("refuses another origin, and a request with none", async () => {
    currentUserId = await account(true);
    const body = { params: await authorizeParams(), decision: "allow", scopes: ["trips:read"] };
    expect((await decide(body, "https://evil.example")).status).toBe(403);
    expect((await decide(body, null)).status).toBe(403);
  });

  it("refuses with no session", async () => {
    currentUserId = null;
    expect((await decide({ params: await authorizeParams(), decision: "deny" })).status).toBe(401);
  });

  it("refuses a scope the client did not ask for, and an empty choice", async () => {
    currentUserId = await account(true);
    const params = await authorizeParams();
    expect((await decide({ params, decision: "allow", scopes: ["library:write"] })).status).toBe(400);
    expect((await decide({ params, decision: "allow", scopes: [] })).status).toBe(400);
  });

  // The grant keeps the name, and connected apps show it: it must be the one
  // the person read, not whatever the document says by the time they click.
  it("refuses Allow when a metadata document's name changed after the page showed it", async () => {
    currentUserId = await account(true);
    const url = `https://app.example/oauth/${randomUUID()}.json`;
    vi.mocked(resolveClient).mockResolvedValue({
      ok: true,
      client: { id: null, clientId: url, kind: "cimd", clientName: "Claude", redirectUris: [REDIRECT], cimdHost: "app.example", authMethod: "none", jwksUri: null, logoUri: null },
    });
    const params = { ...(await authorizeParams()), client_id: url };
    try {
      const res = await decide({ params, decision: "allow", scopes: ["trips:read"], clientName: "Some App" });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "client-changed" });
      expect(await listGrants(currentUserId)).toEqual([]);
      const same = await decide({ params, decision: "allow", scopes: ["trips:read"], clientName: "Claude" });
      expect(same.status).toBe(200);
    } finally {
      vi.mocked(resolveClient).mockReset();
    }
  });

  it("shows an unknown client rather than redirecting to the redirect it names", async () => {
    currentUserId = await account(true);
    const params = { ...(await authorizeParams()), client_id: randomUUID(), redirect_uri: "https://evil.example/cb" };
    const res = await decide({ params, decision: "allow", scopes: ["trips:read"] });
    expect(res.status).toBe(400);
    expect(await res.json()).not.toHaveProperty("redirectTo");
  });

  // Poppy 1.0 §4.5: a Personal Agent that names no resource gets one sign-in
  // for every resource — the grant defaults to the domain and covers both, and
  // the code binds to none.
  it("leaves a Personal Agent that named no resource with a grant for every resource and an unbound code", async () => {
    currentUserId = await account(true);
    const agent = await makeTestAgent({ issuer: oauthIssuer() });
    const redirectUri = String(agent.document.redirect_uris && (agent.document.redirect_uris as string[])[0]);
    vi.mocked(resolveClient).mockResolvedValue({
      ok: true,
      client: {
        id: null,
        clientId: agent.clientId,
        kind: "cimd",
        clientName: "Test Agent",
        redirectUris: [redirectUri],
        cimdHost: new URL(agent.clientId).host,
        authMethod: "private_key_jwt",
        jwksUri: agent.document.jwks_uri as string,
        logoUri: null,
      },
    });
    try {
      const params = {
        client_id: agent.clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        code_challenge: CHALLENGE,
        code_challenge_method: "S256",
        state: "s-1",
        scope: "trips:read",
      };
      const res = await decide({ params, decision: "allow", scopes: ["trips:read"], clientName: "Test Agent" });
      expect(res.status).toBe(200);
      const target = new URL((await res.json()).redirectTo);
      expect(target.searchParams.get("code")).toMatch(/^tcc_/);
      const [grant] = await listGrants(currentUserId);
      expect(grant).toEqual(expect.objectContaining({ resource: oauthIssuer(), coversAllResources: true }));
      const { digest } = keyedDigest(target.searchParams.get("code")!);
      const [code] = await db.select().from(oauthCodes).where(eq(oauthCodes.codeHash, digest));
      expect(code!.resource).toBeNull();
    } finally {
      vi.mocked(resolveClient).mockReset();
    }
  });
});
