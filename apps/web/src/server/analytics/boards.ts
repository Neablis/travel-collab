// What the operator console links into Umami (M65 decisions 4, 8 and 9).
//
// Both functions are read behind `requireAdmin` and nowhere else: a board's
// share link is readable by anyone who holds it, and the sessions link carries
// an account's distinct id. The mapping still runs one way, account to Umami
// (ADR-094 decision 3): the id in the URL is the HMAC, never the account id.

import { serverConfig } from "@/server/platform/config";
import { distinctIdFor } from "./distinctId";

/** The four boards, in the order the Analytics tab stacks them. */
export const BOARD_IDS = ["growth", "revenue", "library", "search"] as const;
export type BoardId = (typeof BOARD_IDS)[number];

/** Only http(s): the value becomes an iframe `src` and a link `href`. */
function httpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const { protocol } = new URL(value);
    return protocol === "https:" || protocol === "http:" ? value : null;
  } catch {
    return null;
  }
}

/**
 * Each board's view-only share URL from `UMAMI_BOARD_SHARE_URLS`, or `null`
 * for one that is missing or not a URL. A malformed variable leaves every
 * board unset, so the tab says "not configured" rather than failing the page.
 */
export function boardShareUrls(): Record<BoardId, string | null> {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(serverConfig.umamiBoardShareUrls);
  } catch {
    // Unset or malformed: every board is unset.
  }
  const named = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  return Object.fromEntries(BOARD_IDS.map((id) => [id, httpUrl(named[id])])) as Record<BoardId, string | null>;
}

/**
 * Umami's sessions page for one account, filtered by its distinct id. `null`
 * when Umami's public address, the website id or the id secret is unset, since
 * the link would then point nowhere or at nobody.
 */
export function umamiSessionsUrl(userId: string): string | null {
  // The same http(s) rule as a board's share link: this too becomes an href.
  const base = httpUrl(serverConfig.umamiPublicUrl);
  const websiteId = serverConfig.umamiWebsiteId;
  const distinctId = distinctIdFor(userId);
  if (!base || !websiteId || !distinctId) return null;
  return `${base}/websites/${encodeURIComponent(websiteId)}/sessions?distinctId=${distinctId}`;
}
