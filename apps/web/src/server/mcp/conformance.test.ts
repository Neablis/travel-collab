// **Every tool is a v1 route under another name, and nothing more** (M55 D2,
// ADR-083 §8). A tool whose handler did not come through `route()` would skip
// the scope check, the error envelope and the rate limit; a schema that is not
// the route's would tell a model to send what the route refuses. Both are
// checked here against the declaration itself, read off the handler.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { API_SCOPES, scopeRequiresPremium, type ApiScope } from "@tc/contracts";
import { agentDigest } from "@/app/api/mcp/agentsMd";
import { TOOLS } from "@/app/api/mcp/tools";
import { CreatePlaybookBody } from "@/server/public-api/playbooks";
import { DECLARED, type DeclaredHandler } from "@/server/public-api/route";
import { inputSchemaFor, PAGING, toolSchemaOf } from "./schemas";
import { listedTools, MCP_TOOLS_FINGERPRINT, toolsFingerprint } from "./server";
import { mcpToolScopes } from "./toolScopes";
import { pathParams, type McpTool } from "./tools";

// The tools import v1 route modules, which reach `next-auth`; nothing here calls it.
vi.mock("@/server/identity/auth", () => ({ auth: vi.fn(async () => null) }));

/** Why this tool is not a faithful adapter of a declared v1 handler, if it is not. */
function declarationProblems(tool: McpTool): string[] {
  const declared = (tool.handler as Partial<DeclaredHandler>)[DECLARED];
  if (declared === undefined) return [`${tool.name}: its handler did not come through route()`];
  const problems: string[] = [];
  if (declared.method === "DELETE") problems.push(`${tool.name}: a connector deletes nothing (D4)`);
  if (tool.annotations.readOnlyHint !== (declared.method === "GET")) {
    problems.push(`${tool.name}: readOnlyHint says ${tool.annotations.readOnlyHint}, the route is ${declared.method}`);
  }
  if (!tool.annotations.readOnlyHint && tool.annotations.destructiveHint === undefined) {
    problems.push(`${tool.name}: a writer must say destructiveHint, which MCP otherwise reads as true`);
  }
  return problems;
}

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../app");

/**
 * Whether `path` is where `handler` answers: the route file its `{name}`s name
 * as `[name]` segments exports it for its method. A `{id}` beside a
 * `[tripId]` route would reach the handler with no `tripId`, and a `trip:
 * "path"` route answers that 500.
 */
async function pathProblems(tool: McpTool): Promise<string[]> {
  const file = path.join(APP, tool.path.replace(/\{(\w+)\}/g, "[$1]"), "route.ts");
  if (!existsSync(file)) return [`${tool.name}: ${tool.path} is no route file`];
  const routes = (await import(file)) as Record<string, unknown>;
  const method = tool.handler[DECLARED].method;
  return routes[method] === tool.handler ? [] : [`${tool.name}: ${tool.path} does not export its handler as ${method}`];
}

/**
 * Where the served schema differs from the route's own: every property it
 * offers is the route's, a path parameter, or the wrapper's paging; and it
 * requires what the route requires, less what the tool fixes or does not offer.
 */
function schemaProblems(tool: McpTool, served: Record<string, unknown>): string[] {
  const def = tool.handler[DECLARED].def;
  const source = def.body ?? def.query;
  const route = (source === undefined ? {} : toolSchemaOf(source)) as {
    properties?: Record<string, unknown>;
    required?: string[];
    anyOf?: unknown;
  };
  if (route.anyOf !== undefined) {
    return JSON.stringify(served.anyOf) === JSON.stringify(route.anyOf) ? [] : [`${tool.name}: its branches differ from the route's`];
  }
  const problems: string[] = [];
  const params = pathParams(tool);
  const properties = (served.properties ?? {}) as Record<string, unknown>;
  for (const [name, schema] of Object.entries(properties)) {
    if (params.includes(name)) continue;
    if (tool.handler[DECLARED].kind === "collection" && name in PAGING) continue;
    if (!(name in (route.properties ?? {}))) problems.push(`${tool.name}.${name}: the route takes no such field`);
    else if (JSON.stringify(schema) !== JSON.stringify(route.properties![name])) {
      problems.push(`${tool.name}.${name}: differs from the route's schema`);
    }
  }
  const takes = (name: string) => name in properties;
  const missing = (route.required ?? []).filter((name) => !takes(name) && !(tool.fixed !== undefined && name in tool.fixed));
  if (missing.length > 0) problems.push(`${tool.name}: the route requires ${missing.join(", ")}, which it neither takes nor fixes`);
  const required = (served.required ?? []) as string[];
  const expected = [...params, ...(route.required ?? []).filter(takes)];
  if (JSON.stringify([...required].sort()) !== JSON.stringify([...expected].sort())) {
    problems.push(`${tool.name}: requires [${required.join(", ")}], the route [${expected.join(", ")}]`);
  }
  return problems;
}

// Keys whose value is a schema, a list of schemas, or a map of them; every
// other key (`default`, `enum`, `const`, `examples`) holds plain values.
const SUBSCHEMA = ["items", "additionalProperties", "not", "contains", "propertyNames", "if", "then", "else"];
const SUBSCHEMA_LISTS = ["anyOf", "oneOf", "allOf", "prefixItems"];
const SUBSCHEMA_MAPS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"];
const VALIDATES = ["type", "enum", "const", "anyOf", "oneOf", "allOf", "not", "$ref"];

/**
 * Where `schema` says something not every MCP client reads (M55 part 9, the
 * MCP Inspector's "schema portability" warnings): a schema with no validation
 * keyword at all, which is `true` spelled as an object, and an array-valued
 * `type`, which some clients read as its first member alone.
 */
function portabilityProblems(schema: unknown, at: string): string[] {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return [];
  const node = schema as Record<string, unknown>;
  const problems: string[] = [];
  if (!VALIDATES.some((key) => key in node)) problems.push(`${at}: no validation keyword`);
  if (Array.isArray(node.type)) problems.push(`${at}: type is an array (${JSON.stringify(node.type)})`);
  for (const key of SUBSCHEMA) problems.push(...portabilityProblems(node[key], `${at}.${key}`));
  for (const key of SUBSCHEMA_LISTS) {
    const list = node[key];
    if (Array.isArray(list)) list.forEach((s, i) => problems.push(...portabilityProblems(s, `${at}.${key}[${i}]`)));
  }
  for (const key of SUBSCHEMA_MAPS) {
    for (const [name, s] of Object.entries((node[key] ?? {}) as Record<string, unknown>)) {
      problems.push(...portabilityProblems(s, `${at}.${key}.${name}`));
    }
  }
  return problems;
}

describe("the MCP tools", () => {
  it("are the tools D4 and D6 name, once each, and nothing that deletes", () => {
    expect(TOOLS.map((t) => t.name).sort()).toEqual(
      [
        "whoami",
        "search_places",
        "search_library_cities",
        "list_discover_playbooks",
        "list_my_playbooks",
        "get_playbook",
        "create_playbook",
        "update_playbook",
        "publish_playbook",
        "unpublish_playbook",
        "set_playbook_cover",
        "move_playbook_cover",
        "list_trips",
        "get_trip",
        "create_trip",
        "update_trip",
        "add_day",
        "add_stop",
        "update_stop",
        "apply_playbook_to_trip",
        "undo_trip_change",
        "set_trip_cover",
        "move_trip_cover",
        "list_notebook_pages",
        "get_notebook_page",
        "create_notebook_page",
        "update_notebook_page",
      ].sort(),
    );
  });

  it("tell a model reading whoami first where the rules are: /agents.md", () => {
    expect(TOOLS.find((t) => t.name === "whoami")!.description).toMatch(/^[^.]*\/agents\.md/);
  });

  it("are the only tools the agent digest names", () => {
    const named = [...agentDigest("https://example.test").matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]!);
    const known = new Set(TOOLS.map((t) => t.name));
    expect(named.filter((name) => !known.has(name))).toEqual([]);
    expect(named.length).toBeGreaterThan(0);
  });

  it("each adapt a handler declared through route(), with hints that match its method", () => {
    expect(TOOLS.flatMap(declarationProblems)).toEqual([]);
  });

  it("each name the path of the route file their handler is exported from", async () => {
    expect((await Promise.all(TOOLS.map(pathProblems))).flat()).toEqual([]);
  });

  it("refuse a path whose parameter is not the route's segment", async () => {
    const getTrip = TOOLS.find((t) => t.name === "get_trip")!;
    expect(await pathProblems({ ...getTrip, path: "/api/v1/trips/{id}" })).toEqual([
      "get_trip: /api/v1/trips/{id} is no route file",
    ]);
  });

  it("refuse a path whose route file answers its method with another handler", async () => {
    const getTrip = TOOLS.find((t) => t.name === "get_trip")!;
    expect(await pathProblems({ ...getTrip, path: "/api/v1/trips" })).toEqual([
      "get_trip: /api/v1/trips does not export its handler as GET",
    ]);
  });

  it("refuse a tool whose handler has no declaration", () => {
    const bare = Object.assign(async () => new Response(null), {}) as unknown as DeclaredHandler;
    expect(declarationProblems({ ...TOOLS[0]!, handler: bare })).toEqual([
      "whoami: its handler did not come through route()",
    ]);
  });

  it("name current:write in a description exactly when the handler accepts it", () => {
    // A description is the promise a client mints its token from; one that
    // names a scope the handler refuses sends the client a token that fails.
    const scopes = new Map(mcpToolScopes(TOOLS).map((row) => [row.name, row]));
    const problems = TOOLS.flatMap((tool) => {
      const named = tool.description.includes("current:write");
      const accepted = scopes.get(tool.name)!.orScope === "current:write";
      return named === accepted ? [] : [`${tool.name}: description ${named ? "names" : "omits"} current:write, handler ${accepted ? "accepts" : "refuses"} it`];
    });
    expect(problems).toEqual([]);
  });

  it("serve each route's own schema, from tools/list", () => {
    const served = new Map(listedTools(TOOLS).map((t) => [t.name, t.inputSchema as Record<string, unknown>]));
    expect(TOOLS.flatMap((tool) => schemaProblems(tool, served.get(tool.name)!))).toEqual([]);
  });

  it("offer Discover's top order, and name no default that differs from the API's", () => {
    const schema = inputSchemaFor(TOOLS.find((t) => t.name === "list_discover_playbooks")!) as {
      properties: Record<string, { enum?: string[]; default?: unknown }>;
    };
    expect(schema.properties.sort!.enum).toContain("top");
    expect(schema.properties.sort!.default).toBeUndefined();
  });

  it("refuse a schema that differs from its route's", () => {
    const update = TOOLS.find((t) => t.name === "update_playbook")!;
    const schema = inputSchemaFor(update);
    const drifted = { ...schema, properties: { ...schema.properties, name: { type: "string" } } };
    expect(schemaProblems(update, drifted)).toEqual(["update_playbook.name: differs from the route's schema"]);
  });

  it("take each path parameter as a required string", () => {
    const get = inputSchemaFor(TOOLS.find((t) => t.name === "get_notebook_page")!);
    expect(get.properties).toEqual(expect.objectContaining({ tripId: { type: "string" }, pageId: { type: "string" } }));
    expect(get.required).toEqual(["tripId", "pageId"]);
  });

  it("offer publish nothing but the Playbook it publishes", () => {
    const publish = inputSchemaFor(TOOLS.find((t) => t.name === "publish_playbook")!);
    expect(Object.keys(publish.properties ?? {})).toEqual(["playbookId"]);
  });

  it("serve a stop whose only required field is title, and the create example the description carries", () => {
    const create = TOOLS.find((t) => t.name === "create_playbook")!;
    const schema = inputSchemaFor(create) as unknown as {
      anyOf: { properties?: { days?: { items: { properties: { stops: { items: { required: string[] } } } } } } }[];
    };
    // The body is one of two; the second is the inline one.
    const stop = schema.anyOf[1]!.properties!.days!.items.properties.stops.items;
    expect(stop.required.sort()).toEqual(["title"]);
    // The body in the description parses against the route's own schema.
    const example = /Smallest body: (\{.*\})\. /.exec(create.description)?.[1];
    expect(CreatePlaybookBody.safeParse(JSON.parse(example!)).success).toBe(true);
  });

  it("offer list_my_playbooks q and view", () => {
    const list = inputSchemaFor(TOOLS.find((t) => t.name === "list_my_playbooks")!);
    expect(Object.keys(list.properties ?? {})).toEqual(expect.arrayContaining(["visibility", "q", "view"]));
  });

  it("serve schemas every client can read: each says what it accepts, with one type per schema", () => {
    expect(listedTools(TOOLS).flatMap((t) => portabilityProblems(t.inputSchema, `${t.name}: inputSchema`))).toEqual([]);
  });

  it("refuse a schema that accepts anything, or names two types at once, wherever it sits", () => {
    // One per position zod emits: `update_notebook_page`'s nodes all sit under `$defs`.
    const loose = {
      type: "object",
      properties: { any: {}, maybe: { type: ["string", "null"] } },
      additionalProperties: {},
      items: { anyOf: [{ type: ["string", "null"] }], oneOf: [{}] },
      $defs: { node: { type: "object", additionalProperties: {} } },
    };
    expect(portabilityProblems(loose, "s")).toEqual([
      's.items.anyOf[0]: type is an array (["string","null"])',
      "s.items.oneOf[0]: no validation keyword",
      "s.additionalProperties: no validation keyword",
      "s.properties.any: no validation keyword",
      's.properties.maybe: type is an array (["string","null"])',
      "s.$defs.node.additionalProperties: no validation keyword",
    ]);
  });
});

describe("structured results and grant-aware listing", () => {
  it("serve an output schema for every tool: an object root a client can validate against", () => {
    const problems = listedTools(TOOLS).flatMap((tool) => {
      const schema = tool.outputSchema as Record<string, unknown> | undefined;
      if (schema === undefined) return [`${tool.name}: no outputSchema`];
      const found: string[] = [];
      if (schema.type !== "object") found.push(`${tool.name}: outputSchema root is ${String(schema.type)}, not object`);
      if (Object.keys((schema.properties ?? {}) as object).length === 0) {
        found.push(`${tool.name}: outputSchema names no properties`);
      }
      return [...found, ...portabilityProblems(schema, `${tool.name}: outputSchema`)];
    });
    expect(problems).toEqual([]);
  });

  it("describe a collection answer as its envelope: items and nextCursor", () => {
    const list = listedTools(TOOLS).find((t) => t.name === "list_trips")!;
    const schema = list.outputSchema as { properties: Record<string, { type?: string }>; required?: string[] };
    expect(schema.properties.items?.type).toBe("array");
    expect(schema.properties.nextCursor).toBeDefined();
    expect(schema.required?.sort()).toEqual(["items", "nextCursor"]);
  });

  it("list only what the grant can call: scopes and Premium both gate", () => {
    const names = (scopes: ApiScope[], premium: boolean) =>
      listedTools(TOOLS, { scopes: new Set(scopes), premium }).map((t) => t.name);
    // A legacy grant that named no scope at consent holds every scope; on a
    // free plan it still cannot call a Premium tool, so none is listed.
    const free = names([...API_SCOPES], false);
    expect(free).toContain("list_trips");
    expect(free).toContain("search_library_cities");
    expect(free).not.toContain("create_trip");
    expect(free).not.toContain("search_places");
    const scopesOf = new Map(mcpToolScopes(TOOLS).map((row) => [row.name, row]));
    expect(
      free.filter((name) => {
        const row = scopesOf.get(name)!;
        return [row.scope, row.orScope].every((s) => s === undefined || scopeRequiresPremium(s)) && row.scope !== undefined;
      }),
    ).toEqual([]);
    // Premium with every scope lists the whole table.
    expect(names([...API_SCOPES], true).sort()).toEqual(TOOLS.map((t) => t.name).sort());
    // A narrow grant lists its reads and the public reads, nothing else.
    const narrow = names(["trips:read"], true);
    expect(narrow).toContain("list_trips");
    expect(narrow).toContain("get_trip");
    expect(narrow).not.toContain("whoami");
    expect(narrow).not.toContain("create_trip");
    // `current:read` alone satisfies a `trips:read` tool through its orScope.
    expect(names(["current:read"], false)).toContain("list_trips");
    // No scopes at all: the public reads only.
    const scopeless = names([], false);
    expect(scopeless).toContain("search_library_cities");
    expect(scopeless).not.toContain("list_trips");
  });

  it("name the orScope and the Premium gate in the description a model reads", () => {
    const listed = new Map(listedTools(TOOLS).map((t) => [t.name, t.description ?? ""]));
    expect(listed.get("list_trips")).toContain("current:read");
    expect(listed.get("create_trip")).toMatch(/Premium/);
    expect(listed.get("list_trips")).not.toMatch(/Premium/);
  });

  it("pin the served table to the version: a changed table fails until both move", () => {
    expect(toolsFingerprint(TOOLS)).toBe(MCP_TOOLS_FINGERPRINT);
  });
});
