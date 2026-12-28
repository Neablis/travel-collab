"use client";

import { createContext, useContext } from "react";
import type {
  DistanceUnit,
  PersonColor,
  TimeFormat,
  UpdateUserPreferences,
  UserPreferences,
} from "@tc/contracts";
import type { ApiResult } from "@/lib/apiClient";

// The preferences context and its read hooks, without the provider — and
// without the provider's transport. `PreferencesProvider.tsx` imports the
// typed client (`@/lib/apiClient`), which imports zod and the contracts
// barrel, so any component importing a hook from the provider carried zod
// into its bundle — including the homepage's first load, which reaches
// `useTimeFormat` through `DiscoverCard`, and through `LandingFeaturePanels`
// in its lazy chunk, while no provider is mounted on the landing page at
// all. The hooks below need only
// the context and the storage defaults, so they live here, zod-free, and the
// provider re-exports them for the call sites that already read preferences
// through it.

/**
 * What a signed-out shell, an in-flight first fetch, or a failed read shows.
 *
 * These are the STORAGE defaults restated for the client, and they have to
 * agree with `PREFERENCE_DEFAULTS` in `server/identity/users.ts` and with the columns'
 * own `DEFAULT 'km'` (migration 0015) and `DEFAULT '12h'` (migration 0031).
 * Three copies is one more than anyone wants; the alternative is a client
 * module importing `@/server/*`, which the lint wall forbids, or a default in
 * `packages/contracts`, which would be a storage decision living in a package
 * that deliberately holds none.
 */
const DEFAULTS: UserPreferences = {
  displayName: null,
  homeAirport: null,
  distanceUnit: "km",
  timeFormat: "12h",
  avatar: null,
  color: null,
  publicDisplayName: false,
};

/** What the provider hands its readers. */
type PreferencesValue = {
  preferences: UserPreferences;
  /** False until the first read has come back — the Sheet must not show `null` as "cleared". */
  loaded: boolean;
  /** PATCH, and adopt the server's answer. Resolves; never rejects (apiClient's invariant). */
  save: (patch: UpdateUserPreferences) => Promise<ApiResult<UserPreferences>>;
  /**
   * Whether the account is an operator — NOT a preference, and never written by
   * `save`. It rides in the same response, so it is taken from the same read
   * rather than asked for again (KI-2026-09-14-f). `false` until that read
   * lands and after one that failed; see `useIsAdmin`.
   */
  isAdmin: boolean;
  /**
   * The colour a trip gives this person while `preferences.color` is `null`
   * (`PreferencesResponse.defaultColor`). Not a preference either, and from the
   * same read; `null` until it lands, after one that failed, and from a server
   * older than the field. See `useShownColor`.
   */
  defaultColor: PersonColor | null;
  /**
   * Whether `preferences` is the account's, from a read or a save, rather than
   * `DEFAULTS` standing in for one that failed or was never made. See
   * `usePublishOfferDismissals`.
   */
  known: boolean;
  /** Add one trip to `dismissedPublishOffers`; see `usePublishOfferDismissals`. */
  dismissPublishOffer: (tripId: string) => Promise<ApiResult<UserPreferences>>;
};

const Context = createContext<PreferencesValue | null>(null);

/**
 * For the surface that EDITS preferences. Throws outside a provider, the same
 * contract `useTrip` has: a settings form with nowhere to write is a bug, not a
 * degraded state.
 */
export function useAccountPreferences(): PreferencesValue {
  const value = useContext(Context);
  if (!value) throw new Error("useAccountPreferences outside PreferencesProvider");
  return value;
}

/**
 * For the surfaces that only READ a preference to render something.
 *
 * Tolerates a missing provider and answers the defaults, which is deliberate
 * and is the opposite choice from `useAccountPreferences` above. `MapRail`,
 * `MapFocusCard`, `MapDayStrip` and the account menu are all rendered in unit
 * tests directly, with no shell around them, and throwing would make every one
 * of those tests carry a provider to assert something that has nothing to do
 * with preferences. The fallback is what a brand-new account holds, so the
 * worst case is a label in the wrong unit rather than a lens that will not
 * mount.
 */
export function usePreferences(): UserPreferences {
  return useContext(Context)?.preferences ?? DEFAULTS;
}

/**
 * Whether to offer the operator console (M20 link 7). Advisory, and it decides
 * one link: the console's layout, its page and every admin endpoint answer 404
 * to a non-admin whatever this returns.
 *
 * `false` outside a provider, before the read lands, and after one that failed
 * — a menu item that fails to appear costs an operator one typed URL, and one
 * that appears wrongly is a 404 nobody expected.
 */
export function useIsAdmin(): boolean {
  return useContext(Context)?.isAdmin ?? false;
}

/**
 * The colour this person's own chip draws on Account and in the header: the
 * one they chose, or the one a trip derives for them (M38). Never a guess on
 * the client — the derivation is the domain's, and the server sends it. `null`
 * (the chip's slate) only while neither is known.
 */
export function useShownColor(): PersonColor | null {
  const value = useContext(Context);
  return value?.preferences.color ?? value?.defaultColor ?? null;
}

/**
 * The trips whose publish-as-a-Playbook offer this person dismissed (M50
 * decision 7), and how to dismiss one more. Stored on the account, so a
 * dismissal on the phone holds on the laptop.
 *
 * `null` outside a provider, until the first read lands, and after one that
 * failed: without the list the offer cannot know whether it was already
 * dismissed, and showing it again to someone who said no is the worse mistake.
 * Nor can a Dismiss be offered then, since it would store a list of one in
 * place of the one it could not read.
 */
export function usePublishOfferDismissals(): {
  dismissed: readonly string[];
  dismiss: (tripId: string) => Promise<ApiResult<UserPreferences>>;
} | null {
  const value = useContext(Context);
  if (value === null || !value.known) return null;
  return { dismissed: value.preferences.dismissedPublishOffers ?? [], dismiss: value.dismissPublishOffer };
}

/** The common case, named for what the call sites are asking. */
export function useDistanceUnit(): DistanceUnit {
  return usePreferences().distanceUnit;
}

/**
 * The clock this person reads times in, for `toClockLabel` / `toClockRange`.
 * `"12h"` outside a provider, which is what a signed-out reader of a shared
 * trip or day should see anyway: the design's clock, and every account's
 * default.
 */
export function useTimeFormat(): TimeFormat {
  return usePreferences().timeFormat;
}

/**
 * The context and the defaults, for the provider only. Anything else reads
 * through the hooks above, never this directly.
 */
export { Context, DEFAULTS };
