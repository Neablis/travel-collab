import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "node:path";
// Imported in the *parent* Node process, before Vitest assigns Vite's env onto
// process.env, so the `url` handed to jsdom below is the real base URL and not
// Vite's "/" base path. That was already true while KI-72 was open; what has
// changed is that src/config.ts no longer reads a Vite-owned name at all, so
// the value is now the real one inside workers too. src/config.test.ts pins it.
import { BASE_URL } from "./src/config";

// Four .ts files that need a document despite not rendering React — see
// docs/plans/test-overhaul/phase-0-baseline.md Task 0.2 and
// scripts/classify-test-envs.mjs for why each one does. Don't "clean these
// up" without re-running that classifier. They are named twice below: once
// to pull them into the jsdom project, once to keep them out of the node one.
const JSDOM_TS_FILES = [
  "src/components/board/resolveDrop.test.ts",
  "src/components/pages/editor/MacroNodeExtension.test.ts",
  "src/lib/apiClient.test.ts",
  "src/lib/pagesClient.test.ts",
  // `localStorage` is a browser API, and this module's whole job is surviving
  // the ways a browser can refuse it.
  "src/lib/pendingDemoClone.test.ts",
  // The same, for M9's conversation durability: every access is wrapped, and
  // what the wrapping is FOR is a browser that throws or has no storage at all.
  "src/components/assistant/askThreadStore.test.ts",
  // The network guard's jsdom half: XHR and jsdom's WebSocket only exist here.
  "src/test-support/networkGuard.jsdom.test.ts",
];

// Never a unit test in either project: integration specs have their own
// config, and node_modules is never ours.
//
// The brace matters. This was `src/**/*.int.test.ts` (inherited from the
// pre-`projects` config), which does not match `.int.test.tsx` — while the
// jsdom project's `src/**/*.test.tsx` include does. There are no
// `.int.test.tsx` files today, so nothing was ever miscollected, but the
// trap was real: the first one written would have been dragged into the
// unit run instead of the integration one. Flagged by CodeRabbit on PR #77.
const ALWAYS_EXCLUDE = ["src/**/*.int.test.{ts,tsx}", "node_modules/**"];

// Projects are separate Vite configs — they do not inherit the root's
// `plugins`/`resolve`, so both of these are shared explicitly rather than
// declared once at the top level.
const plugins = [react()];
// `server-only` is a Next build-time marker, not an installed package, so vitest
// gets an empty stand-in (src/test-support/serverOnlyStub.ts).
const resolve = {
  alias: {
    "@": path.resolve(__dirname, "src"),
    "server-only": path.resolve(__dirname, "src/test-support/serverOnlyStub.ts"),
  },
};

// vitest.setup.ts's shims already guard with `typeof window !== "undefined"`,
// so it's safe to load for both projects. The DATABASE_URL fallback at its
// top is load-bearing for node-project files too (e.g. gateway.test.ts
// transitively imports server config) — don't scope setupFiles to jsdom
// only. `setup` cost is mostly module resolution, not the DOM shims, so
// there's nothing to save by dropping it for the node project either.
const setupFiles = ["./vitest.setup.ts"];

export default defineConfig({
  test: {
    // Phase 0 found 35 of 95 web unit files need no DOM at all and were
    // paying ~600ms of jsdom construction for nothing (environment 58.7s vs
    // tests 22.5s on the reference run — see docs/testing-baseline.md). The
    // split keeps that saving: .ts files run in node, .tsx files (plus the
    // four named above) get a document.
    //
    // This was `environment: "node"` + `environmentMatchGlobs` until the
    // Vitest 4 upgrade, which *removed* environmentMatchGlobs — the old
    // config's own comment said to migrate the split to `projects` rather
    // than drop it when that upgrade happened, so that is what this is.
    // Silently deleting the split would have put every .tsx file back in
    // jsdom and given back the whole Phase 0 saving.
    projects: [
      {
        plugins,
        resolve,
        test: {
          name: "node",
          environment: "node",
          // Eight unit tests live outside src/, because the things they cover
          // do too: `next.config.test.ts` covers the CSP's build-time
          // VERCEL_ENV branch and the manifest's Cache-Control,
          // `sentry.shared.test.ts` covers the sample-rate parsing shared by
          // the three `sentry.*.config.ts` files — which sit at the app root
          // because that is where the Next.js SDK looks for them —
          // `scripts/geocode-japan-seed.test.ts` covers the one decision in
          // that one-off script (is this thrown vendor error a definitive
          // "no such place" or a retryable failure, KI-78) with a stub
          // geocoder, and `lint-scope.test.ts` covers the `lint` script's own
          // file scope, i.e. that the root-level files listed here are also
          // reachable by the OTHER lane (KI-2026-08-30-b: this include list
          // named them and `"lint": "eslint src"` did not).
          // `scripts/with-test-db.test.ts` covers the four silent decisions in
          // the per-run-database wrapper (KI-2026-08-30-e) — which hosts it
          // may provision on, what URL the child gets, which database names
          // the sweep may drop, and when the template is stale.
          // `scripts/landing-demo.test.ts` is `pnpm landing:verify`: the landing
          // hero's snapshot against a fresh fold of the demo fixture, run here
          // so the drift check sits in CI beside the fixture's own.
          // `scripts/landing-plans.test.ts` is `pnpm landing:plans:verify`, the
          // same check for the landing's pricing snapshot against the plan file.
          // `scripts/assistant-live-set.test.ts` covers the live set's guard
          // against running on anything but a preview or local deployment.
          // `scripts/build-migrate.test.ts` covers what a build
          // does to its database: migrate and import on a preview, never prune,
          // nothing on production.
          // `scripts/db-reset.test.ts` covers which DATABASE_URL targets
          // the truncate-everything script may touch without an override —
          // production arrives over a loopback tunnel, so the database
          // name, not the host, is the guard.
          // Named file by
          // file, not by a `scripts/**` glob: the other files in `scripts/`
          // are entry points, not test subjects.
          include: [
            "src/**/*.test.ts",
            "lint-scope.test.ts",
            "next.config.test.ts",
            "sentry.shared.test.ts",
            "scripts/geocode-japan-seed.test.ts",
            "scripts/with-test-db.test.ts",
            "scripts/landing-demo.test.ts",
            "scripts/landing-plans.test.ts",
            "scripts/assistant-live-set.test.ts",
            "scripts/build-migrate.test.ts",
            "scripts/db-reset.test.ts",
            "scripts/check-public-origin.test.ts", "scripts/offline-files.test.ts",
          ],
          exclude: [...ALWAYS_EXCLUDE, ...JSDOM_TS_FILES],
          setupFiles,
          // `next-auth` imports `next/server` with no extension, which Node's
          // own ESM loader refuses when the package is externalized; letting
          // Vite resolve it instead is what lets `authConfig.test.ts` build a
          // real Auth.js instance and read the session cookie it writes
          // (KI-2026-09-05-f item 4). No other unit test loaded it unmocked,
          // because none could.
          server: { deps: { inline: ["next-auth"] } },
        },
      },
      {
        plugins,
        resolve,
        test: {
          name: "jsdom",
          environment: "jsdom",
          environmentOptions: { jsdom: { url: BASE_URL } },
          include: ["src/**/*.test.tsx", ...JSDOM_TS_FILES],
          exclude: ALWAYS_EXCLUDE,
          setupFiles,
        },
      },
    ],
    // Naming any reporter drops Vitest's implicit `github-actions` one, so
    // CI has to ask for it back. Without it a red web run left no annotation
    // and no step summary, only "Process completed with exit code 1", and
    // the job log is unreadable from a cloud session (KI-2026-10-13-f,
    // KI-2026-10-14-c). The five packages name no reporter and get it free.
    reporters: process.env.GITHUB_ACTIONS === "true" ? ["dot", "github-actions"] : ["dot"],
    // KI-13's confirmed mechanism is wall-clock waitFor budgets starving
    // when the machine is oversubscribed — `pnpm -r` runs packages in
    // parallel, each spawning its own worker pool. Cap this suite's own
    // pool so it doesn't compound that on a small machine.
    //
    // This was `poolOptions.threads.{maxThreads,minThreads}`. Under
    // `projects` that would be a *per-project* cap (4 each, 8 total, which
    // is not what the cap is for); root-level `maxWorkers` is the
    // pool-agnostic form and caps the run as a whole, which is the original
    // intent. There is no `minWorkers` counterpart — Vitest 4 removed it —
    // but the old `minThreads: 1` only restated the default floor, so
    // nothing is lost with it gone.
    //
    // isolate: false was measured and rejected (2026-08-23): 248 of 569
    // tests failed. The suite has real cross-file coupling — vitest.setup.ts's
    // matchMedia/ResizeObserver shims hold module-level state, MSW handlers
    // accumulate, and Radix leaves body styles behind. Making isolate: false
    // viable means auditing every module-level test global first; that's real
    // work with a real payoff, but it belongs after Phase 5 cuts the file
    // count, not here. Do not "discover" this lever again without redoing
    // the 248-failure measurement.
    maxWorkers: 4,
  },
});
