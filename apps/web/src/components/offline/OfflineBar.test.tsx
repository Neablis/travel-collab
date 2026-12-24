import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
let pathname: string | null = null;
vi.mock("next/navigation", () => ({ usePathname: () => pathname }));

import "@/lib/offline/policy";
import { offlineStatus } from "@/lib/offline/status";
import { memoryAdapter, openDeviceStore } from "@/lib/offline/store";
import { attachDeviceStore, cachedRead, clearQueryCache } from "@/lib/queryCache";
import { accountKeys } from "@/lib/queryKeys";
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
  pathname = `/trips/${TRIP}`;
  offlineStatus.reset();
  setOnLine(true);
});
afterEach(() => {
  cleanup();
  setOnLine(true);
  offlineStatus.reset();
});

describe("OfflineBar", () => {
  // A live region announces a change to what is already in it; one that arrives with its text is often missed.
  it("keeps its status region mounted, empty while there is a signal, so the text is announced when it appears", () => {
    offlineStatus.noteSaved(TRIP, at(9, 5));
    render(<OfflineBar />);
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("");
    act(() => setOnLine(false));
    expect(screen.getByRole("status")).toBe(region);
    expect(region.textContent).toContain("Offline");
  });

  it("says when the trip was saved, once the signal goes, and goes when it is back", () => {
    offlineStatus.noteSaved(TRIP, at(9, 5));
    render(<OfflineBar />);
    act(() => setOnLine(false));
    const bar = screen.getByRole("status");
    expect(bar.textContent).toContain("Offline — showing your trip as saved at 09:05");
    expect(bar.getAttribute("data-offline-saved-at")).toBe(String(at(9, 5)));
    act(() => setOnLine(true));
    expect(screen.getByRole("status").textContent).toBe("");
  });

  // A screen that does not read again when the signal returns (the notebook list) would otherwise
  // keep saying Offline about a copy answered while there was none.
  it("goes when the signal returns after a read was answered from the device", () => {
    render(<OfflineBar />);
    act(() => setOnLine(false));
    act(() => offlineStatus.noteServed(TRIP, at(9, 5)));
    act(() => setOnLine(true));
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("does not call a page that is no trip's 'your trip', whatever was saved", () => {
    pathname = "/home";
    offlineStatus.noteSaved(TRIP, at(9, 5));
    offlineStatus.noteServed(TRIP, at(9, 5));
    setOnLine(false);
    render(<OfflineBar />);
    expect(screen.getByRole("status").textContent).toBe("Offline — you have no signal");
  });

  it("shows the copy actually being shown, ahead of when something was last saved, and not another trip's", () => {
    offlineStatus.noteSaved(TRIP, at(18, 0));
    offlineStatus.noteServed(TRIP, at(9, 5));
    offlineStatus.noteSaved(OTHER, at(19, 0));
    offlineStatus.noteServed(OTHER, at(7, 30));
    setOnLine(false);
    render(<OfflineBar />);
    expect(screen.getByRole("status").textContent).toContain("saved at 09:05");
  });

  it("draws the time again when a read is answered from the device after the bar is up", () => {
    setOnLine(false);
    render(<OfflineBar />);
    expect(screen.getByRole("status").hasAttribute("data-offline-saved-at")).toBe(false);
    act(() => offlineStatus.noteServed(TRIP, at(14, 2)));
    expect(screen.getByRole("status").textContent).toContain("saved at 14:02");
  });

  // A captive portal or weak roaming data: the browser says it is online while every read fails and
  // the screen fills from the device copy. Hours-old data must not read as live.
  it("says so when a read was answered from the device even though the browser thinks it is online", () => {
    offlineStatus.noteServed(TRIP, at(9, 5));
    render(<OfflineBar />);
    expect(screen.getByRole("status").textContent).toContain("saved at 09:05");
    act(() => offlineStatus.clearServed(TRIP));
    expect(screen.getByRole("status").textContent).toBe("");
  });

  // A screen that does not read again after the signal returns keeps its "answered from the device" note.
  it("goes when the signal returns, though the screen read nothing again", () => {
    render(<OfflineBar />);
    act(() => setOnLine(false));
    act(() => offlineStatus.noteServed(TRIP, at(9, 5)));
    act(() => setOnLine(true));
    expect(screen.getByRole("status").textContent).toBe("");
  });

  // A list is no trip's own. On weak signal Home's read is answered with the kept one, which may be
  // older than the list the server drew, so it must say so though the browser reads online.
  it("says so on Home while the list is the device's copy, and stops once the network answers", async () => {
    pathname = "/home";
    const store = await openDeviceStore("acct-a", memoryAdapter(), () => at(9, 5));
    await store.write(accountKeys.trips, []);
    attachDeviceStore(store);
    clearQueryCache();
    render(<OfflineBar />);
    await act(async () => {
      await cachedRead(accountKeys.trips, async () => ({ ok: false, error: { status: 0, message: "Network error" } }), { inMemory: false });
    });
    expect(screen.getByRole("status").textContent).toBe("Offline — showing your trips as saved at 09:05");
    await act(async () => {
      await cachedRead(accountKeys.trips, async () => ({ ok: true, value: [] }), { inMemory: false });
    });
    expect(screen.getByRole("status").textContent).toBe("");
    attachDeviceStore(null);
  });

  it("names no time when it has none, rather than guess one", () => {
    setOnLine(false);
    render(<OfflineBar />);
    expect(screen.getByRole("status").textContent).toBe("Offline — you have no signal");
  });
});
