import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/offline/OfflineTripRouter", () => ({
  OfflineTripRouter: ({ tripId, children }: { tripId: string; children: React.ReactNode }) => (
    <div data-testid="offline-router" data-trip={tripId}>
      {children}
    </div>
  ),
}));

import TripLayout from "./layout";

describe("trip layout", () => {
  it("puts the route's screen under the offline router for this trip", async () => {
    const tree = await TripLayout({ params: Promise.resolve({ tripId: "t-9" }), children: <p>the route</p> });
    render(tree);
    const router = screen.getByTestId("offline-router");
    expect(router.getAttribute("data-trip")).toBe("t-9");
    expect(router.textContent).toBe("the route");
  });
});
