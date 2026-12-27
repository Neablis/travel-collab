import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
let pathname: string | null = null;
vi.mock("next/navigation", () => ({ usePathname: () => pathname }));
const saved = vi.hoisted(() => vi.fn());
vi.mock("@/lib/offline/savedTrip", () => ({ readSavedTrip: saved }));
const sets = vi.hoisted(() => vi.fn());
vi.mock("@/lib/offline/codeSet", () => ({ codeSets: sets }));

import "@/lib/offline/policy";
import { offlineStatus } from "@/lib/offline/status";
import { memoryAdapter, openDeviceStore } from "@/lib/offline/store";
import { attachDeviceStore, cachedRead, clearQueryCache } from "@/lib/queryCache";
import { accountKeys } from "@/lib/queryKeys";
import { OfflineBar } from "./OfflineBar";

const TRIP = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const failed = async () => ({ ok: false as const, error: { status: 0, message: "Network error" } });

function setOnLine(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
  window.dispatchEvent(new Event(value ? "online" : "offline"));
}

/** Home's list kept on the device, and the bar drawn on Home. */
async function onHomeWithACopy() {
  pathname = "/home";
  const store = await openDeviceStore("acct-a", memoryAdapter());
  await store.write(accountKeys.trips, []);
  attachDeviceStore(store);
  clearQueryCache();
  render(<OfflineBar />);
}
const readList = (read: Parameters<typeof cachedRead>[1]) => act(async () => void (await cachedRead(accountKeys.trips, read, { inMemory: false })));

beforeEach(() => {
  pathname = `/trips/${TRIP}`;
  offlineStatus.reset();
  saved.mockResolvedValue({ status: "trip" });
  sets.mockResolvedValue([{ build: "b1", files: 50, complete: true }]);
  setOnLine(true);
});
afterEach(() => {
  cleanup();
  window.dispatchEvent(new Event("pageshow"));
  setOnLine(true);
  offlineStatus.reset();
  attachDeviceStore(null);
});

const bar = () => screen.getByRole("status");
const button = () => screen.queryByRole("button", { name: "Open saved trip" });

describe("OfflineBar", () => {
  // A live region announces a change to what is already in it; one that arrives with its text is often missed.
  it("keeps its status region mounted, empty while there is a signal, so the text is announced when it appears", async () => {
    render(<OfflineBar />);
    const region = bar();
    expect(region.textContent).toBe("");
    await act(async () => setOnLine(false));
    expect(bar()).toBe(region);
    expect(region.textContent).toContain("You're offline.");
  });

  it("offers the saved trip once the signal goes, and goes when it is back", async () => {
    render(<OfflineBar />);
    await act(async () => setOnLine(false));
    expect(button()).not.toBeNull();
    await act(async () => setOnLine(true));
    expect(bar().textContent).toBe("");
  });

  // A button that opens "No trip is saved" is a dead end.
  it("says no trip is saved, with no button, on a phone that holds none", async () => {
    saved.mockResolvedValue({ status: "none" });
    setOnLine(false);
    await act(async () => void render(<OfflineBar />));
    expect(bar().textContent).toBe("You're offline. No trip is saved on this phone.");
    expect(button()).toBeNull();
  });

  // The trip is kept but the files that draw it are not all saved: the button would end on the browser's offline page.
  it("offers no button until a whole set of the app's files is saved", async () => {
    sets.mockResolvedValue([{ build: "b1", files: 7, complete: false }]);
    setOnLine(false);
    await act(async () => void render(<OfflineBar />));
    expect(button()).toBeNull();
  });

  it("says a held link needs a connection, until the page is another", async () => {
    setOnLine(false);
    const view = render(<OfflineBar />);
    await screen.findByRole("button", { name: "Open saved trip" });
    act(() => offlineStatus.setHeld(true));
    expect(bar().textContent).toContain("You're offline. That needs a connection.");
    pathname = `/trips/${OTHER}`;
    view.rerender(<OfflineBar />);
    expect(bar().textContent).not.toContain("That needs");
  });

  // A captive portal or weak roaming data: the browser says it is online while every read fails and
  // the screen fills from the device copy. A list is no trip's own, and Home must say it too.
  it("shows when a read was answered from the device though the browser thinks it is online, and stops once the network answers", async () => {
    await onHomeWithACopy();
    await readList(failed);
    expect(bar().textContent).toContain("You're offline.");
    await readList(async () => ({ ok: true, value: [] }));
    expect(bar().textContent).toBe("");
  });

  // Leaving the page cuts its requests off, and they reject exactly as with no signal.
  it("stays quiet about a read cut off by leaving the page", async () => {
    await onHomeWithACopy();
    window.dispatchEvent(new Event("pagehide"));
    await readList(failed);
    expect(bar().textContent).toBe("");
  });

  // A screen that does not read again after the signal returns keeps its "answered from the device" note.
  it("goes when the signal returns, though the screen read nothing again", async () => {
    render(<OfflineBar />);
    await act(async () => setOnLine(false));
    act(() => offlineStatus.noteServed(TRIP, 1));
    await act(async () => setOnLine(true));
    expect(bar().textContent).toBe("");
  });

  it("opens the saved page as a page load", async () => {
    const assign = vi.fn();
    const real = window.location;
    Object.defineProperty(window, "location", { configurable: true, value: { ...real, assign } });
    setOnLine(false);
    await act(async () => void render(<OfflineBar />));
    fireEvent.click(button()!);
    expect(assign).toHaveBeenCalledWith("/offline-trip");
    Object.defineProperty(window, "location", { configurable: true, value: real });
  });
});
