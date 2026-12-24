import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedTripRead } from "@/lib/offline/savedTrip";
import { savedTripFixture } from "@/test-support/savedTrip";

const copy = vi.hoisted(() => ({ read: null as SavedTripRead | null }));
vi.mock("@/lib/offline/savedTrip", () => ({ readSavedTrip: async () => copy.read }));
vi.mock("next-auth/react", () => ({ signOut: vi.fn() }));

import { OfflineTrip } from "./OfflineTrip";

async function draw(read: SavedTripRead) {
  copy.read = read;
  render(<OfflineTrip />);
  await screen.findByRole("main");
}
const go = (hash: string) =>
  act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });

beforeEach(() => window.history.replaceState(null, "", "/offline-trip"));
afterEach(cleanup);

const saved = (): SavedTripRead => ({ status: "trip", userId: "dev-alice", trip: savedTripFixture([{ title: "Packing" }]) });

describe("OfflineTrip", () => {
  it("says nothing is saved", async () => {
    await draw({ status: "none", userId: null });
    expect(screen.getByText(/^No trip is saved on this phone/)).toBeTruthy();
  });

  it("says a copy that could not be read, and why, rather than that nothing is saved", async () => {
    await draw({ status: "unreadable", userId: "dev-alice", reason: "TimeoutError: too slow" });
    expect(screen.getByText("The saved trip could not be read on this phone.")).toBeTruthy();
    expect(screen.getByText("TimeoutError: too slow")).toBeTruthy();
    expect(screen.queryByText(/^No trip is saved/)).toBeNull();
  });

  it("opens a trip under way on its days, and says which is today", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-06-02T12:00:00"));
    await draw(saved());
    expect(screen.getByRole("tab", { name: "Days" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("heading", { name: /Wed, Jun 2 · Porto \(today\)/ })).toBeTruthy();
    vi.useRealTimers();
  });

  it("opens a trip that is not under way on its overview, and reaches a stop and a notebook by address", async () => {
    const read = saved();
    await draw(read);
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("This trip has no Overview page.")).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Days" }));
    await go(window.location.hash);
    expect(window.location.hash).toBe("#days");
    const stop = screen.getAllByRole("button", { expanded: false })[0]!;
    fireEvent.click(stop);
    expect(stop.getAttribute("aria-expanded")).toBe("true");

    await go("#notebooks");
    expect(screen.getByRole("link", { name: "Packing" }).getAttribute("href")).toMatch(/^#notebooks\//);
    await go(screen.getByRole("link", { name: "Packing" }).getAttribute("href")!);
    expect(screen.getByRole("heading", { name: "Packing" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "All notebooks" }).getAttribute("href")).toBe("#notebooks");
  });
});
