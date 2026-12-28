// **What makes "the directory is the registry" true rather than intended**
// (M22 Phase 2, Decision 11).
//
// The public API has no registry file, deliberately: a route is public if and
// only if its module lives under `src/app/api/v1/**`. The Next.js file router
// already decides the URL and cannot drift from itself, and a hand-kept list
// beside it is exactly the second copy AGENTS.md invariant 5 and ADR-037 exist
// to forbid.
//
// The cost of having no list is that nothing stops a hurried future session from
// writing `export async function GET` under `v1/` and shipping an endpoint with
// no scope, no response schema, no rate limit and no error envelope. **This file
// is what stops it.** It walks the directory, imports every module, and fails on
// any exported method that did not come through `route()`.
//
// It follows the repo's own precedent of proving a claim rather than asserting
// it — `planVersions.fourthPlan.test.ts`, `moduleBoundary.test.ts`,
// `check-lint-wall.mjs`.
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ApiScope } from "@tc/contracts";
import { DECLARED, type DeclaredHandler } from "./route";

// This test IMPORTS every v1 module, which transitively pulls in `@/server/identity/auth`
// and therefore `next-auth`, which does not resolve in the node test
// environment. Nothing here calls it — the brand is read off the exported
// function without invoking it — so a stub is enough and is honest: what is
// under test is the shape of the declaration, not what it does.
vi.mock("@/server/identity/auth", () => ({ auth: vi.fn(async () => null) }));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V1 = path.resolve(HERE, "../../app/api/v1");

/** Every `route.ts` under `v1/`, which is every public endpoint by definition. */
function routeModules(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "route.ts") out.push(full);
    }
  };
  walk(V1);
  return out.sort();
}

const HTTP_METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE", "HEAD", "OPTIONS"] as const;

/**
 * **The files under `v1/` that are allowed a raw handler, each named explicitly.**
 *
 * `/api/v1/openapi` serves the reference document. It is not a resource of
 * anybody's account: it needs no token, no scope and no rate limit, because it
 * is the same bytes for everybody and is public knowledge the moment one caller
 * has it. Putting a credential in front of the docs is the kind of friction that
 * gets an API ignored.
 *
 * `/api/v1` itself (`route.ts` at the root of `v1/`) is the second, argued for
 * the same way: it is a two-line index pointing at that document, so a caller
 * who knows only the base URL can find it. Same bytes for everybody, no token.
 *
 * **An allowlist of named files, not a pattern.** A rule like "files called
 * `openapi` are exempt" is a rule somebody can satisfy by naming a file well, and
 * the whole value of this sweep is that it cannot be talked around. A third
 * exemption has to be argued for here, in this comment, in a diff someone
 * reviews.
 */
const EXEMPT = new Set(["openapi/route.ts", "route.ts"]);

/** `.../v1/openapi/route.ts` → `openapi/route.ts`. */
const UNDER_V1 = (full: string) => path.relative(V1, full).split(path.sep).join("/");

const RELATIVE = (full: string) => path.relative(path.resolve(HERE, "../.."), full).split(path.sep).join("/");

// The `current:*` twin of a scope, by its read/write kind: `current:read`
// for a `:read` scope, `current:write` for a `:write` one. A scope with
// neither kind has no twin, so any `orScope` on it is a mismatch.
function currentTwinOf(scope: string): string | null {
  const kind = scope.split(":").at(-1);
  if (kind === "read") return "current:read";
  if (kind === "write") return "current:write";
  return null;
}

describe("every v1 route declares itself through route()", () => {
  // If this finds nothing, the sweep below is vacuous and every other test in
  // this file passes by inspecting an empty list. Phase 2 ships two pilots.
  it("finds the public surface at all", () => {
    expect(routeModules().length).toBeGreaterThan(0);
  });

  it("has no raw handler anywhere under v1", async () => {
    const offenders: string[] = [];
    for (const file of routeModules()) {
      if (EXEMPT.has(UNDER_V1(file))) continue;
      const mod: Record<string, unknown> = await import(file);
      for (const method of HTTP_METHODS) {
        const exported = mod[method];
        if (exported === undefined) continue;
        // **The brand is the whole check.** `route()` stamps every handler it
        // builds; a hand-written `export async function GET` is a function like
        // any other and carries nothing.
        if (typeof exported !== "function" || (exported as DeclaredHandler)[DECLARED] === undefined) {
          offenders.push(`${RELATIVE(file)} exports a raw ${method}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("declares its scopes from the contracts vocabulary on every method", async () => {
    const offenders: string[] = [];
    for (const file of routeModules()) {
      const mod: Record<string, unknown> = await import(file);
      for (const method of HTTP_METHODS) {
        const handler = mod[method] as DeclaredHandler | undefined;
        const declared = handler?.[DECLARED];
        if (declared === undefined) continue;
        // A public read declares no scope at all (gap 9); any other absence,
        // and any scope beside `signedOut`, is an offender. `declare` refuses
        // both at import, so this holds the declarations that reach it.
        if (declared.scope === undefined) {
          if (declared.def.signedOut !== true) {
            offenders.push(`${RELATIVE(file)} ${method} declares no scope and is not a signedOut public read`);
          }
        } else if (!ApiScope.safeParse(declared.scope).success) {
          offenders.push(`${RELATIVE(file)} ${method} declares scope "${String(declared.scope)}"`);
        } else if (declared.def.signedOut === true) {
          offenders.push(`${RELATIVE(file)} ${method} declares scope "${declared.scope}" beside signedOut`);
        }
        // The second scope an endpoint accepts is the narrow `current:*`
        // twin of its primary scope — `current:read` for a `:read` scope,
        // `current:write` for a `:write` one. A typo there would silently
        // narrow the endpoint to its primary scope, and a twin of the wrong
        // kind would let a write-only token read, or a read-only token write
        // (ADR-045 rule 4: scopes imply nothing).
        if (declared.orScope !== undefined && (declared.scope === undefined || declared.orScope !== currentTwinOf(declared.scope))) {
          offenders.push(
            `${RELATIVE(file)} ${method} pairs orScope "${String(declared.orScope)}" with scope "${String(declared.scope)}"`,
          );
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  // A route that is about a trip must say what role it needs. Without this a
  // `trip: "path"` declaration silently falls back to `viewer`, which is the
  // safe default for a read and a disaster for a write.
  it("declares a role wherever it declares a trip, and neither without the other", async () => {
    const offenders: string[] = [];
    for (const file of routeModules()) {
      const mod: Record<string, unknown> = await import(file);
      for (const method of HTTP_METHODS) {
        const declared = (mod[method] as DeclaredHandler | undefined)?.[DECLARED];
        if (declared === undefined) continue;
        if (declared.trip !== undefined && declared.role === undefined) {
          offenders.push(`${RELATIVE(file)} ${method} is about a trip and names no role`);
        }
        if (declared.trip === undefined && declared.role !== undefined) {
          offenders.push(`${RELATIVE(file)} ${method} names a role and no trip for it to apply to`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  // **No scope may name a surface Mitchell excluded at placement.** The scope
  // enum already cannot express one; this catches the other direction — a v1
  // file that reaches admin or AI code regardless of what it declared.
  it("reaches no admin surface and no AI surface", async () => {
    const { readFileSync } = await import("node:fs");
    const offenders: string[] = [];
    for (const file of routeModules()) {
      const source = readFileSync(file, "utf8");
      for (const forbidden of [
        "server/identity/admission",
        "requireAdminApi",
        "handleAskRequest",
        "api/admin",
        "modelSelection",
      ]) {
        if (source.includes(forbidden)) offenders.push(`${RELATIVE(file)} reaches ${forbidden}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
