import { createHash } from "node:crypto";
import {
  MissingRequiredClientCapabilityError,
  Server,
  type Tool,
  UnsupportedProtocolVersionError,
} from "@modelcontextprotocol/server";
import { scopeRequiresPremium, type ApiScope } from "@tc/contracts";
import { DECLARED, SERVER_FAILED } from "@/server/public-api/route";
import { callTool, type McpCaller } from "./dispatch";
import { inputSchemaFor, outputSchemaFor } from "./schemas";
import type { McpTool } from "./tools";

// **One MCP server per request, for one caller** (ADR-083 §8). Stateless:
// nothing outlives the request, so any function instance can answer the next.
//
// The SDK's low-level `Server` rather than `McpServer`: `McpServer` builds each
// input schema from Zod itself, and ours must be the route's own, through
// `inputSchemaFor`, which `conformance.test.ts` compares against the route.

/**
 * **The connector's version, and the tool table it was published for.**
 *
 * The same discipline `API_VERSION`/`API_FINGERPRINT` keep for the REST
 * reference (`public-api/openapi.ts`), for the same reason: the version sat
 * at `1.0.0` while tools were added, so a client comparing versions was told
 * nothing had changed. `conformance.test.ts` recomputes the fingerprint from
 * the unfiltered table `tools/list` serves and fails, naming the new value,
 * when it differs from the one recorded here.
 *
 * When that test fails: bump the version by semver — **patch** for prose only
 * (a description, a title), **minor** for anything additive (a new tool, an
 * optional input, an output field), **major** for anything that breaks a
 * caller (a tool or field removed or renamed, a newly required input) — then
 * paste the fingerprint the failure printed into `MCP_TOOLS_FINGERPRINT`, and
 * add a line to `docs/contracts/CHANGELOG.md`. Change both in the same diff.
 * 1.1.0: `outputSchema`/`structuredContent`, grant-filtered `tools/list`.
 * 1.1.1: error results drop `structuredContent` (it cannot conform to the
 * success `outputSchema` a strict client validates it against); the tool
 * table is unchanged, so the fingerprint does not move.
 */
export const SERVER_INFO = { name: "caesura", title: "Caesura", version: "1.1.1" } as const;
export const MCP_TOOLS_FINGERPRINT = "0a5d0bc84943c84bce0c9419ae99c62a15b102b62c2f63dca10b7332e7cb2d88";

/**
 * sha256 of the unfiltered `tools/list` answer, keys sorted at every level —
 * so the fingerprint moves when the served table does, and never because of
 * property order. The grant-filtered list is a subset of this table, so it
 * needs no fingerprint of its own.
 */
export function toolsFingerprint(tools: readonly McpTool[]): string {
  return createHash("sha256").update(canonicalJson(listedTools(tools))).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

// 2026-07-28 lets a client cache `tools/list`. The list is filtered by the
// caller's grant, so it stays `private`: a shared cache must never hand one
// grant's tools to another. A minute bounds how long a deploy that changes
// the table — or a plan change that widens what the grant may call — goes
// unseen, since `listChanged` is false and nothing else would say so.
const TOOLS_LIST_CACHE = { ttlMs: 60_000, cacheScope: "private" } as const;

/** What one grant may call: the scopes it holds, and whether its owner holds Premium. */
export interface McpGrant {
  readonly scopes: ReadonlySet<ApiScope>;
  readonly premium: boolean;
}

/**
 * Whether `grant` can call `tool` at all: a public read always, else a held
 * scope (or its `orScope` twin) the plan lets it use. The same rule
 * `actorHasScope` applies in `route()`, read off the declaration, so the
 * list never offers a tool whose first answer is a 402 or 403. A legacy
 * grant that named no scope at consent holds every scope
 * (`authorizeRequest.ts`), so it lists everything its plan allows; a grant
 * holding none lists the public reads.
 */
function grantCanCall(tool: McpTool, grant: McpGrant): boolean {
  const { scope, orScope } = tool.handler[DECLARED];
  if (scope === undefined) return true;
  return [scope, orScope].some(
    (held) => held !== undefined && grant.scopes.has(held) && (grant.premium || !scopeRequiresPremium(held)),
  );
}

/** The scope line under a tool's description: every scope that satisfies it, and the Premium gate. */
function scopeLine(tool: McpTool): string {
  const { scope, orScope } = tool.handler[DECLARED];
  if (scope === undefined) return "A public read: no scope is needed.";
  const needs = orScope === undefined ? `the "${scope}" scope` : `the "${scope}" scope (or "${orScope}")`;
  const premium = [scope, orScope].every((s) => s === undefined || scopeRequiresPremium(s));
  return `Needs ${needs}${premium ? ", on the Premium plan" : ""}.`;
}

/**
 * What `tools/list` answers: each tool the grant can call, its route's input
 * and output schemas, and the scope it needs. No `grant` is the whole table —
 * the fingerprint's input, and what a caller with every scope on Premium
 * sees; the route always passes the caller's own.
 */
export function listedTools(tools: readonly McpTool[], grant?: McpGrant): Tool[] {
  return tools
    .filter((tool) => grant === undefined || grantCanCall(tool, grant))
    .map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: `${tool.description}\n\n${scopeLine(tool)}`,
      // Built from the route's JSON Schema, so JSON all the way down; `schemas.ts`
      // only types its properties as `object`, which SDK v2 will not take as JSON.
      inputSchema: inputSchemaFor(tool) as Tool["inputSchema"],
      outputSchema: outputSchemaFor(tool) as Tool["outputSchema"],
      annotations: { title: tool.title, ...tool.annotations },
    }));
}

/**
 * The server for one request, whose calls spend `caller`'s bearer. `tools` is
 * passed in because the table imports v1 routes, which this folder may not;
 * so are `instructions`, whose digest reads the same constants `agents.md` does.
 */
export function buildServer(tools: readonly McpTool[], caller: McpCaller, instructions: string): Server {
  const server = new Server(SERVER_INFO, {
    capabilities: { tools: { listChanged: false } },
    instructions,
    cacheHints: { "tools/list": TOOLS_LIST_CACHE },
  });
  // The 2025 transport's own refusals, such as a 406, and a failed send or
  // encode arrive here, not at the handler's `onerror`.
  server.onerror = reportMcpError;
  const listed = listedTools(tools, caller);
  server.setRequestHandler("tools/list", () => ({ tools: listed }));
  server.setRequestHandler("tools/call", async ({ params }) => {
    const tool = tools.find((t) => t.name === params.name);
    if (tool === undefined) {
      const message = `No tool is called "${params.name}".`;
      // Text alone, as every tool error: `structuredContent` here would
      // be validated against a success `outputSchema` and refused.
      return { content: [{ type: "text", text: `${message} (invalid-request)` }], isError: true };
    }
    // The SDK answers a handler's throw in-band with the exception's message
    // and tells no `onerror`, so a fault here went unlogged while its text
    // reached the model (KI-2026-10-28-b). Logged without the input, which is
    // the caller's content.
    try {
      return await callTool(tool, params.arguments ?? {}, caller);
    } catch (error) {
      console.error("mcp tool threw", { tool: tool.name, error });
      return { content: [{ type: "text", text: TOOL_FAILED }], isError: true };
    }
  });
  return server;
}

/**
 * What a tool call whose own code threw answers: nothing of the exception, in
 * the words and code `dispatch.ts` answers a throwing re-check with, so a
 * model branches on one `server-error`.
 */
const TOOL_FAILED = `${SERVER_FAILED} (server-error)`;

/**
 * Log what the SDK reports. Reporting only: it has already answered the client
 * in-band. A misbehaving connector should not fill the error log with lines
 * that read as server faults, so a client's mistake is a warning.
 */
export function reportMcpError(error: Error): void {
  if (clientMistake(error)) console.warn("mcp request rejected", { error });
  else console.error("mcp handler error", { error });
}

/**
 * Whether the SDK refused the request for the client's own fault: a 406 or
 * 415, an unsupported revision, a missing capability, a header the body
 * contradicts, a full listen table, or a 2025 body that does not parse or
 * breaks a batch rule. The 2025 transport's only `SyntaxError` is its parse of
 * the body.
 */
function clientMistake(error: Error): boolean {
  return (
    error instanceof SyntaxError ||
    error instanceof UnsupportedProtocolVersionError ||
    error instanceof MissingRequiredClientCapabilityError ||
    /^(Rejected |Not Acceptable|Unsupported Media Type|Invalid Request|subscriptions\/listen refused)/.test(error.message)
  );
}
