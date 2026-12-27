// Requests every link the landing sea draws against a Coolify preview and fails
// on any that does not answer 200 (M51, "The links stay real"). Run by
// `.github/workflows/preview-link-check.yml` once a preview answers; tested by
// `scripts/__tests__/check-preview-links.test.mjs`.
//
// CLI: PREVIEW_URL=<url> [PREVIEW_BASIC_AUTH=user:password] node scripts/check-preview-links.mjs
//
// The preview is behind basic auth (`preview-auth.mjs`). A 401 is reported as
// the gate (`GATED_REASON`), never as a pass and never as the page's answer.

import { readFileSync } from "node:fs";
import { GATED_REASON, previewAuthHeaders } from "./preview-auth.mjs";

const SEA = new URL("../apps/web/src/lib/landingSea.generated.json", import.meta.url);

// A few at a time: every one at once from one runner looks like a burst to the box,
// and one at a time takes minutes for no gain.
const CONCURRENCY = 8;

// What the box's proxy answers while it swaps the app in, which can outlast the
// `/api/health` answer the workflow waited for (KI-2026-11-14-c). A 500 is the
// page's own, and is not asked again.
const SWAPPING = new Set([502, 503, 504]);

/** One request; `null` when nothing came back (connection dropped, timed out). */
async function status(url, timeoutMs, headers) {
  try {
    // `manual`: a redirect (to sign-in, say) is not the page, so it must not
    // be followed to a 200.
    const res = await fetch(url, {
      redirect: "manual",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body?.cancel();
    return res.status;
  } catch {
    return null;
  }
}

/**
 * The failure reason for one href, or `null` when it answered 200. A request
 * with no response is retried once; a 502, 503 or 504 after each of
 * `swapWaitsMs`, until `retryUntil`.
 */
async function check(href, base, { timeoutMs, headers, swapWaitsMs, retryUntil }) {
  // The check stays on the preview's own host. The sea's hrefs are
  // root-relative; an absolute one, or a protocol-relative `//host`, is a bug
  // in the sea.
  const url = new URL(href, base);
  if (URL.canParse(href) || url.origin !== base.origin) return "not a path on the preview";
  const ask = async () => (await status(url, timeoutMs, headers)) ?? (await status(url, timeoutMs, headers));
  let answer = await ask();
  for (const wait of swapWaitsMs) {
    if (!SWAPPING.has(answer) || Date.now() >= retryUntil) break;
    await new Promise((resolve) => setTimeout(resolve, wait));
    answer = await ask();
  }
  if (answer === 200) return null;
  if (answer === 401) return GATED_REASON;
  return answer === null ? "no response, twice" : `HTTP ${answer}`;
}

/**
 * `[{ href, reason }]` for every href that did not answer 200. The 15 s
 * default keeps a preview that answers nothing (186 hrefs, 8 at a time, two
 * tries each: about 12 min) inside what the job has left after its 30 min wait,
 * so the hrefs still get named. A 502, 503 or 504 is asked again only in the first
 * `retryForMs`, for the same reason: slow ones could take 26 min. `headers` go to the preview only: the host check above keeps them off any other.
 */
export async function checkLinks({ baseUrl, hrefs, timeoutMs = 15_000, headers = {}, swapWaitsMs = [5_000, 15_000], retryForMs = 10 * 60_000 }) {
  const base = new URL(baseUrl);
  const retryUntil = Date.now() + retryForMs;
  const reasons = new Array(hrefs.length);
  let next = 0;
  async function worker() {
    while (next < hrefs.length) {
      const index = next++;
      reasons[index] = await check(hrefs[index], base, { timeoutMs, headers, swapWaitsMs, retryUntil });
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, hrefs.length) }, worker));
  return hrefs.flatMap((href, index) => (reasons[index] === null ? [] : [{ href, reason: reasons[index] }]));
}

/**
 * Every href a preview can open. A live cell's day or country is in production's
 * library alone (`landing-refresh.yml`), and a preview seeds `content/`, so it is
 * left to `check-landing-sea-links.mjs`, which opens them on production daily.
 */
export function previewHrefs(sea) {
  return sea.cells.filter((cell) => cell.live === undefined).map((cell) => cell.href);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const baseUrl = process.env.PREVIEW_URL;
  if (!baseUrl) throw new Error("PREVIEW_URL is not set");
  const hrefs = previewHrefs(JSON.parse(readFileSync(SEA, "utf8")));
  if (hrefs.length === 0) throw new Error("the landing sea has no cells to check");
  const failures = await checkLinks({ baseUrl, hrefs, headers: previewAuthHeaders(baseUrl) });
  for (const { href, reason } of failures) console.error(`::error::${href}: ${reason}`);
  console.log(`${hrefs.length - failures.length} of ${hrefs.length} sea links answered 200 on ${baseUrl}`);
  if (failures.length > 0) process.exit(1);
}
