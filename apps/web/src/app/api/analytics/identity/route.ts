import { auth } from "@/server/identity/auth";
import { distinctIdFor } from "@/server/analytics/distinctId";
import { identityFor } from "@/server/analytics/identity";

// Who the Umami script should call this browser (ADR-094 decision 1).
//
// **Why a route and not the root layout reading the session:** `/`, `/security`
// and the Playbook pages are static (ADR-078), and a layout that reads the
// session would make every one of them dynamic. The layout stays static, and
// the analytics mount fetches this when the browser has the signed-in hint.
//
// The HMAC is computed here, so the raw account id never reaches the browser.
// 204 for everything that is not an identified visitor: signed out, no
// `UMAMI_ID_SECRET`, or a session whose row is gone. The script then runs
// anonymous.
// `no-store` on the 204s too: a cached signed-out answer would leave a
// signed-in browser anonymous if a CDN ever fronts the apex.
const none = () => new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });

/**
 * The signed-in visitor's pseudonymous `distinctId` and non-sensitive identity
 * traits for the Umami script, or an empty 204 when the visitor is anonymous.
 * Never returns the raw account id.
 */
export async function GET() {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return none();
  const distinctId = distinctIdFor(userId);
  if (distinctId === null) return none();
  const identity = await identityFor(userId);
  if (identity === null) return none();
  return Response.json({ distinctId, identity }, { headers: { "Cache-Control": "private, no-store" } });
}
