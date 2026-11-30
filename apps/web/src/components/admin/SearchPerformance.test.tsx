import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SearchPerformance as Report } from "@/lib/adminSearchPerformance";
import SearchPerformance from "./SearchPerformance";

afterEach(cleanup);

const totals = (clicks: number, position = 5) => ({ clicks, impressions: clicks * 20, ctr: 0.05, position });

const READY: Report = {
  unavailable: false,
  current: { start: "2026-11-01", end: "2026-11-28", totals: totals(120, 4.2) },
  previous: { start: "2026-10-04", end: "2026-10-31", totals: totals(100, 5.2) },
  weekly: [
    { week: "2026-11-09", clicks: 20, impressions: 400 },
    { week: "2026-11-16", clicks: 30, impressions: 600 },
  ],
  markers: [{ date: "2026-11-12", note: "Add Kyoto tag pages" }],
  queries: [{ query: "kyoto food", ...totals(40) }],
  pages: [{ page: "https://caesura.today/playbooks/city/kyoto", ...totals(60) }],
  kinds: [{ kind: "city", label: "City", pages: 12, ...totals(60) }],
  kindsTruncated: false,
};

describe("SearchPerformance", () => {
  it("says Search Console is unavailable, and draws nothing else", () => {
    render(<SearchPerformance report={{ unavailable: true }} />);
    const section = within(screen.getByRole("region", { name: "Search performance" }));
    expect(section.getByText("Search Console unavailable")).toBeTruthy();
    expect(section.queryByTestId("search-figures")).toBeNull();
  });

  it("shows each figure against the prior 28 days, with queries, pages and kinds", () => {
    render(<SearchPerformance report={READY} />);
    const figures = within(screen.getByTestId("search-figures"));
    expect(figures.getByText("120")).toBeTruthy();
    expect(figures.getByText("+20.0% vs 100")).toBeTruthy();
    expect(figures.getByText("−1.0 places vs 5.2")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Top queries" })).getByText("kyoto food")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Top pages" })).getByText("/playbooks/city/kyoto")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Pages by kind" })).getByText("City (12 pages)")).toBeTruthy();
  });

  it("lists the SEO release markers that fall inside the drawn weeks", () => {
    render(<SearchPerformance report={READY} />);
    expect(within(screen.getByRole("list", { name: "SEO releases" })).getByText("12 Nov · Add Kyoto tag pages")).toBeTruthy();
  });

  // A truncated cell hides the rest of a long query or path; the title is how an operator reads it.
  it("titles each name cell with its full text", () => {
    render(<SearchPerformance report={READY} />);
    expect(within(screen.getByRole("region", { name: "Top queries" })).getByTitle("kyoto food")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Top pages" })).getByTitle("/playbooks/city/kyoto")).toBeTruthy();
  });

  it("says the kind totals cover only the top pages when Google's row cap was hit", () => {
    render(<SearchPerformance report={{ ...READY, kindsTruncated: true }} />);
    expect(within(screen.getByRole("region", { name: "Pages by kind" })).getByText(/top 1,000 pages/)).toBeTruthy();
    cleanup();
    render(<SearchPerformance report={READY} />);
    expect(within(screen.getByRole("region", { name: "Pages by kind" })).queryByText(/top 1,000 pages/)).toBeNull();
  });
});
