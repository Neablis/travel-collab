"use client";

import { useState } from "react";
import { SCOPE_CATALOGUE, type ApiScope } from "@tc/contracts";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";

// The two pieces Security's lists share (Mitchell, 2026-12-09): **active rows
// only until asked**, and **a long list of permissions cut to its first few**.
// Both lists, API tokens and Connected apps, are a history as much as a list:
// every revoked, expired or disconnected row stays so it can say why it
// stopped, and after a few months those rows outnumbered the live ones. And a
// grant of all eleven scopes joined with commas made the narrow middle column
// of a four-column table the tallest thing on the tab.

/** How many permissions a row names before `+N more`. */
export const SCOPES_SHOWN = 3;

/**
 * *"Read trips, Change trips, Read the Notebook +6 more"*, and the rest on a press.
 *
 * Cut only when it hides two or more: `+1 more` is no shorter than the one it
 * hides. `reach` follows after ` · `, as `reachLine` writes it, so a token's
 * *all trips* is never inside what the cut hides.
 */
export function ScopeSummary({
  scopes,
  empty,
  reach,
}: {
  scopes: readonly ApiScope[];
  /** What a row with no permissions at all says instead. */
  empty: string;
  reach?: string;
}) {
  const [open, setOpen] = useState(false);
  const titles = scopes.map((scope) => SCOPE_CATALOGUE[scope].title);
  const hidden = titles.length - SCOPES_SHOWN;
  const cut = hidden >= 2;
  const shown = cut && !open ? titles.slice(0, SCOPES_SHOWN) : titles;
  return (
    <Text as="span" variant="secondary" className="text-xs text-pretty" data-testid="scope-summary">
      {titles.length === 0 ? empty : shown.join(", ")}
      {cut ? (
        <>
          {" "}
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={open}
            onClick={() => setOpen((was) => !was)}
            // Inline in the sentence it ends: no box, the line's own height.
            className="h-auto px-0 text-xs font-semibold whitespace-nowrap text-ink underline underline-offset-2 hover:bg-transparent"
          >
            {open ? "Show fewer" : `+${hidden} more`}
          </Button>
        </>
      ) : null}
      {reach === undefined ? null : ` · ${reach}`}
    </Text>
  );
}

/**
 * A Security list narrowed to its live rows until the reader asks for the rest.
 *
 * A row revoked or disconnected **here** stays in the narrowed list until the
 * tab is opened again: dropping it from under the press would take the status
 * that says it worked with it, and the focus `ConnectedAppsSection` hands that
 * status.
 */
export function useActiveOnly<T>(items: readonly T[], isLive: (item: T) => boolean, idOf: (item: T) => string) {
  const [showingAll, setShowingAll] = useState(false);
  const [endedHere, setEndedHere] = useState<ReadonlySet<string>>(new Set());
  const listed = items.filter((item) => isLive(item) || endedHere.has(idOf(item)));
  return {
    rows: showingAll ? items : listed,
    showingAll,
    /** Rows the narrowed list leaves out. */
    hidden: items.length - listed.length,
    toggle: () => setShowingAll((was) => !was),
    /** Keep a row in the narrowed list once the reader has ended it here. */
    endedHere: (id: string) => setEndedHere((ids) => new Set(ids).add(id)),
  };
}

/** *Show all (3 inactive)* under a narrowed list, and *Show active only* back; nothing when nothing is left out. */
export function ShowAllToggle({
  showingAll,
  hidden,
  onToggle,
  testId,
}: {
  showingAll: boolean;
  hidden: number;
  onToggle: () => void;
  testId: string;
}) {
  if (hidden === 0) return null;
  return (
    <div>
      <Button variant="ghost" size="sm" onClick={onToggle} data-testid={testId}>
        {showingAll ? "Show active only" : `Show all (${hidden} inactive)`}
      </Button>
    </div>
  );
}
