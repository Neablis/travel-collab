"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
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
 * a visitor reading the landing page is not sent the whole app.
 *
 * `updateViaCache: "none"` makes every update check fetch `sw.js` past the HTTP
 * cache, whatever headers it was served with, so a fixed worker reaches every
 * installed copy the next time it opens a page with a signal.
 */
export function ServiceWorkerRegistration() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }).then(
      // Asked for now: left to itself the browser looks only once the page has been quiet, seconds after
      // the files below are saved, and a phone that goes offline in between still has the old worker.
      (registration) => registration.update().catch(() => undefined),
      (error: unknown) => {
        // Not installable is all a failure costs; the page itself is unaffected.
        console.warn("service worker registration failed", error);
      },
    );
  }, []);

  // Asked again on each change of screen until it has been done once: the hint is set after the
  // app's first screen has its user, and a sign-in moves here without loading a document. A save
  // that fails, or finds no signal, also tries again by itself: one file of hundreds can fail it.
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
      void import("@/lib/offline/codeSet")
        .then(({ saveCodeSet }) => saveCodeSet())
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
