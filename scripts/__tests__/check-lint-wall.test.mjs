import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// KI-2026-09-05-s: `check-lint-wall.mjs` sits in `pnpm lint` asserting that a dozen ESLint
// rules fire, and nothing had ever demonstrated the wall itself failing. It could not: the
// old helper read "eslint exited non-zero" as "the wall fired", and several fixtures trip
// more than one rule, so a rule could be deleted and the wall would still print
// "correctly rejected". Reproduced by turning `playwright/expect-expect` off — the wall
// printed all thirteen OK lines and exited 0. These tests are the red-first proof.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WALL = join(REPO_ROOT, "scripts", "check-lint-wall.mjs");
const WEB = join(REPO_ROOT, "apps", "web");

// Each call spawns the real wall, which lints every fixture. That is the price of testing
// a wall rather than a pure function, and it is why assertions share runs.
//
// The sabotaged config MUST live directly in apps/web: flat config resolves `files`
// patterns against the config file's own directory, so a config in a temp dir elsewhere
// would match nothing and every fixture would come back clean for the wrong reason.
// The name is minted per call and removed in `finally`, so a crashed run cannot leave a
// fixed path behind for the next one to trip over.
function runWallWithConfig(configBody) {
  const scratch = mkdtempSync(join(WEB, "eslint.config.__walltest__"));
  const configPath = join(WEB, `${basename(scratch)}.mjs`);
  try {
    rmSync(scratch, { recursive: true, force: true });
    writeFileSync(configPath, configBody);
    const result = spawnSync(process.execPath, [WALL], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, LINT_WALL_ESLINT_CONFIG: basename(configPath) },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(configPath, { force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The real config, plus flat-config blocks appended last. */
const configPlus = (...blocks) =>
  `import base from "./eslint.config.mjs";\nexport default [...base, ${blocks.join(", ")}];\n`;

function runWall() {
  const result = spawnSync(process.execPath, [WALL], { cwd: REPO_ROOT, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// The inventory. An assertion silently dropped from the wall is the same failure as an
// assertion that never fires, and nothing else would notice — the wall would just print
// twenty-one happy lines instead of twenty-two. (Thirteen until ADR-043's P2 added the
// assistant kernel's six fixtures and three real-file `--print-config` checks.)
test("passes against the checked-in config, and every rejection names the rule that rejected it", () => {
  const { status, stdout, stderr } = runWall();
  assert.equal(status, 0, `expected the wall to pass; stderr:\n${stderr}`);
  for (const rule of [
    "rejected by no-restricted-imports",
    "rejected by import/no-restricted-paths",
    "rejected by no-restricted-syntax",
    "rejected by testing-library/no-container",
    "rejected by playwright/expect-expect",
    "rejected by playwright/no-wait-for-timeout",
    "rejected by no-restricted-properties",
    "rejected by testing-library/no-debugging-utils",
  ]) {
    assert.ok(stdout.includes(rule), `expected the wall to attribute a rejection to ${rule}`);
  }
  // Bump this deliberately when you add a wall fixture; it is the tripwire that
  // catches one being deleted.
  //
  // **It is also the check that a Tier-2 subset misses, and M9 Phase 0 proved it
  // twice.** P4 and P5 both added assistant-kernel fixtures and both ran
  // `node scripts/check-lint-wall.mjs` — which exits 0, because the wall itself
  // is fine — without running this test OF the wall, which pins the count. The
  // failure surfaced only in Tier 3's `pnpm check`, two phases after it was
  // introduced. If you touch `apps/web/eslint.config.mjs` or
  // `scripts/check-lint-wall.mjs`, the sufficient subset includes THIS FILE, not
  // just the wall it tests.
  //
  // **26 → 29 on 2026-09-14**, for the three `src/app/admin` fixtures that pin
  // the operator console's exemption (one pattern open, two shut). And the trap
  // above caught its third victim on the way: that change touched
  // `eslint.config.mjs` AND `check-lint-wall.mjs`, both named in the paragraph
  // above, and I ran `node scripts/check-lint-wall.mjs` — which exits 0,
  // because the wall is fine — without running this file. It surfaced in
  // `pnpm check`, exactly where the comment says it will. The warning is
  // correct and being correct is not the same as being read.
  //
  // **29 → 31 on 2026-09-23**, the fourth victim: the `geocoding` barrel and
  // `geocoding/locationiq` became the admission pipeline's near-miss checks
  // when `ai/askAnalytics` moved inside the kernel and stopped being one.
  // Same sequence as above — the wall run by hand exited 0, and this file
  // caught it in the full `scripts/**/__tests__` run.
  //
  // **31 → 34 on 2026-09-25**: the fetch wall (KI-2026-09-05-q) — a bare fetch
  // rejected, the element wall still firing on the same `.tsx`, and server code
  // left clean.
  //
  // **34 → 35 on 2026-09-25**: the sleep wall moved in from its own script
  // (`check-sleep-wall.mjs`, deleted — KI-2026-09-05-w item 4).
  //
  // **35 → 36 on 2026-09-25**: the same wall for a page not named `page`
  // (`bob.waitForTimeout`), which the plugin rule does not see (PR #234 review).
  //
  // **36 → 39 on 2026-09-25**: the packages' lint lane (KI-2026-09-02-c) — a
  // `toHaveClass` and a `screen.debug()` in a package test, linted through the
  // root `eslint.config.mjs`, and every package having a `lint` script.
  //
  // **39 → 44 on 2026-10-03**: `sitemap.ts` and `robots.ts` joined the exempt
  // shell (SEO pass, part 2) — both may import `@/server/*`, the sitemap still
  // may not import `@tc/domain` or build an Auth.js instance, and a neighbouring
  // metadata file (`manifest.ts`) gets no exemption. The fifth victim of the
  // trap above: the wall was run by hand, this file was not.
  //
  // **44 → 51 on 2026-10-03**: `src/app/(app)/playbooks/**/page.tsx` joined it
  // (SEO pass, part 3) — a playbooks page and the Discover page may import
  // `@/server/*`, still may not import `@tc/domain` or build an Auth.js
  // instance, and a non-page file beside them, a layout under them and a page
  // outside `playbooks` get no exemption. The sixth victim, the same way.
  //
  // **51 → 58 on 2026-10-06**: the Unsplash wall (M37 part 3) — server code, a
  // relative spelling and the trip read route are refused the port; both cover
  // routes and the port's own files are not; the cover routes keep the gateway
  // wall. Caught by running this file in the Tier 2 subset, as the skill says.
  //
  // **58 → 61 on 2026-10-06**: M37 part 5 — a playbook day's cover search may
  // import the port; the shared-day read route and the server-rendered day
  // page may not.
  //
  // **61 → 64 on 2026-10-13**: M45's decision 3 — `src/app/(app)/layout.tsx`
  // may import `@/server/*` to send the plan with the page, still may not
  // import `@tc/domain`, and a layout below it gets no exemption.
  //
  // **64 → 68 on 2026-10-18**: `src/app/(app)/home/page.tsx` (Home's list read) may
  // import `@/server/*`, still may not import `@tc/domain` or build an Auth.js
  // instance, and a page beside it in `(app)` gets no exemption.
  //
  // **68 → 70 on 2026-10-18**: the public library's live/cached split — its
  // live layout, `src/app/playbooks/live/layout.tsx`, may import `@/server/*`
  // for the same read and still may not import `@tc/domain`. The page fixtures
  // moved with the pages, from `(app)/playbooks` to `playbooks/live`, and the
  // cached copy's layout replaced "a layout under playbooks" as the shut one.
  //
  // **70 → 76 on 2026-10-18**: the trip board's `page.tsx` may import
  // `@/server/*` to send the board's first reads with the page, still may not
  // import `@tc/domain` or build an Auth.js instance, and a helper beside it,
  // its `loading.tsx` and a notebook page under the trip get no exemption.
  //
  // **76 → 79 on 2026-10-27**: M55's OAuth consent page,
  // `src/app/oauth/authorize/page.tsx`, may import `@/server/*` to check the
  // authorize request before it renders, still may not import `@tc/domain`, and
  // a file beside it gets no exemption.
  //
  // **79 → 82 on 2026-11-04**: M58's public notebook page,
  // `src/app/(front)/n/[token]/page.tsx`, may import `@/server/*` to resolve a
  // stranger's widgets before they reach the browser, still may not import
  // `@tc/domain`, and the screen it renders gets no exemption.
  //
  // **82 → 87 on 2026-11-29**: M65's analytics proxy, `src/app/m/s.js/route.ts`
  // and `src/app/m/e/route.ts`, may import `@/server/*`, still may not import
  // `@tc/domain` or build an Auth.js instance, and another route under
  // `src/app/m` gets no exemption.
  //
  // **87 → 95 on 2026-12-21**: M69 part 3's tightened fetch wall — a raw fetch in
  // `lib/apiClient.ts` rejected (the client modules lost their exemption) and one
  // in `lib/net.ts` left clean; `XMLHttpRequest`, `EventSource`, `WebSocket`,
  // `navigator.sendBeacon` and `window.fetch` rejected; and the line that counts
  // the `eslint-disable`s switching the wall off against its ceiling (33 then, 13 after part 4, none since part 5).
  //
  // **95 → 100 on 2026-12-21**: the fetch wall's five aliased forms (`const w = window;
  // w.fetch`, a cast `(window as X).fetch`, an aliased `sendBeacon`, `window.XMLHttpRequest`,
  // `globalThis.WebSocket`), which the receiver-named rule it replaced could not see.
  //
  // **100 → 101 on 2026-12-22**: the fetch wall's `lib/linkPreview.ts` exemption now
  // checks the `server-only` import it rests on (PR 896 review).
  // **101 → 104 on 2026-12-27**: the `.well-known` routes, open to `src/server` and
  // shut to the domain and Auth.js (KI-2026-11-30-e).
  assert.equal(stdout.trim().split("\n").length, 104,`the wall's assertion count changed:\n${stdout}`);
});

// THE REGRESSION THIS ENTRY EXISTS FOR. Both fixtures below trip a second, unrelated rule
// (`playwright/consistent-spacing-between-blocks` and `testing-library/no-node-access`),
// so before the wall named the rule it wanted, either could be deleted from
// eslint.config.mjs with the wall still green.
test("goes red when a rule it guards is switched off, even though a bystander rule still rejects the fixture", () => {
  const { status, stdout, stderr } = runWallWithConfig(
    configPlus(
      '{ files: ["e2e/**/*.ts"], rules: { "playwright/expect-expect": "off", "playwright/no-wait-for-timeout": "off", "no-restricted-properties": "off" } }',
      '{ files: ["src/**/*.test.{ts,tsx}"], rules: { "testing-library/no-container": "off" } }',
    ),
  );
  assert.equal(status, 1);
  const output = stdout + stderr;
  assert.match(
    output,
    /LINT WALL BREACHED: test-quality wall: e2e spec without an assertion .* was NOT flagged by playwright\/expect-expect \(fired instead: playwright\/consistent-spacing-between-blocks\)/,
  );
  assert.match(
    output,
    /LINT WALL BREACHED: test-quality wall: container\.querySelector .* was NOT flagged by testing-library\/no-container \(fired instead: testing-library\/no-node-access\)/,
  );
  // The sleep wall's fixture trips nothing else, so this one reads "fired instead: nothing".
  assert.match(
    output,
    /LINT WALL BREACHED: sleep wall: waitForTimeout in an e2e spec .* was NOT flagged by playwright\/no-wait-for-timeout \(fired instead: nothing\)/,
  );
  assert.match(
    output,
    /LINT WALL BREACHED: sleep wall: waitForTimeout on a page not named `page` .* was NOT flagged by no-restricted-properties \(fired instead: nothing\)/,
  );
  // Everything else still passes: the wall failed for these reasons, not because
  // pointing it at another config broke it wholesale.
  assert.match(output, /lint wall OK: forbidden @tc\/domain import from UI correctly rejected/);
});

// The other half of every wall. Adding a restriction is as much a defect as losing one —
// `@tc/predict` is deliberately reachable from the UI, and a wall that banned it would be
// wrong in a way no "does the rule fire" fixture can see. This block also demonstrates the
// flat-config replace semantics eslint.config.mjs warns about in its own comments: a later
// block setting `no-restricted-imports` REPLACES the earlier block's options rather than
// merging, so the domain wall disappears from src/app in the same stroke.
test("goes red when the wall becomes too strict, and when a replaced block drops the domain wall", () => {
  const { status, stdout, stderr } = runWallWithConfig(
    configPlus(
      '{ files: ["src/app/**"], rules: { "no-restricted-imports": ["error", { patterns: [' +
        '{ group: ["@tc/predict"], message: "fixture" }] }] } }',
    ),
  );
  assert.equal(status, 1);
  const output = stdout + stderr;
  assert.match(
    output,
    /LINT WALL TOO STRICT: @tc\/predict import \(predict subpath allowed\) correctly passes — flagged by no-restricted-imports/,
  );
  assert.match(
    output,
    /LINT WALL BREACHED: forbidden @tc\/domain import from UI .* was NOT flagged by no-restricted-imports \(fired instead: nothing\)/,
  );
});

// The blindness that outranks all the others: if ESLint cannot start at all, every
// `execSync` throws, and a wall reading a throw as "the rule fired" reports a clean sheet
// for a lint lane that ran zero rules. That is KI-13/76's shape ("`pnpm check` exiting 0
// having run zero integration tests") transplanted into `pnpm lint`.
test("reports that it could not run, rather than a clean sheet, when eslint cannot start", () => {
  const { status, stdout, stderr } = runWallWithConfig('throw new Error("fixture: broken eslint config");\n');
  assert.notEqual(status, 0);
  const output = stdout + stderr;
  assert.match(output, /LINT WALL CANNOT RUN: eslint produced no report/);
  // Only the WEB config is broken here. The packages' lane (KI-2026-09-02-c)
  // lints through the root config, which still starts, so its verdicts are real
  // and are excluded; no web fixture may claim a rejection.
  const webVerdicts = output.split("\n").filter((line) => /correctly rejected/.test(line) && !line.includes("packages lane"));
  assert.deepEqual(webVerdicts, []);
});

// KI-2026-09-02-c: the packages' lane is the one most likely to go blind quietly,
// because nothing else in `pnpm lint` depends on it — a root config whose globs
// stop matching `packages/` lints every package clean. An EMPTY config at the repo
// root is that state exactly (no block matches, so the fixture is "ignored" with
// a warning, not an error). Minted and removed the same way as the web config
// above, for the same reason: `files` resolve against the config's own directory.
test("goes red when the packages' config stops reaching package tests", () => {
  const scratch = mkdtempSync(join(REPO_ROOT, "eslint.config.__walltest__"));
  const configPath = join(REPO_ROOT, `${basename(scratch)}.mjs`);
  let result;
  try {
    rmSync(scratch, { recursive: true, force: true });
    writeFileSync(configPath, "export default [];\n");
    result = spawnSync(process.execPath, [WALL], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, LINT_WALL_PACKAGES_ESLINT_CONFIG: basename(configPath) },
    });
  } finally {
    rmSync(configPath, { force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
  assert.equal(result.status, 1);
  const output = result.stdout + result.stderr;
  assert.match(
    output,
    /LINT WALL BREACHED: packages lane: a toHaveClass assertion .* was NOT flagged by no-restricted-syntax \(fired instead: nothing\)/,
  );
  assert.match(
    output,
    /LINT WALL BREACHED: packages lane: a screen\.debug\(\) .* was NOT flagged by testing-library\/no-debugging-utils \(fired instead: nothing\)/,
  );
  // The web lane is untouched by the packages' seam.
  assert.match(output, /lint wall OK: test-quality wall: a toHaveClass assertion correctly rejected/);
});

// ADR-099: the fetch wall's disables may only fall. The ceiling is a number in the wall, and
// nothing else would notice a first `eslint-disable` going in: each one is, on its own,
// a plausible exception with a plausible reason.
test("goes red when any eslint-disable switches the fetch wall off", () => {
  const probe = join(WEB, "src", "lib", `__fetch_wall_disable_probe_${process.pid}_fixture__.ts`);
  try {
    writeFileSync(
      probe,
      "// eslint-disable-next-line no-restricted-globals -- probe\nexport const probe = () => fetch(\"/api/x\");\n",
    );
    const { status, stderr } = runWall();
    assert.equal(status, 1, "expected the wall to fail with one disable, over a ceiling of zero");
    assert.match(stderr, /1 eslint-disable lines switch the fetch wall off, above the ceiling of 0/);
  } finally {
    rmSync(probe, { force: true });
  }
});

// A disable that names no rule switches every rule off, the fetch wall with them, and the named-form
// count above would never see it. And a disable in a file the wall exempts anyway (a test) is not a
// bypass, so it must not eat the headroom the real ones are counted against.
test("counts a bare eslint-disable as a bypass of the fetch wall", () => {
  const probe = join(WEB, "src", "lib", `__fetch_wall_bare_probe_${process.pid}_fixture__.ts`);
  try {
    writeFileSync(probe, '/* eslint-disable */\nexport const probe = () => fetch("/api/x");\n');
    const { status, stderr } = runWall();
    assert.equal(status, 1, "expected the wall to fail with a bare disable over the ceiling");
    assert.match(stderr, /1 eslint-disable lines switch the fetch wall off, above the ceiling of 0/);
  } finally {
    rmSync(probe, { force: true });
  }
});

test("does not count a disable in a file the fetch wall already exempts", () => {
  const probe = join(WEB, "src", "lib", `__fetch_wall_exempt_probe_${process.pid}_fixture__.test.ts`);
  try {
    writeFileSync(
      probe,
      '// eslint-disable-next-line no-restricted-globals -- probe\nexport const probe = () => fetch("/api/x");\n/* eslint-disable */\n',
    );
    const { status, stdout, stderr } = runWall();
    assert.equal(status, 0, `expected the wall to pass; stderr:\n${stderr}`);
    assert.match(stdout, /lint wall OK: 0 eslint-disable lines switch the fetch wall off/);
  } finally {
    rmSync(probe, { force: true });
  }
});
