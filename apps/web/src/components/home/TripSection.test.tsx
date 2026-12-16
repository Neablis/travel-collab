import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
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
});
