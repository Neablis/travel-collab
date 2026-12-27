import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { tripDetailFixture, uuidFrom } from "@tc/factories";
import type { SavedTrip } from "@/lib/offline/savedTrip";
import { SavedDays } from "./SavedDays";

describe("SavedDays", () => {
  // An undated trip can be saved since *Keep offline* (M70 D15).
  it("numbers the days of an undated trip, and marks none as today", () => {
    const detail = tripDetailFixture({
      days: [1, 2].map((n) => ({ dayId: uuidFrom(n), activityIds: [], date: null, costSubtotal: 0 })),
    });
    render(<SavedDays trip={{ detail, globals: null } as SavedTrip} todayId={null} />);
    expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual(["Day 1", "Day 2"]);
  });
});
