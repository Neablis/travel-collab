// The browser half of analytics (M65 decisions 7, 11 and 13): one typed
// `track()`, and the two paths the Umami script and its collect endpoint are
// served from on our own origin.
//
// Nothing here makes a request at import. It does import `lib/net` (every
// browser request goes through `send()`, ADR-099), and so `config`, which reads
// `process.env` at import, and `queryCache`. None of them may carry zod: this
// file is on every page's first load (`analyticsFirstLoad.test.ts`).

import type { ClientEvent } from "./analyticsEvents";
import { send } from "@/lib/net";

/**
 * Where the tracker script is served from: ours, through the route handler
 * `app/m/s.js` (`server/analytics/proxy.ts`), so a blocklist that names Umami's
 * host or its default `script.js` stops matching (decision 11). Umami's
 * `TRACKER_SCRIPT_NAME` is set to this same path, which is why the proxy asks
 * Umami for the same path.
 */
export const ANALYTICS_SCRIPT_PATH = "/m/s.js";

/** Where the tracker posts events: Umami's `COLLECT_API_ENDPOINT`, set to this path. */
export const ANALYTICS_COLLECT_PATH = "/m/e";

interface UmamiTracker {
  track(name: string, data?: Record<string, string | number>): void;
  identify(id: string, data?: Record<string, string | number>): void;
}

declare global {
  interface Window {
    umami?: UmamiTracker;
  }
}

/** What the Umami script should call this browser; the id is the server's HMAC, never the account id. */
export interface AnalyticsIdentity {
  distinctId: string;
  identity: Record<string, string>;
}

/**
 * Ask who the analytics script should call this browser; `undefined` for the
 * route's 204 (signed out, nothing to identify by) and for any failure, so an
 * unreachable route costs the visit its name, never its count. Never rejects.
 *
 * **Not in `apiClient`, on purpose:** the mount sits in the root layout, and
 * `apiClient` carries zod, whose `eval` probe breaks the CSP on every page
 * (`analyticsFirstLoad.test.ts`).
 */
export async function readAnalyticsIdentity(): Promise<AnalyticsIdentity | undefined> {
  try {
    const res = await send({ path: "/api/analytics/identity", credentials: "same-origin" });
    if (res.status !== 200) return undefined;
    return (await res.json()) as AnalyticsIdentity;
  } catch {
    return undefined;
  }
}

/**
 * Whether this browser asks not to be tracked, by Do Not Track **or** Global
 * Privacy Control. Umami's own `data-do-not-track` reads Do Not Track only, so
 * the page checks both itself, before the script mounts and before every event.
 */
export function doNotTrackIsSet(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { msDoNotTrack?: string; globalPrivacyControl?: boolean };
  const win = window as Window & { doNotTrack?: string };
  return (
    nav.globalPrivacyControl === true ||
    [nav.doNotTrack, win.doNotTrack, nav.msDoNotTrack].some((value) => value === "1" || value === "yes")
  );
}

type DataOf<N extends ClientEvent["name"]> = Extract<ClientEvent, { name: N }>["data"];

/**
 * Send one browser event. A no-op without the script (local, CI, forks), under
 * Do Not Track or Global Privacy Control, and when the tracker throws: an
 * analytics call never breaks the screen it is on.
 */
export function track<N extends ClientEvent["name"]>(
  name: N,
  ...[data]: undefined extends DataOf<N> ? [data?: undefined] : [data: DataOf<N>]
): void {
  if (typeof window === "undefined" || !window.umami || doNotTrackIsSet()) return;
  try {
    window.umami.track(name, data);
  } catch {
    // Swallowed on purpose: see above.
  }
}
