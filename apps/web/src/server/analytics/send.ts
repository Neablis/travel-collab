// Server-sent analytics events (ADR-094 decision 4, M65 decision 3).
//
// **A send never fails a request.** It runs inside `after()`, so it cannot hold
// a response up, every error is caught and logged once, and it gives up after
// two seconds: an Umami outage loses events, never a signup or a Stripe
// webhook delivery. Unset `UMAMI_INTERNAL_URL` makes it a no-op (local, CI, forks).

import { after } from "next/server";
import { publicOrigin } from "@/lib/deployment/env";
import type { ServerEvent } from "@/lib/analyticsEvents";
import { serverConfig } from "@/server/platform/config";

export const SEND_TIMEOUT_MS = 2000;

// Umami drops a server send whose User-Agent `isbot` matches, and a send with
// none at all. Fixed, and tested against `isbot`: it also matches a plain
// product token such as "Caesura/1.0" (found writing the test), and a miss
// loses every event without an error anywhere. The `Mozilla/5.0` prefix is what
// keeps it a browser-shaped string.
export const SEND_USER_AGENT = "Mozilla/5.0 (compatible; Caesura)";

async function post(event: ServerEvent, distinctId: string | undefined): Promise<void> {
  const base = serverConfig.umamiInternalUrl;
  const website = serverConfig.umamiWebsiteId;
  try {
    const response = await fetch(`${base}/api/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": SEND_USER_AGENT },
      body: JSON.stringify({
        type: "event",
        payload: {
          website,
          hostname: new URL(publicOrigin()).hostname,
          url: "/",
          name: event.name,
          ...(event.data ? { data: event.data } : {}),
          ...(distinctId ? { id: distinctId } : {}),
        },
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    // Never read: cancel it so undici frees the socket now, not at GC.
    await response.body?.cancel();
    if (!response.ok) console.warn(`[analytics] ${event.name} not sent: Umami answered ${response.status}`);
  } catch (error) {
    console.warn(`[analytics] ${event.name} not sent: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Queue one event for Umami. Returns at once and never throws. `distinctId` is
 * the account's HMAC id (never a raw account id), which stitches the event to
 * that visitor; without it the event is anonymous.
 */
export function sendEvent(event: ServerEvent, options: { distinctId?: string } = {}): void {
  if (!serverConfig.umamiInternalUrl || !serverConfig.umamiWebsiteId) return;
  const run = () => post(event, options.distinctId);
  try {
    after(run);
  } catch {
    // `after()` throws outside a request (a script, a test): send straight away.
    void run();
  }
}
