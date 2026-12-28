"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  MAX_DISMISSED_PUBLISH_OFFERS,
  type PersonColor,
  type UpdateUserPreferences,
  type UserPreferences,
} from "@tc/contracts";
import { fetchPreferences, updatePreferences, type AccountPreferencesRead } from "@/lib/apiClient";
import { Context, DEFAULTS } from "./preferencesContext";

// The read hooks live in `./preferencesContext`, zod-free, and are
// re-exported here so the call sites that already read preferences through
// this module keep working. The homepage's first load imports them from
// there directly, without this file's typed-client import — see that file.
export {
  useAccountPreferences,
  useDistanceUnit,
  useIsAdmin,
  usePreferences,
  usePublishOfferDismissals,
  useShownColor,
  useTimeFormat,
} from "./preferencesContext";

/**
 * Account preferences, resolved once per authenticated shell and shared by
 * everything that reads them (M17).
 *
 * **Not the session token.** Sessions are JWT-only (ADR-025, `authConfig.ts`'s
 * `jwt`/`session` callbacks), and a JWT is only rewritten on sign-in — so a
 * preference carried in the token would go stale the moment somebody changed
 * it and stay stale until they next signed in. That is the wrong shape for a
 * setting whose whole point is that it takes effect now.
 *
 * **Served by the `(app)` layout, fetched here otherwise.** That layout reads
 * the answer `GET /api/account/preferences` gives (`server/identity/accountPreferences.ts`)
 * beside the plan, under its lint-wall exemption, and hands it over as
 * `initialRead`; given one, there is no mount fetch. That fetch was the trip
 * page's first API request after the document. Without one — the layout's read
 * failed, or the mount point serves nothing (the operator console's layout) —
 * the provider fetches through the typed client, as it did since M17. Either
 * way no client component imports `src/server` (ADR-019); only the transport
 * differs.
 *
 * Mounted in `(app)/layout.tsx` so the header's account menu and the trip
 * page's map are inside ONE provider: the Sheet writes and the map rail's
 * labels re-render from the same state, with no reload and no second fetch.
 * Same reasoning as `SaveLightProvider` sitting above both the header and the
 * trip it reads from.
 */

export function PreferencesProvider({
  children,
  noSessionCookie = false,
  initialRead,
}: {
  children: React.ReactNode;
  /**
   * The read the server already made for this page, in place of the mount
   * fetch. Taken once, as initial state: a later render's value is not
   * adopted, because a `save` that has landed since is newer than it.
   */
  initialRead?: AccountPreferencesRead;
  /**
   * The layout saw no session cookie (`lib/sessionHint.ts`): a reader with no
   * account, whose read could only 401 (ADR-061's public playbooks). Defaults,
   * marked loaded, and no request.
   */
  noSessionCookie?: boolean;
}) {
  const [preferences, setPreferences] = useState<UserPreferences>(initialRead?.preferences ?? DEFAULTS);
  const [isAdmin, setIsAdmin] = useState(initialRead?.isAdmin ?? false);
  const [defaultColor, setDefaultColor] = useState<PersonColor | null>(initialRead?.defaultColor ?? null);
  const [loaded, setLoaded] = useState(noSessionCookie || initialRead !== undefined);
  const [known, setKnown] = useState(initialRead !== undefined);
  // Settled at mount, like the state above. Re-derived per render, a read that
  // arrives later (a `router.refresh()` while the provider's own fetch is in
  // flight) would flip it, cancel that fetch, and leave the defaults in place.
  const [served] = useState(initialRead !== undefined);

  useEffect(() => {
    if (noSessionCookie || served) return;
    let cancelled = false;
    void fetchPreferences().then((result) => {
      if (cancelled) return;
      // A failure leaves the defaults in place and still marks the read done.
      // Everything downstream is display: a distance rendered in kilometres
      // because the preference could not be read is a smaller wrong than a map
      // rail that never shows a total. `isAdmin` stays `false` on failure for
      // the reason `useIsAdmin` gives.
      if (result.ok) {
        setPreferences(result.value.preferences);
        setIsAdmin(result.value.isAdmin);
        setDefaultColor(result.value.defaultColor);
        setKnown(true);
      }
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [noSessionCookie, served]);

  // Monotonic, and the only reason it exists is the race below. A ref rather
  // than state: it must be read and written synchronously within one `save`
  // call, and a re-render is exactly what it must NOT cause.
  const lastAdopted = useRef(0);
  const issued = useRef(0);

  const save = useCallback(async (patch: UpdateUserPreferences) => {
    const seq = ++issued.current;
    const result = await updatePreferences(patch);

    // **Adopt only if no newer save has already landed.** Two saves can be in
    // flight at once — the Sheet commits a name on blur while the same click
    // flips the distance unit — and every response carries the WHOLE
    // preferences object, not a patch. So an older response arriving second
    // would reinstate the values it was built from and silently undo the newer
    // save, on screen and in the map labels, until the next reload. Ordering by
    // arrival is the bug; ordering by issue is the fix. Found by review on
    // pull request 112.
    //
    // The request itself is never cancelled: it is a legitimate write and the
    // server has already applied it. What is discarded is only its stale view
    // of the world.
    if (result.ok && seq > lastAdopted.current) {
      lastAdopted.current = seq;
      // The SERVER's answer, not the patch: `homeAirport` is normalized there
      // (trim + uppercase), so adopting what was sent would leave "sfo" on
      // screen until the next reload and make the client look like it had
      // disagreed.
      setPreferences(result.value);
      setKnown(true);
    }
    return result;
  }, []);

  // Every trip dismissed since mount. A Dismiss sends the whole list, built
  // from the last adopted answer, and that answer lags any save still in
  // flight: two quick Dismisses would each send the stored list plus their
  // own trip, and the second would store without the first. Carried into
  // every later patch, an earlier dismissal survives whichever answer lands.
  const dismissedHere = useRef<string[]>([]);
  // **One dismissal save at a time** (KI-2026-10-19-k). A failed one keeps its
  // offer up with the error, and is dropped from `dismissedHere` so the next
  // trip's save does not store it and make the offer vanish unasked. That only
  // holds if the next save is BUILT after the failure is known: sent at once,
  // it already carried the trip. So each waits for the one before it.
  const dismissalQueue = useRef<Promise<unknown>>(Promise.resolve());
  const stored = preferences.dismissedPublishOffers;
  const dismissPublishOffer = useCallback(
    (tripId: string) => {
      const run = dismissalQueue.current.then(async () => {
        dismissedHere.current = [...dismissedHere.current, tripId];
        const all = [...new Set([...(stored ?? []), ...dismissedHere.current])];
        // Oldest first, so a full list loses the trip dismissed longest ago.
        const result = await save({ dismissedPublishOffers: all.slice(-MAX_DISMISSED_PUBLISH_OFFERS) });
        if (!result.ok) dismissedHere.current = dismissedHere.current.filter((id) => id !== tripId);
        return result;
      });
      // `save` resolves and never rejects, so the queue cannot jam on a failure.
      dismissalQueue.current = run;
      return run;
    },
    [save, stored],
  );

  const value = useMemo(
    () => ({ preferences, loaded, save, isAdmin, defaultColor, known, dismissPublishOffer }),
    [preferences, loaded, save, isAdmin, defaultColor, known, dismissPublishOffer],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
