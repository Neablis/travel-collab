import type { BrowserContext } from "@playwright/test";
import { ANALYTICS_COLLECT_PATH, ANALYTICS_SCRIPT_PATH } from "../../src/lib/analytics";

/**
 * A tracker that does nothing, served on our first-party path.
 *
 * The e2e build sets `NEXT_PUBLIC_UMAMI_SRC` and `NEXT_PUBLIC_UMAMI_WEBSITE_ID`
 * (M65, `m65-do-not-track.spec.ts`), so every page asks for the script; there
 * is no Umami behind this origin in a test, so every context answers for it, as
 * it does for the map's tile host. A spec about analytics registers its own
 * page route, which Playwright consults first.
 */
export const INERT_TRACKER = "window.umami = { track() {}, identify() {} };";

export async function serveInertAnalytics(context: BrowserContext): Promise<void> {
  await context.route(`**${ANALYTICS_SCRIPT_PATH}`, (route) =>
    route.fulfill({ contentType: "text/javascript", body: INERT_TRACKER }),
  );
  await context.route(`**${ANALYTICS_COLLECT_PATH}`, (route) => route.fulfill({ status: 204 }));
}
