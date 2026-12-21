"use client";

import { useRouter } from "next/navigation";
import { Fragment, useEffect, useState } from "react";
import { drawTripRoute } from "@/components/offline/tripRoutes";
import { useOnline } from "@/lib/useOnline";

/**
 * **Moving between a trip's screens with no signal** (ADR-098 decision 5, M69
 * D2). Next fetches a screen's server payload to navigate; offline that fetch
 * fails and the browser shows its own offline page, though every screen of the
 * trip is a client component the device copy can fill. So, while the browser
 * says it is offline, a click on a link to another screen of THIS trip is taken
 * here (capture phase, before Next's own handler), the address is pushed with
 * `history.pushState`, and the screen is drawn from the route table
 * (`tripRoutes.tsx`). Back and forward (`popstate`) are drawn the same way.
 *
 * This is the one place a client screen is drawn offline. No screen and no data
 * handler carries an offline branch of its own: they read through the cache,
 * which answers from the device. Online it renders `children` and does nothing.
 * When the signal returns it drops what it drew and `router.refresh()`es, so the
 * server's version of the address replaces it.
 */
export function OfflineTripRouter({ tripId, children }: { tripId: string; children: React.ReactNode }) {
  const router = useRouter();
  const online = useOnline();
  // The address being drawn from the table, or null while Next's own tree is on screen.
  const [drawn, setDrawn] = useState<string | null>(null);

  useEffect(() => {
    const draw = (url: URL) => drawTripRoute(tripId, url) !== null;
    const onClick = (event: MouseEvent) => {
      if (navigator.onLine || event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!(link instanceof HTMLAnchorElement) || link.hasAttribute("download")) return;
      if (link.target !== "" && link.target !== "_self") return;
      const url = new URL(link.href, window.location.href);
      if (url.origin !== window.location.origin || !draw(url)) return;
      event.preventDefault();
      // Next's Link handler sits below this on the way down; it would push and fetch.
      event.stopPropagation();
      const next = url.pathname + url.search;
      if (next !== window.location.pathname + window.location.search) window.history.pushState(null, "", next);
      setDrawn(next);
    };
    const onPopState = (event: PopStateEvent) => {
      if (navigator.onLine) return;
      const url = new URL(window.location.href);
      if (!draw(url)) return;
      // Next would traverse to the entry and fetch what it lacks, and fall back to a page load.
      event.stopImmediatePropagation();
      setDrawn(url.pathname + url.search);
    };
    document.addEventListener("click", onClick, true);
    window.addEventListener("popstate", onPopState);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("popstate", onPopState);
    };
  }, [tripId]);

  useEffect(() => {
    if (!online || drawn === null) return;
    setDrawn(null);
    // A traversal drawn here never reached Next, so its idea of the address is stale; a null state has it adopt this one.
    window.history.replaceState(null, "", window.location.href);
    router.refresh();
  }, [online, drawn, router]);

  const screen = drawn === null ? null : drawTripRoute(tripId, new URL(drawn, window.location.origin));
  return screen === null ? children : <Fragment key={drawn}>{screen}</Fragment>;
}
