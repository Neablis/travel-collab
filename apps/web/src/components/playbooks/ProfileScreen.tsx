"use client";

import Link from "next/link";
import { useCallback } from "react";
import { Card } from "@/components/ui/card";
import { DataText } from "@/components/ui/data-text";
import { EmptyState } from "@/components/ui/empty-state";
import { Heading } from "@/components/ui/heading";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { Text } from "@/components/ui/text";
import { fetchPublicProfile } from "@/lib/apiClient";
import type { PublicProfileResponse } from "@/lib/playbooks";
import { cityPath } from "@/lib/playbookUrls";
import { DiscoverCard } from "./DiscoverCard";
import { LibraryMoved, SyncFailure } from "./ReadStates";
import { useLibraryRead } from "./useLibraryRead";
import type { BackTarget } from "./backLink";

// A public profile (M11b link 8).
//
// **Derived, never authored.** Every number on this page is computed from that
// person's days, so a profile can never disagree with Discover — and the cards
// below ARE Discover cards, produced by the same endpoint and rendered by the
// same component, which is what turns that from a promise into a property.
//
// No bio, no follow, no avatar, and **no public user record**: §15 is explicit
// that a profile answers "is this person worth taking a day from" and nothing
// else. Adding a record to hold a name would be building M17's half of the
// display-name seam here, in the one place the milestone says not to.
//
// Average rating and reviews received are M12 link 5's, and read the same
// `saved_days` counters Discover's cards and sorts do — so the profile's number
// and the cards under it cannot come from two places.

const SKELETON_COUNT = 3;

export function ProfileScreen({ userId, back }: { userId: string; back: BackTarget }) {
  const read = useCallback(() => fetchPublicProfile(userId), [userId]);
  const signature = useCallback(
    (value: PublicProfileResponse) =>
      `${value.author.playbooksShared}:${value.author.adds}:${value.days.map((d) => d.savedDayId).join(",")}`,
    [],
  );
  const feed = useLibraryRead(read, signature);

  return (
    <div className="flex flex-col gap-4">
      <Link href={back.href} className="w-fit text-sm text-slate hover:underline">
        ← {back.label}
      </Link>

      <SyncFailure read={feed} what="this profile" />
      <LibraryMoved read={feed}>
        These numbers changed while you were looking — a day was published, withdrawn or taken.
      </LibraryMoved>

      {/* Gated on `loading`, not on `data === null` alone. A first read that
          FAILS leaves both null and false, and the page used to sit under the
          sync banner pulsing a skeleton at a profile that was never coming
          (CodeRabbit, PR 102) — Discover already gated it this way. */}
      {feed.loading && feed.data === null ? (
        <SkeletonRegion label="Loading this profile" className="flex flex-col gap-4">
          <Skeleton className="h-32 rounded-lg" />
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: SKELETON_COUNT }, (_, i) => (
              <Skeleton key={i} className="h-40 rounded-lg" delay={2} />
            ))}
          </div>
        </SkeletonRegion>
      ) : feed.data === null ? (
        // Nothing ever arrived. The Retry lives in the banner above rather than
        // being duplicated here, so there is one control and not two.
        <EmptyState
          level={2}
          title="This profile did not load"
          body="Retry above, or find their days on Discover."
        />
      ) : (
        <>
          <div>
            {/* The name the ENDPOINT resolved, not a second derivation from
                the id in the URL. `PublicAuthor.displayName` is already
                `displayNameFor`'s answer (server/library/playbooks.ts) — re-deriving it
                here made that field dead on this surface and let the two
                disagree, which they now do on purpose: a profile with zero days
                and zero adds may be a mistyped id and is named neutrally rather
                than as a plausible individual, and only the server can tell
                (KI-2026-09-05-y / F-G05). Still one resolver; this is now
                genuinely its consumer rather than a second call. */}
            <Heading level={1}>{feed.data.author.displayName}</Heading>
            <Text variant="secondary" className="mt-1">
              Every number here is counted from this person&apos;s playbooks, so it says the same thing
              as Discover does.
            </Text>
          </div>

          <Card className="flex flex-wrap gap-6 p-4" data-testid="profile-numbers">
            <Number label="Playbooks shared" value={feed.data.author.playbooksShared} />
            <Number label="Added to trips" value={feed.data.author.adds} />
            {/* An em dash with no reviews, as the design draws it
                (`dc.html:6729`) — never `0.0`, which would read as the lowest
                score there is rather than the absence of one. */}
            <Number
              label="Average rating"
              value={feed.data.author.averageRating === null ? "—" : feed.data.author.averageRating.toFixed(1)}
            />
            <Number label="Reviews received" value={feed.data.author.reviewsReceived} />
            <Number label="Cities" value={feed.data.knows.length} />
          </Card>

          {feed.data.knows.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="knows-cities">
              <Text as="span" variant="muted" className="text-xs">
                Knows
              </Text>
              {feed.data.knows.map((city) => (
                // A way INTO the library rather than a dead end (§15): the chip
                // opens the city's page (SEO pass, D6), or a Discover search for
                // a city whose name has no slug — a link with a real href either
                // way, rather than a filter this page applies to its own list.
                <Link
                  key={city.city}
                  href={cityPath(city.city) ?? `/playbooks?city=${encodeURIComponent(city.city)}`}
                  className="rounded-full border border-hairline bg-surface px-2.5 py-0.5 text-xs font-semibold text-slate hover:bg-moss"
                >
                  {city.city} · {city.days}
                </Link>
              ))}
            </div>
          )}

          {/* The day list is a PAGE of `discoverDays`, and `playbooksShared` counts
              every published day — so when the two disagree the page says which
              one it is showing rather than letting a reader read the card count
              as the total. */}
          {feed.data.days.length < feed.data.author.playbooksShared && (
            <Text variant="muted" className="text-xs" data-testid="profile-day-page">
              Showing the {feed.data.days.length} newest of {feed.data.author.playbooksShared} playbooks
              shared.
            </Text>
          )}

          {feed.data.days.length === 0 ? (
            <EmptyState
              level={2}
              title="No shared days yet"
              body="Days they publish show up here. A private day never does, not even for its author."
            />
          ) : (
            <ul className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3" data-testid="profile-days">
              {feed.data.days.map((day) => (
                <DiscoverCard
                  key={day.savedDayId}
                  day={day}
                  origin={{ from: "profile", profile: userId }}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function Number({ label, value }: { label: string; value: number | string }) {
  return (
    <div data-testid={`profile-number-${label.toLowerCase().replace(/ /g, "-")}`}>
      <DataText size="base" className="block text-ink">
        {value}
      </DataText>
      <Text as="span" variant="muted" className="text-xs uppercase tracking-wide">
        {label}
      </Text>
    </div>
  );
}
