import type { BrowserContext, Page } from "@playwright/test";
import { ANALYTICS_COLLECT_PATH, ANALYTICS_SCRIPT_PATH } from "../src/lib/analytics";
import { SIGNED_IN_HINT_COOKIE } from "../src/lib/sessionHint";
import { expect, test } from "./fixtures/test";

// M65 decisions 11 and 13, in a browser: the Umami script is served from our own
// path, and with Do Not Track or Global Privacy Control set nothing leaves the
// browser: no script request, no collect request, no `track()` call. Umami's own
// `data-do-not-track` reads Do Not Track only, so Global Privacy Control is the
// half only this spec can prove.
//
// The e2e build carries `NEXT_PUBLIC_UMAMI_SRC` and `NEXT_PUBLIC_UMAMI_WEBSITE_ID`
// (ci.yml and `test:e2e:ci-like`), so the layout mounts the tag; the tracker
// itself is a stub on the first-party path, as there is no Umami here.

// A signed-out browser: the front door is static and needs no account.
test.use({ storageState: { cookies: [], origins: [] } });

/** A tracker that reports every call to the test, and posts to the collect path like the real one. */
const RECORDING_TRACKER = `
  window.umami = { track: (name, data) => window.__umamiCall(name, data ?? null), identify() {} };
  fetch(${JSON.stringify(ANALYTICS_COLLECT_PATH)}, { method: "POST", body: "{}" });
`;

interface Watch {
  requests: string[];
  calls: Array<[string, unknown]>;
}

/** Serve the recording tracker, and write down what the page asks for and every `umami.track`. */
async function watch(page: Page): Promise<Watch> {
  const seen: Watch = { requests: [], calls: [] };
  await page.exposeFunction("__umamiCall", (name: string, data: unknown) => seen.calls.push([name, data]));
  await page.route(`**${ANALYTICS_SCRIPT_PATH}`, (route) =>
    route.fulfill({ contentType: "text/javascript", body: RECORDING_TRACKER }),
  );
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if ([ANALYTICS_SCRIPT_PATH, ANALYTICS_COLLECT_PATH, "/api/analytics/identity"].includes(pathname)) {
      seen.requests.push(`${request.method()} ${pathname}`);
    }
  });
  return seen;
}

/**
 * Waits until React has hydrated the page and its effects have run, so a
 * request that did NOT happen has had its chance to. A negative cannot be waited
 * for; this is the positive event it hangs on: React marks each element it
 * hydrates with a props key, and two frames later the passive effects of that
 * commit (`AnalyticsScript`'s decision) are done.
 */
async function hydrated(page: Page, selector: string) {
  await page.waitForFunction((css) => {
    const element = document.querySelector(css);
    return element !== null && Object.keys(element).some((key) => key.startsWith("__reactProps$"));
  }, selector);
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

const signals = {
  "Do Not Track": "Object.defineProperty(navigator, 'doNotTrack', { value: '1', configurable: true });",
  "Global Privacy Control": "Object.defineProperty(navigator, 'globalPrivacyControl', { value: true, configurable: true });",
} as const;

async function asSignedIn(context: BrowserContext, baseURL: string) {
  await context.addCookies([{ name: SIGNED_IN_HINT_COOKIE, value: "1", url: baseURL }]);
}

test.describe("analytics script", () => {
  test("loads from our own path and posts its events to our own path", async ({ page }) => {
    const seen = await watch(page);
    await page.goto("/");
    await expect.poll(() => seen.requests).toContain(`GET ${ANALYTICS_SCRIPT_PATH}`);
    await expect.poll(() => seen.requests).toContain(`POST ${ANALYTICS_COLLECT_PATH}`);
  });

  test("reports a call to action through track() when nothing is set", async ({ page }) => {
    const seen = await watch(page);
    await page.goto("/");
    await expect.poll(() => seen.requests).toContain(`GET ${ANALYTICS_SCRIPT_PATH}`);
    await page.getByTestId("desktop-landing").getByRole("link", { name: "Look around a real trip" }).click();
    await expect.poll(() => seen.calls).toContainEqual(["cta-click", { where: "landing-demo" }]);
  });

  // The positive control for the negatives below: with nothing set, the script
  // request must be made, or "no request seen" there proves nothing (review of
  // PR 809). `AnalyticsScript` decides in an effect, which has not run when
  // `hydrated()`'s first poll can return, so this waits for the request itself,
  // started before the navigation so it cannot be missed. The negatives stay
  // strict: they assert a list, immediately, after `hydrated()`.
  test("asks for the script once the page has hydrated, when nothing is set", async ({ page }) => {
    const seen = await watch(page);
    const asked = page.waitForRequest((request) => new URL(request.url()).pathname === ANALYTICS_SCRIPT_PATH, {
      timeout: 15_000,
    });
    await page.goto("/");
    await hydrated(page, '[data-testid="desktop-landing"]');
    await asked;
    expect(seen.requests).toContain(`GET ${ANALYTICS_SCRIPT_PATH}`);
  });

  for (const [name, init] of Object.entries(signals)) {
    test(`sends nothing under ${name}: no script, no collect request, no track()`, async ({ page }) => {
      await page.addInitScript(init);
      // A tracker already on the page (an extension, a cached one): track() must still say nothing.
      await page.addInitScript(
        "window.umami = { track: (name, data) => window.__umamiCall(name, data ?? null), identify() {} };",
      );
      const seen = await watch(page);
      await page.goto("/");
      await hydrated(page, '[data-testid="desktop-landing"]');
      expect(seen.requests).toEqual([]);

      await page.getByTestId("desktop-landing").getByRole("link", { name: "Look around a real trip" }).click();
      await page.waitForURL(/\/demo/);
      await hydrated(page, "main");
      expect(seen.calls).toEqual([]);
      expect(seen.requests).toEqual([]);
    });

    test(`asks the server nothing about a signed-in browser under ${name}`, async ({ page, context, baseURL }) => {
      await asSignedIn(context, baseURL!);
      await page.addInitScript(init);
      const seen = await watch(page);
      // Not `/`: a signed-in browser is sent on from the landing before it paints (ADR-078).
      await page.goto("/security");
      await hydrated(page, "main");
      expect(seen.requests).toEqual([]);
    });
  }
});
