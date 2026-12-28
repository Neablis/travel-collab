import { dirname } from "path";
import { fileURLToPath } from "url";
import { FlatCompat } from "@eslint/eslintrc";
import importPlugin from "eslint-plugin-import";
import testingLibrary from "eslint-plugin-testing-library";
import playwright from "eslint-plugin-playwright";
import { typeAwareRules, typeAwareSourceRules, typeAwareSkipped } from "../../eslint.type-aware.mjs";

const compat = new FlatCompat({
  baseDirectory: dirname(fileURLToPath(import.meta.url)),
});

// Shared by both lint-wall blocks below so the UI-scoped block (which must
// add one more restriction on top of these) can't drift from the base wall
// by editing only one of the two copies.
// Shared by the gateway block and by the assistant-kernel block below, which
// must RE-ASSERT them: ESLint flat config replaces a rule's options with the
// last matching block's rather than merging, and the assistant block is the
// last block to match `src/server/assistant/**`. Left uncopied, the kernel —
// the most security-sensitive code in the app — would be the one directory
// where the gateway chokepoint is not enforced. That is the same regression a
// review caught on `proxy.ts`/`authConfig.ts`; see the long comment on the
// gateway block.
const gatewayWallPatterns = [
  {
    group: ["@/server/ai/gateway"],
    message:
      "Only src/server/ai/modelSelection.ts may import the gateway — every model call goes through selectAiModel() (ADR-019 amendment, 2026-08-25).",
  },
];

const gatewayWallZones = [
  {
    target: "./src",
    from: "./src/server/ai/gateway.ts",
    message:
      "Only src/server/ai/modelSelection.ts may import the gateway — every model call goes through selectAiModel() (ADR-019 amendment, 2026-08-25). This still applies via a relative import.",
  },
];

// THE UNSPLASH WALL (M37 D2): no page view calls Unsplash. The cover routes
// are the only code that may reach `server/external/unsplash` — the port, its
// key and its offline fake — so a trip read, a card or an AI tool cannot
// start spending the vendor's 50-an-hour demo limit by importing it. The int
// test that spies on the port across `GET /api/trips` and `GET
// /api/trips/:id` is the other half of the claim.
//
// Enforced by the gateway block below, which already covers all of `src` with
// both rules; the importers listed here are its `ignores`, and the block after
// it re-asserts the gateway wall for them alone. `[` is escaped because a glob
// reads `[tripId]` as a character class. A playbook day's cover routes (M37
// part 5) are the third entry, on the same terms.
// The assistant-kernel block restates the gateway wall and not this one; it
// needs no copy, because its allowlist already refuses all of `@/server`
// outside the kernel.
const UNSPLASH_IMPORTERS = [
  "src/server/external/unsplash/**",
  "src/app/api/trips/\\[tripId\\]/cover/**",
  "src/app/api/saved-days/\\[savedDayId\\]/cover/**",
];

const UNSPLASH_WALL_MESSAGE =
  "Only the cover routes (app/api/trips/[tripId]/cover/** and app/api/saved-days/[savedDayId]/cover/**) may import the Unsplash port — no page view calls Unsplash (M37 D2). A page reads the stored cover (TripSummary.cover, DiscoverDay.cover, the shared day's `cover`); shared route logic takes the port as an argument (server/public-api/coverRoutes.ts).";

const unsplashWallPatterns = [
  {
    group: ["@/server/external/unsplash", "@/server/external/unsplash/*"],
    message: UNSPLASH_WALL_MESSAGE,
  },
];

const unsplashWallZones = [
  {
    target: "./src",
    from: "./src/server/external/unsplash",
    message: `${UNSPLASH_WALL_MESSAGE} This still applies via a relative import.`,
  },
];

// THE ASSISTANT KERNEL ALLOWLIST (ADR-043, corrected 2026-09-10). Everything
// the kernel may import from `@/server`, and nothing else — see the long
// comment on the block that uses it for why this is an allowlist and not a
// longer denylist.
//
// Adding an entry is a claim about the module's whole import GRAPH, not just
// its name — see the criterion on the list itself.

/** The kernel itself: its whole subtree is its own. */
const ASSISTANT_KERNEL_ALLOWED_SUBTREES = ["assistant"];

/**
 * Single modules under `src/server`, each checked to reach nothing outside
 * `@tc/*`, `@/lib`, and the rest of this list — the closure, not just the
 * direct imports, because one hop is exactly what defeated the denylist this
 * replaced.
 */
const ASSISTANT_KERNEL_ALLOWED_MODULES = [
  // Rank comparison for `minimumRoleFor` — read through the AccessPolicy seam
  // rather than copied, because exactly one place knows a viewer ranks below an
  // editor (AGENTS.md invariant 6c).
  "platform/accessPolicy",
  // **Six entries left this list on 2026-09-23 by moving INTO the kernel.**
  // `context`, `limits`, `idFields`, `markdownToPageNodes`, `batchResolver`
  // and `askAnalytics` were pure modules under `ai/` that the kernel imported
  // and that imported the kernel back (`askAnalytics` → `taskClass`/`ledger`),
  // so `ai/` and `assistant/` were one import cycle and "the extraction is a
  // `git mv`" (ADR-043) was not true. They now live under `assistant/`, which
  // the subtree entry above already admits; nothing about their closures
  // changed, and dependency-cruiser's folder-cycle rule is what keeps the
  // direction one-way (`ai/` → `assistant/`, never back).
  //
  // **`geocoding/region` and `geocoding/geocoder` are one claim** (M9's
  // grounding, build order 5). `search_places` region-biases its lookups on
  // the trip's own geocoded activities, which is `tripRegionOf` — a pure
  // function over a `TripDetail` — and the kernel's port signature names the
  // box it returns. `region` was `ai/geocodeRegion` until the move above; it
  // went to `geocoding/` rather than into the kernel because the public API's
  // v1 routes use it too, and a route importing the kernel would be the wrong
  // direction.
  //
  // The closure was checked, and checking it once moved a line: the region
  // module imported its two coordinate types from the `@/server/geocoding`
  // BARREL, whose `index.ts` reads `serverConfig` and constructs the LocationIQ
  // adapter. That is the whole vendor edge, one hop down, which is exactly the
  // shape that defeated the denylist this allowlist replaced. It imports them
  // from `geocoding/geocoder` — the interface file, which imports nothing at
  // all — so the closure of both entries below is `@tc/contracts` plus
  // arithmetic. Admitting `geocoding/region` is NOT admitting the barrel.
  "geocoding/region",
  "geocoding/geocoder",
  // **`ai/askIntent` is deliberately NOT admitted**, which is why the pipeline
  // spells `AskIntent` as `AskIntentRecord["intent"]` and the classifier port's
  // context inline: that module calls `generateText`, and admitting a module
  // that can reach a provider would be the first entry on this list whose
  // closure touches the network.
];

// **A regex, not a `group` of gitignore patterns, and that is not cosmetic.**
// `no-restricted-imports` matches `group` with the `ignore` package, which
// implements gitignore's rule that *a file cannot be re-included once a parent
// directory is excluded*. `["@/server/**", "!@/server/assistant/context"]` therefore
// denies `@/server/assistant/context` — the deny-all excludes the `@/server/ai`
// directory, and the exception never fires. Measured, on this ESLint (9.39):
// every allowlisted import was rejected. A negative lookahead has no such rule,
// so the allowlist means what it reads as.
const assistantKernelDenyPattern = `^@/server(?:$|/(?!(?:${ASSISTANT_KERNEL_ALLOWED_SUBTREES.join(
  "|",
)})(?:$|/)|(?:${ASSISTANT_KERNEL_ALLOWED_MODULES.join("|")})$))`;

// The same allowlist as paths relative to `./src/server`, for
// `import/no-restricted-paths` — which resolves an import to a FILE and
// therefore needs real paths rather than alias specifiers.
const ASSISTANT_KERNEL_ALLOWED_PATHS = [
  ...ASSISTANT_KERNEL_ALLOWED_SUBTREES.map((dir) => `./${dir}`),
  ...ASSISTANT_KERNEL_ALLOWED_MODULES.map((mod) => `./${mod}.ts`),
];

const ASSISTANT_WALL_MESSAGE =
  "The assistant kernel imports nothing from @/server outside its allowlist — the database, the page store, the session and the guard all arrive as injected ports (ADR-043 import wall). Widening the allowlist in eslint.config.mjs is the deliberate way to do this.";

const domainAndServerWallPatterns = [
  {
    group: ["@tc/domain", "@tc/domain/*"],
    message: "Only src/server and src/app/api may import the domain package (AGENTS.md lint wall).",
  },
  {
    group: ["@/server/*"],
    message: "UI must call the API, not server internals (AGENTS.md lint wall).",
  },
];

// What every exempt-shell block (admin, sitemap, playbooks pages) still
// refuses. Flat config replaces a rule's options for the last matching block,
// so each block must restate these two; one copy here means a third block
// cannot drift from the first two. The admin block overrides the domain message.
const exemptDomainPattern = {
  group: ["@tc/domain", "@tc/domain/*"],
  message: "Only src/server and src/app/api may import the domain package (AGENTS.md lint wall).",
};
const exemptAuthConfigPattern = {
  group: ["@/lib/authConfig"],
  message:
    "Only src/server/identity/auth.ts and src/proxy.ts may build an Auth.js instance from authConfig (AGENTS.md lint wall, ADR-024).",
};
const exemptWallPatterns = [exemptDomainPattern, exemptAuthConfigPattern];

export default [
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    // A disable directive that no longer suppresses anything is the same
    // species as a comment asserting an invariant nothing tests (AGENTS.md):
    // it reads as a live constraint and is inert. ESLint reports these on its
    // own; the default severity is "warn", which `pnpm lint` does not fail on,
    // so it is raised here. This is also what keeps the pending directives
    // below honest — the day a file stops violating a rule, the directive
    // holding it back becomes an error and has to be deleted, so the backlog
    // can only shrink and can never go stale silently.
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      // **An error, not a warning, since 2026-09-23.** As a warning it never
      // failed anything (`lint` had no `--max-warnings`), so the only thing
      // keeping unused imports out was people noticing. It held — zero across
      // 823 files when this flipped — which is exactly why making it binding
      // cost nothing. `lint` also runs with `--max-warnings 0` now, so no
      // other rule can sit at "warn" and be ignored either.
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  {
    // THE LINT WALL (AGENTS.md): UI code may not touch the domain package or
    // server internals. Route handlers and src/server are the exempt shell.
    // `.well-known` routes join that shell: they are protocol endpoints served
    // to tooling, not UI, and their paths are fixed by the spec that defines
    // them (e.g. .well-known/api-catalog, whose path RFC 9727 fixes), so
    // they cannot be moved under src/app/api to inherit its exemption. Scoped
    // to `route.ts` files only (not the whole `.well-known/**` tree) so a
    // future non-route file placed under `.well-known` doesn't inherit the
    // exemption for free. The two first-party analytics proxy files join,
    // named one by one rather than as `src/app/m/**` (M65 decision 11): they
    // answer at paths a blocklist must not recognise, so they cannot live under
    // `/api`, and a later `route.ts` under a one-letter prefix must not inherit
    // this.
    // `src/proxy.ts` (named `src/middleware.ts` before the Next 16 rename) is
    // NOT in this list (ADR-024, superseding ADR-023): it builds its own
    // Auth.js instance from `@/lib/authConfig` instead of importing
    // `@/server/identity/auth`, so it needs no exemption from this rule — it's held to
    // the same standard as any other UI file.
    files: ["src/**/*.{ts,tsx}"],
    ignores: [
      "src/server/**",
      "src/app/api/**",
      "src/app/.well-known/**/route.ts",
      "src/app/m/s.js/route.ts",
      "src/app/m/e/route.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: domainAndServerWallPatterns,
        },
      ],
    },
  },
  {
    // THE GATEWAY CHOKEPOINT WALL (ADR-019's 2026-08-25 amendment): every AI
    // feature reaches a model by asking `selectAiModel()`, never by
    // constructing one directly. `@/server/ai/gateway` (the only place
    // ANTHROPIC_API_KEY is used) is importable ONLY from
    // `modelSelection.ts` and its own test. Unlike the walls above, this one
    // is NOT scoped to UI — it covers the whole `src/server` tree too, because
    // the threat this closes is a second SERVER-SIDE entry point (M16's `/ask`
    // endpoint) constructing its own gateway client and bypassing the
    // ai-live flag, not a UI import.
    //
    // `src/proxy.ts` and `src/lib/authConfig.ts` are ALSO in `ignores` here —
    // not because either would ever import the gateway, but because ESLint
    // flat config REPLACES a rule's options for the last matching block
    // rather than merging them (the AUTH-CONFIG WALL block below documents
    // this same mechanic, for the same reason). Both files are ignored by
    // that block, which means IT never re-asserts the domain/server wall for
    // them — block 1 above is what does, and this block sits between block 1
    // and it. Left unignored here, this block would become the last one to
    // match those two files and its gateway-only pattern would silently
    // replace, not add to, block 1's domain/server restriction — exactly
    // the regression a review caught: `proxy.ts` and `authConfig.ts` losing
    // the `@tc/domain`/`@/server/*` wall entirely, invisible because nothing
    // fixtured either path. ADR-024 requires `proxy.ts` held to the same
    // standard as any other UI file; this ignore is what keeps that true
    // once a block sits between the wall that sets it and the block that
    // deliberately skips re-asserting it.
    //
    // `no-restricted-imports` alone only catches the `@/server/ai/gateway`
    // ALIAS spelling — ESLint's own docs warn `patterns` does string
    // matching, not path resolution, so a sibling reaching for the same
    // module via a relative path (`./gateway` from anywhere in
    // `src/server/ai/`, which is exactly the directory `handleAskRequest.ts`
    // and any future second entry point would sit in) was a clean bypass: a
    // review confirmed lint passed on `import { aiModel } from "./gateway"`.
    // `import/no-restricted-paths` (eslint-plugin-import, already pulled in
    // transitively by `eslint-config-next` — pinned here as a direct
    // devDependency so this file can import it) resolves the import to an
    // actual file before comparing, so it closes the relative form too,
    // regardless of how many `../` segments or which extension spelling is
    // used. Kept alongside the alias pattern rather than replacing it: the
    // alias check is cheap, already proven, and gives a more specific error
    // message for the common case.
    files: ["src/**/*.{ts,tsx}"],
    ignores: [
      "src/server/ai/modelSelection.ts",
      "src/server/ai/modelSelection.test.ts",
      // gateway.test.ts reaches its own subject with a dynamic `await
      // import("./gateway")` (so it can re-import after `vi.stubEnv` +
      // `vi.resetModules()`). The old `no-restricted-imports` rule never
      // saw this — it only inspects static `import` declarations — so this
      // file didn't need listing here to pass. `import/no-restricted-paths`
      // resolves dynamic imports too, and DOES see it, so closing the
      // relative-import hole surfaced this file needing the same explicit
      // exemption the comment above already claimed it had.
      "src/server/ai/gateway.test.ts",
      "src/proxy.ts",
      "src/lib/authConfig.ts",
      // The Unsplash wall's importers: the block below is theirs.
      ...UNSPLASH_IMPORTERS,
    ],
    plugins: {
      import: importPlugin,
    },
    rules: {
      // The Unsplash wall rides here (see `UNSPLASH_IMPORTERS`): this block
      // already reaches every file it must, with both rules. The five files
      // ignored above for the gateway's sake are outside it — two are UI,
      // where the domain/server wall already refuses `@/server/*`, and three
      // are the model chokepoint and its tests.
      "no-restricted-imports": ["error", { patterns: [...gatewayWallPatterns, ...unsplashWallPatterns] }],
      "import/no-restricted-paths": ["error", { zones: [...gatewayWallZones, ...unsplashWallZones] }],
    },
  },
  {
    // THE UNSPLASH WALL's exemption: the cover routes and the port's own
    // files. **This block is the exemption**, the admin block's mechanism —
    // flat config replaces a rule's options for the last matching block, so
    // these files get the gateway wall restated and nothing of the Unsplash
    // one. `check-lint-wall.mjs` holds it to exactly these paths.
    files: UNSPLASH_IMPORTERS,
    plugins: {
      import: importPlugin,
    },
    rules: {
      "no-restricted-imports": ["error", { patterns: gatewayWallPatterns }],
      "import/no-restricted-paths": ["error", { zones: gatewayWallZones }],
    },
  },
  {
    // THE ASSISTANT KERNEL WALL (ADR-043): `src/server/assistant/**` is a
    // kernel that "could if needed be its own service", and this is what makes
    // that a property of the module graph rather than a claim. Everything it
    // needs from the app's edges — the request (`next/*`), the database, the
    // page store, the session, the page access guard — arrives as an INJECTED
    // PORT (`AssistantDeps`), never as an import.
    //
    // Modelled exactly on the gateway block above, including using BOTH rules
    // for the reason its comment gives at length: `no-restricted-imports` does
    // string matching on the specifier, so it catches only the `@/…` alias
    // spelling and gives a cheap, specific message; `import/no-restricted-paths`
    // RESOLVES the import to a file first, so it also closes the relative
    // spellings (`../db/client`, `../../server/pages`) that a review proved
    // were a clean bypass of the alias rule. `next/*` is closable only by the
    // first, since it resolves into node_modules.
    //
    // **This block RE-ASSERTS the gateway wall** (`gatewayWallPatterns` /
    // `gatewayWallZones`, from the shared constants at the top of this file).
    // ESLint flat config REPLACES a rule's options with the last matching
    // block's value rather than merging them, and this block is the last one to
    // match `src/server/assistant/**` for both rules — so without the two
    // spreads the kernel would be the one directory in the app where
    // `selectAiModel()`'s chokepoint is not enforced. That is the exact
    // regression a review caught against `proxy.ts` and `authConfig.ts`, in
    // this file, and it was invisible because nothing fixtured either path.
    //
    // **DENY BY DEFAULT, with an allowlist — not a denylist of named modules.**
    // This is ADR-043's 2026-09-10 correction, and it was bought with a real
    // breach. The wall first shipped naming five forbidden specifiers
    // (`next/*`, `@/server/db/*`, `@/server/planning/pages`, `@/server/identity/auth`,
    // `@/server/planning/pages-guard`) and claimed everything else arrived as an
    // injected port. It did not: `search_playbooks` imported `discoverDays`
    // from `@/server/library/playbooks` and `insert_playbook_day` imported
    // `readableSavedDay` from `@/server/library/savedDays`, and BOTH of those import
    // `./db/client` one hop down (playbooks.ts:17, savedDays.ts:12). ESLint
    // sees only direct imports, so the kernel was inside Postgres and lint said
    // it was clean — a boundary that fails silently is worse than none.
    //
    // A denylist has to enumerate what is bad, so it is wrong every time
    // somebody adds a module, and it is wrong QUIETLY. An allowlist has to
    // enumerate what is permitted, so it is wrong loudly, at the moment of the
    // change, in the diff of the person making it. Every name in `ALLOWED`
    // below is a module with no import outside `@tc/*` and `@/lib` — checked,
    // not assumed — and widening it is the thing a reviewer is being asked to
    // look at.
    //
    // The rest of `src/server` is deliberately NOT covered by a wall of its
    // own: the adapters in `src/server/ai` still call `getPage`, `guard`, the
    // executor and both library reads, which is what makes this a move rather
    // than a rewrite. The wall is on the kernel because the kernel is what has
    // to stay extractable.
    //
    // `packages/assistant` would have got this from the compiler for free and
    // was rejected for one reason (ADR-043, Alternatives): `packages/*` had no
    // ESLint configuration at all (KI-2026-09-02-c), so the move would have put
    // the most security-sensitive code in the app somewhere unlinted. That KI
    // closed on 2026-09-25 — the root `eslint.config.mjs` now lints every
    // package — but it carries the TS and test-quality rules only, no import
    // walls, so a move would still have to bring this block's rules with it.
    // The zones below are written so the import graph is already correct for
    // that day, and the extraction is a `git mv` plus that port.
    files: ["src/server/assistant/**/*.{ts,tsx}"],
    plugins: {
      import: importPlugin,
    },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...gatewayWallPatterns,
            {
              group: ["next", "next/*"],
              message:
                "The assistant kernel holds no request, response or route type — it takes what it needs as an injected port (ADR-043 import wall).",
            },
            {
              regex: assistantKernelDenyPattern,
              message: ASSISTANT_WALL_MESSAGE,
            },
          ],
        },
      ],
      "import/no-restricted-paths": [
        "error",
        {
          zones: [
            ...gatewayWallZones,
            {
              // The same wall, resolved rather than string-matched, so
              // `../library/playbooks` and `../../server/library/savedDays` are closed too.
              // `except` is relative to `from`.
              target: "./src/server/assistant",
              from: "./src/server",
              except: ASSISTANT_KERNEL_ALLOWED_PATHS,
              message: `${ASSISTANT_WALL_MESSAGE} This still applies via a relative import.`,
            },
          ],
        },
      ],
    },
  },
  {
    // THE AUTH-CONFIG WALL (ADR-024): `src/lib/authConfig.ts` holds the
    // edge-safe Auth.js provider/callback config so both `src/server/identity/auth.ts`
    // and `src/proxy.ts` can build their own instance from it (the
    // split-config pattern) without the proxy reaching into server
    // internals. That makes it importable by genuine UI too — closed here.
    // Only `src/server/identity/auth.ts` and `src/proxy.ts` may import it.
    //
    // `src/proxy.ts` is the Next 16 name for what was `src/middleware.ts`;
    // this wall is keyed on the filename, so the rename had to be made here
    // too or the file it exists to permit would be the one it rejected.
    //
    // `files` is `src/**/*.{ts,tsx}` — the whole tree, mirroring the wall
    // above — because a narrower glob (previously just `components/**` and
    // `app/**`) left `src/lib`, `src/mocks` and `src/test-support`
    // uncovered: a module there could import `@/lib/authConfig` and a
    // component could import that module, reaching the client bundle
    // transitively with the rule never firing. `ignores` explicitly exempts
    // the two allowed importers (`src/server/**` covers `auth.ts`;
    // `src/proxy.ts` by name) plus `src/lib/authConfig.ts` itself.
    //
    // This block's `files` glob now fully overlaps the wall above's, and
    // ESLint flat config fully replaces a rule's config with the last
    // matching block's value rather than merging arrays — so this repeats
    // `domainAndServerWallPatterns` (from the shared constant, to avoid the
    // two copies drifting) alongside the new pattern, rather than appending
    // to the previous block's rule. Its `ignores` mirrors the wall above's
    // exempt shell (`src/server/**`, `src/app/api/**`,
    // `src/app/.well-known/**/route.ts`, and the two `src/app/m/` proxy route
    // files) for the same reason: dropping any
    // of those here would silently re-impose the domain/server-internal
    // restriction on files the wall above deliberately exempts. Because
    // every file this block newly reaches (`lib/`, `mocks/`,
    // `test-support/`) was already covered by the wall above with the
    // identical `domainAndServerWallPatterns`, and `src/proxy.ts` /
    // `src/lib/authConfig.ts` are excluded from *this* block only (so the
    // wall above, which does not ignore them, still applies
    // `domainAndServerWallPatterns` to both — the proxy is held to the same
    // standard as any other UI file per ADR-024, and authConfig.ts gets the
    // same baseline check) — this widening changes only which files get the
    // new `@/lib/authConfig` restriction, not which files
    // `domainAndServerWallPatterns` applies to.
    files: ["src/**/*.{ts,tsx}"],
    ignores: [
      "src/server/**",
      "src/proxy.ts",
      "src/lib/authConfig.ts",
      "src/app/api/**",
      "src/app/.well-known/**/route.ts",
      "src/app/m/s.js/route.ts",
      "src/app/m/e/route.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...domainAndServerWallPatterns,
            {
              group: ["@/lib/authConfig"],
              message:
                "Only src/server/identity/auth.ts and src/proxy.ts may build an Auth.js instance from authConfig (AGENTS.md lint wall, ADR-024).",
            },
          ],
        },
      ],
    },
  },
  {
    // THE ADMIN BLOCK (2026-09-14, Mitchell's call on PR #174): the operator
    // console may read server internals. It may NOT reach the planning domain
    // or build an Auth.js instance, and restating those two here is the whole
    // mechanism — **this block is the exemption**, not a qualifier on one.
    //
    // Flat config REPLACES a rule's options for the LAST matching block rather
    // than merging them (the wall above and the authConfig block both depend on
    // this). `src/app/admin/**` therefore takes its `no-restricted-imports`
    // options from here and from nowhere else: whatever this list omits is
    // allowed, whatever it names is refused, and the `ignores` of the earlier
    // blocks are irrelevant to these files. An entry for the console in those
    // lists would be dead config that reads as load-bearing — it was written
    // that way first, and the mutation that should have turned the exemption
    // fixture red left it green, which is how the redundancy was found.
    //
    // **Why the console gets this and no other UI does.** M20's gate box
    // requires a non-admin to reach a 404 for the ROUTE, not only for the
    // endpoint. That needs `users.is_admin`, which is a database column, and
    // the edge proxy holds a JWT (ADR-025) and cannot read it — so no
    // relocation satisfies it, because the wall restricts the IMPORTER.
    //
    // It replaces something worse. The page honoured the wall's letter by
    // fetching its own `/api/admin/overview` over HTTP and forwarding the
    // operator's session cookie, which produced two defects in two days: a
    // credential sent to a header-derived origin (CodeRabbit), then a 500 on
    // every preview when the configured origin turned out to be the
    // per-deployment host rather than the branch alias the protection cookie is
    // issued for. Both ingredients are gone, not mitigated.
    //
    // `check-lint-wall.mjs` lints three fixtures under `src/app/admin` — one
    // per pattern, one open and two shut — so the exemption is proven to be
    // exactly one hole.
    files: ["src/app/admin/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              ...exemptDomainPattern,
              message:
                "The operator console reads entitlement state; it does not do planning. Only src/server and src/app/api may import the domain package (AGENTS.md lint wall).",
            },
            exemptAuthConfigPattern,
          ],
        },
      ],
    },
  },
  {
    // THE SITEMAP BLOCK (SEO pass, spec 2026-10-02 D2). `sitemap.ts` lists
    // every published day, which only the database knows; `robots.ts` rides
    // with it. The alternative was a self-fetch to the public API, which keeps
    // the wall's letter and puts a rate limit and a timeout in a file a
    // crawler reads. **This block is the exemption**, the admin block's
    // mechanism: flat config replaces a rule's options for the last matching
    // block, so what this list omits is allowed and what it names is refused.
    // `check-lint-wall.mjs` holds it to exactly these two files.
    files: ["src/app/sitemap.ts", "src/app/robots.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: exemptWallPatterns,
        },
      ],
    },
  },
  {
    // THE PLAYBOOKS PAGE BLOCK (SEO pass, spec 2026-10-02 D5). The public
    // library's pages render on the server so a crawler receives the day, not
    // a skeleton (KI-2026-09-20-f). They read `src/server` in-process for the
    // console's reason: a server component fetching its own API over HTTP
    // keeps the wall's letter and inverts its reason, and it puts a rate limit
    // and a timeout in the render path — which is what `linkPreviewMetadata`
    // does and why a day's card could silently fall back to the generic one.
    // **This block is the exemption.** Page files only: the screens they
    // render are still UI and still call the API. Under `app/playbooks` since
    // the pages split into a live and a cached copy (`lib/playbooksReader.ts`):
    // `live/**` holds them and `[copy]/**` re-exports them. They were
    // `(app)/playbooks/**/page.tsx` before.
    files: ["src/app/playbooks/**/page.tsx"],
    rules: {
      "no-restricted-imports": ["error", { patterns: exemptWallPatterns }],
    },
  },
  {
    // THE APP LAYOUT'S PLAN READ (M45, Mitchell's decision 3 of 2026-10-13:
    // "send the plan with the page"). `(app)/layout.tsx` resolves the reader's
    // conferred entitlements per request through `@/server/identity/auth` and
    // `@/server/entitlements/resolver`, and hands them to
    // `ServedEntitlementsProvider`, so an Ask is in the first HTML for a reader
    // who has the assistant and absent for one who has not. Fetching its own
    // `/api/account/plan` would cost the same round trip after paint that the
    // decision removed. The reader's preferences ride the same exemption, read
    // beside the plan through `@/server/identity/accountPreferences`, for the same
    // round trip. Per request, never a JWT claim (ADR-045 rule 2). Both reads
    // now sit in `server/identity/servedSession.ts`, and two files only may call it:
    // this one, and the public library's layout, whose live copy reads it the
    // same way (`lib/playbooksReader.ts`). The layouts below them, the cached
    // copy's layout and the screens they render stay UI.
    files: ["src/app/(app)/layout.tsx", "src/app/playbooks/live/layout.tsx"],
    rules: {
      "no-restricted-imports": ["error", { patterns: exemptWallPatterns }],
    },
  },
  {
    // THE HOME PAGE'S LIST READ (Mitchell's decision of 2026-10-18). Home's
    // largest paint was the next-trip hero, drawn only after the client's
    // `GET /api/trips` returned (~5.1s LCP against ~0.9s FCP). `(app)/home/page.tsx`
    // now reads `@/server/planning/listedTrips` — the route's own body — in-process and
    // hands the list to `HomeScreen`, so the hero and the grid are in the first
    // HTML. Fetching its own API over HTTP would keep the wall's letter and
    // invert its reason, as the console's note says. That one file only: the
    // screen it renders, and every page beside it, stay UI.
    files: ["src/app/(app)/home/page.tsx"],
    rules: {
      "no-restricted-imports": ["error", { patterns: exemptWallPatterns }],
    },
  },
  {
    // THE TRIP PAGE'S FIRST DATA (Mitchell's decision of 2026-10-18). The trip
    // page reads the board's first answers in-process (`server/planning/tripFirstData.ts`)
    // so the board is in the first HTML rather than a skeleton chaining reads
    // after hydration. Same access check and same bodies as the GET routes
    // (`server/planning/tripViews.ts`). That one page file, on the console's terms: the
    // board it renders, and every other file under the trip route, stay UI.
    // The brackets are escaped because a glob reads `[tripId]` as a class.
    files: ["src/app/(app)/trips/\\[tripId\\]/(board)/page.tsx"],
    rules: {
      "no-restricted-imports": ["error", { patterns: exemptWallPatterns }],
    },
  },
  {
    // THE OAUTH CONSENT PAGE (ADR-083 §6, M55). `/oauth/authorize` checks the
    // authorize request on the server before anything renders, because an
    // error before the client's redirect is proven must be shown here and never
    // redirected, and only a server render can redirect a valid error back
    // without first painting a page. So it reads the session, the entitlement
    // and `server/oauth/authorizeRequest` in-process. That one file only: the
    // consent screen it renders is UI and posts its decision to the API.
    files: ["src/app/oauth/authorize/page.tsx"],
    rules: {
      "no-restricted-imports": ["error", { patterns: exemptWallPatterns }],
    },
  },
  {
    // THE PUBLIC NOTEBOOK PAGE (M58, ADR-088 §3). `/n/<token>` resolves a
    // notebook's widgets on the server for the public reader and hands the
    // browser only the answers, so the page reads `src/server` in-process: a
    // client that did it would need the trip, which is what must never leave.
    // That one file only: the screen it renders is UI.
    files: ["src/app/(front)/n/\\[token\\]/page.tsx"],
    rules: {
      "no-restricted-imports": ["error", { patterns: exemptWallPatterns }],
    },
  },
  {
    // THE ANALYTICS PROXY (M65 decision 11). `/m/s.js` and `/m/e` forward to
    // Umami through `server/analytics/proxy`, so these two files read
    // `src/server` and still may not reach the domain or build Auth.js.
    // Named one by one: `check-lint-wall.mjs` holds the exemption to exactly
    // these two files.
    files: ["src/app/m/s.js/route.ts", "src/app/m/e/route.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: exemptWallPatterns }],
    },
  },
  {
    // THE `.well-known` ROUTES. They read `src/server`, as the comment on the wall
    // above says, and like every other exempt file outside `src/server` and
    // `src/app/api` they still may not reach the domain or build Auth.js.
    files: ["src/app/.well-known/**/route.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: exemptWallPatterns }],
    },
  },
  {
    // THE ELEMENT WALL (design-system.md): text, controls, and tables render
    // through components/ui primitives; no inline styles. Enumerated inline-
    // style exceptions (drag opacity, map container, computed timeline/calendar
    // geometry) carry a line-level eslint-disable with a reason.
    files: ["src/**/*.tsx"],
    ignores: [
      "src/components/ui/**",
      "src/server/**",
      "src/app/api/**",
      // Test fixtures render arbitrary DOM to simulate surrounding page
      // context (e.g. a "probe" input standing in for some other field on
      // the page) — this is not shipped UI, so the element wall doesn't apply.
      "src/**/*.test.tsx",
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "JSXOpeningElement[name.name=/^(button|input|textarea|select|label|h1|h2|h3|h4|h5|h6|table)$/]",
          message: "Render through the components/ui primitives (design-system.md).",
        },
        {
          selector: "JSXAttribute[name.name='style']",
          message: "No inline styles — use tokens. Enumerated exceptions need a line disable with a reason (design-system.md).",
        },
      ],
    },
  },
  {
    // THE FETCH WALL (KI-2026-09-05-q, F-E03; tightened by ADR-099, M69 part 3):
    // every browser request to the app goes through `send()` in `lib/net.ts`,
    // never through a bare `fetch`. The client modules' invariant is that a
    // helper NEVER rejects — every failure comes back as an `ApiResult` — and
    // `apiClient.test.ts` / `pagesClient.test.ts` guard it by enumerating their
    // own exports, so a raw `fetch` anywhere else is outside every guard there
    // is. One choke point is also where offline, retries and the shared failure
    // notice live (ADR-098, ADR-099), so the three client modules are NOT
    // exempt: they call `send()` like everyone else.
    //
    // `no-restricted-globals`, not `no-restricted-syntax`: flat config
    // REPLACES a rule's options with the last matching block's, and the
    // element wall above already owns `no-restricted-syntax` for every
    // `.tsx` file. A second `no-restricted-syntax` block here would silently
    // switch that wall off for the whole UI.
    //
    // A global rule cannot see `navigator.sendBeacon` or `window.fetch`, which
    // are member accesses, so `no-restricted-properties` carries those. Nothing
    // else sets it for `src/**` (the sleep wall's block is `e2e/**` only).
    // Still an honest-mistake guard, not a sandbox: `Reflect.get(window, "fetch")`
    // or a computed key built at run time is not seen.
    files: ["src/**/*.{ts,tsx}"],
    ignores: [
      // Server code: route handlers, the server tree and the public API are
      // where requests are answered, and their outbound calls go to third
      // parties through their own adapters.
      "src/server/**",
      "src/app/api/**",
      "src/app/.well-known/**/route.ts",
      // Imports `server-only`: a generateMetadata call to an absolute origin,
      // which `send()`'s browser-origin path cannot build.
      "src/lib/linkPreview.ts",
      // The one place a browser request is made.
      "src/lib/net.ts",
      // Tests stub `fetch` rather than calling it, and the network guard
      // exists to wrap it.
      "src/**/*.test.{ts,tsx}",
      "src/test-support/**",
      "src/mocks/**",
    ],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message:
            "Send the request through send() in src/lib/net.ts (the client modules call it for you) — its helpers never reject, and a bare fetch is outside the guard that proves it (KI-2026-09-05-q, ADR-099). Nothing in `src` is exempt but the files listed above, and no line disable is accepted.",
        },
        ...["XMLHttpRequest", "EventSource", "WebSocket"].map((name) => ({
          name,
          message: `A browser request goes through send() in src/lib/net.ts (ADR-099); ${name} is another way around it.`,
        })),
      ],
      // By property name alone, not `object: "window"`: a rule that names the
      // receiver misses `const w = window; w.fetch` and `(window as X).fetch`.
      // Nothing else in `src` has a member called any of these.
      "no-restricted-properties": [
        "error",
        ...["fetch", "sendBeacon", "XMLHttpRequest", "EventSource", "WebSocket"].map((property) => ({
          property,
          message: `A browser request goes through send() in src/lib/net.ts (ADR-099); .${property} is another way around it.`,
        })),
      ],
    },
  },
  {
    // THE TEST-QUALITY WALL, part 1: @testing-library's own rules.
    //
    // test-overhaul Task 7.1 asked for these in July and they never landed —
    // the task was marked done on the strength of four unrelated walls in
    // `scripts/`, so five of its six rows shipped as nothing. This is the
    // largest row. The plugin encodes, as automated checks, most of what
    // `AGENTS.md`'s Testing model can only say in prose: assert behaviour
    // rather than DOM structure, await your async queries, don't reach past
    // the query layer into nodes.
    //
    // Scoped to unit/component tests. `*.int.test.ts` files are here too —
    // they render nothing, so almost every rule is inert for them, and
    // excluding them would only create a hole for the day one of them does.
    files: ["src/**/*.test.{ts,tsx}"],
    ...testingLibrary.configs["flat/react"],
    rules: {
      ...testingLibrary.configs["flat/react"].rules,
      // OFF, and this one is not a judgement call: `vitest.setup.ts` registers
      // `afterEach(cleanup)` deliberately, with a comment explaining why. RTL's
      // automatic cleanup only self-registers when it detects `globals: true`
      // framework globals, and this repo does not set `test.globals`. Without
      // the manual call, body state from one test (a Radix Dialog's
      // `pointer-events: none` lock) leaks into the next. The rule assumes an
      // auto-cleanup that is genuinely absent here, and fires 59 times.
      "testing-library/no-manual-cleanup": "off",
      // OFF: pure naming preference (`const view = render(...)` is banned in
      // favour of a small allowed set). It has no failure mode behind it, and
      // 21 call sites would be renamed to satisfy a rule that cannot catch a
      // bug. The rules kept below all name a way a test can lie.
      "testing-library/render-result-naming-convention": "off",
      // Ships at "warn", and a warning does not fail `pnpm lint` — same
      // reasoning as the Playwright block below. A `screen.debug()` left in a
      // merged test is exactly the thing a wall should stop.
      "testing-library/no-debugging-utils": "error",
    },
  },
  {
    // THE TEST-QUALITY WALL, part 2: Playwright's own rules, for the e2e lane.
    //
    // These reach e2e only because `apps/web`'s lint script was widened from
    // `eslint src` to cover `e2e` and the root-level files in the same commit
    // — until then nothing in `e2e/` was linted at all, which is why the sleep
    // wall had to be a standalone script in `scripts/` (KI-2026-08-30-b).
    files: ["e2e/**/*.ts"],
    ...playwright.configs["flat/recommended"],
    // EVERY RULE PROMOTED TO ERROR, on purpose. 22 of the plugin's 37
    // recommended rules ship at "warn", and `eslint` exits 0 on warnings — so
    // `pnpm lint` is green and `pnpm check` is green while the rule reports.
    // A wall that does not fail the build is a suggestion. `no-wait-for-timeout`
    // is in that warn set, and at error it is half the sleep wall (the other
    // half, for pages not named `page`, is the next block): the standalone
    // `scripts/check-sleep-wall.mjs` this repo built because guidance alone did
    // not hold it three times became a duplicate once this block existed, and
    // was deleted (KI-2026-09-05-w item 4). `check-lint-wall.mjs` fixtures it.
    rules: Object.fromEntries(
      Object.entries(playwright.configs["flat/recommended"].rules).map(([rule, setting]) => [
        rule,
        Array.isArray(setting) ? ["error", ...setting.slice(1)] : "error",
      ]),
    ),
  },
  {
    // THE SLEEP WALL's other half. `playwright/no-wait-for-timeout` only fires
    // when the receiver is NAMED like a page — it matches
    // `/(^(page|frame)|(Page|Frame)$)/` — and the multi-user specs name theirs
    // `bob`, `finder`, `reader`, `visitor`. `await bob.waitForTimeout(500)`
    // linted clean after the standalone script was deleted (PR #234 review).
    // This catches the property on ANY object. On `page.waitForTimeout` both
    // rules fire, so an exemption there names both.
    //
    // No other block sets `no-restricted-properties` for `e2e/**` (the fetch
    // wall sets it for `src` only). Flat config REPLACES a rule's options rather
    // than merging them, so a later block that adds one for `e2e/**` must merge
    // this entry into it, or it silently switches this off — `check-lint-wall.mjs` fixtures `bob.waitForTimeout`.
    files: ["e2e/**/*.ts"],
    rules: {
      "no-restricted-properties": [
        "error",
        {
          property: "waitForTimeout",
          message:
            "No sleeps in e2e: wait for the event instead (a locator, a response, a URL). Exempt only in writing, naming every rule that fires: `// eslint-disable-next-line no-restricted-properties -- <reason>` (add `playwright/no-wait-for-timeout, ` first when the receiver is named like a page).",
        },
      ],
    },
  },
  {
    // No automated test talks to a real third party (Mitchell, 2026-09-24).
    // The e2e half of that is `e2e/fixtures/test.ts`, whose `test` serves the
    // map's basemap locally on every browser context — but only for specs that
    // import it. When it was a call each map spec had to make, three forgot.
    // `auth.setup.ts` is not a spec and opens no map.
    files: ["e2e/**/*.spec.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@playwright/test",
              importNames: ["test", "expect"],
              message:
                'Import `test` and `expect` from "./fixtures/test" — it serves the map basemap locally on every context (e2e/fixtures/mapTiles.ts). Types still come from "@playwright/test".',
            },
          ],
        },
      ],
    },
  },
  {
    // THE TEST-QUALITY WALL, part 3: never assert presentation.
    //
    // A class name is not a contract. It changes on every re-skin, it says
    // nothing about what a user can do, and a test asserting one goes red for
    // a change that broke nothing — which is how a suite trains its readers to
    // ignore it. Assert roles, labels, values and behaviour instead. The
    // design contract has its own enforcement and it is not this file:
    // `scripts/check-color-wall.mjs` owns tokens, and the element wall above
    // owns which primitives may be rendered.
    //
    // `src/components/ui/**` is exempt DELIBERATELY. A design-system primitive
    // whose entire job is to map `variant="danger"` onto a token class has
    // nothing else to assert — the class IS its observable behaviour, and
    // there is no user-visible role or label standing in for it. That is a
    // real exception, not a backlog: those 25 assertions are correct where
    // they are and should not be migrated.
    files: ["src/**/*.test.{ts,tsx}"],
    ignores: ["src/components/ui/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "MemberExpression[property.name='toHaveClass']",
          message: "Assert behaviour, not classes — roles, labels and values. The colour wall owns the design contract (docs/guidelines/testing.md).",
        },
        {
          selector: "CallExpression[callee.name='expect'] > MemberExpression[property.name='className']",
          message: "Assert behaviour, not classes — roles, labels and values. The colour wall owns the design contract (docs/guidelines/testing.md).",
        },
      ],
    },
  },
  ...(typeAwareSkipped
    ? []
    : [
      {
        // TYPE-AWARE RULES (`eslint.type-aware.mjs` has the set and why). The
        // project service hands each file the TypeScript program `tsconfig.json`
        // already describes, so a file tsc does not see is a parse error here —
        // which is the point: nothing is linted without its types.
        files: ["**/*.{ts,tsx}"],
        languageOptions: {
          parserOptions: { projectService: true, tsconfigRootDir: dirname(fileURLToPath(import.meta.url)) },
        },
        rules: typeAwareRules,
      },
      {
        files: ["src/**/*.{ts,tsx}", "*.ts"],
        ignores: ["src/**/*.test.{ts,tsx}"],
        rules: typeAwareSourceRules,
      },
    ]),
];
