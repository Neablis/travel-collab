import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TripSection } from "./TripSection";

// 2026-12-16: each Home section pages on its own, a small window at a time.

const trips = (n: number) => Array.from({ length: n }, (_, i) => ({ tripId: `t${i + 1}` }));
const card = (t: { tripId: string }) => (
  <div key={t.tripId} data-testid="card">
    {t.tripId}
  </div>
);
const shown = () => screen.getAllByTestId("card").map((c) => c.textContent);

afterEach(cleanup);

describe("TripSection", () => {
  it("shows one window of cards and pages through the rest", async () => {
    render(<TripSection title="Past trips" trips={trips(8)} renderCard={card} pageSize={3} testId="past" />);
    const section = screen.getByRole("region", { name: "Past trips" });
    expect(within(section).getByText("8 trips")).toBeTruthy();
    expect(shown()).toEqual(["t1", "t2", "t3"]);
    expect(screen.getByTestId("past-range").textContent).toBe("1–3 of 8");
    expect(screen.getByRole("button", { name: "Previous" }).hasAttribute("disabled")).toBe(true);

    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(shown()).toEqual(["t7", "t8"]);
    expect(screen.getByTestId("past-range").textContent).toBe("7–8 of 8");
    expect(screen.getByRole("button", { name: "Next" }).hasAttribute("disabled")).toBe(true);
  });

  it("draws no pager when everything fits in one window", () => {
    render(<TripSection title="Coming up" trips={trips(3)} renderCard={card} pageSize={3} testId="coming" />);
    expect(shown()).toHaveLength(3);
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("falls back to the last page left when its trips go", async () => {
    const { rerender } = render(<TripSection title="Past trips" trips={trips(4)} renderCard={card} pageSize={3} testId="past" />);
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(shown()).toEqual(["t4"]);
    rerender(<TripSection title="Past trips" trips={trips(3)} renderCard={card} pageSize={3} testId="past" />);
    expect(shown()).toEqual(["t1", "t2", "t3"]);
  });

  // PR 880 review: Home's sort can put a deleted trip past the page it sat on,
  // where no exit animation runs to clear it. It is not counted, and a leaving
  // card the page does not draw is handed back at once.
  it("does not count a leaving trip, and hands back one it does not draw", () => {
    const onLeftUnseen = vi.fn();
    const all = trips(4);
    render(
      <TripSection
        title="Not scheduled yet"
        trips={all}
        renderCard={card}
        pageSize={3}
        testId="unscheduled"
        isLeaving={(t) => t.tripId === "t4" || t.tripId === "t1"}
        onLeftUnseen={onLeftUnseen}
      />,
    );
    expect(screen.getByText("2 trips")).toBeTruthy();
    // t1 is on this page and leaves by its own exit; t4 is not, so nothing would end it.
    expect(onLeftUnseen.mock.calls.map(([t]) => t.tripId)).toEqual(["t4"]);
  });
});
