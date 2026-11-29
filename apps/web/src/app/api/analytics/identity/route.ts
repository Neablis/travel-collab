import { auth } from "@/server/auth";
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
export async function GET() {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return new Response(null, { status: 204 });
  const distinctId = distinctIdFor(userId);
  if (distinctId === null) return new Response(null, { status: 204 });
  const identity = await identityFor(userId);
  if (identity === null) return new Response(null, { status: 204 });
  return Response.json({ distinctId, identity }, { headers: { "Cache-Control": "private, no-store" } });
}
