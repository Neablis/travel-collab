"use client";

import { useId, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Heading } from "@/components/ui/heading";
import { Text } from "@/components/ui/text";
import { cn } from "@/lib/cn";
import { HOME_TRIPS_PAGE_SIZE } from "@/lib/homeTripOrder";

// One of Home's trip sections under the hero — coming up, not scheduled, past
// (2026-12-16). Each pages on its own, a small window at a time, so a long
// history of past trips never pushes what is coming off the screen.

/**
 * A titled, paged grid of trip cards. `separated` draws the rule above it that
 * marks a new section; the first section has none.
 */
export function TripSection<T extends { tripId: string }>({
  title,
  trips,
  renderCard,
  separated = false,
  pageSize = HOME_TRIPS_PAGE_SIZE,
  testId,
}: {
  title: string;
  trips: readonly T[];
  renderCard: (trip: T) => ReactNode;
  separated?: boolean;
  pageSize?: number;
  testId: string;
}) {
  const headingId = useId();
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(trips.length / pageSize));
  // A delete can empty the last page: show the one before it rather than nothing.
  const current = Math.min(page, pages - 1);
  const first = current * pageSize;
  const shown = trips.slice(first, first + pageSize);
  const count = `${trips.length} trip${trips.length === 1 ? "" : "s"}`;

  return (
    <section
      aria-labelledby={headingId}
      data-testid={testId}
      className={cn("flex flex-col gap-3", separated && "mt-8 border-t border-hairline pt-6")}
    >
      <div className="flex items-baseline justify-between gap-3">
        <Heading level={3} id={headingId}>
          {title}
        </Heading>
        <Text variant="secondary">{count}</Text>
      </div>
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">{shown.map(renderCard)}</div>
      {pages > 1 && (
        <nav aria-label={`${title} pages`} className="flex items-center justify-between gap-3">
          <Button variant="ghost" size="sm" disabled={current === 0} onClick={() => setPage(current - 1)}>
            Previous
          </Button>
          <Text variant="secondary" className="text-sm" data-testid={`${testId}-range`}>
            {first + 1}–{first + shown.length} of {trips.length}
          </Text>
          <Button variant="ghost" size="sm" disabled={current === pages - 1} onClick={() => setPage(current + 1)}>
            Next
          </Button>
        </nav>
      )}
    </section>
  );
}
