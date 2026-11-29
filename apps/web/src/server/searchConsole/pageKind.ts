// Which kind of page a Search Console URL is, in one place (M65 decision 16), so
// the SEO strategy's targets read as groups rather than a list of URLs. The
// patterns follow the public routes under `app/playbooks/` and the paths
// `lib/playbookUrls.ts` builds; a new route kind is a new member here, or it
// reads as `other`.

export const PAGE_KINDS = ["country", "city", "tag", "playbook", "length", "home", "other"] as const;
export type PageKind = (typeof PAGE_KINDS)[number];

/** What the section calls each kind. */
export const PAGE_KIND_LABEL: Record<PageKind, string> = {
  country: "Country",
  city: "City",
  tag: "Tag",
  playbook: "Playbook",
  length: "Trip length",
  home: "Home",
  other: "Other",
};

/**
 * The kind of `url`, an absolute URL as Search Console reports it or a bare path.
 *
 * A page that crosses dimensions (a tag within a city, a length within a
 * country) belongs to the dimension that comes last, because that is the page's
 * own subject: `/playbooks/city/kyoto/length/2-3-days` is a trip-length page.
 * A country×city page is a city page. `/playbooks` (Discover) and a day are
 * both Playbook. Query strings and fragments (`?page=2`) do not change the kind.
 */
export function pageKindOf(url: string): PageKind {
  let path: string;
  try {
    path = new URL(url, "https://placeholder.invalid").pathname;
  } catch {
    return "other";
  }
  const segments = path.split("/").filter((segment) => segment !== "");
  if (segments.length === 0) return "home";
  if (segments[0] !== "playbooks") return "other";
  const [, scope, slug, ...rest] = segments;
  if (scope === undefined) return "playbook";
  if (scope === "day") return slug === undefined ? "other" : "playbook";
  if (scope === "length") return slug === undefined ? "other" : "length";
  if (scope === "tag") return slug === undefined ? "other" : "tag";
  if (scope === "city" || scope === "country") {
    if (slug === undefined) return "other";
    // After the place: nothing (the place itself), `length/<band>`, `tag/<tag>`,
    // `<tag>` (the legacy city form), or for a country `city/<slug>` then the same.
    let tail = rest;
    let place: PageKind = scope;
    if (scope === "country" && tail[0] === "city" && tail[1] !== undefined) {
      place = "city";
      tail = tail.slice(2);
    }
    if (tail.length === 0) return place;
    if (tail[0] === "length") return "length";
    if (tail[0] === "tag") return "tag";
    return scope === "city" && tail.length === 1 ? "tag" : "other";
  }
  return "other";
}
