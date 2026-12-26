import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { offlineStatus, type SavedRecord } from "@/lib/offline/status";
import { localTodayIso } from "@/lib/today";
import { KEEP_EVERY_MS, KeepSavedTrip, SavedStatus } from "./SavedStatus";

const keepSavedTrip = vi.fn(async () => undefined);
vi.mock("@/lib/offline/warm", () => ({ keepSavedTrip: () => keepSavedTrip() }));

const TRIP = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2027-06-10T12:00:00Z");
const ago = (ms: number) => NOW.getTime() - ms;
const inDays = (n: number) => localTodayIso(new Date(NOW.getTime() + n * 86_400_000));

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  keepSavedTrip.mockClear();
});
afterEach(() => {
  act(() => offlineStatus.reset());
  vi.useRealTimers();
});

const show = (record: Partial<SavedRecord>, startDate: string | null = inDays(1), saving = false) => {
  offlineStatus.setSaved({ target: TRIP, tripId: TRIP, confirmedAt: null, missing: null, ...record });
  offlineStatus.setSaving(saving);
  return render(<SavedStatus tripId={TRIP} startDate={startDate} />);
};

describe("SavedStatus", () => {
  it.each([
    ["saved, with its age", { confirmedAt: ago(8 * 60_000) }, "✓ Saved for offline · 8 min ago"],
    ["a day old, with no save running", { confirmedAt: ago(2 * 86_400_000) }, "! Saved 2 days ago"],
    ["not saved, with what is missing", { confirmedAt: ago(1), missing: { trip: false, pages: 3, files: 0 } }, "! Not saved for offline: 3 pages missing"],
    ["the app's files gone", { missing: { trip: false, pages: 0, files: "all" as const } }, "! Not saved for offline: the app's files missing"],
  ])("says %s", (_name, record, words) => {
    show(record);
    expect(screen.getByText(words)).toBeTruthy();
  });

  it("says it is saving a trip that was never whole", () => {
    show({ tripId: null }, inDays(1), true);
    expect(screen.getByText("Saving for offline…")).toBeTruthy();
  });

  it("says it is updating a day-old copy only while a save runs", () => {
    show({ confirmedAt: ago(2 * 86_400_000) }, inDays(1), true);
    expect(screen.getByText("! Saved 2 days ago. Updating…")).toBeTruthy();
  });

  it("says not saved, with Retry, when a save stopped with nothing counted missing", () => {
    show({ tripId: null });
    expect(screen.getByText("! Not saved for offline")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("offers Retry on a trip chosen by hand whose save stopped", () => {
    offlineStatus.setChosen(TRIP);
    show({ tripId: null });
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("says from which day a trip further off is saved", () => {
    show({ target: null, tripId: null }, "2027-07-12");
    expect(screen.getByText("Saves for offline when Caesura is opened from Mon, Jul 5")).toBeTruthy();
  });

  it("says a choice made with no signal is waiting for one, on a phone that has saved nothing", () => {
    offlineStatus.setChosen(TRIP);
    render(<SavedStatus tripId={TRIP} startDate="2027-07-12" />);
    expect(screen.getByText("Not saved yet. Open Caesura with a signal.")).toBeTruthy();
  });

  it("saves again on Retry", async () => {
    show({ missing: { trip: true, pages: 0, files: 0 } });
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole("button", { name: "Retry" }));
    expect(keepSavedTrip).toHaveBeenCalledTimes(1);
  });
});

describe("KeepSavedTrip", () => {
  it("saves on open, on return, when the signal returns, and every five minutes", () => {
    render(<KeepSavedTrip />);
    expect(keepSavedTrip).toHaveBeenCalledTimes(1);
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(keepSavedTrip).toHaveBeenCalledTimes(2);
    act(() => void vi.advanceTimersByTime(KEEP_EVERY_MS));
    expect(keepSavedTrip).toHaveBeenCalledTimes(3);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    act(() => void window.dispatchEvent(new Event("offline")));
    online.mockReturnValue(true);
    const before = keepSavedTrip.mock.calls.length;
    act(() => void window.dispatchEvent(new Event("online")));
    expect(keepSavedTrip).toHaveBeenCalledTimes(before + 1);
    online.mockRestore();
  });
});
