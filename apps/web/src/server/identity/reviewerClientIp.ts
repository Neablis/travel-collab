import { isIP } from "node:net";

// The source address written to a reviewer-login audit row
// (`server/identity/reviewerLogin.ts`). Audit detail only: the lockout is global to
// the one account, so this never gates anything. It still must not be
// attacker-labelled or attacker-sized, because the row is the record an
// operator reads while deciding whether someone is guessing.

/** Longest textual IP address (a full IPv6 form); anything longer is not one. */
const MAX_IP_LENGTH = 45;

/**
 * A stored audit address, or null: trimmed, length-capped and a real IP.
 * Applied to whatever a caller hands `authorizeReviewerLogin`, so no path
 * can store a forwarding chain or a megabyte of header text in the row.
 */
export function sanitizeReviewerIp(ip: string | null | undefined): string | null {
  if (typeof ip !== "string") return null;
  const trimmed = ip.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_IP_LENGTH) return null;
  return isIP(trimmed) === 0 ? null : trimmed;
}

/**
 * The address that connected to our proxy: the LAST `X-Forwarded-For` hop,
 * which the proxy appends itself (the `server/analytics/proxy.ts` and
 * `server/mfa/changes.ts` pattern). Every entry to its left is
 * browser-supplied and never read, and `X-Real-IP` is passed through from
 * the browser by Traefik, so it is not read either. Null when the hop is
 * missing, oversize or not an address.
 */
export function reviewerClientIp(headers: Headers): string | null {
  const hop = headers.get("x-forwarded-for")?.split(",").at(-1);
  return sanitizeReviewerIp(hop);
}
