import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LANDING_FEATURES } from "@/lib/landingDemo";
import { pendingPlaybookAddDay, takePlaybookAdd } from "@/lib/pendingPlaybookAdd";
import { dayPath } from "@/lib/playbookUrls";
import { loadFeaturePanels } from "./LandingFeaturePanel";
import { dayBlockOverflows, FindADayPanel } from "./LandingFeaturePanels";

const trackMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/analytics", () => ({ track: trackMock }));

afterEach(() => {
  cleanup();
  trackMock.mockClear();
  localStorage.clear();
});

/**
 * The find moment's panel trims: one sample review (not two), the
 * description inline with the tag chips, and the timeline stops numbered
 * like the day page's rows. The panel's moment is 480px tall with an
 * overflow-hidden foot, so every row here is room the panel cannot spare.
 * Mitchell's preview feedback, on top of the trims: Day 1's four stops (not
 * Day 2's six), a hairline under the day line and dividers between the
 * rows, three displayed tags so the description sits on the tags' line,
 * and the attribution hidden on phones (the line that half-clipped below
 * the activities on a narrow phone moment). Mitchell's follow-up: the
 * reviews block is pinned at the panel's foot and the day block flexes
 * between header and footer, with its bottom fade appearing exactly when
 * the timeline runs past the height the moment leaves it.
 */
describe("FindADayPanel trims", () => {
  it("shows one sample review, not two", () => {
    render(<FindADayPanel />);
    expect(screen.getAllByTestId("find-a-day-review")).toHaveLength(1);
    expect(screen.queryByText("— Tom")).toBeNull();
    expect(screen.queryByText("— Priya")).toBeNull();
  });

  it("clamps the sample review quote to one line", () => {
    render(<FindADayPanel />);
    const review = screen.getByTestId("find-a-day-review");
    const quote = within(review).getByText(/arena floor first thing/);
    expect(quote.classList.contains("line-clamp-1")).toBe(true);
  });

  // Test-pruning lock: the m42 story-cell clip check excludes line-clamped
  // elements permanently, so the blurb's clamp is load-bearing for that
  // exclusion — if the clamp were dropped, the 1440 variant would fail
  // again on the blurb's third line. Pin the clamp here, next to the
  // review quote's, so a future edit cannot silently remove it.
  it("clamps the find blurb to two lines", () => {
    render(<FindADayPanel />);
    const blurb = screen.getByText(/Rome as a city built on top of itself/);
    expect(blurb.classList.contains("line-clamp-2")).toBe(true);
  });

  it("inlines the description with three tag chips, not five", () => {
    render(<FindADayPanel />);
    const row = screen.getByTestId("find-a-day-tags");
    expect(within(row).getByText("Sightseeing")).toBeTruthy();
    expect(within(row).getAllByTestId(/^tag-chip-/)).toHaveLength(3);
    expect(within(row).queryByTestId("tag-chip-shopping")).toBeNull();
    expect(within(row).queryByTestId("tag-chip-tour")).toBeNull();
  });

  it("numbers the timeline stops like the day page", () => {
    render(<FindADayPanel />);
    expect(screen.getAllByTestId("stop-number")).toHaveLength(4);
  });

  it("previews Day 1, not Day 2", () => {
    render(<FindADayPanel />);
    expect(screen.getByText("Day 1 · 4 stops")).toBeTruthy();
    expect(screen.getByText("The Colosseum, arena floor first")).toBeTruthy();
    expect(screen.queryByText("The Pantheon")).toBeNull();
  });

  it("separates the day line and divides the timeline rows", () => {
    render(<FindADayPanel />);
    const separator = screen.getByTestId("find-a-day-separator");
    expect(separator.classList.contains("bg-hairline")).toBe(true);
    const list = screen.getByTestId("find-a-day-timeline");
    expect(list.classList.contains("divide-y")).toBe(true);
    expect(list.classList.contains("divide-hairline")).toBe(true);
  });

  it("hides the attribution on phones", () => {
    render(<FindADayPanel />);
    expect(screen.getByText("By Marco").classList.contains("max-md:hidden")).toBe(true);
  });

  it("pins the reviews at the panel foot and flexes the day block", () => {
    render(<FindADayPanel />);
    const footer = screen.getByTestId("find-a-day-footer");
    expect(footer.classList.contains("mt-auto")).toBe(true);
    expect(footer.classList.contains("shrink-0")).toBe(true);
    const day = screen.getByTestId("find-a-day-day");
    expect(day.classList.contains("flex-1")).toBe(true);
    expect(day.classList.contains("min-h-0")).toBe(true);
    expect(day.classList.contains("overflow-hidden")).toBe(true);
  });

  it("fades the day block only when its timeline overflows", () => {
    render(<FindADayPanel />);
    const day = screen.getByTestId("find-a-day-day");
    // jsdom reports no real layout (0x0), so the fade starts off.
    expect(day.classList.contains("landing-find-day-fade")).toBe(false);
    Object.defineProperty(day, "scrollHeight", { configurable: true, value: 500 });
    Object.defineProperty(day, "clientHeight", { configurable: true, value: 300 });
    fireEvent(window, new Event("resize"));
    expect(day.classList.contains("landing-find-day-fade")).toBe(true);
    Object.defineProperty(day, "clientHeight", { configurable: true, value: 500 });
    fireEvent(window, new Event("resize"));
    expect(day.classList.contains("landing-find-day-fade")).toBe(false);
  });

  it("detects day-block overflow with a 1px rounding tolerance", () => {
    expect(dayBlockOverflows(300, 400)).toBe(false);
    expect(dayBlockOverflows(401, 400)).toBe(false);
    expect(dayBlockOverflows(402, 400)).toBe(true);
  });
});

// KI-2026-10-22-a. The day page's own return makes the trip (`SharedDayScreen`); this is the way in.
describe("Make this your trip", () => {
  const { shelf } = LANDING_FEATURES;

  it("banks the day on the click, not before, and signs up on the way back to it", () => {
    render(<FindADayPanel />);
    const link = screen.getByRole("link", { name: "Make this your trip" });
    expect(new URL(link.getAttribute("href")!, "https://x.test").searchParams.get("callbackUrl")).toBe(dayPath(shelf));
    expect(pendingPlaybookAddDay()).toBeNull();
    fireEvent.click(link);
    expect(takePlaybookAdd(shelf.savedDayId)).toBe("new-trip");
  });

  it("banks it for a middle click's new tab, and not for a right click", () => {
    render(<FindADayPanel />);
    const link = screen.getByRole("link", { name: "Make this your trip" });
    fireEvent(link, new MouseEvent("auxclick", { bubbles: true, button: 2 }));
    expect(pendingPlaybookAddDay()).toBeNull();
    fireEvent(link, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(pendingPlaybookAddDay()).toBe(shelf.savedDayId);
  });

  it.each([
    [false, "landing-find-day"],
    [true, "phone-landing-find-day"],
  ])("reports its click, the phone's apart (phone: %s)", (phone, where) => {
    render(<FindADayPanel phone={phone} />);
    fireEvent.click(screen.getByRole("link", { name: "Make this your trip" }));
    expect(trackMock).toHaveBeenCalledWith("cta-click", { where });
  });
});

// Test-pruning: moved here from LandingFeaturePanel.test.ts (deleted).
// Every panel's lazy shares one import: two concurrent imports of a mocked
// module can resolve to the real one under vitest, which made the feature
// blocks' failed-load test (retired with the blocks in M51) fail only
// sometimes. This file already statically imports ./LandingFeaturePanels,
// so the module tree is warm here and the moved test no longer pays its
// own cold transform (~3s alone) as a separate file worker. The 15s
// ceiling is retained as headroom — a ceiling costs nothing when warm.
describe("loadFeaturePanels", () => {
  it("hands every caller the same import", { timeout: 15_000 }, async () => {
    const first = loadFeaturePanels();
    expect(loadFeaturePanels()).toBe(first);
    await first;
  });
});
