"use client";

import { usePathname, useRouter } from "next/navigation";
import { Fragment, useEffect, useRef, useState, useTransition } from "react";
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
 * When the signal returns it `router.refresh()`es and keeps what it drew on
 * screen until that lands, so the server's version replaces it with no wrong
 * screen between.
 *
 * Links to the screen already shown (and `#hash` links) are left alone, and a
 * screen is keyed by its path, so `?view=` / `?day=` changes do not remount it.
 * While Next's own screen is up, a change of query only is pushed and nothing is
 * drawn: swapping its tree for the table's would remount it.
 * The tab title is set from the route table; the pages' own `metadata` is not run.
 */
export function OfflineTripRouter({ tripId, children }: { tripId: string; children: React.ReactNode }) {
  const router = useRouter();
  const online = useOnline();
  // The address being drawn from the table, or null while Next's own tree is on screen.
  const [drawn, setDrawn] = useState<string | null>(null);
  // True from the refresh being asked for until the server's tree has landed.
  const [settling, setSettling] = useState(false);
  const [refreshPending, startTransition] = useTransition();
  // What was on screen before the event in hand: at `popstate` the address has already moved.
  const shown = useRef({ drawn, pathname: "" });
  shown.current = { drawn, pathname: usePathname() };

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
      const next = url.pathname + url.search;
      const here = next === window.location.pathname + window.location.search;
      // A fragment link scrolls the screen already shown; the browser and Next do that without a fetch.
      if (here && url.hash !== "") return;
      event.preventDefault();
      // Next's Link handler sits below this on the way down; it would push and fetch.
      event.stopPropagation();
      // The address already on screen: nothing to push, and nothing to remount.
      if (here) return;
      // Next's screen, and only its query changes: `pushState` alone, which Next reads `?view=` from.
      const queryOnly = shown.current.drawn === null && url.pathname === window.location.pathname;
      window.history.pushState(null, "", next);
      if (queryOnly) return;
      setDrawn(next);
      // Next would have opened it at the top; a `pushState` leaves the last screen's scroll.
      window.scrollTo(0, 0);
    };
    const onPopState = (event: PopStateEvent) => {
      if (navigator.onLine) return;
      const url = new URL(window.location.href);
      if (!draw(url)) return;
      // Between queries of Next's own screen it has the tree already, and drawing one would remount it.
      if (shown.current.drawn === null && url.pathname === shown.current.pathname) return;
      // Next would traverse to the entry and fetch what it lacks, and fall back to a page load.
      event.stopImmediatePropagation();
      // Stopped, so its `usePathname` and query still name the screen left: a null state has it adopt this one.
      window.history.replaceState(null, "", window.location.href);
      setDrawn(url.pathname + url.search);
    };
    document.addEventListener("click", onClick, true);
    // Capture: when the trip is entered by client navigation Next's own listener is already on `window`,
    // and a bubble-phase one added now would run after it, too late to stop it.
    window.addEventListener("popstate", onPopState, true);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("popstate", onPopState, true);
    };
  }, [tripId]);

  useEffect(() => {
    if (!online || drawn === null || settling) return;
    setSettling(true);
    // A traversal drawn here never reached Next, so its idea of the address is stale; a null state has it adopt this one.
    window.history.replaceState(null, "", window.location.href);
    startTransition(() => router.refresh());
  }, [online, drawn, settling, router]);

  useEffect(() => {
    if (!settling || refreshPending) return;
    setSettling(false);
    setDrawn(null);
  }, [settling, refreshPending]);

  const route = drawn === null ? null : drawTripRoute(tripId, new URL(drawn, window.location.origin));
  const title = route?.title;
  useEffect(() => {
    if (title !== undefined) document.title = title;
  }, [title]);

  return route === null ? children : <Fragment key={route.key}>{route.screen}</Fragment>;
}
