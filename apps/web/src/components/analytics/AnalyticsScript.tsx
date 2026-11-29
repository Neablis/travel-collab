"use client";

import { useEffect, useState } from "react";
import Script from "next/script";
import { doNotTrackIsSet } from "@/lib/analytics";
import { hasSignedInHint } from "@/lib/sessionHint";

interface Identity {
  distinctId: string;
  identity: Record<string, string>;
}

// `null` while it is not yet known whether to mount; `"blocked"` under Do Not
// Track or Global Privacy Control; otherwise the identity, or `{}` for anonymous.
type Mount = null | "blocked" | { identity?: Identity };

async function readIdentity(): Promise<Identity | undefined> {
  try {
    // A bare fetch on purpose: this is not an API call whose failure a screen
    // reports; the one answer to any failure is "anonymous", which the apiClient
    // helpers' result type would only wrap.
    // eslint-disable-next-line no-restricted-globals -- see above
    const response = await fetch("/api/analytics/identity", { credentials: "same-origin" });
    if (response.status !== 200) return undefined;
    return (await response.json()) as Identity;
  } catch {
    // An unreachable identity route costs the visit its name, never its count.
    return undefined;
  }
}

/**
 * Mounts Umami's script, from our own origin (M65 decision 11), unless this
 * browser sets Do Not Track or Global Privacy Control, in which case it mounts
 * nothing and asks for nothing (decision 13). Umami's `data-do-not-track` reads
 * Do Not Track only, so the check is ours and runs before the script exists;
 * the attribute stays as a second lock.
 *
 * It is a client component, and decides after mount, because the pages around
 * it are static (ADR-078) and cannot read the session or the browser. A browser
 * with the signed-in hint asks `/api/analytics/identity` first, so the first
 * pageview already carries its distinct id; the first load after sign-in has no
 * hint yet (the app shell sets it after hydration) and counts anonymously, which
 * Umami claims on the next load.
 */
export default function AnalyticsScript({ src, websiteId }: { src: string; websiteId: string }) {
  const [mount, setMount] = useState<Mount>(null);

  useEffect(() => {
    let current = true;
    void (async () => {
      const decided: Mount = doNotTrackIsSet()
        ? "blocked"
        : hasSignedInHint(document.cookie)
          ? { identity: await readIdentity() }
          : {};
      if (current) setMount(decided);
    })();
    return () => {
      current = false;
    };
  }, []);

  if (mount === null || mount === "blocked") return null;
  const { identity } = mount;
  return (
    <Script
      defer
      src={src}
      data-website-id={websiteId}
      data-host-url={window.location.origin}
      data-do-not-track="true"
      {...(identity ? { "data-distinct-id": identity.distinctId } : {})}
      strategy="afterInteractive"
      onLoad={() => {
        // The attribute names the visitor; this adds what Umami may split reports by.
        if (identity) window.umami?.identify(identity.distinctId, identity.identity);
      }}
    />
  );
}
