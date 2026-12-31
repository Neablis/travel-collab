"use client";

import { Check, Star, X } from "lucide-react";
import type { ActivityTagDescribed } from "@tc/contracts";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { ACTIVITY_TAG_ICON } from "@/lib/activityTagIcons";
import { tagInkClass } from "@/lib/activityTags";
import { cn } from "@/lib/cn";
import { FILTER_DEFS, type FilterChip, type FilterContext, type FilterState } from "./discoverFilters";

// Discover's filter controls, one set for the desktop panel and the phone's
// sheet, so the two cannot offer different things.
//
// **Plain words, colour only in a tag's icon** (Mitchell, 2026-12-31: "the
// page is for information retrieval, not delight"). The icon and its ink are
// the ones a card's tag chips wear; every "on" state is one neutral look.

const ON = "z-1 border-brand bg-brand-tint font-semibold ring-1 ring-brand ring-inset hover:bg-brand-tint";

/** A tag's icon in its own ink, as its chip on a card draws it. */
function TagIcon({ tag }: { tag: ActivityTagDescribed }) {
  const Icon = ACTIVITY_TAG_ICON[tag];
  return <Icon className={cn("size-4 shrink-0", tagInkClass(tag))} aria-hidden />;
}

/** A named group of options: the heading, how several combine, and the controls. */
export function OptionGroup({
  label,
  hint,
  className,
  children,
}: {
  label: string;
  hint?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div role="group" aria-label={hint === undefined ? label : `${label}, ${hint}`} className={cn("flex flex-col gap-2", className)}>
      <div aria-hidden className="flex items-baseline gap-2">
        <Text as="span" variant="muted" className="font-mono text-sm">
          {label}
        </Text>
        {hint !== undefined && (
          <Text as="span" variant="muted" className="text-sm">
            {hint}
          </Text>
        )}
      </div>
      {children}
    </div>
  );
}

/** One option as a tile: its icon if it has one, its words, and a tick when on. */
export function OptionTile({
  on,
  icon,
  children,
  ...props
}: { on: boolean; icon?: React.ReactNode } & Omit<React.ComponentProps<typeof Button>, "variant" | "size" | "className">) {
  return (
    <Button
      {...props}
      variant="secondary"
      size="touch"
      aria-pressed={on}
      className={cn("justify-start gap-2 border-hairline px-3 text-left font-normal focus-visible:z-1", on && ON)}
    >
      {icon}
      <span className="min-w-0 flex-1">{children}</span>
      {on && <Check className="size-4 shrink-0 text-brand" aria-hidden />}
    </Button>
  );
}

/** The grid tiles sit in: two across on a phone, four in the panel. */
export const TILE_GRID = "grid grid-cols-2 gap-2 md:grid-cols-4";

/** Every filter the context can offer, as controls over the one state. */
export function FilterGroups({
  state,
  ctx,
  testIdPrefix,
  onChange,
}: {
  state: FilterState;
  ctx: FilterContext;
  testIdPrefix: string;
  /** Handed the change, not its result, so two quick presses both land. */
  onChange: (change: (state: FilterState) => FilterState) => void;
}) {
  return (
    <div className="grid gap-5 md:grid-cols-2 md:gap-x-7">
      {FILTER_DEFS.map((def) => {
        const options = def.options(ctx);
        if (options === null) return null;
        const on = def.on(state);
        // Rating and Length share a line; everything else has one to itself.
        const wide = def.layout === "tiles" || def.id === "visibility";
        return (
          <OptionGroup key={def.id} label={def.label} hint={def.hint} className={wide ? "md:col-span-2" : undefined}>
            <div className={def.layout === "tiles" ? TILE_GRID : "flex"}>
              {options.map((option) => {
                const shared = {
                  "data-testid": `${testIdPrefix}-${def.id}-${option.value}`,
                  onClick: () => onChange((prev) => def.press(prev, option.value)),
                };
                const isOn = on.includes(option.value);
                if (def.layout === "tiles") {
                  return (
                    <OptionTile
                      key={option.value}
                      on={isOn}
                      icon={def.id === "tag" ? <TagIcon tag={option.value as ActivityTagDescribed} /> : undefined}
                      {...shared}
                    >
                      {option.label}
                    </OptionTile>
                  );
                }
                return (
                  <Button
                    key={option.value}
                    {...shared}
                    variant="secondary"
                    size="touch"
                    aria-pressed={isOn}
                    aria-label={option.short === undefined ? undefined : option.label}
                    className={cn(
                      "-ml-px min-w-0 flex-1 gap-1 rounded-none px-1 font-normal whitespace-nowrap first:ml-0 focus-visible:z-1 fine:min-h-10 fine:min-w-0",
                      isOn && ON,
                    )}
                  >
                    {option.short ?? option.label}
                    {def.id === "rating" && option.value !== "any" && (
                      <Star className="size-3.5 shrink-0 fill-current" aria-hidden />
                    )}
                  </Button>
                );
              })}
            </div>
          </OptionGroup>
        );
      })}
    </div>
  );
}

/** One answer in the bar: what was asked, and a press that drops only it. */
export function FilterChipButton({ chip, onRemove }: { chip: FilterChip; onRemove: () => void }) {
  return (
    <Button
      variant="secondary"
      size="md"
      aria-label={`Remove ${chip.label}`}
      data-testid={`filter-chip-${chip.def.id}-${chip.value}`}
      className="h-10 shrink-0 rounded-full font-semibold whitespace-nowrap"
      onClick={onRemove}
    >
      {chip.def.id === "tag" && <TagIcon tag={chip.value as ActivityTagDescribed} />}
      {chip.label}
      <X className="size-3.5 shrink-0 text-slate" aria-hidden />
    </Button>
  );
}
