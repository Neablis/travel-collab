// **The docs cannot drift from the implementation** (Decision 9), enforced.
//
// This file is BOTH the generator and the check, on purpose. Two walks — one in
// a script, one in a test — would be two chances to disagree, which is the exact
// failure the derived-docs claim exists to rule out. Run with
// `pnpm --filter web openapi:generate` (which sets `UPDATE_OPENAPI=1`) to
// rewrite the committed file; run it any other way and it compares.
//
// So a schema changed without regenerating fails CI **in the same diff that
// changed it**, which is the repo's standing preference: caught by a test rather
// than by a reviewer noticing.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { API_SCOPES, type ApiScope, SCOPE_CATALOGUE } from "@tc/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  API_FINGERPRINT,
  API_VERSION,
  buildOpenApi,
  fingerprintOf,
  routeModulePaths,
  urlOf,
  withoutTupleItems,
} from "./openapi";
import { DECLARED, type DeclaredHandler } from "./route";

// Importing every v1 module pulls in `@/server/identity/auth` and therefore `next-auth`,
// which does not resolve in the node test environment. Nothing here calls it —
// the declarations are read off the exported handlers without invoking them.
vi.mock("@/server/identity/auth", () => ({ auth: vi.fn(async () => null) }));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V1 = path.resolve(HERE, "../../app/api/v1");
const COMMITTED = path.join(V1, "openapi.json");

async function generate(): Promise<string> {
  const entries = [];
  for (const file of routeModulePaths(V1)) {
    entries.push({ url: urlOf(V1, file), module: (await import(file)) as Record<string, unknown> });
  }
  return `${JSON.stringify(buildOpenApi(entries), null, 2)}\n`;
}

describe("openapi.json is derived from the declarations", () => {
  it("matches what the routes currently declare", async () => {
    const generated = await generate();
    if (process.env.UPDATE_OPENAPI === "1") {
      writeFileSync(COMMITTED, generated);
      return;
    }
    expect(
      readFileSync(COMMITTED, "utf8"),
      "openapi.json is stale — run `pnpm --filter web openapi:generate`",
    ).toBe(generated);
  });

  it("declares an absolute https /api server, so an importer that loads the document by URL resolves it", async () => {
    const doc = JSON.parse(await generate()) as { servers?: unknown };
    // A document with no `servers` leaves an agent to guess the base URL: it
    // read /v1/discover/playbooks off the paths and got a 404, because the
    // routes live under /api. Absolute, because an importer that loads the
    // document by URL rejects a relative server.
    expect(doc.servers).toEqual([{ url: "https://caesura.today/api" }]);
  });

  // **A changed document is a new version.** `info.version` stayed "1.0.0"
  // through two contract changes because nothing tied it to the document. This
  // does: the fingerprint excludes `info.version` itself, so the only way to
  // make this pass after changing a schema, a summary or the scope text is to
  // record the new fingerprint — beside `API_VERSION`, in the same diff, where
  // a reviewer sees whether the version moved with it. Runs under
  // `openapi:generate` too, so regenerating prints the value to paste.
  it("records the fingerprint of the document its info.version was published for", async () => {
    const doc = JSON.parse(await generate()) as Parameters<typeof fingerprintOf>[0];
    expect(doc.info.version).toBe(API_VERSION);
    const fingerprint = fingerprintOf(doc);
    expect(
      fingerprint,
      `The published API document changed but its version record did not. In openapi.ts, bump ` +
        `API_VERSION (now ${API_VERSION}) by semver — patch for prose only, minor for additive, major ` +
        `for breaking — set API_FINGERPRINT to "${fingerprint}", and add a docs/contracts/CHANGELOG.md line.`,
    ).toBe(API_FINGERPRINT);
  });

  it("documents every declared endpoint and invents none", async () => {
    const doc = JSON.parse(await generate()) as {
      paths: Record<string, Record<string, unknown>>;
    };

    // **Pairs, not a count.** This compared `Object.keys(doc.paths).length`
    // against the number of route FILES, which says nothing about which paths
    // came out and nothing at all about methods: a module declaring `GET` and
    // `POST` whose `POST` the generator dropped kept the path count identical
    // and passed. The claim being made is "every declared operation is
    // documented and no undeclared one is", so that is what is compared.
    const declared: string[] = [];
    for (const file of routeModulePaths(V1)) {
      const url = urlOf(V1, file);
      const exported = (await import(file)) as Record<string, unknown>;
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"] as const) {
        const handler = exported[method] as DeclaredHandler | undefined;
        if (handler?.[DECLARED] !== undefined) declared.push(`${method} ${url}`);
      }
    }

    const documented: string[] = [];
    for (const [url, methods] of Object.entries(doc.paths)) {
      for (const method of Object.keys(methods)) documented.push(`${method.toUpperCase()} ${url}`);
    }

    // `openapi/route.ts` serves the document and is deliberately absent from
    // it — the one exemption, and it is `GET /v1/openapi`.
    const expected = declared.filter((op) => op !== "GET /v1/openapi").sort();
    expect(documented.sort()).toEqual(expected);
    expect(expected.length).toBeGreaterThan(0);

    // Path params are OpenAPI's `{tripId}`, never Next's `[tripId]`.
    for (const url of Object.keys(doc.paths)) {
      expect(url, url).not.toContain("[");
      expect(url.startsWith("/v1"), url).toBe(true);
    }
  });

  // OpenAPI 3.0's `items` is one Schema Object; the array form is a draft-04
  // tuple that 3.0 does not have. Six of them made the document invalid and
  // broke the Scalar reference (see `withoutTupleItems`).
  it("never publishes a tuple-form `items`, which OpenAPI 3.0 does not have", async () => {
    const tuples: string[] = [];
    const walk = (node: unknown, at: string): void => {
      if (Array.isArray(node)) node.forEach((child, i) => walk(child, `${at}/${i}`));
      else if (node !== null && typeof node === "object") {
        for (const [key, value] of Object.entries(node)) {
          if (key === "items" && Array.isArray(value)) tuples.push(`${at}/items`);
          walk(value, `${at}/${key}`);
        }
      }
    };
    walk(JSON.parse(await generate()), "");
    expect(tuples).toEqual([]);
  });

  // The rewrite above only knows how to make an *empty* tuple valid. A
  // non-empty one cannot be expressed in 3.0 without widening the contract, so
  // the generator must refuse it and say where — not quietly publish `anyOf`.
  it("refuses a non-empty tuple, naming its JSON path, instead of widening it", () => {
    const schema = {
      type: "object",
      properties: {
        empty: { type: "array", items: [], maxItems: 0 },
        pair: { type: "array", items: [{ type: "string" }, { type: "number" }], minItems: 2, maxItems: 2 },
      },
    };
    expect(() => withoutTupleItems(schema)).toThrow(
      /non-empty tuple at #\/properties\/pair\/items \(2 positions\)/,
    );
    expect(withoutTupleItems({ items: [], maxItems: 0 })).toEqual({ items: {}, maxItems: 0 });
  });

  // The page tree is the document's one recursive schema. It is generated
  // once as `components.schemas.PageNode`, and every route that carries page
  // content references it — so the recursion is a real `$ref`, nested content
  // is the node union rather than `any`, and no `$ref` points anywhere the
  // document does not define (an inline-path `$ref` would break once the
  // per-route schema is embedded under `paths`).
  it("publishes the recursive page tree as one shared $ref component", async () => {
    const doc = JSON.parse(await generate()) as {
      paths: Record<string, unknown>;
      components: { schemas: Record<string, unknown> };
    };
    const pageNode = doc.components.schemas["PageNode"];
    expect(pageNode, "components.schemas.PageNode exists").toBeDefined();

    // Every `$ref` under `node`, collected with a single walk.
    const refsUnder = (node: unknown): string[] => {
      const refs: string[] = [];
      const walk = (n: unknown): void => {
        if (Array.isArray(n)) return n.forEach(walk);
        if (n === null || typeof n !== "object") return;
        for (const [key, value] of Object.entries(n)) {
          if (key === "$ref" && typeof value === "string") refs.push(value);
          else walk(value);
        }
      };
      walk(node);
      return refs;
    };

    // Resolve an internal `$ref` against the document root, per RFC 6901.
    // Returns undefined when any segment is missing — a dangling ref.
    const resolveRef = (root: unknown, ref: string): unknown => {
      if (!ref.startsWith("#/")) return undefined;
      let node: unknown = root;
      for (const raw of ref.slice(2).split("/")) {
        const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
        if (node === null || typeof node !== "object" || !(key in node)) return undefined;
        node = (node as Record<string, unknown>)[key];
      }
      return node;
    };

    // Every $ref in the document names a component schema — none dangles at
    // an inline path or a `#/definitions/` the rewrite missed.
    const allRefs = refsUnder(doc);
    expect(allRefs.length).toBeGreaterThan(0);
    for (const ref of allRefs) {
      expect(ref, `ref ${ref} names a component schema`).toMatch(/^#\/components\/schemas\//);
      expect(resolveRef(doc, ref), `ref ${ref} resolves`).toBeDefined();
    }

    // The component refers to ITSELF: that self-reference is the recursion,
    // expressed instead of the old `any` fallback.
    const componentRefs = refsUnder(pageNode);
    expect(
      componentRefs.filter((r) => r === "#/components/schemas/PageNode"),
      "PageNode references itself",
    ).not.toEqual([]);

    // And routes that carry page content point at it rather than inlining it.
    const pathRefs = refsUnder(doc.paths);
    expect(
      pathRefs.filter((r) => r === "#/components/schemas/PageNode"),
      "at least one route references the PageNode component",
    ).not.toEqual([]);
  });

  // The override above only lifts the ONE recursive schema it knows
  // (PageNode's z.lazy knot). A second recursive schema in the contracts
  // would silently degrade to the library's `any` fallback — and the only
  // signal would be this warning coming back. Pin it: generation must log
  // no recursive-reference fallback, on either console channel the library
  // could use.
  it("emits no recursive-reference fallback for any schema", async () => {
    const logged: unknown[][] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => void logged.push(args));
    const error = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void logged.push(args));
    try {
      await generate();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
    expect(
      logged.filter(
        (args) => typeof args[0] === "string" && args[0].startsWith("Recursive reference detected"),
      ),
      "a recursive schema fell back to `any`; it needs a $ref override like PageNode's",
    ).toEqual([]);
  });

  it("documents the 422 a page share can answer", async () => {
    const doc = JSON.parse(await generate()) as { paths: Record<string, Record<string, { description: string }>> };
    const op = doc.paths["/v1/trips/{tripId}/pages/{pageId}/shares"]?.["post"];
    expect(op?.description).toContain("422");
  });

  it("names the scope and the role on every operation", async () => {
    const doc = JSON.parse(await generate()) as {
      paths: Record<string, Record<string, { description: string; security: unknown[] }>>;
    };
    for (const [url, methods] of Object.entries(doc.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        // A caller reading the reference must be able to see which scope to
        // ask for without trying the call and reading the 403.
        expect(operation.description, `${method} ${url}`).toContain("scope");
        expect(operation.security, `${method} ${url}`).toBeDefined();
      }
    }
  });

  // PR #354 review: the server sends a Discover card's `cover` on every card,
  // null for none, so the document must not call it optional — as the app's
  // own defaulted `DiscoverDay.cover` would have it published.
  it("publishes a Discover card's cover as always present, and null for none", async () => {
    const doc = JSON.parse(await generate()) as {
      paths: Record<string, { get: { responses: Record<string, { content: Record<string, { schema: unknown }> }> } }>;
    };
    const page = doc.paths["/v1/discover/playbooks"]!.get.responses["200"]!.content["application/json"]!.schema as {
      properties: { items: { items: { required: string[]; properties: Record<string, { nullable?: boolean; default?: unknown }> } } };
    };
    const card = page.properties.items.items;
    expect(card.required).toContain("cover");
    expect(card.properties.cover).toMatchObject({ nullable: true });
    expect(card.properties.cover).not.toHaveProperty("default");
  });

  // **A summary says what the call does, not where it lives.** Every operation
  // used to be titled `"GET /v1/…"`, and an external agent reading the reference
  // never found the place search behind `GET …/geocode`. The type makes a
  // summary required; this makes sure the generator publishes it rather than
  // falling back to restating the path.
  it("titles every operation with its declared summary, never its path", async () => {
    const doc = JSON.parse(await generate()) as {
      paths: Record<string, Record<string, { summary: string }>>;
    };
    for (const [url, methods] of Object.entries(doc.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const op = `${method.toUpperCase()} ${url}`;
        expect(operation.summary, op).not.toContain(url);
        expect(operation.summary.split(" ").length, op).toBeGreaterThanOrEqual(3);
      }
    }
  });

  // Poppy 3.2: an agent reads the security requirements to learn what needs an account. The
  // two public reads (gap 9) ask for no scope, so each lists only the empty
  // requirement; every other operation requires a bearer.
  it("publishes the public reads as optional security, and every other operation as requiring a bearer", async () => {
    const doc = JSON.parse(await generate()) as {
      paths: Record<string, Record<string, { security: Record<string, string[]>[] }>>;
    };
    const publicReads = new Set(["/v1/cities", "/v1/discover/playbooks"]);
    for (const url of publicReads) {
      expect(doc.paths[url]!.get!.security, url).toEqual([{}]);
    }
    for (const [url, methods] of Object.entries(doc.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        if (publicReads.has(url) && method === "get") continue;
        expect(operation.security.some((requirement) => Object.keys(requirement).length === 0), `${method} ${url}`).toBe(false);
      }
    }
  });
});

// **The scope copy is the contract a person grants against**, and it is
// rendered on /developers, the consent screen, the token form and this
// document. An external review of PR 788 found it promising more than the
// routes delivered, in both directions: `current:read` "covers your Playbooks"
// while one Playbook's GET refused it, and `trips:read` "needed" when
// `current:read` also served. These read the scopes off the generated
// document — the declarations themselves — so a route that gains or loses an
// alternative scope fails here until the sentence a person reads agrees.
describe("SCOPE_CATALOGUE agrees with what the routes accept", () => {
  type Operation = { security: Record<string, string[]>[] };

  async function operations(): Promise<{ op: string; url: string; scopes: ApiScope[] }[]> {
    const doc = JSON.parse(await generate()) as { paths: Record<string, Record<string, Operation>> };
    const out = [];
    for (const [url, methods] of Object.entries(doc.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        // In declaration order: the endpoint's `scope`, then its `orScope`.
        const scopes = operation.security.flatMap((requirement) => requirement["bearerAuth"] ?? []) as ApiScope[];
        out.push({ op: `${method.toUpperCase()} ${url}`, url, scopes });
      }
    }
    return out;
  }

  it("names the alternative scope in the description of every scope it stands in for", async () => {
    for (const { op, scopes } of await operations()) {
      const [scope, orScope] = scopes;
      if (scope === undefined || orScope === undefined) continue;
      expect(SCOPE_CATALOGUE[scope].description, `${op}: ${scope} should name ${orScope}`).toContain(orScope);
    }
  });

  it("backs every \"this scope or …\" in the copy with an endpoint that accepts either", async () => {
    const ops = await operations();
    for (const scope of API_SCOPES) {
      for (const [, other] of SCOPE_CATALOGUE[scope].description.matchAll(/this scope or ([a-z]+:[a-z]+)/g)) {
        const backed = ops.some(({ scopes }) => scopes.includes(scope) && scopes.includes(other as ApiScope));
        expect(backed, `${scope} says "this scope or ${other}", but no endpoint accepts both`).toBe(true);
      }
    }
  });

  it("lets current:read read everywhere its copy says it does: the library, the account and a current trip's Notebook", async () => {
    for (const { op, scopes } of await operations()) {
      if (!scopes.some((s) => s === "library:read" || s === "account:read" || s === "notebook:read")) continue;
      expect(scopes, op).toContain("current:read");
    }
  });

  it("accepts current:write only for days, stops and undo, redo or revert, as its copy says", async () => {
    for (const { op, url, scopes } of await operations()) {
      if (!scopes.includes("current:write")) continue;
      expect(url, op).toMatch(/^\/v1\/trips\/\{tripId\}\/(days|activities|history)(\/|$)/);
    }
  });

  it("asks for places:read only outside a trip, as its copy says", async () => {
    for (const { op, url, scopes } of await operations()) {
      if (!scopes.includes("places:read")) continue;
      expect(url, op).not.toMatch(/^\/v1\/trips\//);
    }
  });
});

describe("every operation carries generated code samples", () => {
  it("has a curl, JavaScript and Python sample on every operation", async () => {
    const doc = JSON.parse(await generate()) as { paths: Record<string, Record<string, { "x-codeSamples"?: { lang: string }[] }>> };
    const missing: string[] = [];
    for (const [url, methods] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        const langs = (op["x-codeSamples"] ?? []).map((s) => s.lang);
        if (!["Shell", "JavaScript", "Python"].every((l) => langs.includes(l))) missing.push(`${method.toUpperCase()} ${url}`);
      }
    }
    expect(missing, "operations without all three samples").toEqual([]);
  });
});

// **Generated clients need names and error shapes, not just success.**
// The document used to publish no `operationId` on any of its operations (so a
// generated client invented unstable names from method+path) and one
// schema-less `4XX` (so no client could type the envelope every failure
// actually carries). These pin the replacement: a stable id per operation,
// and the statuses each operation can answer, each with the `ApiError`
// envelope narrowed to the codes that status carries.
describe("operationIds and error responses", () => {
  type Op = {
    operationId?: string;
    parameters?: { name: string; in: string; schema: Record<string, unknown> }[];
    responses: Record<
      string,
      {
        description: string;
        headers?: Record<string, unknown>;
        content?: Record<string, { schema: Record<string, unknown> }>;
      }
    >;
  };
  type Doc = {
    paths: Record<string, Record<string, Op>>;
    components: { schemas: Record<string, Record<string, unknown>> };
  };

  async function operations(): Promise<{ op: string; url: string; method: string; operation: Op }[]> {
    const doc = JSON.parse(await generate()) as Doc;
    return Object.entries(doc.paths).flatMap(([url, methods]) =>
      Object.entries(methods).map(([method, operation]) => ({
        op: `${method.toUpperCase()} ${url}`,
        url,
        method,
        operation,
      })),
    );
  }

  it("gives every operation a unique, stable operationId", async () => {
    const ops = await operations();
    const ids = ops.map(({ operation }) => operation.operationId);
    for (const { op, operation } of ops) {
      expect(operation.operationId, op).toMatch(/^[a-z][A-Za-z0-9]+$/);
    }
    expect(new Set(ids).size, "operationIds are unique").toBe(ids.length);
    const byOp = new Map(ops.map(({ op, operation }) => [op, operation.operationId]));
    // Derived from method + route, with declared overrides where the route
    // noun would mislead (a search is not a "get geocode").
    expect(byOp.get("GET /v1/trips")).toBe("listTrips");
    expect(byOp.get("POST /v1/trips")).toBe("createTrip");
    expect(byOp.get("GET /v1/trips/{tripId}")).toBe("getTrip");
    expect(byOp.get("DELETE /v1/trips/{tripId}/shares/{shareId}")).toBe("deleteTripShare");
    expect(byOp.get("GET /v1/geocode")).toBe("searchPlaces");
    expect(byOp.get("POST /v1/trips/{tripId}/playbook-applications")).toBe("applyPlaybookToTrip");
  });

  it("documents the error envelope per status, and no schema-less 4XX", async () => {
    const doc = JSON.parse(await generate()) as Doc;
    // One named component for the envelope, one per status with its codes
    // narrowed — referenced, not inlined 68 times into a 1.5 MB document.
    expect(doc.components.schemas["ApiError"]).toBeDefined();
    for (const status of [400, 401, 402, 403, 404, 409, 422, 429, 500, 503]) {
      expect(doc.components.schemas[`ApiError${status}`], `ApiError${status}`).toBeDefined();
    }
    for (const { op, operation } of await operations()) {
      expect(operation.responses["4XX"], op).toBeUndefined();
      // The wrapper's own refusals reach every operation: a bad `limit`, a
      // dead credential, a scope or confinement refusal, the rate limit and
      // its fail-closed 503, and our own 500.
      for (const status of ["400", "401", "403", "429", "500", "503"]) {
        const response = operation.responses[status];
        expect(response, `${op} ${status}`).toBeDefined();
        expect(response!.content?.["application/json"]?.schema, `${op} ${status}`).toEqual({
          $ref: `#/components/schemas/ApiError${status}`,
        });
      }
      expect(operation.responses["401"]!.headers, `${op} 401 challenge`).toHaveProperty("WWW-Authenticate");
      expect(operation.responses["429"]!.headers, `${op} 429 retry`).toHaveProperty("Retry-After");
      // The in-flight Idempotency-Key 409 answers `Retry-After: 1` (`route.ts`);
      // wherever a 409 is documented, the header it can carry is too.
      if (operation.responses["409"] !== undefined) {
        expect(operation.responses["409"]!.headers, `${op} 409 retry`).toHaveProperty("Retry-After");
      }
    }
  });

  it("narrows each status component to the codes that status carries", async () => {
    const doc = JSON.parse(await generate()) as Doc;
    const codesOf = (status: number): unknown => {
      const schema = doc.components.schemas[`ApiError${status}`] as {
        properties: { error: { properties: { code: { enum?: unknown } } } };
      };
      return schema.properties.error.properties.code.enum;
    };
    expect(codesOf(400)).toEqual(["invalid-request"]);
    expect(codesOf(401)).toEqual(["unauthenticated", "token-expired", "token-revoked"]);
    expect(codesOf(402)).toEqual(["not-entitled"]);
    expect(codesOf(403)).toEqual(["insufficient-scope", "trip-out-of-scope", "forbidden"]);
    expect(codesOf(404)).toEqual(["not-found"]);
    // Both spellings ship today (pages/library answer 409 `invalid-request`);
    // the document says so rather than silently normalizing the wire.
    expect(codesOf(409)).toEqual(["conflict", "invalid-request"]);
    expect(codesOf(422)).toEqual(["cover-url-rejected", "invalid-request"]);
    expect(codesOf(429)).toEqual(["rate-limited"]);
    expect(codesOf(500)).toEqual(["server-error"]);
    expect(codesOf(503)).toEqual(["service-unavailable"]);
  });

  it("only documents 402, 404, 409 and 422 where the operation can answer them", async () => {
    const ops = await operations();
    const statusesOf = (op: string): string[] =>
      Object.keys(ops.find((entry) => entry.op === op)!.operation.responses);
    // 402 is a Premium scope's refusal; a free read never meets it.
    expect(statusesOf("POST /v1/trips")).toContain("402");
    expect(statusesOf("GET /v1/account")).not.toContain("402");
    expect(statusesOf("GET /v1/cities")).not.toContain("402");
    // 404 needs a named resource: a trip, a path id, or a trip in the body.
    expect(statusesOf("GET /v1/trips/{tripId}")).toContain("404");
    expect(statusesOf("GET /v1/playbooks/{playbookId}")).toContain("404");
    expect(statusesOf("POST /v1/library")).toContain("404");
    expect(statusesOf("GET /v1/trips")).not.toContain("404");
    expect(statusesOf("GET /v1/account")).not.toContain("404");
    // 409: an idempotent replay race, a command write losing the append race,
    // or a handler that declares it (pages, a published saved day).
    expect(statusesOf("POST /v1/playbooks")).toContain("409");
    expect(statusesOf("POST /v1/trips/{tripId}/days")).toContain("409");
    expect(statusesOf("POST /v1/trips/{tripId}/pages")).toContain("409");
    expect(statusesOf("DELETE /v1/library/{savedDayId}")).toContain("409");
    expect(statusesOf("GET /v1/account")).not.toContain("409");
    expect(statusesOf("GET /v1/trips/{tripId}/members")).not.toContain("409");
    // 422 is the cover-URL check and the seeded-notebook share refusal only.
    const with422 = ops.filter(({ operation }) => "422" in operation.responses).map(({ op }) => op).sort();
    expect(with422).toEqual([
      "POST /v1/trips/{tripId}/pages/{pageId}/shares",
      "PUT /v1/playbooks/{playbookId}/cover",
      "PUT /v1/trips/{tripId}/cover",
    ]);
  });

  it("types every path parameter as what it is, against a table of all of them", async () => {
    const ops = await operations();
    // Every path parameter name on the surface and the schema it must
    // publish, checked exhaustively: a new parameter kind fails here until
    // someone states what it is, instead of inheriting `format: uuid` by
    // default — which is how `guestId` (minted `guest_<uuid>`, contracts
    // `z.string().regex(/^guest_/)`) was published as a uuid no guest id
    // satisfies. The uuid rows are the contracts' `z.string().guid()` ids;
    // `conflictId` is an opaque string and `seq` an integer from 1.
    const expected: Record<string, unknown> = {
      activityId: { type: "string", format: "uuid" },
      conflictId: { type: "string", minLength: 1 },
      dayId: { type: "string", format: "uuid" },
      guestId: { type: "string", pattern: "^guest_" },
      inviteId: { type: "string", format: "uuid" },
      pageId: { type: "string", format: "uuid" },
      playbookId: { type: "string", format: "uuid" },
      savedDayId: { type: "string", format: "uuid" },
      seq: { type: "integer", minimum: 1 },
      shareId: { type: "string", format: "uuid" },
      tripId: { type: "string", format: "uuid" },
    };
    const seen = new Map<string, unknown>();
    for (const { op, operation } of ops) {
      for (const param of operation.parameters ?? []) {
        if (param.in !== "path") continue;
        // The same name publishes the same schema on every operation.
        if (seen.has(param.name)) expect(param.schema, `${op} ${param.name}`).toEqual(seen.get(param.name));
        seen.set(param.name, param.schema);
      }
    }
    expect(Object.fromEntries(seen)).toEqual(expected);
  });
});
