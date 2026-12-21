import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { offlineStatus } from "@/lib/offline/status";
import { OfflineBar } from "./OfflineBar";

const TRIP = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
/** Local clock, so the expectation holds in any zone the suite runs in. */
const at = (h: number, m: number) => new Date(2027, 5, 11, h, m).getTime();

function setOnLine(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
  window.dispatchEvent(new Event(value ? "online" : "offline"));
}

beforeEach(() => {
  offlineStatus.reset();
  setOnLine(true);
});
afterEach(() => {
  cleanup();
  setOnLine(true);
  offlineStatus.reset();
});

describe("OfflineBar", () => {
  it("is not there while there is a signal", () => {
    offlineStatus.noteSaved(TRIP, at(9, 5));
    render(<OfflineBar />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says when the trip was saved, once the signal goes, and goes when it is back", () => {
    offlineStatus.noteSaved(TRIP, at(9, 5));
    render(<OfflineBar />);
    act(() => setOnLine(false));
    const bar = screen.getByRole("status");
    expect(bar.textContent).toContain("Offline — showing your trip as saved at 09:05");
    expect(bar.getAttribute("data-offline-saved-at")).toBe(String(at(9, 5)));
    act(() => setOnLine(true));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows the oldest copy actually being shown, ahead of when something was last saved", () => {
    offlineStatus.noteSaved(TRIP, at(18, 0));
    offlineStatus.noteServed(TRIP, at(9, 5));
    offlineStatus.noteServed(OTHER, at(7, 30));
    setOnLine(false);
    render(<OfflineBar />);
    expect(screen.getByRole("status").textContent).toContain("saved at 07:30");
  });

  it("draws the time again when a read is answered from the device after the bar is up", () => {
    setOnLine(false);
    render(<OfflineBar />);
    expect(screen.getByRole("status").hasAttribute("data-offline-saved-at")).toBe(false);
    act(() => offlineStatus.noteServed(TRIP, at(14, 2)));
    expect(screen.getByRole("status").textContent).toContain("saved at 14:02");
  });

  it("names no time when it has none, rather than guess one", () => {
    setOnLine(false);
    render(<OfflineBar />);
    expect(screen.getByRole("status").textContent).toBe("Offline — you have no signal");
  });
});
