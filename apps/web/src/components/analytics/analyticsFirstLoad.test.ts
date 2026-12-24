// The analytics mount sits in the root layout, so everything it imports rides on
// every page's first load. `apiClient` (and `@tc/contracts`) bring zod, whose
// JIT probes `eval` the moment a schema is built: under our CSP that is a
// `script-src` violation on pages that have no business with zod (it failed
// m22-api-tokens on the API reference in M65; PR 813 dropped zod from the
// homepage for the same reason). Keep the mount's imports zod-free, and the
// imports of what it imports: `lib/analytics.ts` sends through `lib/net`, so
// `net.ts` and what it pulls in (`config`, `queryCache`) ride on every page too.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stripComments } from "@/test-support/stripComments";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FIRST_LOAD = [
  "components/analytics/AnalyticsScript.tsx",
  "lib/analytics.ts",
  "lib/sessionHint.ts",
  // One level down, through `send()`: a later `net` -> `apiClient` import would otherwise slip past.
  "lib/net.ts",
  "lib/queryCache.ts",
  "config.ts",
];
const ZOD_CARRIERS = /from\s+["'](?:zod|@tc\/contracts[^"']*|@tc\/pages[^"']*|@\/lib\/apiClient)["']/;

describe("the analytics mount in the root layout", () => {
  it.each(FIRST_LOAD)("%s imports nothing that carries zod", (file) => {
    const code = stripComments(readFileSync(path.join(SRC, file), "utf8"));
    expect(code).not.toMatch(ZOD_CARRIERS);
  });
});

// The list above reads one file at a time, and a carrier can sit two imports
// further down (`queryCache` -> the offline policy table -> the contracts, M69).
// So this follows every import that survives the build from the two files the
// mount is made of; `import type` is erased, and `import()` is its own chunk.
const CARRIER = /^(?:zod$|@tc\/contracts|@tc\/pages|@tc\/predict|@tc\/domain|@\/lib\/apiClient$)/;
const IMPORT = /^(?:import|export)\s+(?!type\s)(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gm;

function resolve(from: string, spec: string): string | null {
  if (!spec.startsWith("@/") && !spec.startsWith(".")) return null;
  const base = spec.startsWith("@/") ? path.join(SRC, spec.slice(2)) : path.resolve(path.dirname(from), spec);
  return [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find((file) => existsSync(file)) ?? null;
}

/** Each carrier reached from `entry`, as the chain of files that reaches it. */
function carriersFrom(entry: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const walk = (file: string, chain: string[]) => {
    if (seen.has(file)) return;
    seen.add(file);
    const here = [...chain, path.relative(SRC, file)];
    for (const [, spec = ""] of stripComments(readFileSync(file, "utf8")).matchAll(IMPORT)) {
      if (CARRIER.test(spec)) found.push([...here, spec].join(" -> "));
      const next = resolve(file, spec);
      if (next !== null) walk(next, here);
    }
  };
  walk(path.join(SRC, entry), []);
  return found;
}

describe("everything the analytics mount pulls in", () => {
  it.each(["components/analytics/AnalyticsScript.tsx", "lib/analytics.ts"])("%s reaches nothing that carries zod", (entry) => {
    expect(carriersFrom(entry)).toEqual([]);
  });
});
