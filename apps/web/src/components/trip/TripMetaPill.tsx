"use client";

import { useEffect, useRef, useState } from "react";
import type { TripCommand, TripDetail } from "@tc/contracts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover } from "@/components/ui/popover";
import { cn } from "@/lib/cn";
import { addDaysIso, parseIsoDateUtc } from "@/lib/dates";
import { formatTripDate, formatTripDateWithYear } from "@/lib/formatDate";
import { chipModel } from "@/lib/dayChips";

/** The three figures Trip settings states under "Trip overview". */
export type TripCounts = { days: number; stops: number; cities: number };

// The pill itself stopped stating these in SPEC §35.3 (see below); Trip
// settings is now their only reader, and the history that follows is why they
// were there first.
//
// Exported because this pill is HIDDEN below 768px now (TripHeader), and the
// same three counts have to stay readable in Trip settings or hiding it would
// silently cost them. Mitchell, Vercel toolbar comment on
// `/trips/:id?lens=Map&view=Calendar` at 411x760: "all three columns from
// share, trip overview to budget are really crowded and ugly on mobile, if we
// hid them here would they still be accessible in trip settings?" — for the
// stop and city counts the honest answer was *no*, nothing in the sheet
// showed them, so they moved there before anything was hidden here.
//
// One rule called twice, not a second derivation in the sheet: `chipModel` is
// where a day's city is decided (it walks that day's activities and resolves
// one city per day), so "how many cities" is only well defined in terms of it.
// A hand-rolled count in SettingsSheet would be free to disagree with the pill
// about the same trip, which is exactly the kind of drift that makes the
// settings copy untrustworthy the first time the two numbers differ.
export function tripCounts(detail: TripDetail): TripCounts {
  const cities = new Set(chipModel(detail).map((d) => d.city).filter((c): c is string => c !== null));
  return {
    days: detail.days.length,
    stops: detail.days.reduce((sum, d) => sum + d.activityIds.length, 0),
    cities: cities.size,
  };
}

/**
 * "Fri, Oct 9 – Fri, Oct 16", or "No dates set".
 *
 * Exported for the same reason `tripCounts` above is: the pill that used to be
 * this string's only reader is hidden below 768px, and SPEC §23 puts the date
 * range back on a phone as its own line under the trip title (`TripHeader`).
 * Lifted out of the pill's body rather than written a second time there —
 * `SettingsSheet`'s `datesLabel` is already a second copy of these three rules
 * (no dates / one date / a range), and a third would be the point at which the
 * header and the sheet start disagreeing about the same trip.
 *
 * Takes the detail, not two dates, because the range is derived from the DAYS:
 * `detail.startDate` is only the fallback for a trip whose days have not been
 * laid out yet.
 *
 * **Why `??` is safe on `days[0]?.date`, which is nullable.** It reads as
 * though an undated day 0 would borrow `startDate` and print a date for a trip
 * that shows none — CodeRabbit read it exactly that way on PR #148. The state
 * is not producible: `deriveDayDates` (`packages/domain/src/trip/dates.ts:86`)
 * returns all-null when `startDate` is null and a date for EVERY day when it is
 * not, so `days[0].date === null` implies `startDate === null` and the fallback
 * yields null either way. The contract says the same
 * (`packages/contracts/src/globals.ts:43` — "the day's date, or nothing if the
 * trip has no start date").
 *
 * Narrowing this to `days.length === 0 ? detail.startDate : …` would be a
 * regression rather than a tightening: in the one case it changes it prints
 * "No dates set" for a trip that HAS a start date, which is what
 * `SettingsSheet`'s `datesLabel` renders as the date. The header and the sheet
 * would then disagree about the same trip — the thing lifting this helper out
 * of the pill was meant to stop.
 */
export function tripDateRange(detail: TripDetail): string {
  const days = detail.days;
  const start = days[0]?.date ?? detail.startDate;
  const end = days[days.length - 1]?.date ?? null;
  if (start === null) return "No dates set";
  if (end === null || end === start) return formatTripDate(start);
  return `${formatTripDate(start)} – ${formatTripDate(end)}`;
}

// A native date input's value is "" or a whole date, but "2027-02-31" still
// passes the contract's shape-only regex, and `parseIsoDateUtc` throws on it
// rather than rolling it over (lib/dates.ts). So "is this a day" is asked of
// the parser that `addDaysIso` below will use, not of a second regex.
function isCalendarDate(value: string): boolean {
  try {
    parseIsoDateUtc(value);
    return true;
  } catch {
    return false;
  }
}

// SPEC §35.3: the pill is the dates and nothing else. The day, stop and city
// counts it used to carry are the Overview's first sentence, so they were said
// twice; `tripCounts` above stays for Trip settings, which still states them.
// No member avatars either — dropped in the 2026-08-30 pass ("Can we drop this
// ownership tile all togther? DA?"); who is on the trip is Travellers' answer.
//
// It is also the way in to moving the trip (M27 D5): a button opening a small
// popover over `SetTripStartDate`, the command Trip settings' Dates row sends.
// Not `TripDateControl` itself — that is the settings version, with its own
// copy and a clear-date ✕. Unlike that control it does NOT commit on change:
// typing a year into Chromium's date input emits a valid day per keystroke
// (0002-…, 0020-…, 0202-…, 2027-…), and each would have been a command moving
// the trip to the year 2 on the way. The edit stays local and commits on
// Enter, on blur, or when the popover closes (Done included). A viewer gets
// the range as plain text: no caret, no popover, and nothing that announces
// itself as a control.
//
// An undated trip still gets the button. "No dates set" is exactly the state
// the popover fixes, so it opens on an empty input rather than withholding the
// one control in the header that can set a date.
//
// And a dated trip can go back. A new trip may be undated, so the header's one
// date control has to be able to take a start date off as well as put one on —
// without it, the only way back was Trip settings' Dates row, which nobody
// looking at this pill would think to open. "Clear date" sends `null` and
// closes; an emptied input does not, because Chromium's date input also reads
// "" while a segment is half-deleted, and that must not wipe the dates on blur.
export function TripMetaPill({
  detail,
  readOnly,
  onCommand,
}: {
  detail: TripDetail;
  readOnly: boolean;
  /** The one command this pill sends — narrowed so it cannot grow a second. */
  onCommand: (command: Extract<TripCommand, { type: "SetTripStartDate" }>) => void;
}) {
  const [open, setOpen] = useState(false);
  const dateRange = tripDateRange(detail);
  const start = detail.startDate ?? "";
  const [pendingStart, setPendingStart] = useState(start);
  // Clicking Done blurs the input first (the popover focuses it on open), so
  // one edit reaches `commitStart` twice before the new start renders back.
  const sent = useRef<string | null>(null);
  // Tabbing from the input to Clear is the user abandoning the edit, not
  // finishing it, so that blur must not commit (see the input's onBlur). A
  // click on Clear never blurs the input at all (its onMouseDown).
  const clearButton = useRef<HTMLButtonElement>(null);
  // Re-seeded whenever the trip's start moves, from here or from anyone else —
  // `TripDateControl`'s reasoning for its own copy: fresher server data beats
  // an unsaved local value.
  useEffect(() => {
    setPendingStart(start);
    sent.current = null;
  }, [start]);

  const body = (
    <>
      <span aria-hidden className="size-2.25 shrink-0 rounded-full bg-brand" />
      <span className="font-mono text-xs text-ink">{dateRange}</span>
    </>
  );
  const shell = "inline-flex items-center gap-2 rounded-full border border-hairline bg-surface py-1.25 pl-3 pr-3.5";

  if (readOnly) return <div className={shell}>{body}</div>;

  const commitStart = () => {
    // Below 1900 is a year still being typed, not a trip anyone is taking.
    if (!isCalendarDate(pendingStart) || Number(pendingStart.slice(0, 4)) < 1900) return;
    if (pendingStart === start || pendingStart === sent.current) return;
    sent.current = pendingStart;
    onCommand({ type: "SetTripStartDate", tripId: detail.tripId, startDate: pendingStart });
  };
  const changeOpen = (next: boolean) => {
    if (!next) commitStart();
    setOpen(next);
  };
  // From the input, not the trip's last day, so the end moves as the date is
  // picked rather than a round-trip later. A trip with no days ends the day it
  // starts.
  const end = isCalendarDate(pendingStart) ? addDaysIso(pendingStart, Math.max(detail.days.length - 1, 0)) : null;
  const inputId = `trip-start-${detail.tripId}`;

  return (
    <Popover
      open={open}
      onOpenChange={changeOpen}
      align="start"
      contentClassName="w-80"
      trigger={
        // `Button` restyled to the pill, the same way `BudgetChip`'s "Set a
        // budget" beside it is: the pill's own shape wins over the variant's
        // height and radius, and the variant keeps the focus ring.
        <Button
          type="button"
          variant="secondary"
          title="Change the start date"
          aria-label={`Trip dates: ${dateRange}. Change the start date`}
          className={cn(shell, "h-auto font-normal hover:border-border-strong hover:bg-surface")}
        >
          {body}
          <svg aria-hidden width="10" height="10" viewBox="0 0 10 6" fill="none" className="shrink-0 text-slate">
            <path d="M1 1.5 5 5 9 1.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </Button>
      }
    >
      <div className="flex flex-col gap-2.5">
        <Label htmlFor={inputId} className="font-semibold text-ink">
          Start date
        </Label>
        <div className="flex flex-wrap items-center gap-2.5">
          <Input
            id={inputId}
            type="date"
            value={pendingStart}
            onChange={(e) => setPendingStart(e.target.value)}
            onBlur={(e) => {
              if (e.relatedTarget !== null && e.relatedTarget === clearButton.current) return;
              commitStart();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitStart();
            }}
            className="w-auto"
          />
          {end !== null && <span className="font-mono text-sm text-slate">{`→ ${formatTripDateWithYear(end)}`}</span>}
        </div>
        {/* No explanatory line under the date (Mitchell, PR #269 preview: "Drop
            the words here, we dont need so much extra text all over the app").
            It said "Every day moves with it. Order, times and notes stay as
            they are." — true, and shown by the end date beside the field
            moving as you pick. */}
        <div className="flex items-center justify-end gap-2">
          {detail.startDate !== null && (
            <Button
              ref={clearButton}
              type="button"
              variant="ghost"
              size="sm"
              className="mr-auto"
              // Pressing Clear must not take focus: Safari and macOS Firefox
              // blur the input to nothing on a button click, which the
              // input's onBlur cannot tell from finishing the edit.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                // `setOpen`, not `changeOpen`: closing through `changeOpen`
                // would run `commitStart` on the edit being thrown away.
                setPendingStart("");
                onCommand({ type: "SetTripStartDate", tripId: detail.tripId, startDate: null });
                setOpen(false);
              }}
            >
              Clear date
            </Button>
          )}
          <Button type="button" variant="secondary" size="sm" onClick={() => changeOpen(false)}>
            Done
          </Button>
        </div>
      </div>
    </Popover>
  );
}
