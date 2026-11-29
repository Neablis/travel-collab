import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AnalyticsTab } from "./AnalyticsTab";

afterEach(cleanup);

const URLS = {
  growth: "https://stats.example.com/share/a/growth",
  revenue: "https://stats.example.com/share/b/revenue",
  library: "https://stats.example.com/share/c/library",
  search: "https://stats.example.com/share/d/search",
};

const NONE = { growth: null, revenue: null, library: null, search: null };

describe("the Analytics tab", () => {
  it("stacks Growth, Revenue, Library and Search in that order", () => {
    render(<AnalyticsTab urls={URLS} />);
    expect(screen.getAllByRole("heading", { level: 4 }).map((h) => h.textContent)).toEqual([
      "Growth",
      "Revenue",
      "Library",
      "Search",
    ]);
  });

  it("embeds each board's share link, view-only, and links to it in a new tab", () => {
    render(<AnalyticsTab urls={URLS} />);
    for (const [id, title] of [
      ["growth", "Growth"],
      ["revenue", "Revenue"],
      ["library", "Library"],
      ["search", "Search"],
    ] as const) {
      const section = within(screen.getByRole("complementary", { name: title }));
      const frame = section.getByTitle(`${title} board`);
      expect(frame.getAttribute("src"), id).toBe(URLS[id]);
      // The only containment of an embedded third-party page: scripts and its own
      // origin, nothing that navigates or opens, and no Referer carrying the console URL.
      expect(frame.getAttribute("sandbox"), id).toBe("allow-scripts allow-same-origin");
      expect(frame.getAttribute("referrerpolicy"), id).toBe("no-referrer");
      const link = section.getByRole("link", { name: "Open in Umami" });
      expect(link.getAttribute("href"), id).toBe(URLS[id]);
      expect(link.getAttribute("target"), id).toBe("_blank");
      expect(link.getAttribute("rel"), id).toContain("noopener");
    }
  });

  it("says a board with no URL is not configured, without an iframe or a link", () => {
    render(<AnalyticsTab urls={{ ...URLS, revenue: null }} />);
    const revenue = within(screen.getByRole("complementary", { name: "Revenue" }));
    expect(revenue.getByText("Not configured")).toBeTruthy();
    expect(revenue.queryByTitle("Revenue board")).toBeNull();
    expect(revenue.queryByRole("link", { name: "Open in Umami" })).toBeNull();
    expect(within(screen.getByRole("complementary", { name: "Growth" })).queryByText("Not configured")).toBeNull();
  });

  it("renders nothing embeddable when no board is set", () => {
    render(<AnalyticsTab urls={NONE} />);
    expect(screen.getAllByText("Not configured")).toHaveLength(4);
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  });

  it("leaves a slot under Search for what follows it", () => {
    render(<AnalyticsTab urls={URLS} searchSlot={<p>slot content</p>} />);
    const search = within(screen.getByRole("complementary", { name: "Search" }));
    expect(search.getByText("slot content")).toBeTruthy();
    expect(within(screen.getByRole("complementary", { name: "Growth" })).queryByText("slot content")).toBeNull();
  });
});
