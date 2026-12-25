"use client";

import { useEffect } from "react";
import { offlineStatus } from "@/lib/offline/status";

/**
 * **A link tapped with no signal leaves the page where it is** (M70 D16,
 * ADR-100 decision 6). Next would fail to fetch the screen and fall back to a
 * page load, which the worker answers with the saved trip: a switch nobody asked
 * for. The click is taken here (capture phase, before Next's own handler) and
 * the offline bar says it needs a connection.
 *
 * A link that changes only the query of the screen shown (`?view=`, `?day=`) is
 * pushed, which Next reads without fetching. Back and moves made in code are not
 * held. Mounted once, over every app screen (`(app)/layout.tsx`).
 */
export function OfflineLinks() {
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (navigator.onLine || event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!(link instanceof HTMLAnchorElement) || link.hasAttribute("download")) return;
      if (link.target !== "" && link.target !== "_self") return;
      const url = new URL(link.href, window.location.href);
      // `mailto:` and `tel:` work with no signal; the saved page is what the worker keeps.
      if (!url.protocol.startsWith("http") || url.pathname === "/offline-trip") return;
      const samePath = url.origin === window.location.origin && url.pathname === window.location.pathname;
      // A fragment link scrolls the screen already shown.
      if (samePath && url.search === window.location.search && url.hash !== "") return;
      event.preventDefault();
      // Next's Link handler sits below this on the way down; it would push and fetch.
      event.stopPropagation();
      if (!samePath) return offlineStatus.setHeld(true);
      if (url.search !== window.location.search) window.history.pushState(null, "", url.pathname + url.search);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);
  return null;
}
