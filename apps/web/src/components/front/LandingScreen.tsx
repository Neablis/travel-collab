import Link from "next/link";
import { TrackedLink } from "@/components/analytics/TrackedLink";
import { PhoneFrontDoor } from "@/components/front/PhoneFrontDoor";
import { buttonVariants } from "@/components/ui/button";
import { Heading } from "@/components/ui/heading";
import { Text } from "@/components/ui/text";
import { DataText } from "@/components/ui/data-text";
import { FrontDoorHeader } from "@/components/front/FrontDoorHeader";
import { LandingPricing } from "@/components/front/LandingPricing";
import { LandingSea } from "@/components/front/LandingSea";
import { LandingSeaFirstScreen } from "@/components/front/LandingSeaFirstScreen";
import { LeaveLandingIfSignedIn } from "@/components/front/LeaveLandingIfSignedIn";
import { DEMO_PATH } from "@/lib/demoTrip";
import { cn } from "@/lib/cn";

// The words are Mitchell's retro of 2026-09-28
// (`docs/design-feedback/2026-09-28-landing-retro-copy.md`, DRIFT D21): it
// sells the feeling of a day worth reliving and lets the mechanics ride
// along. The ground they sit on is M51's sea of notebooks (`LandingSea.tsx`).
//
// SPEC §14's copy rules hold: no "free", no "open source", no "no credit
// card" — Caesura is a product for groups, not a tool. The retro briefly put
// "Free during early access" under the hero and the closing CTA; Mitchell took
// it back out on the preview (2026-09-28): "there will always be a free" tier,
// so a line implying free ends with early access promised the wrong thing.
// And no exclamation mark anywhere (M51 decision 6: *"makes user feel like its
// a scam"*). `LandingScreen.test.tsx` guards them.
//
// The page runs on nothing (SPEC §14): no session, no fetch, no backend, every
// value a committed snapshot. A data-model change must never be able to break
// the front door.

// The phone has its own front door (`PhoneFrontDoor`): the same sea on two
// columns in its own scroller, not this page at a narrower width. Both are
// rendered and the breakpoint picks one.
//
// **CSS, not `useIsPhone`.** This is the first paint of the first page an
// unauthenticated visitor sees, and `useIsPhone` starts `false` on the server
// and corrects in an effect: a JS-gated switch would render the desktop page at
// 390px for one paint on every cold load, which is the one place in the product
// where a flash is most visible and least forgivable.
//
// **The cost, stated honestly: both trees are in the DOM, and they DO share
// names** — the headline, "Start a trip" and "Look around a real trip" all
// appear twice. That is not an accessibility problem, because `hidden`
// resolves to `display: none` and a `display: none` subtree is not in the
// accessibility tree at all: a real browser at either width exposes exactly
// one. It IS a test problem, because jsdom applies no media queries and sees
// both — so the tests scope themselves to one tree by testid rather than
// querying the screen.
/** The landing page at `/`: the desktop sea and the phone front door, one shown per breakpoint. */
export function LandingScreen() {
  return (
    <>
      <LeaveLandingIfSignedIn />
      <PhoneFrontDoor />
      <div data-testid="desktop-landing" className="hidden min-h-screen flex-col bg-paper text-ink md:flex">
      <FrontDoorHeader
        actions={
          <>
            {/* The playbook library is open without an account (ADR-061), so
                the front door links it: a visitor can browse real days before
                deciding to sign up. A plain link, so SPEC §14's "this page
                fetches nothing" still holds. */}
            <Link
              href="/playbooks"
              prefetch={false}
              className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "no-underline")}
            >
              Playbooks
            </Link>
            <Link href="#pricing" className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "no-underline")}>
              Pricing
            </Link>
            <Link
              href="/signin"
              prefetch={false}
              className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "no-underline")}
            >
              Sign in
            </Link>
            <TrackedLink
              where="landing-header"
              href="/signup"
              prefetch={false}
              className={cn(buttonVariants({ variant: "primary", size: "sm" }), "no-underline")}
            >
              Start a trip
            </TrackedLink>
          </>
        }
      />

      <main className="flex flex-1 flex-col">
        <LandingSea
          // Server-rendered, so the first screen's cells are in the HTML
          // and are never hydrated: the sea takes them as a prop rather
          // than rendering them from its client tree. The cards inside
          // still hydrate as client leaves; only the shells do not.
          firstScreen={<LandingSeaFirstScreen />}
          // The first screen's middle cell, on paper over a sea that is all
          // colour: the cards behind are the noise, the headline the one
          // quiet thing. It fills the cell the grid gives it.
          hero={
            <div className="flex flex-col gap-5.5">
              <DataText size="xs" className="text-2xs tracking-widest uppercase">
                Days worth reliving
              </DataText>

              <Heading level={1} className="text-5xl text-pretty">
                Plan the trip together.
              </Heading>

              <Text as="p" variant="secondary" className="max-w-prose text-md text-pretty">
                Caesura is a trip planner built on playbooks: real days from real trips, saved by the people
                who lived them. Borrow a perfect day in Kyoto, plan the rest with your group, and relive it
                all when you&rsquo;re home.
              </Text>

              <div className="flex flex-wrap items-center gap-2.5 pt-0.5">
                {/* No prefetch: `/signup` pulls zod and the auth screen's
                    chunks into this page's load window (its auth copy imports
                    `@tc/contracts`), and the hero's paint is what the
                    simulated LCP waits on. The form is a fresh navigation
                    either way, so the click pays the fetch instead. */}
                <TrackedLink
                  where="landing-hero"
                  href="/signup"
                  prefetch={false}
                  className={cn(buttonVariants({ variant: "primary" }), "no-underline")}
                >
                  Start a trip
                </TrackedLink>
                {/* A plain link, not a fetch: `/demo` picks a demo, and each
                    `/demo/<slug>` is the real trip board, read-only, folded in
                    memory (ADR-031), so it works on every deploy and a fresh
                    clone, and a data-model change still cannot break the
                    front door. */}
                <TrackedLink
                  where="landing-demo"
                  href={DEMO_PATH}
                  className={cn(buttonVariants({ variant: "secondary" }), "no-underline")}
                >
                  Look around a real trip
                </TrackedLink>
              </div>

              <Text as="p" variant="muted">
                Invite the group with a link, nothing to install.
              </Text>
            </div>
          }
          // Second to last, so its prices sit just above the ask (M51
          // decision 10). The `pricing` id lives here and only here; the
          // phone front door scrolls to its own copy itself.
          pricing={<LandingPricing id="pricing" />}
          // **The closing cell**, the page's last: the full width of the
          // grid and the two ways in (Mitchell, on C2: *"the last page should
          // be the CTA to signup/find a day to start with"*), laid as the
          // prototype's last cell: the ask large and left, over its buttons.
          closing={
            <section aria-labelledby="landing-closing" className="flex min-w-0 flex-col justify-center gap-7 px-7">
              <Heading level={2} id="landing-closing" className="text-4xl text-pretty">
                Start the plan, then bring everyone.
              </Heading>

              <div className="flex flex-wrap items-center gap-2.5">
                <TrackedLink
                  where="landing-closing"
                  href="/signup"
                  prefetch={false}
                  className={cn(buttonVariants({ variant: "primary" }), "no-underline")}
                >
                  Start a trip
                </TrackedLink>
                <TrackedLink
                  where="landing-closing-playbooks"
                  href="/playbooks"
                  prefetch={false}
                  className={cn(buttonVariants({ variant: "secondary" }), "no-underline")}
                >
                  Find a day to start with
                </TrackedLink>
              </div>
            </section>
          }
        />
      </main>

      {/* Minimal and boring on purpose. Privacy and Terms are plain text, not
          links, until those pages exist — a footer link that 404s is worse
          than no link. Developers is a link because `/developers` exists: it
          is where a person setting up an agent learns how to get a token. */}
      <footer className="border-t border-hairline">
        <div className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 px-7 py-6">
          <Text as="span" variant="muted">&copy; 2026 Caesura</Text>
          <Text as="span" variant="muted" aria-hidden>&middot;</Text>
          <Text as="span" variant="muted">Privacy</Text>
          <Text as="span" variant="muted" aria-hidden>&middot;</Text>
          <Text as="span" variant="muted">Terms</Text>
          <Text as="span" variant="muted" aria-hidden>&middot;</Text>
          <Link href="/developers" prefetch={false} className="text-xs text-slate">
            Developers
          </Link>
          <Text as="span" variant="muted" aria-hidden>&middot;</Text>
          <Link href="/ai" prefetch={false} className="text-xs text-slate">
            AI
          </Link>
          <Text as="span" variant="muted" aria-hidden>&middot;</Text>
          <Link href="/security" prefetch={false} className="text-xs text-slate">
            Security
          </Link>
          <Text as="span" variant="muted" aria-hidden>&middot;</Text>
          <a href="mailto:mitchell@demarcosoftware.com" className="text-xs text-slate">
            mitchell@demarcosoftware.com
          </a>
        </div>
      </footer>
      </div>
    </>
  );
}
