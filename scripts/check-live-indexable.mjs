// Fails when a live origin is not indexable: an `x-robots-tag` or robots meta
// containing `noindex`, or a canonical that is not the origin itself. Run by
// `.github/workflows/deploy-production.yml` after the deploy; tested by
// `scripts/__tests__/check-live-indexable.test.mjs`.
//
// CLI: node scripts/check-live-indexable.mjs <origin> [sha]
//      With a sha, the page is judged only once /api/health reports that commit.
//      CHECK_ATTEMPTS (default 6) and CHECK_DELAY_MS (default 10000) set the retry.
//
// Why it exists: on 2026-12-07 production served the preview build (noindex and
// a preview canonical) for hours while /api/health reported the right commit.
// Only the page itself says what it tells a crawler.

import { pathToFileURL } from "node:url";

/** The problems one response shows; empty when it is indexable at `origin`. */
function problems(origin, headers, html) {
  const found = [];
  const robots = headers.get("x-robots-tag") ?? "";
  if (/noindex/i.test(robots)) found.push(`x-robots-tag is "${robots}"`);

  // Attribute order varies, so read each tag whole and pick the attributes out.
  const tags = html.match(/<(?:meta|link)\b[^>]*>/gi) ?? [];
  const attr = (tag, name) => tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, "i"))?.[1];
  for (const tag of tags) {
    if (/^<meta/i.test(tag) && attr(tag, "name")?.toLowerCase() === "robots" && /noindex/i.test(attr(tag, "content") ?? "")) {
      found.push(`meta robots is "${attr(tag, "content")}"`);
    }
  }
  const canonical = tags.find((tag) => /^<link/i.test(tag) && attr(tag, "rel")?.toLowerCase() === "canonical");
  const href = canonical && attr(canonical, "href");
  if (!href) {
    found.push("no canonical link");
  } else {
    const seen = new URL(href, origin).origin;
    if (seen !== new URL(origin).origin) found.push(`canonical is ${seen}, expected ${new URL(origin).origin}`);
  }
  return found;
}

/**
 * Fetches `origin` up to `attempts` times, `delayMs` apart (the old container
 * can still answer while the new one comes up), and returns the last attempt's
 * problems: empty on the first clean answer. Given `sha`, an answer only counts
 * once `/api/health` reports that commit, so a clean old container is no pass.
 */
export async function checkIndexable({ origin, sha, attempts = 6, delayMs = 10_000 }) {
  let found = [];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      if (sha) {
        const health = await fetch(new URL("/api/health", origin), { signal: AbortSignal.timeout(20_000) });
        const { version } = health.ok ? await health.json() : {};
        if (version !== sha) {
          found = [`/api/health reports version ${version ?? `(status ${health.status})`}, expected ${sha}`];
          if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
      }
      const res = await fetch(origin, { redirect: "follow", signal: AbortSignal.timeout(20_000) });
      found = res.ok ? problems(origin, res.headers, await res.text()) : [`${origin} answered ${res.status}`];
    } catch (error) {
      found = [`${origin} did not answer: ${error instanceof Error ? error.message : String(error)}`];
    }
    if (found.length === 0) return [];
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return found;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const origin = process.argv[2];
  if (!origin) {
    console.error("usage: node scripts/check-live-indexable.mjs <origin> [sha]");
    process.exit(2);
  }
  // `Number("")` is 0 and `Number("x")` is NaN: either would run no attempt and print a pass.
  const attempts = Number(process.env.CHECK_ATTEMPTS ?? 6);
  if (!Number.isInteger(attempts) || attempts < 1) {
    console.error(`CHECK_ATTEMPTS must be an integer of at least 1, got "${process.env.CHECK_ATTEMPTS}"`);
    process.exit(2);
  }
  const failures = await checkIndexable({
    origin,
    sha: process.argv[3],
    attempts,
    delayMs: Number(process.env.CHECK_DELAY_MS ?? 10_000),
  });
  if (failures.length > 0) {
    for (const failure of failures) console.error(`::error::${origin} is not indexable: ${failure}`);
    process.exit(1);
  }
  console.log(`${origin} is indexable: no noindex, canonical is its own origin.`);
}
