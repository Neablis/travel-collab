import { ANALYTICS_SCRIPT_PATH } from "@/lib/analytics";
import { proxyToUmami } from "@/server/analytics/proxy";

// Umami's tracker script, from our own origin (M65 decision 11).
export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return proxyToUmami(request, ANALYTICS_SCRIPT_PATH);
}
