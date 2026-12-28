import { Suspense } from "react";
import type { Entitlement } from "@tc/contracts";
import { AppHeader } from "@/components/AppHeader";
import { CommandPalette } from "@/components/palette/CommandPalette";
import { RouteViewTransition } from "@/components/RouteViewTransition";
import { PhoneTabBar, PhoneTabBarFallback } from "@/components/nav/PhoneTabBar";
import { DeviceCopy } from "@/components/offline/DeviceCopy";
import { OfflineBar } from "@/components/offline/OfflineBar";
import { OfflineLinks } from "@/components/offline/OfflineLinks";
import { KeepSavedTrip } from "@/components/offline/SavedStatus";
import { PreferencesProvider } from "@/components/account/PreferencesProvider";
import { type SessionUser, SessionUserProvider } from "@/components/account/useSessionUser";
import type { AccountPreferencesRead } from "@/lib/apiClient";
import { ServedEntitlementsProvider } from "@/lib/useAiEntitled";

/** What a layout read about the reader on the server, for the shell to start from. See `server/identity/servedSession.ts`. */
export type ServedSession = {
  user: SessionUser | null | undefined;
  entitlements: Entitlement[] | null;
  preferences: AccountPreferencesRead | undefined;
};

// The app chrome belongs to the app's surfaces, not to every route. The
// front door — /, /signin, /signup — draws its own header
// (FrontDoorHeader), so AppHeader moved out of the root layout and into this
// group's layout when M15 split the shell.
//
// M17: account preferences wrap BOTH halves, for the reason SaveLightProvider
// sits above the header in the root layout — the account settings Sheet lives
// in the header's avatar menu and the distances it changes are rendered in the
// page below it, so one provider over both is what lets a switch to Miles
// re-render the map rail without a reload. A client provider here does not make
// this layout a client component — `children` arrives as an already-rendered
// server tree. **Their first read is served from here too** (below), so the
// provider no longer asks `/api/account/preferences` after hydration; it was
// the trip page's first API request after the document.
//
// ADR-061: the session wraps everything, preferences included, for the same
// one-read reason. The header, the phone tab bar and the playbook screens all
// branch on who is reading — the playbooks are open to a reader with no
// account — and one `SessionUserProvider` is what keeps them asking once and
// agreeing on the answer. See `useSessionUser`.
//
// Three layouts draw it: `(app)/layout.tsx` and the public library's live
// copy (`app/playbooks/live/layout.tsx`), both from the request's session, and
// the library's cached copy (`app/playbooks/[copy]/layout.tsx`) with no session
// read at all — `noSessionCookie` and nothing served, exactly what a reader
// with no cookie was drawn before the library moved out of `(app)`.
/** The app's chrome — header, ⌘K, phone tab bar — under the session, plan and preferences providers. */
export function AppShell({
  noSessionCookie,
  served,
  children,
}: {
  noSessionCookie: boolean;
  served: ServedSession | null;
  children: React.ReactNode;
}) {
  return (
    <SessionUserProvider noSessionCookie={noSessionCookie} initialUser={served?.user}>
      <ServedEntitlementsProvider entitlements={served?.entitlements ?? null}>
        <PreferencesProvider noSessionCookie={noSessionCookie} initialRead={served?.preferences}>
          {/* Decision 18 (ADR-082 §3): a route change cross-fades the page
              below, and the header and the tab bar are named out of it so
              they hold still (`globals.css` gives both names no animation).
              Each is its own boundary, too, so a header that redraws its
              active link is that boundary's change and not the page's. Only
              a change of path animates (`RouteViewTransition`). */}
          <RouteViewTransition name="app-header">
            <AppHeader />
          </RouteViewTransition>
          {/* The copy of trips kept on this device opens here, once the session names the
              account, and the bar that says it is being shown sits under the header: both
              are the shell's, so no screen carries offline code of its own (ADR-098). The
              notebook index draws no trip header, which is why the bar is not the header's. */}
          <DeviceCopy />
          {/* Saves the one trip the device keeps, from any screen (ADR-100 decision 7). */}
          <KeepSavedTrip />
          <OfflineBar />
          {/* With no signal a link to another screen is held, on every screen that draws the bar. */}
          <OfflineLinks />
          {/* ⌘K, from every app page (M41 D9). The page below registers what it offers. */}
          <CommandPalette />
          {/* `.phone-tab-bar-inset` (globals.css) keeps the page's last row clear
              of the fixed tab bar below, and is 0px at >=768px where the bar is
              not rendered. The wrapper exists only to own that padding: the bar
              and `children` are siblings, so there is nowhere else to hang a
              reservation that applies to the content and not to the bar itself. */}
          <div className="phone-tab-bar-inset">
            <RouteViewTransition>{children}</RouteViewTransition>
          </div>
          {/* The bar spans exactly the app's routes, which is what this
              layout wraps — so this is the mount point, and mounting it here rather
              than per-page is also what stops it remounting (and losing nothing,
              since it holds no state) as you move between them. Below 768px only;
              it hides itself with `md:hidden`.

              What it RENDERS is scoped, not fixed: SPEC §22 gives the trip's three
              views inside a trip and the account pair everywhere else. See
              `tabsForScope`. Do not assume a stable five-slot bar here — that was
              the earlier §16 shape and it is gone. A reader with no account gets
              no account pair at all (ADR-061): it hides itself once the session
              says signed out, so the fallback below, which cannot know, still
              draws it for the first paint.

              The Suspense boundary is Next's requirement, not a loading state:
              the bar reads `useSearchParams()` (the `?lens=` half of "which tab
              is this"), and an unwrapped `useSearchParams` in a *layout* opts
              every route under it out of static rendering — including the two
              that have no dynamic API of their own (`/playbooks`,
              `/playbooks/board`). The boundary keeps that cost on the bar.

              The fallback is a REAL bar, not `null`. Next satisfies the bailout by
              rendering this fallback on the server and the component on the
              client, so `null` left the bar out of first-paint HTML entirely while
              `.phone-tab-bar-inset` above was already reserving its height — an
              83px gap with no navigation in it, on exactly the surface that has
              nowhere else to navigate from. `PhoneTabBarFallback` renders the same
              five tabs from `usePathname()` alone, which triggers no bailout.
              Copilot caught this on PR 143. */}
          <RouteViewTransition name="phone-tab-bar">
            <Suspense fallback={<PhoneTabBarFallback />}>
              <PhoneTabBar />
            </Suspense>
          </RouteViewTransition>
        </PreferencesProvider>
      </ServedEntitlementsProvider>
    </SessionUserProvider>
  );
}
