/**
 * Whether the document is on its way out. A request cut off by leaving the page rejects like a lost
 * signal ("Failed to fetch"), and must not be read as one: not by the offline bar, not by the note
 * `/offline-status` shows. `pageshow` takes it back for a page the browser kept and brought back.
 */
let leaving = false;

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => (leaving = true));
  window.addEventListener("pageshow", () => (leaving = false));
}

/** Whether the page is being left, so a request that fails now says nothing about the signal. */
export const pageIsLeaving = (): boolean => leaving;
