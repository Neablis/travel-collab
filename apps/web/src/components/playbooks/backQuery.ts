// `backQuery` and `BackOrigin`, without `backTarget` — and without
// `backTarget`'s transport. `backLink.ts` imports `discoverUrl`, which
// imports zod and the contracts barrel for its query-string validation, so
// any component importing `backQuery` from `backLink` carried zod into its
// bundle — including the homepage's first load, which reaches `backQuery`
// through `DiscoverCard`. `backQuery` needs only `URLSearchParams`, so it
// lives here, zod-free, and `backTarget` stays in `backLink.ts` with its
// `discoverUrl` import. Same split as the preferences context: the pure
// half lives apart from the half that carries the transport.

/**
 * The origin a link INTO a library page carries, so that page's back link can
 * name where it came from.
 *
 * The write half of `backTarget`, here rather than spelled at each call site:
 * the two have to agree about the parameter names, and a link that spelled
 * `?person=` would produce a back link to Discover with nothing to say it had
 * gone wrong.
 */
export type BackOrigin =
  | { from: "playbooks"; discover?: string }
  | { from: "board" }
  | { from: "day"; day: string }
  | { from: "profile"; profile: string };

/** The query string a link INTO a library page carries, so that page's back link can name where it came from. */
export function backQuery(origin: BackOrigin): string {
  // Back from a day opened off a plain list is Discover, which is also where
  // a day with no origin goes back to, so the link says nothing. Saying it
  // cost a cache miss: a query the page reads sends a signed-out reader to the
  // per-request copy (`playbooksReader.ts`).
  if (origin.from === "playbooks" && !origin.discover) return "";
  const params = new URLSearchParams({ from: origin.from });
  if (origin.from === "day") params.set("day", origin.day);
  if (origin.from === "profile") params.set("profile", origin.profile);
  if (origin.from === "playbooks" && origin.discover) params.set("discover", origin.discover);
  return `?${params.toString()}`;
}
