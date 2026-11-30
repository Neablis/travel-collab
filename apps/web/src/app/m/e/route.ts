import { ANALYTICS_COLLECT_PATH } from "@/lib/analytics";
import { proxyToUmami } from "@/server/analytics/proxy";

// Where the tracker posts its events, from our own origin (M65 decision 11).
export const dynamic = "force-dynamic";

/**
 * Forwards the tracker's event posts to Umami. First-party path, so ad
 * blockers keyed on the Umami host do not drop the events.
 */
export function POST(request: Request) {
  return proxyToUmami(request, ANALYTICS_COLLECT_PATH);
}
