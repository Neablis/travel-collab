import { ANALYTICS_COLLECT_PATH } from "@/lib/analytics";
import { proxyToUmami } from "@/server/analytics/proxy";

// Where the tracker posts its events, from our own origin (M65 decision 11).
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return proxyToUmami(request, ANALYTICS_COLLECT_PATH);
}
