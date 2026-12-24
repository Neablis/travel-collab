import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

const saved = (): SavedTripRead => ({ status: "trip", userId: "dev-alice", trip: savedTripFixture([{ title: "Packing" }]) });

describe("OfflineTrip", () => {
  it("says nothing is saved", async () => {
    await draw({ status: "none", userId: null });
    expect(screen.getByText(/^No trip is saved on this phone/)).toBeTruthy();
  });

  it("says a copy that could not be read, without the browser's error, rather than that nothing is saved", async () => {
    await draw({ status: "unreadable", userId: "dev-alice" });
    expect(screen.getByText("The saved trip could not be read on this phone.")).toBeTruthy();
    expect(screen.queryByText(/Error/)).toBeNull();
    expect(screen.queryByText(/^No trip is saved/)).toBeNull();
  });

  it("opens a trip under way on its days, and says which is today", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-06-02T12:00:00"));
    await draw(saved());
    expect(screen.getByRole("tab", { name: "Days" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("heading", { name: /Wed, Jun 2 · Porto \(today\)/ })).toBeTruthy();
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

  it("opens a flight to its address, number, mode and destination", async () => {
    const read = saved() as Extract<SavedTripRead, { status: "trip" }>;
    const id = read.trip.detail.days[0]!.activityIds[0]!;
    const address = { countryCode: "PT", lines: ["Alameda das Comunidades"], locality: "Lisboa", postalCode: "1700-111" };
    read.trip.detail.activities[id] = {
      ...read.trip.detail.activities[id]!,
      title: "Fly north",
      kind: "transit",
      mode: "flight",
      flightNumber: "TP 1927",
      location: { name: "Lisbon Airport", address },
      endLocation: { name: "Porto Airport", address: { countryCode: "PT", lines: ["Pedras Rubras"], locality: "Maia" } },
    };
    await draw(read);
    await go("#days");
    fireEvent.click(screen.getByRole("button", { name: /Fly north/ }));
    for (const fact of [
      "Alameda das Comunidades, Lisboa, 1700-111",
      "Flight TP 1927",
      "To Porto Airport, Pedras Rubras, Maia",
    ]) {
      expect(screen.getByText(fact)).toBeTruthy();
    }
  });

  it("marks a stop that opens with a chevron", async () => {
    await draw(saved());
    await go("#days");
    const stop = screen.getAllByRole("button", { expanded: false })[0]!;
    expect(within(stop).getByTestId("stop-chevron")).toBeTruthy();
  });

  it("locks an installed app reopened past its idle time over the saved trip", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(display-mode: standalone)" }));
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))));
    window.localStorage.setItem("caesura_lock_after", "15m");
    window.localStorage.setItem("caesura_last_active", String(Date.now() - 20 * 60_000));
    copy.read = saved();
    render(<OfflineTrip />);
    expect(await screen.findByRole("dialog", { name: "Caesura is locked" })).toBeTruthy();
    expect(screen.getByRole("main", { hidden: true }).matches("[inert] *")).toBe(true);
  });

  it("says the notebooks were not saved, not that there are none", async () => {
    const read = { status: "trip", userId: "dev-alice", trip: savedTripFixture([], { pagesKept: false }) } as const;
    await draw(read);
    expect(screen.getByText("The notebooks are not saved on this phone.")).toBeTruthy();
    await go("#notebooks");
    expect(screen.getByText("The notebooks are not saved on this phone.")).toBeTruthy();
    expect(screen.queryByText("No notebooks are saved.")).toBeNull();
  });

  it("moves to the notebook opened, and back to the list", async () => {
    await draw(saved());
    await go("#notebooks");
    await go(screen.getByRole("link", { name: "Packing" }).getAttribute("href")!);
    expect(screen.getByRole("heading", { name: "Packing" }).matches(":focus")).toBe(true);
    await go("#notebooks");
    expect(screen.getByRole("list").matches(":focus")).toBe(true);
  });

  it("changes tab without adding a step for Back to walk", async () => {
    await draw(saved());
    const before = window.history.length;
    fireEvent.click(screen.getByRole("tab", { name: "Days" }));
    await go(window.location.hash);
    expect(window.history.length).toBe(before);
    fireEvent.keyDown(screen.getByRole("tablist"), { key: "ArrowRight" });
    expect(window.location.hash).toBe("#notebooks");
    expect(screen.getByRole("tab", { name: "Notebooks" }).getAttribute("aria-selected")).toBe("true");
    expect(window.history.length).toBe(before);
  });
});
