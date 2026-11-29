"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { TabStrip } from "@/components/ui/tab-strip";
import { CONSOLE_TABS, consoleTabHref, type ConsoleTab } from "./consoleTab";

// **A tab click is a navigation, not a client fetch** (M36 D1). The page is a
// server component that reads the Entitlements module directly, so the tab has
// to reach it as a request; `TabStrip` owns no state here, the URL does.

/** The console's Financial · Users · Library · AI models · Personas · Agents · Discover rank · Analytics strip; a pick navigates to `/admin?tab=…`. */
export function ConsoleTabs({ value }: { value: ConsoleTab }) {
  const router = useRouter();
  const box = useRef<HTMLDivElement>(null);
  // Analytics is last, so landing on it at phone width would leave the selected
  // tab beyond the scrolled edge. `inline: nearest` moves only this box, never the page.
  useEffect(() => {
    box.current?.querySelector('[role="tab"][aria-selected="true"]')?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [value]);
  return (
    // Eight tabs are wider than a phone: the strip scrolls inside its own box
    // rather than pushing the page sideways.
    <div ref={box} className="max-w-full overflow-x-auto">
      <TabStrip
        value={value}
        onValueChange={(next) => router.push(consoleTabHref(next))}
        options={CONSOLE_TABS}
        aria-label="Console sections"
      />
    </div>
  );
}
