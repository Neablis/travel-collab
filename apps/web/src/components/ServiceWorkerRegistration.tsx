"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { hasSignedInHint } from "@/lib/sessionHint";
import { whenIdle } from "@/lib/whenIdle";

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
 * installed copy on its next navigation.
 */
export function ServiceWorkerRegistration() {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }).catch((error: unknown) => {
      // Not installable is all a failure costs; the page itself is unaffected.
      console.warn("service worker registration failed", error);
    });
  }, []);

  // Asked again on each change of screen until it has been done once: the hint is set after the
  // app's first screen has its user, and a sign-in moves here without loading a document.
  const pathname = usePathname();
  const done = useRef(false);
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator) || !("caches" in window)) return;
    return whenIdle(() => {
      if (done.current || !navigator.onLine || !hasSignedInHint(document.cookie)) return;
      done.current = true;
      void import("@/lib/offline/codeSet")
        .then(({ saveCodeSet }) => saveCodeSet())
        .catch(() => "failed")
        .then((result) => {
          if (result === "failed") done.current = false;
        });
    });
  }, [pathname]);
  return null;
}
