// The browser half of analytics (M65 decisions 7, 11 and 13): one typed
// `track()`, and the two paths the Umami script and its collect endpoint are
// served from on our own origin.
//
// Nothing here may reach the network or the environment at import: `next.config.ts`
// reads the two paths too.

import type { ClientEvent } from "./analyticsEvents";

/**
 * Where the tracker script is served from: ours, through a rewrite in
 * `next.config.ts`, so a blocklist that names Umami's host or its default
 * `script.js` stops matching (decision 11). Umami's `TRACKER_SCRIPT_NAME` is set
 * to this same path, which is why the rewrite maps it to itself.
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
