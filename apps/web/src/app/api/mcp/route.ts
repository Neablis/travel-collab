import { createMcpHandler } from "@modelcontextprotocol/server";
import type { McpCaller } from "@/server/mcp/dispatch";
import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { buildServer, reportMcpError } from "@/server/mcp/server";
import { runInMcpDispatch } from "@/server/oauth/dispatchContext";
import { poppyGate } from "@/server/poppy/sessions";
import { resolveActor } from "@/server/public-api/actor";
import { oauthChallenge } from "@/server/oauth/metadata";
import { oauthRefusalResponse } from "@/server/public-api/route";
import { agentDigest } from "./agentsMd";
import { TOOLS } from "./tools";

// **The MCP connector: `POST /api/mcp`** (ADR-083 §8). Streamable HTTP,
// stateless: no `Mcp-Session-Id` and no stream to resume, because the
// deployment promises no sticky routing to come back to (a Vercel function had
// none when this was written). One SDK handler serves both
// revisions: 2026-07-28, sessionless by design, and 2025-11-25, whose
// `initialize` handshake the SDK's stateless fallback answers and then
// forgets. That fallback answers a 2025 client with a one-event SSE stream
// rather than a JSON body; one path was chosen over keeping JSON (2026-10-28).
//
// **The credential is resolved before any MCP is parsed.** A client with no
// token, or a dead one, gets the 401 whose `resource_metadata` starts the OAuth
// flow, rather than a JSON-RPC error it would not know to refresh on. Only an
// OAuth access token is taken here: a session cookie would let any page the
// person visits call tools as them, and a `tc_` token belongs to `/api/v1`.

/** One JSON-RPC exchange with the connector, as the OAuth token's holder, or the refusal of that token. */
export async function POST(request: Request): Promise<Response> {
  // A Personal Agent's Session header (Poppy 5.3) is verified first, so its 400
  // is not hidden behind the 401 a client without a token would get. A request
  // without the header never enters it.
  let session: Exclude<Awaited<ReturnType<typeof poppyGate>>, { refused: Response }>;
  try {
    const gate = await poppyGate(request, {}, "mcp");
    if ("refused" in gate) return gate.refused;
    session = gate;
  } catch (error) {
    console.error("mcp session verification threw", { error });
    return Response.json(
      { error: { code: "server-error", message: "Something went wrong. The failure has been logged." } },
      { status: 500 },
    );
  }
  const header = request.headers.get("authorization");
  if (header === null) {
    return Response.json(
      { error: { code: "unauthenticated", message: "Connect with OAuth to use this server." } },
      { status: 401, headers: oauthChallenge(false) },
    );
  }
  let resolution: Awaited<ReturnType<typeof resolveActor>>;
  try {
    resolution = await runInMcpDispatch(() => resolveActor(request));
  } catch (error) {
    console.error("mcp credential resolution threw", { error });
    return Response.json(
      { error: { code: "server-error", message: "Something went wrong. The failure has been logged." } },
      { status: 500 },
    );
  }
  if (!resolution.ok && resolution.refusal.reason === "oauth") return oauthRefusalResponse(resolution.refusal.refusal);
  if (!resolution.ok || resolution.actor.via !== "oauth") return oauthRefusalResponse({ reason: "unknown" });

  // Opened only now that the token is accepted: no row for a request the credential refuses.
  try {
    const ended = await session.open(resolution.actor.userId);
    if (ended !== null) return ended;
  } catch (error) {
    console.error("mcp session open threw", { error });
    return Response.json(
      { error: { code: "server-error", message: "Something went wrong. The failure has been logged." } },
      { status: 500 },
    );
  }

  const caller: McpCaller = {
    request,
    userId: resolution.actor.userId,
    grantId: resolution.actor.grantId,
    scopes: resolution.actor.scopes,
    premium: resolution.actor.premium,
  };
  const handler = createMcpHandler(() => buildServer(TOOLS, caller, agentDigest(deploymentOrigin())), {
    legacy: "stateless",
    onerror: reportMcpError,
  });
  const response = await handler.fetch(request);
  // The 2025 fallback answers with its stream before the tool has run, so a
  // refusal is known only once the body ends. Read to the end, which every
  // answer here reaches: `subscriptions/listen` closes at once, since the
  // server advertises nothing to listen for. A client that disconnects only
  // ends the stream early: the fallback's teardown closes it, never errors it.
  const body = response.body === null ? null : await response.arrayBuffer();
  // The bearer lapsed between the check above and a tool's own: the same
  // HTTP refusal, so the client refreshes rather than the model giving up.
  return caller.refusal ?? new Response(body, response);
}

/** No stream to open and no session to end, so neither method exists here. */
function notAllowed(): Response {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

export const GET = notAllowed;
export const DELETE = notAllowed;
