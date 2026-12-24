/**
 * **The first `popstate` listener on the page**, so that one caller can stop a traversal before Next sees it.
 *
 * On `window` itself Chromium runs listeners in the order they were added, capture or not, and Next adds its
 * own when the app mounts: a listener added by a screen runs after it, too late to stop it. This one is added
 * as the module loads, from `instrumentation-client.ts`, which runs before the app renders.
 */
type Taker = (event: PopStateEvent) => void;
const takers = new Set<Taker>();

if (typeof window !== "undefined") {
  window.addEventListener("popstate", (event) => takers.forEach((taker) => taker(event)), true);
}

/** Calls `taker` on every `popstate`, ahead of Next; it may `stopImmediatePropagation()`. Returns the unsubscribe. */
export function takePopstate(taker: Taker): () => void {
  takers.add(taker);
  return () => void takers.delete(taker);
}
