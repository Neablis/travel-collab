"use client";

import { usePathname, useRouter } from "next/navigation";
import { Fragment, useEffect, useRef, useState, useTransition } from "react";
import { takePopstate } from "@/lib/popstateFirst";
import { useOnline } from "@/lib/useOnline";
import { whenIdle } from "@/lib/whenIdle";

type Screens = typeof import("@/components/offline/offlineScreens");
/** The route table, once its code is here: offline, what was not loaded in time cannot be fetched. */
let screens: Screens | null = null;

/** Loads the screens the router draws. */
export async function loadOfflineScreens(): Promise<void> {
  screens ??= await import("@/components/offline/offlineScreens");
}

/** The mark on a history entry whose screen was drawn here. Next keeps it until it navigates for itself. */
const drawnState = () => ({ tcDrawn: true });

/**
 * **Moving between Home and a trip's screens with no signal** (ADR-098 decision
 * 5, M69 D2). Next fetches a screen's server payload to navigate; offline that
 * fetch fails and the browser shows its own offline page, though these screens
 * are client components the device copy can fill. So, while the browser says it
 * is offline, a click on a link to one of them is taken here (capture phase,
 * before Next's own handler), the address is pushed with `history.pushState`,
 * and the screen is drawn from the route table (`offlineScreens.tsx`). Back and
 * forward (`popstate`) are drawn the same way.
 *
 * Mounted once, over every app screen (`(app)/layout.tsx`), so it outlives the
 * screen it left: a router per trip could not draw Home from one.
 *
 * This is the one place a client screen is drawn offline. No screen and no data
 * handler carries an offline branch of its own: they read through the cache,
 * which answers from the device. Online it renders `children` and does nothing.
 * When the signal returns it `router.replace()`s the address and keeps what it
 * drew on screen until that lands, so the server's version replaces it with no
 * wrong screen between. Not `router.refresh()`: Next's tree is still that of the
 * screen left, and a refresh stores this address's data under it, which Back
 * then shows (KI-2026-12-22-f).
 *
 * Links to the screen already shown (and `#hash` links) are left alone, and a
 * screen is keyed by its path, so `?view=` / `?day=` changes do not remount it.
 * While Next's own screen is up, a change of query only is pushed and nothing is
 * drawn: swapping its tree for the table's would remount it.
 * The tab title is set from the route table; the pages' own `metadata` is not run.
 */
export function OfflineRouter({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const online = useOnline();
  // The address being drawn from the table, or null while Next's own tree is on screen.
  const [drawn, setDrawn] = useState<string | null>(null);
  // True from the navigation being asked for until the server's tree has landed.
  const [settling, setSettling] = useState(false);
  const [navigationPending, startTransition] = useTransition();
  // What was on screen before the event in hand: at `popstate` the address has already moved.
  const shown = useRef({ drawn, pathname: "" });
  const pathname = usePathname();
  shown.current = { drawn, pathname };

  useEffect(() => {
    if (!online) return;
    // A failed load leaves those screens online-only; the next return of signal tries again.
    return whenIdle(() => void loadOfflineScreens().catch(() => undefined));
  }, [online]);

  // Next moved for itself (a route outside the table it could still serve): its tree is the screen now.
  useEffect(() => {
    if (pathname !== window.location.pathname) return;
    setDrawn((at) => (at !== null && new URL(at, window.location.origin).pathname !== pathname ? null : at));
  }, [pathname]);

  useEffect(() => {
    const draw = (url: URL) => (screens?.drawRoute(url) ?? null) !== null;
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
      // Marked: Next puts the tree of the screen it has on the new entry, which is not this address's.
      window.history.pushState(queryOnly ? null : drawnState(), "", next);
      if (queryOnly) return;
      setDrawn(next);
      // Next would have opened it at the top; a `pushState` leaves the last screen's scroll.
      window.scrollTo(0, 0);
    };
    const onPopState = (event: PopStateEvent) => {
      const url = new URL(window.location.href);
      const drawnHere = (event.state as { tcDrawn?: boolean } | null)?.tcDrawn === true;
      if (navigator.onLine) {
        // An entry drawn here carries another screen's tree, which Next would show under this address.
        if (!drawnHere) return;
        event.stopImmediatePropagation();
        router.replace(url.pathname + url.search + url.hash, { scroll: false });
        return;
      }
      if (!draw(url)) return;
      // Between queries of Next's own screen it has the tree already, and drawing one would remount it.
      // Not for an entry drawn here: its tree is another screen's, whatever its path.
      if (!drawnHere && shown.current.drawn === null && url.pathname === shown.current.pathname) return;
      // Next would traverse to the entry and fetch what it lacks, and fall back to a page load.
      event.stopImmediatePropagation();
      // Stopped, so its `usePathname` and query still name the screen left: a replace has it adopt this one.
      // Not with the entry's own tree, which Next would render, fetching what it no longer holds. So the
      // tree is taken off the entry first (`__NA` writes past Next), and Next keeps the one it shows.
      window.history.replaceState({ __NA: true }, "", window.location.href);
      window.history.replaceState(drawnState(), "", window.location.href);
      setDrawn(url.pathname + url.search);
    };
    document.addEventListener("click", onClick, true);
    // Not `window.addEventListener`: when the trip is entered by client navigation Next's listener is
    // already there and would run first.
    const stopTaking = takePopstate(onPopState);
    return () => {
      document.removeEventListener("click", onClick, true);
      stopTaking();
    };
  }, [router]);

  useEffect(() => {
    if (!online || drawn === null || settling) return;
    setSettling(true);
    const { pathname, search, hash } = window.location;
    startTransition(() => router.replace(pathname + search + hash, { scroll: false }));
  }, [online, drawn, settling, router]);

  useEffect(() => {
    if (!settling || navigationPending) return;
    setSettling(false);
    setDrawn(null);
  }, [settling, navigationPending]);

  const route = drawn === null ? null : (screens?.drawRoute(new URL(drawn, window.location.origin)) ?? null);
  const title = route?.title;
  useEffect(() => {
    if (title !== undefined) document.title = title;
  }, [title]);

  return route === null ? children : <Fragment key={route.key}>{route.screen}</Fragment>;
}
