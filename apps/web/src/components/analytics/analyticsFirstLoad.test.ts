// The analytics mount sits in the root layout, so everything it imports rides on
// every page's first load. `apiClient` (and `@tc/contracts`) bring zod, whose
// JIT probes `eval` the moment a schema is built: under our CSP that is a
// `script-src` violation on pages that have no business with zod (it failed
// m22-api-tokens on the API reference in M65; PR 813 dropped zod from the
// homepage for the same reason). Keep the mount's imports zod-free, and the
// imports of what it imports: `lib/analytics.ts` sends through `lib/net`, so
// `net.ts` and what it pulls in (`config`, `queryCache`) ride on every page too.
import { readFileSync } from "node:fs";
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
