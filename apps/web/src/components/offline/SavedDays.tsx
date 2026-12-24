"use client";

import { useEffect, useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useTimeFormat } from "@/components/account/preferencesContext";
import { Button } from "@/components/ui/button";
import { Heading } from "@/components/ui/heading";
import { Text } from "@/components/ui/text";
import { formatTripDate } from "@/lib/formatDate";
import { formatMoney } from "@/lib/formatMoney";
import type { SavedTrip } from "@/lib/offline/savedTrip";
import { toClockLabel, toClockRange } from "@/lib/time";
import { cn } from "@/lib/cn";
import { MODE_LABEL } from "@/lib/travelMode";

/** The saved trip's days and stops, scrolled to `todayId` while the trip is under way. */
export function SavedDays({ trip, todayId }: { trip: SavedTrip; todayId: string | null }) {
  const { detail, globals } = trip;
  useEffect(() => {
    if (todayId !== null) document.getElementById(`day-${todayId}`)?.scrollIntoView?.({ block: "start" });
  }, [todayId]);
  return (
    <div className="flex flex-col gap-5">
      {detail.days.map((day, index) => {
        const cities = globals?.days.find((d) => d.index === index)?.cities ?? [];
        const title = [day.date === null ? `Day ${index + 1}` : formatTripDate(day.date), ...cities].join(" · ");
        return (
          <section key={day.dayId} id={`day-${day.dayId}`} className="flex flex-col gap-1">
            <Heading level={2}>{day.dayId === todayId ? `${title} (today)` : title}</Heading>
            {day.activityIds.length === 0 ? <Text variant="muted">Nothing planned.</Text> : null}
            <ul className="flex flex-col">
              {day.activityIds.map((id) => {
                const stop = detail.activities[id];
                return stop === undefined ? null : <SavedStop key={id} stop={stop} />;
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

type Place = NonNullable<SavedTrip["detail"]["activities"][string]["location"]>;

/** The street address on one line, in the order it is written; a district or region is part of some addresses. */
function addressOf({ address }: Place): string {
  const { lines = [], dependentLocality, locality, administrativeArea, postalCode } = address ?? {};
  return [...lines, dependentLocality, locality, administrativeArea, postalCode].filter(Boolean).join(", ");
}

/** One stop; it opens in place when there is more to say about it. */
function SavedStop({ stop }: { stop: SavedTrip["detail"]["activities"][string] }) {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const clock = useTimeFormat();
  const booking = stop.booking;
  // The travel leg is read on a transit stop only, as the app does.
  const leg = stop.kind === "transit" ? stop : null;
  const end = leg?.endLocation;
  const facts = [
    stop.location?.name,
    stop.location ? addressOf(stop.location) : null,
    leg?.mode === "flight" && leg.flightNumber ? null : leg?.mode ? MODE_LABEL[leg.mode] : null,
    leg?.flightNumber ? `Flight ${leg.flightNumber}` : null,
    end ? ["To " + end.name, addressOf(end)].filter(Boolean).join(", ") : null,
    stop.timeWindow ? toClockRange(stop.timeWindow.start, stop.timeWindow.end, clock) : null,
    stop.cost ? formatMoney(stop.cost.amountMinor, stop.cost.currency) : null,
    booking?.provider ? `Booked with ${booking.provider}` : null,
    booking?.confirmation ? `Confirmation ${booking.confirmation}` : null,
    booking?.url,
    stop.notes,
  ].filter((fact): fact is string => Boolean(fact));
  const row = (
    <>
      <span className="w-20 shrink-0 text-sm text-slate">{stop.timeWindow ? toClockLabel(stop.timeWindow.start, clock) : ""}</span>
      <span className="min-w-0 flex-1 text-base text-ink">{stop.title}</span>
    </>
  );
  return (
    <li className="border-b border-hairline">
      {facts.length === 0 ? (
        <span className="flex min-h-11 items-center gap-3">{row}</span>
      ) : (
        <Button
          variant="ghost"
          aria-expanded={open}
          aria-controls={open ? panel : undefined}
          onClick={() => setOpen(!open)}
          className="h-auto min-h-11 w-full justify-start gap-3 px-0 text-left font-normal whitespace-normal"
        >
          {row}
          <ChevronDown
            aria-hidden
            data-testid="stop-chevron"
            className={cn("size-4 shrink-0 text-slate transition-transform", open && "rotate-180")}
          />
        </Button>
      )}
      {open ? (
        <ul id={panel} className="flex flex-col gap-1 pb-3 pl-23">
          {facts.map((fact, i) => (
            <li key={i} className="text-sm break-words whitespace-pre-line text-slate">
              {fact}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
