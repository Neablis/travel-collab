// The one way a call site sends a server event for an account (ADR-094): the
// event, stitched to that account's HMAC distinct id so Umami files it under
// the same visitor as their browser sessions. Never throws, like `sendEvent`.

import type { ServerEvent } from "@/lib/analyticsEvents";
import { distinctIdFor } from "./distinctId";
import { sendEvent } from "./send";

/** Queue `event` for `userId`'s visitor; anonymous when no `UMAMI_ID_SECRET` is set. */
export function sendEventForAccount(event: ServerEvent, userId: string): void {
  try {
    sendEvent(event, { distinctId: distinctIdFor(userId) ?? undefined });
  } catch (error) {
    // `sendEvent` catches its own; this covers the id derivation, so a send can
    // never be the reason a signup or a trip fails.
    console.warn(`[analytics] ${event.name} not sent: ${error instanceof Error ? error.message : String(error)}`);
  }
}
