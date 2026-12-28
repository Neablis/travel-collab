// **A tool answer is structured, and its text block stays** (the Dec 27, 2026
// review's MCP item): a client that validates gets `structuredContent`
// matching the advertised `outputSchema`; a model reading only `content`
// gets the same JSON it always did. Errors carry no `structuredContent`:
// the advertised `outputSchema` describes the success shape, and a strict
// client (MCP Inspector, Dec 27 2026) validates error results against it
// too, so an error envelope there fails validation instead of reaching
// the model. The refusal's code stays in the text, where it always was.
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DECLARED, type DeclaredHandler } from "@/server/public-api/route";
import { callTool, type McpCaller } from "./dispatch";
import type { McpTool } from "./tools";

vi.mock("@/server/identity/auth", () => ({ auth: vi.fn(async () => null) }));

/** A declared handler that answers `body` with `status`, and nothing else. */
function fakeTool(body: unknown, status = 200): McpTool {
  const handler = Object.assign(async () => Response.json(body, { status }), {
    [DECLARED]: {
      method: "GET" as const,
      scope: "trips:read" as const,
      kind: "resource" as const,
      def: { summary: "fake", scope: "trips:read" as const, response: z.object({ tripId: z.string() }), handle: async () => body },
    },
  }) as unknown as DeclaredHandler;
  return {
    name: "fake_tool",
    title: "Fake",
    description: "A fake tool.",
    handler,
    path: "/api/v1/trips/{tripId}",
    annotations: { readOnlyHint: true, openWorldHint: false },
  };
}

const caller: McpCaller = {
  request: new Request("https://example.test/api/mcp", { headers: { authorization: "Bearer tco_test" } }),
  userId: "user-1",
  grantId: "grant-1",
  scopes: new Set(["trips:read"]),
  premium: false,
};

describe("callTool structured results", () => {
  it("answers structuredContent beside the text block, the same value both ways", async () => {
    const result = await callTool(fakeTool({ tripId: "t-1" }), { tripId: "t-1" }, { ...caller });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ tripId: "t-1" });
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify({ tripId: "t-1" }) }]);
  });

  it("answers a refusal as text alone, no structuredContent to fail outputSchema validation", async () => {
    const refusal = { error: { code: "insufficient-scope", message: "No.", details: { required: "trips:write" } } };
    const result = await callTool(fakeTool(refusal, 403), { tripId: "t-1" }, { ...caller });
    expect(result.isError).toBe(true);
    expect(result).not.toHaveProperty("structuredContent");
    expect(result.content).toEqual([{ type: "text", text: 'No. (insufficient-scope)\n{"required":"trips:write"}' }]);
  });

  it("names a missing path parameter in text alone, no structuredContent", async () => {
    const result = await callTool(fakeTool({ tripId: "t-1" }), {}, { ...caller });
    expect(result.isError).toBe(true);
    expect(result).not.toHaveProperty("structuredContent");
    expect(result.content).toEqual([{ type: "text", text: '"tripId" is required. (invalid-request)' }]);
  });
});
