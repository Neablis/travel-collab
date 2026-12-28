import { defineConfig, devices } from "@playwright/test";
import { BASE_URL } from "./src/config";
import { DATABASE_URL } from "./src/server/platform/config";
import { E2E_SUPER_CODE } from "./e2e/admission";
import { E2E_ADMIN_USER_ID } from "./e2e/adminBootstrap";

// **The phone-only specs, named once.**
//
// These run in the "phone" project and nowhere else. Keeping the two halves of
// that as separate hand-written lists — a `testMatch` here and a `testIgnore`
// on "desktop" — is a standing trap, and the config used to say so in a
// comment: *"That is what happened the first time `m14-mobile-notebook`
// landed: it passed in 'phone' and failed twice in 'desktop', looking for a
// bind sheet a desktop correctly does not have."*
//
// It then happened AGAIN, identically, when `m26-phone-surfaces` landed
// (2026-09-20, PR 196): added to the phone `testMatch`, not to the desktop
// `testIgnore`, six failures in "desktop" looking for phone chrome. A comment
// warning you to keep two lists in step is not a mechanism. This is.
const PHONE_ONLY_SPECS = ["m16-mobile-assistant", "m14-mobile-notebook", "m26-phone-surfaces", "m11-demo-phone", "m39-phone-header", "m39-phone-overview", "m39-phone-conflicts"] as const;
// `m26-phone-plan` is deliberately NOT in that list: its last case is a DESKTOP
// assertion (every day side by side), and each case sets its own viewport, so it
// belongs in the project that has both widths to compare rather than the one
// pinned to 411px.
const PHONE_ONLY = new RegExp(`(${PHONE_ONLY_SPECS.join("|")})\\.spec\\.ts`);
// The tablet's, on the same terms: in "tablet" and nowhere else.
const TABLET_ONLY = /m39-tablet\.spec\.ts/;

export default defineConfig({
  testDir: "./e2e",
  // `line` in both lanes; locally a second reporter appends the lane warning
  // to a failing run. See e2e/laneReporter.ts for why this is a reporter and
  // not another paragraph of guidelines. On GitHub Actions, `github` as well:
  // it turns each failure into a check-run annotation naming the spec, test
  // and message, which a cloud session can read when it cannot read the job
  // log (KI-2026-10-24-c, KI-2026-10-13-f). `test:e2e:ci-like` sets `CI` but
  // not `GITHUB_ACTIONS`, so the local lane is unchanged.
  reporter: process.env.CI
    ? process.env.GITHUB_ACTIONS
      ? [["line"], ["github"]]
      : "line"
    : [["line"], ["./e2e/laneReporter.ts"]],
  // KI-25: runs once, after webServer is up but before every project
  // (including "setup") — refuses to proceed if the running server would
  // make a real, billable model call, independent of how that server was
  // started. See e2e/global.setup.ts and /api/health/ai-mode.
  globalSetup: "./e2e/global.setup.ts",
  // The other half of that pair: deletes the `[e2e]`-prefixed trips this run
  // created, as their owner, while the server is still up. Every spec used to
  // leave its trips behind forever and the home grid fetches once per card
  // (KI-28), so the debris made each run slower — and its layout timing
  // different — than the last. See e2e/global.teardown.ts for the two
  // conditions that keep it off a real user's data.
  globalTeardown: "./e2e/global.teardown.ts",
  // CI builds first and serves with `next start`; locally `pnpm dev` compiles
  // each route on demand, and a cold compile can eat a whole test's budget
  // before the test does anything interesting. At Playwright's 30s default
  // that made local runs fail at whichever assertion the compile happened to
  // land on — a *wandering* failure point, which is what a timeout looks like
  // and a real defect does not. Chasing one of those cost a day and got
  // written off as "environmental"; it was this. CI keeps the strict budget,
  // because there the slowness would be a genuine regression.
  timeout: process.env.CI ? 30_000 : 120_000,
  // Same reason, the other half: an individual assertion defaults to 5s, and
  // the first visit to a route locally spends longer than that compiling it.
  // Raising only the test timeout just moves the failure to the first
  // `expect` after a cold navigation.
  expect: { timeout: process.env.CI ? 5_000 : 20_000 },
  // KI-19: the suite ran at Playwright's 1280x720 default with no viewport
  // set, which is why Wave 1's gate passed 11/11 while the page was inert
  // below 1180px. An explicit default plus a narrow project (added
  // separately) is what closes that blind spot.
  use: {
    baseURL: BASE_URL,
    viewport: { width: 1280, height: 900 },
    // A failing CI run should hand back a trace, not a line of text. This
    // is what turned KI-21 from "intermittent, cause unknown" into a
    // precise trace-level diagnosis; make it the default rather than
    // something someone has to remember to enable while re-running a real
    // failure.
    trace: "on-first-retry",
    video: "off",
    // **The suite runs with reduced motion** (M54 decision 20, ADR-082 §6).
    // Overlays then have no exit animation and Radix unmounts them at once, so
    // a spec that reads an overlay's box right after it opens, or waits for
    // one to be hidden, sees what it saw before M54. `m54-motion.spec.ts` opts
    // back in to prove a leaving overlay holds nothing up.
    reducedMotion: "reduce",
    // **No automated test talks to a real third party** (Mitchell,
    // 2026-09-24). The map was the one place this suite's pages did: both maps
    // load their basemap from `tiles.openfreemap.org`. Every browser context
    // in this suite now serves that style from a committed fixture, by
    // default: specs import `test` from `e2e/fixtures/test.ts`, which routes
    // the tile host on every context it creates (and `eslint.config.mjs`
    // refuses `test` from `@playwright/test` in a spec, so a new one cannot
    // skip it). The map specs also assert nothing else left the machine; whether
    // the REAL service renders is a manual check on a preview
    // (`docs/guidelines/third-party-services-on-a-preview.md`).
    //
    // This flag is the backstop behind that default: every hostname except
    // the app's own resolves to nothing, so a request no route answered fails
    // in the browser instead of reaching the network. Playwright's routes are
    // consulted before a request is sent, so a fulfilled route never resolves
    // a name and the fixture is unaffected. It is what made the old opt-in
    // version fail loudly — a map spec that forgot the call got the map's
    // offline panel over its chrome (m10-growth, m17-account-preferences and
    // responsive's phone-map case, measured 2026-09-24) — and it is what still
    // catches any third-party host the fixture does not know about.
    //
    // It is also why `scripts/container-chromium.mjs`'s CA pin (KI-49) is no
    // longer passed here: that existed so a cloud container's Chromium would
    // trust the egress proxy on the way to the tile host, and nothing in this
    // lane goes to the tile host any more. `walk-preview.mjs` still uses it,
    // because walking a real preview is exactly where the real host belongs.
    launchOptions: {
      args: [`--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ${new URL(BASE_URL).hostname}`],
    },
  },
  // One retry in CI only. NOT a flake-suppression tool: a test that passes
  // on retry is reported as flaky and must be treated as a bug, not waved
  // through — see KI-1, where a real bug sat behind a "probably flake"
  // label for two weeks. Zero retries locally, so a local failure is
  // always a real signal.
  retries: process.env.CI ? 1 : 0,
  // Task 3.1: sign in once, not 24 times. "setup" authenticates as alice and
  // saves storageState; every other project depends on it and starts already
  // signed in. Shared-trip-list isolation is via the unique-trip-name
  // convention every spec already used before this change (`${name}
  // ${Date.now()}`), not per-worker users — a real alternative (see phase-3
  // plan), but the existing convention already works and a shared
  // storageState is the smaller change. Written down here per that plan's
  // "pick one and write it down" instruction.
  //
  // "narrow" (Task 3.4, KI-19) runs only e2e/responsive.spec.ts, below the
  // 1179px breakpoint where the Playbooks grid's column reflow and other
  // breakpoint-dependent behavior live — the whole suite does not need to
  // run twice to catch that class of bug. The assistant rail used to be one
  // of those behaviors (an overlay below this breakpoint); M16 Wave 1 made
  // it a docked flex sibling at every width, so responsive.spec.ts now
  // checks it explicitly at both 1280px and 1100px rather than relying on
  // this project's own viewport to be the "below 1180px" case.
  //
  // "phone" (KI-84 mobile fix, PR #88): a real phone viewport, below the
  // 768px breakpoint where the assistant rail stops being a docked flex
  // sibling and becomes a full-screen surface (`.assistant-rail`,
  // globals.css). 411×852 is Mitchell's own reported device — the report
  // this fix answers, not an arbitrary choice — and e2e/m16-mobile-assistant
  // .spec.ts is scoped to it the same way responsive.spec.ts is scoped to
  // "narrow": one project per breakpoint-dependent behavior, not the whole
  // suite run a third time.
  projects: [
    { name: "setup", testMatch: /auth\.setup\.ts/ },
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 900 }, storageState: ".auth/alice.json" },
      dependencies: ["setup"],
      // Breakpoint-specific specs are excluded here, or the desktop project
      // runs them too — at 1280px, where the phone branch they are about does
      // not exist. **Both sides come from `PHONE_ONLY_SPECS` above**, so the
      // two lists cannot fall out of step; they are one list.
      testIgnore: [/responsive\.spec\.ts/, PHONE_ONLY, TABLET_ONLY],
    },
    {
      name: "narrow",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1100, height: 800 }, storageState: ".auth/alice.json" },
      dependencies: ["setup"],
      testMatch: /responsive\.spec\.ts/,
    },
    {
      name: "phone",
      use: { ...devices["Desktop Chrome"], viewport: { width: 411, height: 852 }, storageState: ".auth/alice.json" },
      dependencies: ["setup"],
      // Both phone specs, not one: M14 gave the Notebook a phone treatment
      // of its own (SPEC §19), and it is a different breakpoint behaviour
      // rather than a restyle — the chrome row becomes a sheet.
      //
      // **`m26-phone-surfaces` joined them in M26 Wave 2 (link 16).** Until
      // then these two were the whole phone lane: the trips list, Playbooks,
      // Plans, account, the shared day and trip settings had no phone coverage
      // at all, and the `narrow` project sits at 1100px — *above* KI-046's band
      // by construction — so the band this wave is about was untested.
      //
      // That spec deliberately does not touch Plan. Link 13's surface question
      // is open, and a test written over a state everyone agrees is temporary is
      // one that has to be argued with later.
      testMatch: PHONE_ONLY,
    },
    {
      // M39 D3 (KI-2026-09-24-j): 820×1180, an iPad Air in portrait, and a
      // FINGER. The 44px floor is keyed on `pointer: coarse` rather than on
      // width, so the width alone measures a small desktop window, not a
      // tablet. `hasTouch` is what makes Chromium answer `(pointer: coarse)`
      // — probed 2026-10-09, no CDP call needed. `isMobile` stays false: an
      // iPad asks for the desktop site, and a mobile viewport meta would
      // measure a different layout.
      name: "tablet",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 820, height: 1180 },
        hasTouch: true,
        isMobile: false,
        storageState: ".auth/alice.json",
      },
      dependencies: ["setup"],
      testMatch: TABLET_ONLY,
    },
  ],
  webServer: {
    command: process.env.CI ? "pnpm start" : "pnpm dev",
    url: BASE_URL,
    // `TC_TEST_DB` means scripts/with-test-db.mjs provisioned a private
    // database for this run and rewrote DATABASE_URL. Reusing a server that
    // was started earlier would hand the specs a process still connected to
    // whatever `.env.local` names — the run would look isolated, create its
    // rows in the shared database, and quietly reintroduce every symptom the
    // wrapper exists to remove. A wrapped run always starts its own server.
    // Never reuse: a server this config did not start did not get `env` below,
    // so it may be calling MET Norway and NASA POWER (EXTERNAL_DATA_OFFLINE
    // unset) — a direct `playwright test` next to `pnpm dev` could do exactly that
    // (CodeRabbit, PR 221). `test:e2e` already never reused (TC_TEST_DB).
    reuseExistingServer: false,
    env: {
      AUTH_DEV_LOGIN: "true",
      AUTH_SECRET: process.env.AUTH_SECRET ?? "e2e-secret",
      // `||`, not `??`: an `.env.local` from an older `pnpm setup` carries
      // `API_TOKEN_PEPPER=` blank, and the M22 token spec then failed as a
      // missing element rather than the fail-closed throw it was
      // (KI-2026-09-19-a). CI's own pepper and any real value still win.
      API_TOKEN_PEPPER: process.env.API_TOKEN_PEPPER || "e2e-pepper-not-a-real-key-but-32-bytes-long",
      // Sealing an authenticator-app secret needs it (`m62-totp.spec.ts`); a blank counts as missing.
      MFA_SECRET_KEY: process.env.MFA_SECRET_KEY || "e2e-mfa-key-not-a-real-key-32-bytes-long",
      DATABASE_URL,
      // Every e2e spec that touches the AI compose path must exercise the
      // simulated model, never a real provider (token cost) — see
      // m10-simulated-ai.spec.ts's file header and m7-solo-delight.spec.ts's
      // "no e2e test may make a real call" note. Not present in
      // apps/web/.env.local, so this has to be set explicitly here rather
      // than relying on a developer's local file.
      AI_LIVE: "false",
      // The same rule for outside data (Mitchell: no automated test may call a
      // real third party). Both weather ports refuse before any request, so a
      // spec rendering weather sees "weather unavailable" — MET was off here
      // only because `EXTERNAL_DATA_CONTACT` happened to be unset, and NASA
      // POWER needs no key, so without this the first weather spec called
      // power.larc.nasa.gov. Explicit rather than trusted to a developer's
      // `.env.local` (`server/external/weather/index.ts`); the real services
      // are walked by hand (`docs/guidelines/external-data-manual-check.md`).
      EXTERNAL_DATA_OFFLINE: "true",
      // The Unsplash ceilings guard a real key's calls; offline there is no
      // key to guard. Every cover spec picks as dev-alice, and the free pick
      // ceiling (3 a person) was spent by the trip and playbook cover specs
      // together — the fourth pick of a run answered 429, and a retry made it
      // sooner (PR #354's Tier 3). Both tiers, so a seed that changes
      // dev-alice's plan cannot bring it back.
      UNSPLASH_SEARCH_RATE_LIMIT_PER_USER_HOURLY: "1000",
      UNSPLASH_SEARCH_RATE_LIMIT_PAID_PER_USER_HOURLY: "1000",
      UNSPLASH_SEARCH_RATE_LIMIT_GLOBAL_HOURLY: "1000",
      UNSPLASH_PICK_RATE_LIMIT_PER_USER_HOURLY: "1000",
      UNSPLASH_PICK_RATE_LIMIT_PAID_PER_USER_HOURLY: "1000",
      UNSPLASH_PICK_RATE_LIMIT_GLOBAL_HOURLY: "1000",
      // Sentry off: an e2e run must not file its own noise against the shared
      // project, and must not talk to a third party at all. The empty string,
      // not unset — `sentry.shared.ts` falls back to the real DSN on `??`, and
      // `""` is the SDK's documented no-op.
      //
      // **This line only covers `pnpm dev`.** `NEXT_PUBLIC_*` is inlined into
      // the bundles at BUILD time, so under `pnpm start` (CI and
      // `test:e2e:ci-like`) the value that counts is the one the build saw:
      // `test:e2e:ci-like` in package.json and the build step in ci.yml set it
      // there too. Set here as well so the dev lane matches.
      NEXT_PUBLIC_SENTRY_DSN: "",
      // M11a: specs that sign up through `/signup` present this as their
      // credential (`adminBootstrap.ts`, `helpers.ts`). Since ADR-063 a missing
      // or wrong code no longer refuses anyone, but the super code still has
      // to match for those walks to take the path they describe. Pinned to
      // the constant rather than `process.env.INVITE_SUPER_CODE ?? …`: the
      // specs present this exact string, so a developer's own value in
      // `.env.local` must not be what the server ends up trusting.
      INVITE_SUPER_CODE: E2E_SUPER_CODE,
      // Dev login normally skips the invite code entirely and claims nothing.
      // But `m11a-invite-gate.spec.ts` proves a code is CLAIMED through dev
      // login — that is the only way a browser test can mint an identity the
      // app has never seen — and with the bypass on, its who-invited-whom
      // assertions would pass vacuously. So the e2e server opts back in and
      // codes are redeemed here exactly as in production. Signup is open
      // either way (ADR-063). Nowhere else sets this.
      DEV_LOGIN_HONOURS_INVITE_GATE: "true",
      // M20 link 7: the operator console is gated on `users.is_admin`, and
      // nothing in the product sets that column — granting writes
      // `entitlement_grants`, not this. So the first operator comes from this
      // allowlist, read at sign-in (`lib/adminBootstrap.ts`), and
      // `m20-entitlements.spec.ts` signs in as exactly this id to drive the
      // console's grant and revoke through their real endpoints rather than
      // through a test-only door.
      //
      // A LITERAL, for the same reason `INVITE_SUPER_CODE` above is: the spec
      // signs in as this exact username, so a developer's own value in
      // `.env.local` must not be what the server ends up trusting.
      ADMIN_USER_IDS: E2E_ADMIN_USER_ID,
      // Auth.js v5 rejects requests from untrusted hosts under `next start`
      // (production mode) unless the platform sets this itself (Vercel did; Coolify sets `AUTH_URL`).
      // CI's workflow env already sets this for the job as a whole (see
      // ci.yml), which is why `pnpm start` there works without it appearing
      // here too — but `test:e2e:ci-like` (KI-27) invokes this config
      // directly with just `CI=true`, so it has to be self-sufficient rather
      // than depend on a workflow-level env var a developer wouldn't know to
      // set locally. Only needed in production mode; dev mode has no such
      // check, so it's omitted there rather than set unconditionally.
      ...(process.env.CI ? { AUTH_TRUST_HOST: "true" } : {}),
    },
  },
});
