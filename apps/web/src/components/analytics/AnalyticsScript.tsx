"use client";

import { useEffect, useState } from "react";
import Script from "next/script";
import { doNotTrackIsSet } from "@/lib/analytics";
import { readAnalyticsIdentity, type AnalyticsIdentity } from "@/lib/apiClient";
import { hasSignedInHint } from "@/lib/sessionHint";

// `null` while it is not yet known whether to mount; `"blocked"` under Do Not
// Track or Global Privacy Control; otherwise the identity, or `{}` for anonymous.
type Mount = null | "blocked" | { identity?: AnalyticsIdentity };

// An unreachable identity route costs the visit its name, never its count.
async function identityOrUndefined(): Promise<AnalyticsIdentity | undefined> {
  const result = await readAnalyticsIdentity();
  return result.ok ? (result.value ?? undefined) : undefined;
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
 * pageview already carries its distinct id. **Not verified, and not relied on:**
 * whether the first load after sign-in has the hint yet. The app shell sets it
 * in an effect, and whether that runs before this mount depends on hydration
 * order. Either way a tab that mounted anonymous stays anonymous until its next
 * full load: nothing re-identifies it.
 */
export default function AnalyticsScript({ src, websiteId }: { src: string; websiteId: string }) {
  const [mount, setMount] = useState<Mount>(null);

  useEffect(() => {
    let current = true;
    void (async () => {
      const decided: Mount = doNotTrackIsSet()
        ? "blocked"
        : hasSignedInHint(document.cookie)
          ? { identity: await identityOrUndefined() }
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
