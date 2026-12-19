// **MCP server card: `GET /.well-known/mcp.json`** (M66 D4). Where an agent handed
// only the host learns there is an MCP server, and where. The format is a draft
// (SEP-1649), so the card holds only fields we can keep true: what `SERVER_INFO`
// says, the endpoint, the transport, where OAuth is discovered and where the
// agent's own instructions are. `/.well-known/mcp` redirects here (`next.config.ts`).
//
// **Reachability is not this file's to decide.** Bot protection in front of the
// deployment must exempt this path — see `docs/guidelines/using-the-api.md`.
//
// A plain static handler, absolute URLs from the configured origin as
// `api-catalog/route.ts` does.
import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { SERVER_INFO } from "@/server/mcp/server";

/** The card, every href absolute against the deployment's configured origin. The request is ignored for the same bind-address reason as the api-catalog's. */
export function GET(_request?: Request) {
  const origin = deploymentOrigin();
  const card = {
    name: SERVER_INFO.name,
    title: SERVER_INFO.title,
    version: SERVER_INFO.version,
    endpoint: `${origin}/api/mcp`,
    transport: "streamable-http",
    oauth: { protectedResourceMetadata: `${origin}/.well-known/oauth-protected-resource/api/mcp` },
    agents: `${origin}/agents.md`,
  };
  return new Response(JSON.stringify(card), {
    headers: { "content-type": "application/json", "cache-control": "public, max-age=3600" },
  });
}
