// THE ARCHITECTURE WALL — dependency-cruiser over the whole workspace.
//
// WHY THIS EXISTS. `AGENTS.md`'s module map has a column called "Explicitly
// does NOT know about", and until 2026-09-23 nothing read it. The eslint walls
// (apps/web/eslint.config.mjs, proven by scripts/check-lint-wall.mjs) guard two
// specific boundaries — UI ↛ server, and the assistant kernel's allowlist — and
// `entitlements/moduleBoundary.test.ts` guards one module with a regex. None of
// them sees a CYCLE, and the first run of this tool found 55 folder-level cycle
// reports, three of which contradict a written ADR. Design and litmus result:
// `docs/specs/2026-09-18-architecture-map-and-drift-audit-design.md` and
// `docs/reviews/2026-09-23-architecture-wall-first-run.md`.
//
// WHAT IT DOES NOT DUPLICATE. The UI/server wall stays eslint's: two walls
// over one boundary are two chances to disagree (the openapi.test.ts rule).
//
// KNOWN VIOLATIONS are NOT a blanket acceptance of the first run: everything
// cheap and uncontroversial was fixed first (55 folder-cycle reports → 9), and
// what is left is owned by an open KI, or sanctioned by an ADR amendment:
//   - KI-2026-09-23-b  the server modules' folder cycles, visible since the
//     server/ root was foldered (2026-12-27) and named as one cluster below
//   - KI-2026-09-23-c  the trip-workspace UI folders (board/trip/lenses)
//   - ADR-047 (amended 2026-09-25, closing KI-2026-09-23-d) — billing ↔
//     entitlements, through the plan catalog only
// Folder cycles are named in KNOWN_CYCLE_CLUSTERS below. File-level known
// violations live in `.dependency-cruiser-known-violations.json`
// (dependency-cruiser's baseline; it cannot hold folder cycles, which is why
// those are here instead). Regenerate that file ONLY when an entry is fixed —
// it shrinks — never to admit a new one: `pnpm arch:baseline`. That script
// (scripts/arch-baseline.mjs) keeps error-severity violations only, so the
// warn-level `no-folder-cycle-known` clusters stay out of the file and keep
// printing on every `pnpm arch` run; do not regenerate with bare
// `depcruise-baseline`, which records warnings too (KI-2026-09-25-e).
// Anything new fails `pnpm lint`.

// The modules the module map says Entitlements, Billing and Identity know
// nothing about: the planning domain and Access & Membership, by path.
const PLANNING_AND_ACCESS = [
  "^packages/domain/",
  "^apps/web/src/server/(access|planning|library)/",
  // accessPolicy and tripGlobals were named here before the server root was
  // foldered; they now live in platform/, but they are still trip knowledge,
  // so they stay named rather than letting the folder move drop them.
  "^apps/web/src/server/platform/(accessPolicy|tripGlobals)\\.ts$",
];

// Folders still in a cycle after the first run's cleanup — ONE regex per KI,
// or per ADR that sanctions the cycle. A folder cycle wholly inside one of these
// warns; any other fails. Delete a KI's line when it resolves; never add one
// without filing a KI or amending an ADR first.
const KNOWN_CYCLE_CLUSTERS = [
  // SANCTIONED, not pending — ADR-047 decision 1's 2026-09-25 amendment
  // (KI-2026-09-23-d). Billing reads the plan catalog, `planVersions.ts`, and
  // Entitlements reads Billing's standing, so the FOLDERS form a cycle while
  // no file does. `billing-imports-no-entitlements` bounds the billing half to
  // that one file, so this line cannot hide a second edge.
  "^apps/web/src/server/(billing|entitlements)$",
  // KI-2026-09-23-b — foldering the server/ root (2026-12-27, planning/,
  // library/, identity/, platform/ plus files folded into access/,
  // entitlements/, public-api/, ai/) made the cycles the root hid
  // visible: one strongly-connected cluster, whose load-bearing edges are
  // Access ↔ Planning (access reads getTripDetail; planning borrows the
  // membership predicate), Identity ↔ Entitlements (signup trial/referral
  // vs requireAdmin → auth), and Planning/Library → AI (the embed queue,
  // KI-2026-10-17-a) against AI's reads of planning and library. The rest
  // (chat, email, mfa, og, snapshots, suggestions, billing) join through
  // those edges. Named here so the wall prints them on every run instead
  // of the root hiding them; resolving them is the KI's owner calls, and
  // this line shrinks folder by folder as edges are inverted.
  "^apps/web/src/server/(access|ai|billing|chat|email|entitlements|identity|library|mfa|og|planning|snapshots|suggestions)$",
  // KI-2026-09-23-c — the trip workspace is three folders that are one feature.
  "^apps/web/src/components/(board|trip|trip/editor|lenses)$",
];

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "every-local-import-resolves",
      comment:
        "The wall is only as good as its resolver. The first run from the repo root resolved NONE of the 1,164 `@/` imports (tsconfig `paths` without a `baseUrl` resolve against the working directory — hence tsconfig.depcruise.json) and would have passed every rule over an empty graph. An unresolved local import is a broken wall, not a warning.",
      severity: "error",
      from: {},
      to: { couldNotResolve: true, path: "^(@/|\\.)" },
    },
    {
      name: "no-runtime-cycle",
      comment:
        "A file-level import cycle that survives type erasure is an initialisation-order bug waiting for a reorder. Type-only cycles are allowed: they vanish at runtime (the first run found three, all type-only).",
      severity: "error",
      from: {},
      to: { circular: true, viaOnly: { dependencyTypesNot: ["type-only"] } },
    },
    {
      name: "no-folder-cycle",
      comment:
        "Two folders that import each other are one module wearing two names — the ai/ ↔ assistant/ cycle is what made ADR-043's 'extraction is a git mv' untrue. Move the shared piece to the side that owns it, or to lib/.",
      severity: "error",
      scope: "folder",
      from: { pathNot: KNOWN_CYCLE_CLUSTERS },
      to: { circular: true },
    },
    {
      name: "no-folder-cycle-known",
      comment:
        "The clusters still cyclic after the first run's cleanup — each owned by an open KI, or sanctioned by an ADR amendment (billing ↔ entitlements, ADR-047 2026-09-25). Printed on every run so they stay visible; not failing. A cycle that leaves its cluster reaches a folder outside it and fails the rule above.",
      severity: "warn",
      scope: "folder",
      from: { path: KNOWN_CYCLE_CLUSTERS },
      to: { circular: true },
    },
    {
      name: "no-loose-files-in-server-root",
      comment:
        "The server/ root held 72 loose files (16,650 LOC) before it was foldered on 2026-12-27, and as one folder it hid every module cycle from no-folder-cycle (KI-2026-09-23-b). A new server file goes in its module's folder (planning/, library/, identity/, platform/, or an existing module folder); a loose root file that imports anything fails here. A root file importing nothing would slip past — the review that folders it is the backstop.",
      severity: "error",
      from: { path: "^apps/web/src/server/[^/]+\\.ts$" },
      to: { path: "." },
    },
    {
      name: "contracts-depend-on-nothing",
      comment: "AGENTS.md dependency rules: packages/contracts depends on nothing in the workspace.",
      severity: "error",
      from: { path: "^packages/contracts/" },
      to: { path: "^(packages/(?!contracts/)|apps/)" },
    },
    {
      name: "domain-depends-on-contracts-only",
      comment: "Invariant 4: the domain core is pure and depends only on packages/contracts.",
      severity: "error",
      from: { path: "^packages/domain/" },
      to: { path: "^(packages/(?!(domain|contracts)/)|apps/)" },
    },
    {
      name: "packages-never-import-the-app",
      severity: "error",
      from: { path: "^packages/" },
      to: { path: "^apps/" },
    },
    {
      name: "entitlements-knows-no-trips",
      comment:
        "Module map + ADR-045 rule 5: Entitlements answers can(account, capability); the caller knows what the capability is about.",
      severity: "error",
      from: { path: "^apps/web/src/server/entitlements/" },
      to: { path: PLANNING_AND_ACCESS },
    },
    {
      name: "billing-knows-no-trips",
      comment: "ADR-047 consequences: Billing knows what a plan id is and nothing about a trip.",
      severity: "error",
      from: { path: "^apps/web/src/server/billing/" },
      to: { path: PLANNING_AND_ACCESS },
    },
    {
      name: "billing-imports-no-entitlements",
      comment:
        "ADR-047 decision 1, as amended 2026-09-25 (KI-2026-09-23-d): Billing reads the plan CATALOG — `entitlements/planVersions.ts`, for ids, prices, lookup keys and purchasability — and nothing else of Entitlements. No resolver, no capability, no grant, no cost ledger: what a plan grants and what anyone may do are Entitlements' questions, and the dependency otherwise runs Entitlements → Billing.",
      severity: "error",
      from: { path: "^apps/web/src/server/billing/" },
      to: {
        path: "^apps/web/src/server/entitlements/",
        pathNot: "^apps/web/src/server/entitlements/planVersions\\.ts$",
      },
    },
    {
      name: "identity-knows-no-trips",
      comment: "Module map: Identity (accounts, sessions, profiles) knows nothing of trips or invites.",
      severity: "error",
      from: { path: "^apps/web/src/server/(identity/(users|auth)\\.ts|api-tokens/)" },
      to: { path: PLANNING_AND_ACCESS },
    },
    {
      name: "invite-renders-shared-widgets-only",
      comment:
        "M38 D6 and its gate box: the invite page shows the trip through the notebook's own widgets, and there is no invite-only copy of one. The invite screens and route reach `@tc/pages` through its public index — `renderMacro`, the context types — and never into `src/macros/**`, the result and selection helpers, or any other module a widget is BUILT from. Their one adapter, `components/access/previewContext.ts`, builds inputs and nothing else. Naming `MacroDef` through the index is the half this tool cannot see; `components/access/noInviteWidget.test.ts` holds it.",
      severity: "error",
      from: { path: "^apps/web/src/(components/access/|app/\\(front\\)/invite/)" },
      to: { path: "^packages/pages/src/(?!index\\.ts$)" },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    // Tests may reach across modules to set up state; the rules are about what
    // ships. `.design-sync` is a build input, not app source (AGENTS.md).
    exclude: {
      path: "(node_modules|\\.design-sync|/e2e/|__tests__|/test-support/|\\.test\\.tsx?$|\\.d\\.ts$)",
    },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.depcruise.json" },
    enhancedResolveOptions: {
      extensions: [".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".json"],
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
    },
    reporterOptions: {
      // `pnpm arch:graph` — the module-level picture, on demand and never
      // committed (a committed diagram is a first-read file that can drift).
      dot: { collapsePattern: "^(packages/[^/]+|apps/web/src/server/[^/]+|apps/web/src/components/[^/]+|apps/web/src/[^/]+)" },
      archi: { collapsePattern: "^(packages/[^/]+|apps/web/src/server/[^/]+|apps/web/src/components/[^/]+|apps/web/src/[^/]+)" },
      mermaid: { minify: false },
    },
  },
};
