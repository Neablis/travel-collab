import type { ReactNode } from "react";
import { buttonVariants } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import { Text } from "@/components/ui/text";

// **The Analytics tab** (M65 decisions 8 and 9): Umami's four boards, embedded
// view-only, so what the business does is read in the console it already
// opens. Each board is built by hand in Umami (`docs/ops/analytics.md`); this
// only frames its share link. Nothing in an embed edits anything.
//
// The URLs arrive as a prop, read by the page behind the admin gate: a share
// link is readable by anyone who holds it, so no component reads the variable.
// An unset board says so rather than leaving a blank frame.

/** The four boards, in the order they stack. */
const BOARDS = [
  { id: "growth", title: "Growth" },
  { id: "revenue", title: "Revenue" },
  { id: "library", title: "Library" },
  { id: "search", title: "Search" },
] as const;

type BoardId = (typeof BOARDS)[number]["id"];

/**
 * One framed, view-only panel per Umami board, each with an "Open in Umami"
 * link. A board whose share URL is unset renders a notice instead of an empty
 * frame, so a missing environment variable reads as missing, not as broken.
 */
export function AnalyticsTab({
  urls,
  searchSlot,
}: {
  urls: Record<BoardId, string | null>;
  /** Drawn under the Search board: where Google's side of search joins it (M65 part 6). */
  searchSlot?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-5">
      {BOARDS.map(({ id, title }) => {
        const url = urls[id];
        return (
          <Panel
            key={id}
            title={title}
            aria-label={title}
            actions={
              url === null ? null : (
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={buttonVariants({ variant: "ghost", size: "sm" })}
                >
                  Open in Umami
                </a>
              )
            }
          >
            {url === null ? (
              <Text variant="secondary" className="text-sm">
                Not configured
              </Text>
            ) : (
              <iframe
                src={url}
                title={`${title} board`}
                loading="lazy"
                // Scripts and its own origin, which a board needs to load its numbers;
                // no top navigation, popups or forms, which a view needs none of.
                sandbox="allow-scripts allow-same-origin"
                referrerPolicy="no-referrer"
                // Near a whole screen each (2026-12-16, Mitchell: at 640px a board's
                // numbers started below the frame's fold). A cross-origin frame cannot
                // be sized to what it draws, so it is sized to what a reader sees.
                className="analytics-board-frame w-full rounded-md border border-hairline"
              />
            )}
            {id === "search" && searchSlot}
          </Panel>
        );
      })}
    </div>
  );
}
