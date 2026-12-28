// The id Umami holds for a signed-in person (ADR-094 decision 1, M65 decision 1).
//
// Derived on every call and never stored, so there is no migration and no
// mapping table. Without the secret it reveals no account id; the raw id never
// leaves the server.

import { createHmac } from "node:crypto";
import { serverConfig } from "@/server/platform/config";

/** `HMAC-SHA256(UMAMI_ID_SECRET, userId)`, first 32 hex characters; `null` without the secret. */
export function distinctIdFor(userId: string): string | null {
  const secret = serverConfig.umamiIdSecret;
  if (!secret) return null;
  return createHmac("sha256", secret).update(userId).digest("hex").slice(0, 32);
}
