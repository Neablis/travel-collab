import { ANALYTICS_SCRIPT_PATH } from "@/lib/analytics";
import { proxyToUmami } from "@/server/analytics/proxy";

// Umami's tracker script, from our own origin (M65 decision 11).
export const dynamic = "force-dynamic";

/**
 * Serves Umami's tracker script from our own origin, so the browser never
 * contacts the Umami host and blockers keyed on its URL do not break it.
 */
export function GET(request: Request) {
  return proxyToUmami(request, ANALYTICS_SCRIPT_PATH);
}
