import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEMO_TRIPS } from "@/lib/demoTrip";
import { demoTripSummary } from "@/lib/demoTripSummaries";
import { rememberDemoClone } from "@/lib/pendingDemoClone";

const pushMock = vi.fn();
const duplicateTripMock = vi.fn();

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: pushMock }) }));
vi.mock("@/lib/apiClient", () => ({ duplicateTrip: (tripId: string) => duplicateTripMock(tripId) }));
// The board and the phone bar are the ordinary trip surface, covered where
// they live; what is under test here is the banner's copy.
vi.mock("@/components/board/TripBoardScreen", () => ({ TripBoardScreen: () => null }));
vi.mock("@/components/trip/context/TripProvider", () => ({ TripProvider: () => null }));
vi.mock("@/components/nav/PhoneTabBar", () => ({ PhoneTabBar: () => null, PhoneTabBarFallback: () => null }));

const trackMock = vi.fn();
vi.mock("@/lib/analytics", () => ({ track: (...args: unknown[]) => trackMock(...args) }));

const { DemoTripScreen } = await import("./DemoTripScreen");

const demo = (slug: string) => DEMO_TRIPS.find((d) => d.slug === slug)!;

beforeEach(() => {
  window.localStorage.clear();
  pushMock.mockReset();
  duplicateTripMock.mockReset().mockResolvedValue({ ok: true, value: { tripId: "copy" } });
});

afterEach(() => {
  window.localStorage.clear();
});

// M65 decision 7: opening a demo is a visit the funnel counts, by its slug.
describe("DemoTripScreen reporting", () => {
  it("reports demo-opened with the slug once on mount", () => {
    trackMock.mockReset();
    const { rerender } = render(<DemoTripScreen demo={demo("japan")} summary={demoTripSummary("japan")} />);
    rerender(<DemoTripScreen demo={demo("japan")} summary={demoTripSummary("japan")} />);
    expect(trackMock.mock.calls).toEqual([["demo-opened", { slug: "japan" }]]);
  });
});

describe("DemoTripScreen finishing a copy after sign-in", () => {
  // M42 D1: the marker names the demo that was pressed, and the round trip
  // through sign-in can land on another one's page. Copying the page's demo
  // there would hand somebody who asked for Iceland a trip they never chose.
  it("copies the demo the marker names, not the one on the page", async () => {
    rememberDemoClone(demo("iceland-ring-road").tripId);

    render(<DemoTripScreen demo={demo("japan")} summary={demoTripSummary("japan")} />);

    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/trips/copy"));
    expect(duplicateTripMock.mock.calls).toEqual([[demo("iceland-ring-road").tripId]]);
  });
});

describe("DemoTripScreen call to action", () => {
  // M58 decision 7: the demo asks the way `/n/` and `/s/` do.
  it("ends with the shared band, to sign up as the public-notebook channel", () => {
    render(<DemoTripScreen demo={demo("japan")} summary={demoTripSummary("japan")} />);

    expect(screen.getByRole("link", { name: "Start planning for free" }).getAttribute("href")).toContain("ref=public-notebook");
    expect(screen.queryByRole("link", { name: "Start a trip" })).toBeNull();
  });
});
