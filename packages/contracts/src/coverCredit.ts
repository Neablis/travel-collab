// Unsplash credit links (M37) — the constant and the href builder, without the
// zod schemas in `cover.ts`, so a component that only renders a credit
// (`CoverCredit`) can import `@tc/contracts/coverCredit` without carrying zod
// into its bundle. `cover.ts` re-exports both, so existing imports keep
// working.

/** Where the credit's "Unsplash" links to. */
export const UNSPLASH_HOME = "https://unsplash.com/";

// A string match, not `new URL`: this package compiles into `@tc/predict`,
// whose build has neither the DOM's nor Node's globals. What it accepts is
// narrower than a URL parser would, on purpose — an https URL on exactly
// `unsplash.com`, its path starting with `/` — so `unsplash.com.evil.test` and
// `unsplash.com@evil.test` both fall through to the home page.
const CREDIT_URL = /^https:\/\/unsplash\.com(\/[^?#\s]*)?(?:\?([^#\s]*))?(?:#\S*)?$/;

/**
 * The href for a credit link — the photographer, the photo page, or Unsplash
 * itself — carrying the referral parameters Unsplash's guidelines ask for:
 * `utm_source` is the registered app name, `utm_medium=referral`.
 *
 * Anything that is not an https URL on `unsplash.com` comes back as Unsplash's
 * home page instead. A stored credit is shown to everyone on the trip, so a
 * `javascript:` or look-alike URL that got past the write must still not
 * become a link.
 */
export function unsplashCreditHref(url: string): string {
  const match = CREDIT_URL.exec(url);
  const path = match?.[1] || "/";
  const kept = (match?.[2] ?? "").split("&").filter((pair) => pair !== "" && !/^utm_(source|medium)(=|$)/.test(pair));
  return `https://unsplash.com${path}?${[...kept, "utm_source=caesura", "utm_medium=referral"].join("&")}`;
}
