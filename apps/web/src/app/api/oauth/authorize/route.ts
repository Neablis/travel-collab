import { z } from "zod";
import { ApiScope, scopeRequiresPremium } from "@tc/contracts";
import type { SessionWithMfa } from "@/lib/authConfig";
import { auth } from "@/server/identity/auth";
import { needsFreshSecondFactor } from "@/server/mfa/state";
import { accountCan } from "@/server/entitlements/resolver";
import { parseAuthorizeRequest, redirectBack } from "@/server/oauth/authorizeRequest";
import { createGrant, issueCode } from "@/server/oauth/grants";
import { oauthIssuer } from "@/server/oauth/metadata";
import { isLoopback } from "@/server/oauth/redirects";

// **The consent decision: `POST /api/oauth/authorize`** (ADR-083 §6, *CSRF on
// the consent decision*).
//
// The consent page posts here with `fetch` and then sends the browser to the
// `redirectTo` it gets back. A native form POST that 302s to the client is what
// the CSP's `form-action 'self'` blocks, and that directive stays.
//
// **Nothing from the page is trusted but the choice**, and the name it showed,
// which Allow must match. The authorize request is parsed again from its
// parameters, so a page left open while the client's registration changed, or
// a forged body, is checked as if it had just arrived.
// Session only, same origin only: a credential must never be able to consent.

const Decision = z.object({
  params: z.record(z.string(), z.string()),
  decision: z.enum(["allow", "deny"]),
  scopes: z.array(ApiScope).default([]),
  /** The name the page showed, which Allow is bound to. */
  clientName: z.string().optional(),
  /** The person will copy the code to an app on another device (amendment N). */
  carried: z.boolean().default(false),
});

/** Record Allow or Deny for a signed-in person on this origin, answering where the browser goes next. */
export async function POST(request: Request) {
  const session = await auth();
  const userId = session?.user?.id;
  if (userId === undefined) return Response.json({ error: "unauthenticated" }, { status: 401 });
  // The session cookie is SameSite=Lax, and this is the second lock: a page on
  // another origin cannot post a consent, whatever it gets the browser to send.
  if (request.headers.get("origin") !== oauthIssuer()) {
    return Response.json({ error: "cross-origin" }, { status: 403 });
  }
  const body = Decision.safeParse(await request.json().catch(() => null));
  if (!body.success) return Response.json({ error: "invalid-decision" }, { status: 400 });

  const parsed = await parseAuthorizeRequest(body.data.params, { userId });
  if ("show" in parsed) return Response.json({ error: parsed.show.error, description: parsed.show.description }, { status: 400 });
  // Followed whatever the client: the person has just clicked on our page,
  // which is the click amendment M asks for.
  if ("redirectTo" in parsed) return Response.json({ redirectTo: parsed.redirectTo });
  const { request: authorize } = parsed;

  if (body.data.decision === "deny") {
    return Response.json({ redirectTo: redirectBack(authorize.redirectUri, authorize.state, { error: "access_denied" }) });
  }
  // M62 D8: a grant is a standing credential, as a token is, so Allow asks for a second
  // factor within ten minutes while two-step sign-in is on. Deny grants nothing.
  if (await needsFreshSecondFactor(userId, session as SessionWithMfa, new Date())) {
    return Response.json({ error: "fresh-check-required" }, { status: 403 });
  }
  const scopes = body.data.scopes;
  if (scopes.length === 0 || scopes.some((scope) => !authorize.scopes.includes(scope))) {
    return Response.json({ error: "invalid-scopes" }, { status: 400 });
  }
  // Decision 10: reading is free, so a free account consents to read scopes.
  // A Premium scope in the choice is refused whole, never silently dropped:
  // the consent screen disables those boxes, so one arriving here did not come
  // from the screen the person read. Checked again on every use, so a lapse
  // stops Premium scopes while the grant keeps reading.
  const premiumScopes = scopes.filter(scopeRequiresPremium);
  if (premiumScopes.length > 0 && !(await accountCan(userId, "api.tokens"))) {
    return Response.json({ error: "api-not-entitled", premiumScopes }, { status: 402 });
  }
  // A metadata document is fetched again here, so its owner could rename it
  // between the page and the click. The grant keeps this name, so it must be
  // the one the person read; reloading shows the new one.
  if (body.data.clientName !== authorize.client.clientName) {
    return Response.json({ error: "client-changed" }, { status: 409 });
  }
  const now = new Date();
  const grant = await createGrant({
    ownerId: userId,
    client: authorize.client,
    redirectUri: authorize.redirectUri,
    scopes,
    resource: authorize.resource,
    coversAllResources: authorize.coversAllResources,
    now,
  });
  const code = await issueCode({
    grantId: grant.id,
    codeChallenge: authorize.codeChallenge,
    redirectUri: authorize.redirectUri,
    resource: authorize.namedResource,
    // Only a loopback app can be out of the browser's reach, so only its code may live longer.
    carried: body.data.carried && isLoopback(authorize.redirectUri),
    now,
  });
  return Response.json({ redirectTo: redirectBack(authorize.redirectUri, authorize.state, { code }) });
}
