"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
// Not `import()`: the saved page must be able to save the next build's files, and a lazy chunk is in no file list.
import { saveCodeSet } from "@/lib/offline/codeSet";
import { hasSignedInHint } from "@/lib/sessionHint";
import { whenIdle } from "@/lib/whenIdle";

const RETRY_FIRST_MS = 5_000;
const RETRY_MOST_MS = 5 * 60_000;

/**
 * Registers `/sw.js` (M39 Part 4, D4) once the page has hydrated, and, once the
 * browser is idle, saves the code the app opens with when there is no signal
 * (M70, `lib/offline/codeSet.ts`). Renders nothing.
 *
 * **Production builds only**: there is no file list without a build. Next
 * inlines `NODE_ENV` at build time, so the dev bundle carries no registration
 * at all.
 *
 * Code is saved only in a browser somebody has signed in on (the hint cookie):
 * a visitor reading the landing page downloads no saved copy.
 *
 * `updateViaCache: "none"` makes every update check fetch `sw.js` past the HTTP
 * cache, whatever headers it was served with, so a fixed worker reaches every
 * installed copy the next time it opens a page with a signal.
 */
export function ServiceWorkerRegistration() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    let timer: number | undefined;
    let delay = RETRY_FIRST_MS;
    let gone = false;
    // Asked again after a failure and when the signal returns: one `sw.js` request lost on a weak
    // signal would otherwise leave the older worker in charge for as long as the page stays open.
    const check = () => {
      window.clearTimeout(timer);
      navigator.serviceWorker
        .register("/sw.js", { scope: "/", updateViaCache: "none" })
        // Asked for now: left to itself the browser looks only once the page has been quiet, seconds after
        // the files below are saved, and a phone that goes offline in between still has the old worker.
        .then((registration) => registration.update())
        .then(
          () => (delay = RETRY_FIRST_MS),
          (error: unknown) => {
            // Not installable is all a failure costs; the page itself is unaffected.
            console.warn("service worker registration or update failed", error);
            if (gone) return;
            window.clearTimeout(timer);
            timer = window.setTimeout(check, delay);
            delay = Math.min(delay * 2, RETRY_MOST_MS);
          },
        );
    };
    check();
    window.addEventListener("online", check);
    return () => {
      gone = true;
      window.removeEventListener("online", check);
      window.clearTimeout(timer);
    };
  }, []);

  // Asked again on each change of screen until it has been done once: the hint is set after the
  // app's first screen has its user, and a sign-in moves here without loading a document. A save
  // that fails, or finds no signal, also tries again by itself: one lost file fails the whole set.
  const pathname = usePathname();
  const save = useRef({ done: false, running: false, delay: RETRY_FIRST_MS, timer: undefined as number | undefined });
  const attempt = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator) || !("caches" in window)) return;
    const state = save.current;
    const later = () => {
      window.clearTimeout(state.timer);
      state.timer = window.setTimeout(() => attempt.current(), state.delay);
      state.delay = Math.min(state.delay * 2, RETRY_MOST_MS);
    };
    attempt.current = () => {
      if (state.done || state.running || !hasSignedInHint(document.cookie)) return;
      if (!navigator.onLine) return later();
      state.running = true;
      void saveCodeSet()
        .catch(() => "failed")
        .then((result) => {
          state.running = false;
          if (result === "failed") later();
          else state.done = true;
        });
    };
    const online = () => attempt.current();
    window.addEventListener("online", online);
    return () => {
      window.removeEventListener("online", online);
      window.clearTimeout(state.timer);
      attempt.current = () => undefined;
    };
  }, []);
  useEffect(() => whenIdle(() => attempt.current()), [pathname]);
  return null;
}
