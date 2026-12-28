import { existsSync, readdirSync, readFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { delimiter, join } from "node:path";

// **ESLint runs in this process, through its Node API**, and the reason is
// measured. This wall lints one fixture per check, about 100 of them, and its own
// test (`scripts/__tests__/check-lint-wall.test.mjs`) runs the whole wall eight
// times. A spawned `eslint` per fixture cost ~1.6s of startup and config loading
// each, so one wall run took 157s and `test / scripts` overran its 10 minute job.
// One engine per lane loads its config once.
//
// The API resolves a config's plugins only with the `NODE_PATH` that pnpm's
// `.bin/eslint` shim exports (without it: *"couldn't find the plugin
// eslint-plugin-react-hooks"*, measured 2026-12-22), so it is read from the shim.
// A shim that stops saying so fails loudly, as `LINT WALL CANNOT RUN`.
const ROOT = process.cwd();
const shimPaths = ["apps/web", "."].flatMap((dir) => {
  const shim = join(ROOT, dir, "node_modules", ".bin", "eslint");
  return existsSync(shim) ? (/export NODE_PATH="([^"$]+)"/.exec(readFileSync(shim, "utf8"))?.[1].split(delimiter) ?? []) : [];
});
process.env.NODE_PATH = [...shimPaths, process.env.NODE_PATH].filter(Boolean).join(delimiter);
Module._initPaths();
// Without the type-aware block: `eslint.type-aware.mjs` says why.
process.env.TC_LINT_SKIP_TYPE_AWARE = "1";

/**
 * Runs `use` against `lane`'s ESLint, from `lane`'s directory: flat config
 * resolves against it, and `import/no-restricted-paths` reads the process's.
 * Rejects when ESLint could not answer at all (a config that will not load),
 * which callers must not read as a verdict.
 */
async function inLane(lane, use) {
  process.chdir(join(ROOT, lane.cwd));
  try {
    if (lane.engine === undefined) {
      const { ESLint } = createRequire(join(ROOT, lane.cwd, "package.json"))("eslint");
      lane.engine = new ESLint({ cwd: process.cwd(), ...(lane.config && { overrideConfigFile: lane.config }) });
    }
    return await use(lane.engine);
  } finally {
    process.chdir(ROOT);
  }
}

// KI-2026-09-05-s: this wall is itself covered by scripts/__tests__/check-lint-wall.test.mjs,
// which runs it against deliberately sabotaged copies of apps/web/eslint.config.mjs. That test
// needs to point eslint at a config other than the checked-in one; `LINT_WALL_ESLINT_CONFIG`
// (a path relative to apps/web) is the only seam it uses. Unset — i.e. in `pnpm lint` —
// ESLint finds the checked-in config itself.
// TWO LINT LANES (KI-2026-09-02-c). `apps/web` is linted by its own config from
// its own directory; the six `packages/*` by the root `eslint.config.mjs`, with
// the root's eslint (a root devDependency, so its plugins resolve from there).
// A fixture names the lane it belongs to, and each lane has its own config
// seam: `LINT_WALL_PACKAGES_ESLINT_CONFIG` is a path relative to the repo root,
// for the same reason the web one is relative to `apps/web` — flat config
// resolves `files` against the config file's own directory.
const WEB_LANE = { cwd: "apps/web", prefix: "apps/web/", config: process.env.LINT_WALL_ESLINT_CONFIG };
const PACKAGES_LANE = { cwd: ".", prefix: "", config: process.env.LINT_WALL_PACKAGES_ESLINT_CONFIG };

// Which RULE rejected a fixture, not merely "eslint exited non-zero".
//
// KI-2026-09-05-s, red-first: the original helper returned `passed: false` for any non-zero
// exit, so a fixture rejected for the wrong reason read as proof the wall fired. Measured:
// the e2e fixture below trips BOTH `playwright/expect-expect` and the cosmetic
// `playwright/consistent-spacing-between-blocks`. With `playwright/expect-expect` turned
// off in eslint.config.mjs, the wall still printed "e2e spec without an assertion correctly
// rejected" and exited 0. Same shape for the gateway (two rules) and container (two rules)
// fixtures — and for a config so broken eslint cannot start, which also exits non-zero.
//
// `dir`/`ext` default to the UI-wall fixtures' original shape
// (apps/web/src/app/__name__.tsx). The gateway wall below fixtures a
// server-side file instead (apps/web/src/server/ai/__name__.ts), so both
// need to be overridable rather than duplicating this helper.
//
// THE FIXTURE NEVER TOUCHES THE DISK (KI-2026-09-23-g). It is handed to eslint
// as text, and `filePath` gives it the path it would have had, which
// is all flat config needs: `files`/`ignores` blocks, the
// `import/no-restricted-paths` zones and relative-import resolution all key off
// that name, not off a file existing there (measured 2026-09-24 — a text
// fixture named `src/server/ai/__probe__.ts` importing the gateway draws both
// `no-restricted-imports` and `import/no-restricted-paths`, and one named under
// `node_modules/` draws the same "File ignored" warning a real file does). It
// used to be written to `apps/web/<relative>` for the length of one eslint run,
// with a FIXED name, so a `tsc --noEmit` or ESLint pass over `src` in the same
// checkout reported errors in files that were gone when anyone looked, and two
// wall runs at once deleted each other's fixtures.
async function lintFixture(name, source, { dir = "src/app", ext = "tsx", lane = WEB_LANE, file } = {}) {
  // `file` names the fixture exactly, for a wall whose glob is a FILE NAME
  // (`sitemap.ts`, `page.tsx`): the `__name__` shape can never match one.
  const relative = file ?? `${dir}/__${name}__.${ext}`;
  const fixture = `${lane.prefix}${relative}`;
  let report;
  try {
    report = await inLane(lane, (eslint) => eslint.lintText(source, { filePath: relative }));
  } catch {
    // Not a wall verdict at all — eslint never ran. Reporting this as "the wall
    // fired" is exactly the blindness this helper exists to remove.
    console.error(`LINT WALL CANNOT RUN: eslint produced no report for ${fixture}`);
    process.exitCode = 1;
    return { fixture, ranEslint: false, errorRuleIds: [] };
  }

  const errorRuleIds = report.flatMap((file) =>
    file.messages.filter((m) => m.severity === 2).map((m) => m.ruleId ?? "<fatal parse error>"),
  );
  return { fixture, ranEslint: true, errorRuleIds };
}

/** The fixture must be rejected, and rejected BY `ruleId` — not by some bystander rule. */
function expectRejectedBy(result, ruleId, label) {
  if (!result.ranEslint) return;
  if (result.errorRuleIds.includes(ruleId)) {
    console.log(`lint wall OK: ${label} (rejected by ${ruleId})`);
    return;
  }
  const fired = result.errorRuleIds.length > 0 ? result.errorRuleIds.join(", ") : "nothing";
  console.error(`LINT WALL BREACHED: ${label} was NOT flagged by ${ruleId} (fired instead: ${fired})`);
  process.exitCode = 1;
}

/** The other half of every wall: the thing it must NOT reach stays clean. */
function expectClean(result, label) {
  if (!result.ranEslint) return;
  if (result.errorRuleIds.length === 0) {
    console.log(`lint wall OK: ${label}`);
    return;
  }
  console.error(`LINT WALL TOO STRICT: ${label} — flagged by ${result.errorRuleIds.join(", ")}`);
  process.exitCode = 1;
}

expectRejectedBy(
  await lintFixture("lint_wall_fixture", 'import "@tc/domain";\nexport default function Fixture() { return null; }\n'),
  "no-restricted-imports",
  "forbidden @tc/domain import from UI correctly rejected",
);

expectClean(
  await lintFixture(
    "lint_wall_predict_fixture",
    'import { predictCommand } from "@tc/predict";\nexport default function Fixture() { void predictCommand; return null; }\n',
  ),
  "@tc/predict import (predict subpath allowed) correctly passes",
);

expectRejectedBy(
  await lintFixture("lint_wall_server_fixture", 'import "@/server/platform/flags";\nexport default function Fixture() { return null; }\n'),
  "no-restricted-imports",
  "@/server/* import from UI correctly rejected",
);

// THE ADMIN EXEMPTION, proven to be exactly one hole (2026-09-14).
//
// `src/app/admin/**` may reach `@/server/*` — M20's gate box requires the ROUTE
// to 404 for a non-admin, which needs `users.is_admin`, which is a database
// column the edge proxy cannot read. What made this worth fixturing is the flat
// config mechanic the config itself warns about twice: ESLint REPLACES a rule's
// options for the last matching block rather than merging them, so dropping the
// console from two blocks' `ignores` and handing the restrictions back in a
// third is easy to get half-right. A version of this that silently also opened
// `@tc/domain` and `@/lib/authConfig` would lint clean and look identical.
//
// Three fixtures, because the claim is three-part: one hole open, two shut.
expectClean(
  await lintFixture(
    "admin_server_fixture",
    'import "@/server/entitlements/admin";\nexport default function Fixture() { return null; }\n',
    { dir: "src/app/admin" },
  ),
  "the operator console may import @/server/* (the exemption is open)",
);

expectRejectedBy(
  await lintFixture(
    "admin_domain_fixture",
    'import "@tc/domain";\nexport default function Fixture() { return null; }\n',
    { dir: "src/app/admin" },
  ),
  "no-restricted-imports",
  "the operator console still may not import @tc/domain",
);

expectRejectedBy(
  await lintFixture(
    "admin_authconfig_fixture",
    'import "@/lib/authConfig";\nexport default function Fixture() { return null; }\n',
    { dir: "src/app/admin" },
  ),
  "no-restricted-imports",
  "the operator console still may not build an Auth.js instance",
);

// THE SITEMAP EXEMPTION (SEO pass, D2), proven to be exactly two files.
// `sitemap.ts` reads published days in-process; `robots.ts` rides with it. The
// claim is: those two files may import `@/server/*`, they still may not reach
// the domain or build an Auth.js instance, and a neighbouring metadata file
// gets nothing.
const FIXTURE_BODY = "\nexport default function fixture() { return []; }\n";

expectClean(
  await lintFixture("sitemap_server", `import "@/server/library/playbooks";${FIXTURE_BODY}`, { file: "src/app/sitemap.ts" }),
  "sitemap.ts may import @/server/* (the exemption is open)",
);
expectClean(
  await lintFixture("robots_server", `import "@/server/library/playbooks";${FIXTURE_BODY}`, { file: "src/app/robots.ts" }),
  "robots.ts may import @/server/* (the exemption is open)",
);
expectRejectedBy(
  await lintFixture("sitemap_domain", `import "@tc/domain";${FIXTURE_BODY}`, { file: "src/app/sitemap.ts" }),
  "no-restricted-imports",
  "sitemap.ts still may not import @tc/domain",
);
expectRejectedBy(
  await lintFixture("sitemap_authconfig", `import "@/lib/authConfig";${FIXTURE_BODY}`, { file: "src/app/sitemap.ts" }),
  "no-restricted-imports",
  "sitemap.ts still may not build an Auth.js instance",
);
expectRejectedBy(
  await lintFixture("manifest_server", `import "@/server/library/playbooks";${FIXTURE_BODY}`, { file: "src/app/manifest.ts" }),
  "no-restricted-imports",
  "a neighbouring metadata file (manifest.ts) gets no exemption",
);

// THE ANALYTICS PROXY EXEMPTION (M65 decision 11), proven to be exactly two
// files: both may import `@/server/*`, neither may reach the domain or build an
// Auth.js instance, and a route under the same prefix gets nothing.
expectClean(
  await lintFixture("m_e_server", `import "@/server/analytics/proxy";${FIXTURE_BODY}`, { file: "src/app/m/e/route.ts" }),
  "m/e/route.ts may import @/server/* (the exemption is open)",
);
expectClean(
  await lintFixture("m_s_server", `import "@/server/analytics/proxy";${FIXTURE_BODY}`, { file: "src/app/m/s.js/route.ts" }),
  "m/s.js/route.ts may import @/server/* (the exemption is open)",
);
expectRejectedBy(
  await lintFixture("m_e_domain", `import "@tc/domain";${FIXTURE_BODY}`, { file: "src/app/m/e/route.ts" }),
  "no-restricted-imports",
  "m/e/route.ts still may not import @tc/domain",
);
expectRejectedBy(
  await lintFixture("m_e_authconfig", `import "@/lib/authConfig";${FIXTURE_BODY}`, { file: "src/app/m/e/route.ts" }),
  "no-restricted-imports",
  "m/e/route.ts still may not build an Auth.js instance",
);
expectRejectedBy(
  await lintFixture("m_other_server", `import "@/server/analytics/proxy";${FIXTURE_BODY}`, { file: "src/app/m/other/route.ts" }),
  "no-restricted-imports",
  "another route under src/app/m gets no exemption (the glob must not widen to m/**)",
);

// The `.well-known` routes: the same shell, and the same two refusals (KI-2026-11-30-e).
const WELL_KNOWN = "src/app/.well-known/api-catalog/route.ts";
expectClean(
  await lintFixture("well_known_server", `import "@/server/oauth/metadata";${FIXTURE_BODY}`, { file: WELL_KNOWN }),
  "a .well-known route may import @/server/* (the exemption is open)",
);
expectRejectedBy(
  await lintFixture("well_known_domain", `import "@tc/domain";${FIXTURE_BODY}`, { file: WELL_KNOWN }),
  "no-restricted-imports",
  "a .well-known route still may not import @tc/domain",
);
expectRejectedBy(
  await lintFixture("well_known_authconfig", `import "@/lib/authConfig";${FIXTURE_BODY}`, { file: WELL_KNOWN }),
  "no-restricted-imports",
  "a .well-known route still may not build an Auth.js instance",
);

// THE PLAYBOOKS PAGE EXEMPTION (SEO pass, D5), proven to be exactly the page
// files under `app/playbooks` (`(app)/playbooks` until the live/cached split).
// Open for a page; shut for the domain and authConfig; shut for a non-page
// file beside it, the cached copy's layout, and a page in any other route
// group.
const PAGE_BODY = "\nexport default function Fixture() { return null; }\n";
const DAY_PAGE = "src/app/playbooks/live/day/[savedDayId]/page.tsx";

expectClean(
  await lintFixture("playbooks_page_server", `import "@/server/library/playbooks";${PAGE_BODY}`, { file: DAY_PAGE }),
  "a playbooks page may import @/server/* (the exemption is open)",
);
expectClean(
  await lintFixture("playbooks_root_page_server", `import "@/server/library/playbooks";${PAGE_BODY}`, {
    file: "src/app/playbooks/live/(discover)/page.tsx",
  }),
  "the Discover page may import @/server/*",
);
expectRejectedBy(
  await lintFixture("playbooks_page_domain", `import "@tc/domain";${PAGE_BODY}`, { file: DAY_PAGE }),
  "no-restricted-imports",
  "a playbooks page still may not import @tc/domain",
);
expectRejectedBy(
  await lintFixture("playbooks_page_authconfig", `import "@/lib/authConfig";${PAGE_BODY}`, { file: DAY_PAGE }),
  "no-restricted-imports",
  "a playbooks page still may not build an Auth.js instance",
);
expectRejectedBy(
  await lintFixture("playbooks_helper_server", `import "@/server/library/playbooks";${PAGE_BODY}`, {
    file: "src/app/playbooks/live/day/[savedDayId]/helper.tsx",
  }),
  "no-restricted-imports",
  "a non-page file beside a playbooks page gets no exemption",
);
expectRejectedBy(
  await lintFixture("playbooks_layout_server", `import "@/server/library/playbooks";${PAGE_BODY}`, {
    file: "src/app/playbooks/[copy]/layout.tsx",
  }),
  "no-restricted-imports",
  "the cached copy's layout gets no exemption (it reads no session)",
);
expectRejectedBy(
  await lintFixture("trips_page_server", `import "@/server/library/playbooks";${PAGE_BODY}`, {
    file: "src/app/(app)/trips/[tripId]/page.tsx",
  }),
  "no-restricted-imports",
  "a page outside playbooks gets no exemption",
);

// THE APP LAYOUT'S PLAN READ (M45 decision 3): `(app)/layout.tsx` and the
// library's live `playbooks/live/layout.tsx` alone may read `src/server`, to
// send the reader's entitlements with the page. Open for those two files; shut
// for the domain and for any other layout.
const APP_LAYOUT = "src/app/(app)/layout.tsx";
const LIBRARY_LAYOUT = "src/app/playbooks/live/layout.tsx";

expectClean(
  await lintFixture("library_layout_server", `import "@/server/identity/servedSession";${PAGE_BODY}`, { file: LIBRARY_LAYOUT }),
  "the library's live layout may import @/server/* (the exemption is open)",
);
expectRejectedBy(
  await lintFixture("library_layout_domain", `import "@tc/domain";${PAGE_BODY}`, { file: LIBRARY_LAYOUT }),
  "no-restricted-imports",
  "the library's live layout still may not import @tc/domain",
);

expectClean(
  await lintFixture("app_layout_server", `import "@/server/entitlements/resolver";${PAGE_BODY}`, { file: APP_LAYOUT }),
  "the (app) layout may import @/server/* (the exemption is open)",
);
expectRejectedBy(
  await lintFixture("app_layout_domain", `import "@tc/domain";${PAGE_BODY}`, { file: APP_LAYOUT }),
  "no-restricted-imports",
  "the (app) layout still may not import @tc/domain",
);
expectRejectedBy(
  await lintFixture("trips_layout_server", `import "@/server/entitlements/resolver";${PAGE_BODY}`, {
    file: "src/app/(app)/trips/[tripId]/layout.tsx",
  }),
  "no-restricted-imports",
  "a layout below (app) gets no exemption",
);

// THE TRIP PAGE'S FIRST DATA (Mitchell's decision of 2026-10-18): the trip
// board's page file alone may read `src/server`, to send the board's first
// reads with the page. Open for that file; shut for the domain and authConfig;
// shut for a helper beside it, the group's `loading.tsx`, and a notebook page
// under the same trip. Real `[tripId]` paths, because the glob escapes them.
const TRIP_BOARD_PAGE = "src/app/(app)/trips/[tripId]/(board)/page.tsx";

expectClean(
  await lintFixture("trip_board_page_server", `import "@/server/planning/tripFirstData";${PAGE_BODY}`, { file: TRIP_BOARD_PAGE }),
  "the trip board page may import @/server/* (the exemption is open)",
);
expectRejectedBy(
  await lintFixture("trip_board_page_domain", `import "@tc/domain";${PAGE_BODY}`, { file: TRIP_BOARD_PAGE }),
  "no-restricted-imports",
  "the trip board page still may not import @tc/domain",
);
expectRejectedBy(
  await lintFixture("trip_board_page_authconfig", `import "@/lib/authConfig";${PAGE_BODY}`, { file: TRIP_BOARD_PAGE }),
  "no-restricted-imports",
  "the trip board page still may not build an Auth.js instance",
);
expectRejectedBy(
  await lintFixture("trip_board_helper_server", `import "@/server/planning/tripFirstData";${PAGE_BODY}`, {
    file: "src/app/(app)/trips/[tripId]/(board)/helper.tsx",
  }),
  "no-restricted-imports",
  "a non-page file beside the trip board page gets no exemption",
);
expectRejectedBy(
  await lintFixture("trip_board_loading_server", `import "@/server/planning/tripFirstData";${PAGE_BODY}`, {
    file: "src/app/(app)/trips/[tripId]/(board)/loading.tsx",
  }),
  "no-restricted-imports",
  "the (board) group's loading.tsx gets no exemption",
);
expectRejectedBy(
  await lintFixture("trip_notebook_page_server", `import "@/server/planning/tripFirstData";${PAGE_BODY}`, {
    file: "src/app/(app)/trips/[tripId]/pages/[pageId]/page.tsx",
  }),
  "no-restricted-imports",
  "a notebook page under the trip gets no exemption",
);

// THE HOME PAGE'S LIST READ (2026-10-18): `(app)/home/page.tsx` alone may read
// `src/server`, to send the reader's trip list with the page. Open for that
// file; shut for the domain, for authConfig, and for any other page in (app).
const HOME_PAGE = "src/app/(app)/home/page.tsx";

expectClean(
  await lintFixture("home_page_server", `import "@/server/planning/listedTrips";${PAGE_BODY}`, { file: HOME_PAGE }),
  "the (app) Home page may import @/server/* (the exemption is open)",
);
expectRejectedBy(
  await lintFixture("home_page_domain", `import "@tc/domain";${PAGE_BODY}`, { file: HOME_PAGE }),
  "no-restricted-imports",
  "the (app) Home page still may not import @tc/domain",
);
expectRejectedBy(
  await lintFixture("home_page_authconfig", `import "@/lib/authConfig";${PAGE_BODY}`, { file: HOME_PAGE }),
  "no-restricted-imports",
  "the (app) Home page still may not build an Auth.js instance",
);
expectRejectedBy(
  await lintFixture("account_page_server", `import "@/server/planning/listedTrips";${PAGE_BODY}`, {
    file: "src/app/(app)/account/page.tsx",
  }),
  "no-restricted-imports",
  "a page beside Home in (app) gets no exemption",
);

// THE OAUTH CONSENT PAGE (ADR-083 §6, M55): `oauth/authorize/page.tsx` alone
// may read `src/server`, to check the authorize request before anything
// renders. Open for that file; shut for the domain, and for a file beside it.
const OAUTH_PAGE = "src/app/oauth/authorize/page.tsx";

expectClean(
  await lintFixture("oauth_page_server", `import "@/server/oauth/authorizeRequest";${PAGE_BODY}`, { file: OAUTH_PAGE }),
  "the OAuth consent page may import @/server/* (the exemption is open)",
);
expectRejectedBy(
  await lintFixture("oauth_page_domain", `import "@tc/domain";${PAGE_BODY}`, { file: OAUTH_PAGE }),
  "no-restricted-imports",
  "the OAuth consent page still may not import @tc/domain",
);
expectRejectedBy(
  await lintFixture("oauth_helper_server", `import "@/server/oauth/authorizeRequest";${PAGE_BODY}`, {
    file: "src/app/oauth/authorize/helper.ts",
  }),
  "no-restricted-imports",
  "a file beside the OAuth consent page gets no exemption",
);

// THE PUBLIC NOTEBOOK PAGE (M58, ADR-088 §3): `(front)/n/[token]/page.tsx`
// alone may read `src/server`, to resolve a stranger's widgets before anything
// reaches the browser. Open for that file; shut for the domain, and for the
// screen it renders.
const PUBLIC_NOTEBOOK_PAGE = "src/app/(front)/n/[token]/page.tsx";

expectClean(
  await lintFixture("public_notebook_page_server", `import "@/server/access/pageShares";${PAGE_BODY}`, { file: PUBLIC_NOTEBOOK_PAGE }),
  "the public notebook page may import @/server/* (the exemption is open)",
);
expectRejectedBy(
  await lintFixture("public_notebook_page_domain", `import "@tc/domain";${PAGE_BODY}`, { file: PUBLIC_NOTEBOOK_PAGE }),
  "no-restricted-imports",
  "the public notebook page still may not import @tc/domain",
);
expectRejectedBy(
  await lintFixture("public_notebook_screen_server", `import "@/server/access/pageShares";${PAGE_BODY}`, {
    file: "src/components/access/PublicNotebookScreen.tsx",
  }),
  "no-restricted-imports",
  "the screen the public notebook page renders gets no exemption",
);

// THE GATEWAY CHOKEPOINT WALL (ADR-019's 2026-08-25 amendment): only
// src/server/ai/modelSelection.ts may import @/server/ai/gateway. Fixtured
// under src/server/ai/ itself — a NEW file there, not modelSelection.ts —
// because that's exactly the shape of the real threat (M16's second AI
// endpoint reaching for the gateway directly instead of going through
// selectAiModel()).
//
// The alias spelling trips BOTH `no-restricted-imports` and `import/no-restricted-paths`,
// so it is named per rule: an exit-code-only check here could not tell one of the two
// halves going missing from both being present.
expectRejectedBy(
  await lintFixture(
    "lint_wall_gateway_fixture",
    'import { aiModel } from "@/server/ai/gateway";\nexport function forbidden() { return aiModel(); }\n',
    { dir: "src/server/ai", ext: "ts" },
  ),
  "no-restricted-imports",
  "@/server/ai/gateway import outside modelSelection.ts correctly rejected",
);

// The same wall, for the SECOND export gateway.ts gained when the /ask intent
// classifier got its own configurable model (AI_CLASSIFIER_MODEL). The rule
// restricts the module, not the symbol, so this cannot fail while the fixture
// above passes — which is exactly why it is cheap to assert, and exactly what
// would have gone unchecked if a later export were added the same way.
expectRejectedBy(
  await lintFixture(
    "lint_wall_gateway_classifier_fixture",
    'import { aiClassifierModel } from "@/server/ai/gateway";\nexport function forbidden() { return aiClassifierModel(); }\n',
    { dir: "src/server/ai", ext: "ts" },
  ),
  "no-restricted-imports",
  "aiClassifierModel import outside modelSelection.ts correctly rejected",
);

// Regression coverage for a Major caught in review: `no-restricted-imports`
// `patterns` does string matching, not path resolution, so the alias-only
// check above did not catch a sibling reaching gateway.ts via a relative
// path — `import { aiModel } from "./gateway"` passed lint clean. The fix
// adds `import/no-restricted-paths` (which resolves the import before
// comparing) alongside the alias pattern; this fixture proves the relative
// spelling is rejected too, not just the alias one.
expectRejectedBy(
  await lintFixture(
    "lint_wall_gateway_relative_fixture",
    'import { aiModel } from "./gateway";\nexport function forbidden() { return aiModel(); }\n',
    { dir: "src/server/ai", ext: "ts" },
  ),
  "import/no-restricted-paths",
  'relative "./gateway" import outside modelSelection.ts correctly rejected',
);

// THE UNSPLASH WALL (M37 D2): no page view calls Unsplash, so only the cover
// routes and the port's own files may import `server/external/unsplash`. Shut
// for server code, for a relative spelling, and for a trip route that is not a
// cover route; open for exactly the cover routes and the port, which still
// hold the gateway wall. The route paths are real `[tripId]` paths because the
// glob escapes its brackets, and a fixture is what proves the escape matches.
const UNSPLASH_IMPORT = 'import { getCoverPhotos } from "@/server/external/unsplash";\nexport const forbidden = getCoverPhotos;\n';
expectRejectedBy(
  await lintFixture("unsplash_server_fixture", UNSPLASH_IMPORT, { dir: "src/server", ext: "ts" }),
  "no-restricted-imports",
  "unsplash: a server module outside the cover routes correctly rejected",
);
expectRejectedBy(
  await lintFixture("unsplash_relative_fixture", 'import { getCoverPhotos } from "../unsplash";\nexport const forbidden = getCoverPhotos;\n', {
    dir: "src/server/external/weather",
    ext: "ts",
  }),
  "import/no-restricted-paths",
  'unsplash: a relative "../unsplash" from a sibling port correctly rejected',
);
expectRejectedBy(
  await lintFixture("unsplash_trip_route_fixture", UNSPLASH_IMPORT, { file: "src/app/api/trips/[tripId]/route.ts" }),
  "no-restricted-imports",
  "unsplash: the trip read route (a page view) correctly rejected",
);
expectClean(
  await lintFixture("unsplash_cover_route_fixture", UNSPLASH_IMPORT, { file: "src/app/api/trips/[tripId]/cover/search/route.ts" }),
  "unsplash: a trip cover route may import the port",
);
expectClean(
  await lintFixture("unsplash_saved_day_cover_fixture", UNSPLASH_IMPORT, { file: "src/app/api/saved-days/[savedDayId]/cover/route.ts" }),
  "unsplash: a saved day's cover route may import the port",
);
expectClean(
  await lintFixture("unsplash_saved_day_cover_search_fixture", UNSPLASH_IMPORT, {
    file: "src/app/api/saved-days/[savedDayId]/cover/search/route.ts",
  }),
  "unsplash: a saved day's cover search may import the port",
);
expectRejectedBy(
  await lintFixture("unsplash_saved_day_read_fixture", UNSPLASH_IMPORT, { file: "src/app/api/saved-days/[savedDayId]/route.ts" }),
  "no-restricted-imports",
  "unsplash: the shared-day read route (a page view) correctly rejected",
);
// The day page may import `@/server` (the playbooks page exemption), and its
// block restates `no-restricted-imports` without the Unsplash patterns — so
// what holds it is the wall's path zone, which that block leaves in place.
expectRejectedBy(
  await lintFixture("unsplash_day_page_fixture", UNSPLASH_IMPORT, { file: DAY_PAGE }),
  "import/no-restricted-paths",
  "unsplash: the server-rendered day page (inside the playbooks page exemption) correctly rejected",
);
expectClean(
  await lintFixture("unsplash_port_fixture", 'import { createUnsplash } from "./unsplash";\nexport const own = createUnsplash;\n', {
    dir: "src/server/external/unsplash",
    ext: "ts",
  }),
  "unsplash: the port's own files import each other",
);
expectRejectedBy(
  await lintFixture("unsplash_cover_gateway_fixture", 'import { aiModel } from "@/server/ai/gateway";\nexport const forbidden = aiModel;\n', {
    file: "src/app/api/trips/[tripId]/cover/route.ts",
  }),
  "no-restricted-imports",
  "unsplash: the cover routes' exemption keeps the gateway wall",
);

// THE ASSISTANT KERNEL WALL (ADR-043, corrected 2026-09-10): from inside
// `src/server/assistant/**`, no `@/server/*` import at all except a named
// allowlist, and no `next/*`. Everything else arrives as an injected port.
//
// **The transitive fixtures below are the point of this block.** P1 shipped
// this wall as a five-name denylist — `next/*`, `@/server/db/*`,
// `@/server/planning/pages`, `@/server/identity/auth`, `@/server/planning/pages-guard` — and lint passed
// while `search_playbooks` reached Postgres through `@/server/library/playbooks` and
// `insert_playbook_day` through `@/server/library/savedDays`, each of which imports
// `./db/client` one hop down. ESLint sees only direct imports, so a probe that
// fixtures only the named modules proves nothing about the hop that actually
// existed. The deny-by-default wall catches it by refusing the INTERMEDIATE
// module, and these two fixtures are that claim, named.
//
// P1 also verified the flat-config shadowing by hand with `--print-config` and
// reported that the check was not repeatable. The three real-file assertions
// further down are that check, made repeatable.
expectRejectedBy(
  await lintFixture(
    "lint_wall_kernel_next_fixture",
    'import type { NextRequest } from "next/server";\nexport type Forbidden = NextRequest;\n',
    { dir: "src/server/assistant", ext: "ts" },
  ),
  "no-restricted-imports",
  "assistant kernel: a next/* import correctly rejected",
);

expectRejectedBy(
  await lintFixture(
    "lint_wall_kernel_db_fixture",
    'import { db } from "@/server/db/client";\nexport function forbidden() { return db; }\n',
    { dir: "src/server/assistant", ext: "ts" },
  ),
  "no-restricted-imports",
  "assistant kernel: a direct @/server/db import correctly rejected",
);

// The hop the denylist missed, half one: `@/server/library/playbooks` is not a database
// module by name, and imports `./db/client` at line 17.
expectRejectedBy(
  await lintFixture(
    "lint_wall_kernel_playbooks_fixture",
    'import { discoverDays } from "@/server/library/playbooks";\nexport function forbidden() { return discoverDays; }\n',
    { dir: "src/server/assistant", ext: "ts" },
  ),
  "no-restricted-imports",
  "assistant kernel: @/server/playbooks (Postgres one hop down) correctly rejected",
);

// Half two: `@/server/library/savedDays`, which imports `./db/client` at line 12.
expectRejectedBy(
  await lintFixture(
    "lint_wall_kernel_saveddays_fixture",
    'import { readableSavedDay } from "@/server/library/savedDays";\nexport function forbidden() { return readableSavedDay; }\n',
    { dir: "src/server/assistant", ext: "ts" },
  ),
  "no-restricted-imports",
  "assistant kernel: @/server/library/savedDays (Postgres one hop down) correctly rejected",
);

// The same module by its RELATIVE spelling, which `no-restricted-imports` does
// not see at all — the bypass a review found against the gateway rule, closed
// here by `import/no-restricted-paths` resolving the import first. Named per
// rule so one of the two halves going missing cannot hide behind the other.
expectRejectedBy(
  await lintFixture(
    "lint_wall_kernel_relative_fixture",
    'import { discoverDays } from "../library/playbooks";\nexport function forbidden() { return discoverDays; }\n',
    { dir: "src/server/assistant", ext: "ts" },
  ),
  "import/no-restricted-paths",
  'assistant kernel: relative "../library/playbooks" correctly rejected',
);

// The other half of every wall, and the one a deny-by-default rule gets wrong
// most easily: the allowlist has to actually reach the kernel. Both spellings
// in one fixture — the alias form an allowlisted module is imported by, and a
// relative import of the kernel's own sibling, which `import/no-restricted-paths`
// would close along with everything else if its `except` were wrong.
expectClean(
  await lintFixture(
    "lint_wall_kernel_allowed_fixture",
    'import { tripRegionOf } from "@/server/geocoding/region";\n' +
      'import { newPageBuffer } from "./deps";\n' +
      "export function allowed() { return [tripRegionOf, newPageBuffer]; }\n",
    { dir: "src/server/assistant", ext: "ts" },
  ),
  "assistant kernel: an allowlisted module and its own sibling correctly pass",
);

// Some assertions below check "this exact real file's effective config",
// which a fixture cannot express — a fixture is, by construction, a file at
// some OTHER path. `calculateConfigForFile` reports the no-restricted-imports rule
// ESLint would actually apply to a given real file; this reads its
// `patterns` array (or `[]` if the rule doesn't apply to that file at all —
// several blocks ignore all of src/server/**, so absence is a valid "not
// restricted" answer, not a script bug).
// Returns `null` — distinct from `[]`, which means "resolved, and nothing restricted" —
// when ESLint could not answer at all. Callers must not read that as "not restricted",
// which is the same trap `lintFixture` closes above.
async function noRestrictedImportPatterns(relativePath) {
  try {
    const resolvedConfig = await inLane(WEB_LANE, (eslint) => eslint.calculateConfigForFile(relativePath));
    const restrictedImports = resolvedConfig.rules?.["no-restricted-imports"];
    return Array.isArray(restrictedImports?.[1]?.patterns) ? restrictedImports[1].patterns : [];
  } catch {
    console.error(`LINT WALL CANNOT RUN: eslint could not print a config for ${relativePath}`);
    process.exitCode = 1;
    return null;
  }
}

function restricts(patterns, importPath) {
  return patterns.some((p) => (p.group ?? []).some((g) => g === importPath || g.includes(importPath)));
}

/**
 * The same question for a `regex` pattern, which the assistant wall uses instead
 * of a `group` — `no-restricted-imports` matches `group` with the `ignore`
 * package, and gitignore's "a file cannot be re-included once a parent directory
 * is excluded" rule makes a deny-all-plus-exceptions group deny its own
 * exceptions. Measured; see eslint.config.mjs.
 */
function restrictedByPattern(patterns, importPath) {
  return patterns.some(
    (p) =>
      (p.regex !== undefined && new RegExp(p.regex, "u").test(importPath)) ||
      (p.group ?? []).some((g) => g === importPath),
  );
}

// The positive half of the gateway wall: modelSelection.ts itself must stay
// importable. Without this half, "wall rejects the forbidden fixture" alone
// can't distinguish a scoped chokepoint from a blanket ban on the import
// everywhere — the same gap the @tc/predict case above exists to close for
// the domain wall.
const modelSelectionPatterns = await noRestrictedImportPatterns("src/server/ai/modelSelection.ts");
if (modelSelectionPatterns === null) {
  // already reported by noRestrictedImportPatterns
} else if (restricts(modelSelectionPatterns, "@/server/ai/gateway")) {
  console.error("LINT WALL TOO STRICT: modelSelection.ts is restricted from importing its own gateway");
  process.exitCode = 1;
} else {
  console.log("lint wall OK: modelSelection.ts (the sole exempt file) is not restricted from importing the gateway");
}

// Regression coverage for a Critical caught in review: the gateway wall block
// sits between the domain/UI wall and the auth-config wall in
// eslint.config.mjs. Both `src/proxy.ts` and `src/lib/authConfig.ts` are
// ignored by the auth-config wall (so it never re-asserts the domain wall for
// them) and were, briefly, NOT ignored by the gateway wall block sitting
// between them and it — meaning the gateway wall's gateway-only pattern
// became the last (and only) no-restricted-imports config ESLint resolved
// for those two files, silently REPLACING rather than adding to the
// domain/server wall block 1 sets (flat config does not merge two blocks'
// options for the same rule key — see eslint.config.mjs's own comments on
// this). Fixtures can't be `proxy.ts` or `authConfig.ts` by definition, so
// this checks the same real-file resolved config the fix depends on staying
// correct.
for (const path of ["src/proxy.ts", "src/lib/authConfig.ts"]) {
  const patterns = await noRestrictedImportPatterns(path);
  if (patterns === null) continue; // already reported by noRestrictedImportPatterns
  const hasDomainWall = restricts(patterns, "@tc/domain") && restricts(patterns, "@/server/*");
  if (!hasDomainWall) {
    console.error(`LINT WALL BREACHED: ${path} lost the @tc/domain / @/server/* wall`);
    process.exitCode = 1;
  } else {
    console.log(`lint wall OK: ${path} still carries the @tc/domain / @/server/* wall`);
  }
}

// The assistant kernel's own real-file check, for the same flat-config reason
// and against a file a fixture cannot be. `src/server/assistant/**` is matched
// by TWO blocks that both set `no-restricted-imports` — the gateway chokepoint
// block and the kernel block after it — and flat config REPLACES a rule's
// options with the last matching block's rather than merging them. The kernel
// block therefore has to re-assert `gatewayWallPatterns`, and if it stops, the
// most security-sensitive directory in the app becomes the one place
// `selectAiModel()`'s chokepoint is not enforced. Silently: no fixture in this
// file would notice, because a fixture is by construction a file at some other
// path with its own resolved config.
//
// Three questions, on one real kernel file: the gateway wall survived the
// shadowing, the deny-all reaches the file, and the allowlist reaches it too.
{
  const path = "src/server/assistant/tools/read.ts";
  const patterns = await noRestrictedImportPatterns(path);
  if (patterns === null) {
    // already reported by noRestrictedImportPatterns
  } else {
    if (!restricts(patterns, "@/server/ai/gateway")) {
      console.error(`LINT WALL BREACHED: ${path} lost the gateway chokepoint wall to block shadowing`);
      process.exitCode = 1;
    } else {
      console.log(`lint wall OK: ${path} still carries the gateway chokepoint wall`);
    }
    if (!restrictedByPattern(patterns, "@/server/library/playbooks")) {
      console.error(`LINT WALL BREACHED: ${path} does not restrict @/server/library/playbooks`);
      process.exitCode = 1;
    } else {
      console.log(`lint wall OK: ${path} restricts @/server outside the allowlist`);
    }
    if (restrictedByPattern(patterns, "@/server/geocoding/region")) {
      console.error(`LINT WALL TOO STRICT: ${path} cannot import the allowlisted @/server/geocoding/region`);
      process.exitCode = 1;
    } else {
      console.log(`lint wall OK: ${path} may still import the allowlisted @/server/geocoding/region`);
    }
  }
}

// **The admission pipeline is inside the wall, and its five bindings are still
// outside it** (P4, spec §3b). `evaluateAiGrant` moved from `src/server/ai` to
// `src/server/assistant/admission.ts`, which is the test of whether its ports
// are real: the wall denies `guard`, `getPage`, `selectAiModel`, `consumeQuota`
// and `classifyAskIntent`, and the pipeline reaches every one of them through
// `AdmissionPorts` instead. Checked on the REAL file rather than a fixture,
// because the property being asserted is that this particular module is behind
// the wall — a fixture at another path cannot say that.
{
  const path = "src/server/assistant/admission.ts";
  const patterns = await noRestrictedImportPatterns(path);
  if (patterns === null) {
    // already reported by noRestrictedImportPatterns
  } else {
    // `pages-guard` and `quota` are two of the five, by name, and `ai/askIntent`
    // is the third. The `geocoding` barrel and its LocationIQ adapter are the
    // deliberate near-miss: `geocoding/region` next door IS allowlisted, so
    // this is what proves the allowlist is a list of modules and not a prefix.
    // (Until 2026-09-23 the near-miss was `ai/askAnalytics` beside
    // `ai/askIntent`; `askAnalytics` moved inside the kernel, see the
    // allowlist's own comment in eslint.config.mjs.)
    for (const forbidden of [
      "@/server/planning/pages-guard",
      "@/server/entitlements/quota",
      "@/server/ai/askIntent",
      "@/server/geocoding",
      "@/server/geocoding/locationiq",
    ]) {
      if (!restrictedByPattern(patterns, forbidden)) {
        console.error(`LINT WALL BREACHED: the admission pipeline may import ${forbidden} directly`);
        process.exitCode = 1;
      } else {
        console.log(`lint wall OK: the admission pipeline must take ${forbidden} as a port`);
      }
    }
    if (restrictedByPattern(patterns, "@/server/geocoding/region")) {
      console.error(`LINT WALL TOO STRICT: ${path} cannot import the allowlisted @/server/geocoding/region`);
      process.exitCode = 1;
    } else {
      console.log("lint wall OK: the admission pipeline may import the allowlisted @/server/geocoding/region");
    }
  }
}

// THE TEST-QUALITY WALL (test-overhaul Task 7.1, landed 2026-09-02).
//
// A lint rule that asserts an invariant is the same species as a comment that
// asserts one: if nothing proves it fires, it is a claim with a timer on it.
// That is the whole reason this file exists, so the newest wall gets the same
// treatment as the import walls above — including the "too strict" half, which
// is the one a fixture-only check would miss.
expectRejectedBy(
  await lintFixture(
    "test_quality_fixture",
    'import { screen } from "@testing-library/react";\n' +
      'it("fixture", () => {\n  expect(screen.getByRole("button")).toHaveClass("bg-danger");\n});\n',
    { dir: "src/components", ext: "test.tsx" },
  ),
  "no-restricted-syntax",
  "test-quality wall: a toHaveClass assertion correctly rejected",
);

// The deliberate exemption, and the reason this half exists: a design-system
// primitive mapping `variant` onto a token class has no role, label or value
// standing in for that class. Without this check, "the rule fires" cannot
// distinguish a scoped wall from a blanket ban — the same gap the @tc/predict
// case closes for the domain wall.
expectClean(
  await lintFixture(
    "test_quality_ui_fixture",
    'import { screen } from "@testing-library/react";\n' +
      'it("fixture", () => {\n  expect(screen.getByRole("button")).toHaveClass("bg-danger");\n});\n',
    { dir: "src/components/ui", ext: "test.tsx" },
  ),
  "test-quality wall: src/components/ui primitives may still assert their token classes",
);

// `no-container` and `no-node-access` both fire on this one, so the rule is named:
// either could go missing behind the other's non-zero exit.
expectRejectedBy(
  await lintFixture(
    "test_quality_container_fixture",
    'import { render } from "@testing-library/react";\n' +
      'it("fixture", () => {\n  const { container } = render(<div />);\n' +
      '  expect(container.querySelector("div")).toBeTruthy();\n});\n',
    { dir: "src/components", ext: "test.tsx" },
  ),
  "testing-library/no-container",
  "test-quality wall: container.querySelector correctly rejected",
);

// Doubles as proof that `e2e/` is inside the lint lane at all. It was not until
// `apps/web`'s lint script was widened from `eslint src` (KI-2026-08-30-b), and
// a script narrowing back to `src` would make every Playwright rule silently
// stop applying — with no other signal than this line disappearing.
//
// KI-2026-09-05-s: naming `playwright/expect-expect` here is the whole point. This
// fixture also trips `playwright/consistent-spacing-between-blocks`, a cosmetic rule,
// so before the rule id was asserted this line stayed green with `expect-expect` off.
expectRejectedBy(
  await lintFixture(
    "test_quality_e2e_fixture",
    'import { test } from "@playwright/test";\n' +
      'test("fixture", async ({ page }) => {\n  await page.goto("/");\n});\n',
    { dir: "e2e", ext: "ts" },
  ),
  "playwright/expect-expect",
  "test-quality wall: e2e spec without an assertion correctly rejected (is e2e/ still in the lint lane?)",
);

// THE SLEEP WALL. No `waitForTimeout` in an e2e spec: a sleep is a guess about
// how long something takes, re-evaluated by a loaded machine rather than by its
// author (KI-13, KI-21, and nine regrown sleeps in m10-map-rail.spec.ts). This
// used to be its own script, `check-sleep-wall.mjs`, from before `e2e/` was
// linted at all; once `playwright/no-wait-for-timeout` was at error over
// `e2e/**` it was a second copy of one rule with a second exemption spelling,
// and was deleted (KI-2026-09-05-w item 4). This fixture is what keeps the rule
// from being switched off silently in its place. A wait with genuinely no event
// to hang off is exempted in writing, at the sleep, naming the rules that fire:
// `// eslint-disable-next-line playwright/no-wait-for-timeout, no-restricted-properties -- <reason>`
// on `page.waitForTimeout`, just `no-restricted-properties` on `bob.waitForTimeout`.
expectRejectedBy(
  await lintFixture(
    "sleep_wall_fixture",
    'import { test, expect } from "@playwright/test";\n\n' +
      'test("fixture", async ({ page }) => {\n  await page.waitForTimeout(500);\n' +
      '  await expect(page).toHaveTitle("x");\n});\n',
    { dir: "e2e", ext: "ts" },
  ),
  "playwright/no-wait-for-timeout",
  "sleep wall: waitForTimeout in an e2e spec correctly rejected",
);

// ...and on a page NOT named like one. The plugin rule above only matches a
// receiver called `page`/`frame`/`…Page`/`…Frame`, and the multi-user specs
// call theirs `bob`, `finder`, `reader`, `visitor` — so `bob.waitForTimeout`
// linted clean once `check-sleep-wall.mjs` was gone (PR #234 review). The
// `no-restricted-properties` block in eslint.config.mjs closes that; this is
// what stops it being replaced away by a later block setting the same rule.
expectRejectedBy(
  await lintFixture(
    "sleep_wall_named_page_fixture",
    'import { test, expect } from "@playwright/test";\n\n' +
      'test("fixture", async ({ browser }) => {\n  const bob = await browser.newPage();\n' +
      '  await bob.waitForTimeout(1);\n  await expect(bob).toHaveTitle("x");\n});\n',
    { dir: "e2e", ext: "ts" },
  ),
  "no-restricted-properties",
  "sleep wall: waitForTimeout on a page not named `page` correctly rejected",
);

// THE FETCH WALL (KI-2026-09-05-q): UI code reaches the app's API through the
// client modules, whose helpers never reject. The second assertion on the same
// fixture is the one that matters most: the wall is `no-restricted-globals`
// precisely so it does not become the last block to set `no-restricted-syntax`
// on a `.tsx` file, which would silently switch the element wall off.
const fetchWallFixture = await lintFixture(
  "fetch_wall_fixture",
  'export async function load() {\n  return fetch("/api/trips");\n}\n' +
    "export default function Fixture() {\n  return <button>go</button>;\n}\n",
  { dir: "src/components" },
);
expectRejectedBy(fetchWallFixture, "no-restricted-globals", "fetch wall: a bare fetch in UI code correctly rejected");
expectRejectedBy(
  fetchWallFixture,
  "no-restricted-syntax",
  "fetch wall: the element wall still applies to the same .tsx file",
);
expectClean(
  await lintFixture("fetch_wall_server_fixture", 'export async function probe() {\n  return fetch("https://example.test");\n}\n', {
    dir: "src/server",
    ext: "ts",
  }),
  "fetch wall: server code may still call fetch",
);

// THE FETCH WALL, tightened by ADR-099 (M69 part 3): the three client modules
// lost their exemption, so a raw `fetch` in `apiClient.ts` is rejected like one
// anywhere else, and only `lib/net.ts` — where `send()` lives — may call it. The
// other ways out of the browser are banned too: `XMLHttpRequest`, `EventSource`
// and `WebSocket` as globals, `navigator.sendBeacon` and `window.fetch` as
// properties (the global rule cannot see a member access).
expectRejectedBy(
  await lintFixture("fetch_wall_client_fixture", 'export async function load() {\n  return fetch("/api/trips");\n}\n', {
    file: "src/lib/apiClient.ts",
  }),
  "no-restricted-globals",
  "fetch wall: a raw fetch in lib/apiClient.ts correctly rejected (the client modules are no longer exempt)",
);
expectClean(
  await lintFixture("fetch_wall_net_fixture", 'export async function load() {\n  return fetch("/api/trips");\n}\n', {
    file: "src/lib/net.ts",
  }),
  "fetch wall: lib/net.ts, the one choke point, may call fetch",
);
for (const [name, source, ruleId, what] of [
  ["xhr", 'export const x = new XMLHttpRequest();\n', "no-restricted-globals", "new XMLHttpRequest()"],
  ["event_source", 'export const x = new EventSource("/api/stream");\n', "no-restricted-globals", "new EventSource()"],
  ["web_socket", 'export const x = new WebSocket("wss://example.test");\n', "no-restricted-globals", "new WebSocket()"],
  ["beacon", 'export const x = () => navigator.sendBeacon("/api/trips", "{}");\n', "no-restricted-properties", "navigator.sendBeacon()"],
  ["window_fetch", 'export const x = () => window.fetch("/api/trips");\n', "no-restricted-properties", "window.fetch()"],
  // The same calls through an alias or a cast, which an `object: "window"` rule cannot see.
  ["alias_fetch", 'const w = window;\nexport const x = () => w.fetch("/api/trips");\n', "no-restricted-properties", "an aliased window.fetch()"],
  [
    "cast_fetch",
    'export const x = () => (window as Window & typeof globalThis).fetch("/api/trips");\n',
    "no-restricted-properties",
    "a cast (window as X).fetch()",
  ],
  ["alias_beacon", 'const n = navigator;\nexport const x = () => n.sendBeacon("/api/trips", "{}");\n', "no-restricted-properties", "an aliased navigator.sendBeacon()"],
  ["window_xhr", 'export const x = new window.XMLHttpRequest();\n', "no-restricted-properties", "new window.XMLHttpRequest()"],
  ["global_this_socket", 'export const x = new globalThis.WebSocket("wss://example.test");\n', "no-restricted-properties", "new globalThis.WebSocket()"],
]) {
  expectRejectedBy(
    await lintFixture(`fetch_wall_${name}_fixture`, source, { file: "src/lib/probe.ts" }),
    ruleId,
    `fetch wall: ${what} correctly rejected`,
  );
}

// `linkPreview.ts` is exempt only because it is server code: with `server-only` gone a
// client module could import it, and its raw `fetch` would ship to the browser unseen.
if (/^import "server-only";$/m.test(readFileSync(join("apps", "web", "src", "lib", "linkPreview.ts"), "utf8"))) {
  console.log("lint wall OK: fetch wall: the exempt lib/linkPreview.ts still imports server-only");
} else {
  console.error('LINT WALL BREACHED: lib/linkPreview.ts is exempt from the fetch wall and no longer imports "server-only"');
  process.exitCode = 1;
}

// The wall's own switch-off count. Each `eslint-disable` that names the wall is a
// request that goes around `send()`; there were 33 on 2026-12-20, 13 after M69 part 4, none after part 5 (ADR-099).
// The ceiling is zero, so any new bypass has to fail here rather than pass one
// reviewer's eye.
const FETCH_WALL_DISABLE_CEILING = 0;
{
  const hits = [];
  // The files the wall itself exempts (`apps/web/eslint.config.mjs`, the fetch wall's
  // `ignores`): a disable there is not a bypass and must not eat the headroom.
  const exempt = (path) =>
    /\.test\.(ts|tsx)$/.test(path) ||
    /[\\/]src[\\/](server|app[\\/]api|app[\\/]\.well-known|test-support|mocks)[\\/]/.test(path) ||
    /[\\/]src[\\/]lib[\\/]net\.ts$/.test(path);
  // Names the wall's rules, or names no rule at all: a bare `eslint-disable` switches every
  // rule off, the wall included, and has no name to match. (A rule list wrapped over two
  // lines is still not seen: the honest limit of a line scan.)
  const switchesWallOff = (line) => {
    const directive = /eslint-disable(?:-next-line|-line)?(?![\w-])([^\n]*)/.exec(line);
    if (!directive) return false;
    const rules = directive[1].replace(/--.*$/, "").replace(/\*\/.*$/, "").trim();
    return rules === "" || /no-restricted-(globals|properties)/.test(rules);
  };
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(ts|tsx)$/.test(entry.name) && !exempt(path)) {
        for (const line of readFileSync(path, "utf8").split("\n")) {
          if (switchesWallOff(line)) hits.push(path);
        }
      }
    }
  };
  walk(join("apps", "web", "src"));
  if (hits.length > FETCH_WALL_DISABLE_CEILING) {
    console.error(
      `LINT WALL BREACHED: ${hits.length} eslint-disable lines switch the fetch wall off, above the ceiling of ${FETCH_WALL_DISABLE_CEILING} (ADR-099): ` +
        "send the request through lib/net.ts instead. Nothing may switch it off.",
    );
    process.exitCode = 1;
  } else {
    console.log(`lint wall OK: ${hits.length} eslint-disable lines switch the fetch wall off (ceiling ${FETCH_WALL_DISABLE_CEILING})`);
  }
}

// THE PACKAGES' LINT LANE (KI-2026-09-02-c). Until 2026-09-25 no package had
// an ESLint config or a `lint` script, so the test-quality wall above stopped at
// `apps/web` and 112 test files were outside it — a guard narrower than its
// name, with nothing reporting the difference (the same species as KI-51 and
// KI-2026-08-30-b). These fixtures are what would report it: deleting the root
// `eslint.config.mjs`, or its `files` globs drifting off `packages/`, turns
// them red. `packages/pages` because it is where the KI said a DOM-shaped test
// would land; the globs cover every package.
expectRejectedBy(
  await lintFixture(
    "package_test_quality_fixture",
    'import { expect, it } from "vitest";\n' +
      'it("fixture", () => {\n  expect({ className: "a" }).toHaveClass("bg-danger");\n});\n',
    { dir: "packages/pages/src", ext: "test.ts", lane: PACKAGES_LANE },
  ),
  "no-restricted-syntax",
  "packages lane: a toHaveClass assertion in a package test correctly rejected",
);

// The `@testing-library` half, inert on every package test today and here for
// the first DOM-shaped one. `no-debugging-utils` ships at "warn" and is
// promoted, as in `apps/web`; left a warning, this would read "fired: nothing".
expectRejectedBy(
  await lintFixture(
    "package_debug_fixture",
    'import { screen } from "@testing-library/dom";\nimport { it } from "vitest";\n' +
      'it("fixture", () => {\n  screen.debug();\n});\n',
    { dir: "packages/pages/src", ext: "test.ts", lane: PACKAGES_LANE },
  ),
  "testing-library/no-debugging-utils",
  "packages lane: a screen.debug() left in a package test correctly rejected",
);

// The other way this lane goes blind: a new package with no `lint` script.
// `pnpm -r lint` skips a package that lacks the script rather than failing, so
// the root config would cover it and nothing would ever run it.
{
  const unlinted = readdirSync("packages", { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join("packages", entry.name, "package.json")))
    .map((entry) => entry.name)
    .filter((pkg) => !JSON.parse(readFileSync(join("packages", pkg, "package.json"), "utf8")).scripts?.lint);
  if (unlinted.length > 0) {
    console.error(`LINT WALL BREACHED: packages with no lint script, which \`pnpm -r lint\` skips: ${unlinted.join(", ")}`);
    process.exitCode = 1;
  } else {
    console.log("lint wall OK: every package under packages/ has a lint script");
  }
}
