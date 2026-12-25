import { pageIsLeaving } from "./leaving";

/**
 * **The last page load and the last request that got no answer**, kept on the
 * device for `/offline-status`: a phone has no console to look in. In Cache
 * Storage because `public/sw.js`, which cannot import this, notes there too.
 * The addresses are one person's: sign-out and a new owner of the copy drop them.
 */
const LOG = "caesura-offline-log";
const SLOTS = { page: "/last-page", copy: "/last-saved-page", request: "/last-request" } as const;

export type Failure = { address: string; reason: string; at: number };

/** Notes a request of the page's own that was never answered. Never throws, and waits for nothing. */
export function noteFailure(path: string, error: unknown): void {
  // Called off by the page itself, or cut off by leaving it, so nothing failed.
  if (typeof caches === "undefined" || pageIsLeaving() || (error as { name?: unknown } | null)?.name === "AbortError") return;
  // The page that shows the note asks the server things too, and would replace it with its own.
  if (window.location.pathname === "/offline-status") return;
  // As `sw.js` does: no query, and no share or invite token.
  const address = (path.split("?")[0] ?? "").replace(/[^/]{40,}/g, "…");
  const reason = `no answer (${error instanceof Error ? error.message : "unknown"})`;
  void caches
    .open(LOG)
    .then((log) => log.put(SLOTS.request, new Response(JSON.stringify({ address, reason, at: Date.now() } satisfies Failure))))
    .catch(() => undefined);
}

/** Drops every note. Never throws. */
export async function forgetFailures(): Promise<void> {
  try {
    await caches.delete(LOG);
  } catch {
    // No Cache Storage, or one that refuses: nothing was kept there to read.
  }
}

/** What was last noted, or `null`. */
export async function lastFailure(kind: keyof typeof SLOTS): Promise<Failure | null> {
  try {
    const kept = await (await caches.open(LOG)).match(SLOTS[kind]);
    return kept ? ((await kept.json()) as Failure) : null;
  } catch {
    return null;
  }
}
