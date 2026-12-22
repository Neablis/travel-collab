import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { tripDetailFixture } from "@tc/factories";
import { makeTripHandlers } from "@/mocks/handlers";
import { setTravelling } from "@/lib/apiClient";
import { clearSendFailures, getSendFailures, retryFailedSends } from "@/lib/net";
import { TripProvider, useTrip } from "./TripProvider";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

// The real client and provider against the mock routes: what is being checked
// is what a Retry from the save light does to a trip that is already on screen.

const detail = tripDetailFixture({
  name: "Before",
  members: [
    { userId: "dev-alice", role: "owner" },
    { userId: "dev-bob", role: "editor" },
  ],
});

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "bypass" }));
afterEach(() => {
  cleanup();
  clearSendFailures();
  server.resetHandlers();
});
afterAll(() => server.close());

function Name() {
  const { activeTrip } = useTrip();
  return <span data-testid="name">{activeTrip?.name ?? ""}</span>;
}

describe("a Retry that lands", () => {
  // The per-person totals are on the trip's detail, and no screen is there to
  // ask for them again: the save light's Retry is not any screen's write.
  it("makes the trip re-read what the write moved", async () => {
    let name = "Before";
    let refuse = true;
    server.use(
      http.get("/api/trips/:tripId", () => HttpResponse.json({ trip: { ...detail, name } })),
      http.patch("/api/trips/:tripId/members/:userId", () => {
        if (refuse) return HttpResponse.json({ error: "no" }, { status: 500 });
        // The server moved the totals; the name stands in for them.
        name = "After";
        return HttpResponse.json({ access: { tripId: detail.tripId, myRole: "owner", members: [], invites: [], guests: [] } });
      }),
      http.get("/api/auth/session", () => HttpResponse.error()),
      http.get("/api/trips/:tripId/events", () => HttpResponse.error()),
      http.get("/api/trips/:tripId/suggestions", () => HttpResponse.error()),
      ...makeTripHandlers(detail),
    );
    render(
      <TripProvider tripId={detail.tripId}>
        <Name />
      </TripProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("name").textContent).toBe("Before"));

    await act(async () => void (await setTravelling(detail.tripId, "dev-bob", false)));
    expect(getSendFailures()).toHaveLength(1);
    refuse = false;
    act(() => retryFailedSends());

    await waitFor(() => expect(screen.getByTestId("name").textContent).toBe("After"));
  });
});
