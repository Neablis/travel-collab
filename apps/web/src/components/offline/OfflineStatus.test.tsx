import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const progress = vi.hoisted(() => vi.fn());
const report = vi.hoisted(() => vi.fn());
vi.mock("@/lib/offline/codeSet", () => ({ codeSetProgress: progress }));
vi.mock("@/lib/offline/deviceReport", () => ({ deviceReport: report }));

import { OfflineStatus } from "./OfflineStatus";

const REPORT = {
  worker: { state: "in control", waiting: false, build: "b1" },
  sets: [
    { build: "b1", files: 306, complete: true },
    { build: "b2", files: 40, complete: false },
  ],
  owner: "acct-a",
  trips: [{ id: "t1", name: "Iceland", from: "2026-12-23", to: "2026-12-25", pages: 4, savedAt: Date.UTC(2026, 11, 24, 6) }],
  copy: null,
  page: { address: "/trips/t1", reason: "no answer (Failed to fetch); nothing was saved to show", at: Date.UTC(2026, 11, 24, 7) },
  request: null,
};

const lines = () => screen.getAllByRole("listitem").map((item) => item.textContent);

describe("OfflineStatus", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("caches", {});
    report.mockResolvedValue(REPORT);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    progress.mockReset();
    window.localStorage.clear();
  });

  // The save runs only where somebody has signed in: "0 of 306" alone reads as a save that is stuck.
  it("says to sign in where nothing is being saved for want of it", async () => {
    progress.mockResolvedValue({ saved: 0, total: 306, complete: false });
    render(<OfflineStatus />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole("status").textContent).toContain("Sign in");
  });

  it("shows how far the save is to a person who is signed in", async () => {
    document.cookie = "tc_signed_in=1";
    progress.mockResolvedValue({ saved: 0, total: 306, complete: false });
    render(<OfflineStatus />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole("status").textContent).toBe("0 of 306 so far");
    document.cookie = "tc_signed_in=; max-age=0";
  });

  // Each ask fetches the file list and opens the caches: not for ever, once there is nothing left to see.
  it("asks until the files are saved, and no longer", async () => {
    progress.mockResolvedValueOnce({ saved: 1, total: 2, complete: false }).mockResolvedValue({ saved: 2, total: 2, complete: true });
    render(<OfflineStatus />);
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(screen.getByRole("status").textContent).toBe("Offline files saved");
    expect(progress).toHaveBeenCalledTimes(2);
  });

  it("says what a screenshot has to: the worker, the builds, whose copy, the trips and what failed last", async () => {
    progress.mockResolvedValue({ saved: 40, total: 307, complete: false, build: "b2" });
    render(<OfflineStatus />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(lines()).toEqual([
      "In control of this page. It opens with build b1.",
      "Build b1: 306 files, complete.",
      "Build b2: 40 files, not complete, so not used.",
      "Newest build on the server: b2, 40 of 307 files saved.",
      "This copy belongs to acct-a.",
      expect.stringMatching(/^Iceland: 2026-12-23 to 2026-12-25, 4 notebook pages, saved .*2026/),
      expect.stringMatching(/^\/trips\/t1: no answer \(Failed to fetch\); nothing was saved to show, .*2026/),
      "None noted.",
      "None noted.",
    ]);
  });

  it("is named by a level 1 heading", async () => {
    progress.mockResolvedValue({ saved: 2, total: 2, complete: true, build: "b1" });
    render(<OfflineStatus />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Offline files");
  });

  // Nothing is being updated where there is no worker at all.
  it("does not say a missing worker is being updated", async () => {
    progress.mockResolvedValue({ saved: 2, total: 2, complete: true, build: "b1" });
    report.mockResolvedValue({ ...REPORT, worker: { state: "none", waiting: false } });
    render(<OfflineStatus />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole("status").textContent).toContain("not installed");
  });

  it("does not say the files are saved when nothing is known of the worker", async () => {
    progress.mockResolvedValue({ saved: 2, total: 2, complete: true, build: "b1" });
    report.mockRejectedValue(new Error("unreadable"));
    render(<OfflineStatus />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole("status").textContent).toMatch(/^Not ready yet/);
  });

  it("says the device copy could not be read, rather than that it is empty", async () => {
    progress.mockResolvedValue({ saved: 2, total: 2, complete: true, build: "b1" });
    report.mockResolvedValue({ ...REPORT, owner: null, trips: undefined, unread: "VersionError: too old" });
    render(<OfflineStatus />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(lines()).toContain("The device copy could not be read. VersionError: too old");
  });

  it.each([
    ["an older worker, which does not answer", { state: "in control", waiting: false }],
    ["no worker", { state: "none", waiting: false }],
  ])("does not say the files are saved, and keeps asking, with %s", async (_name, worker) => {
    progress.mockResolvedValue({ saved: 2, total: 2, complete: true, build: "b1" });
    report.mockResolvedValueOnce({ ...REPORT, worker });
    render(<OfflineStatus />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByRole("status").textContent).toMatch(/^Not ready yet/);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByRole("status").textContent).toBe("Offline files saved");
  });

  const installedLastUsed = (ago: number) => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(display-mode: standalone)" }));
    window.localStorage.setItem("caesura_lock_after", "15m");
    window.localStorage.setItem("caesura_last_active", String(Date.now() - ago));
  };
  // Names, the account, when the person is away and where they were looking.
  const COVERED = /Iceland|acct-a|2026-12-2|\/trips\/t1/;

  // The page is outside the lock gate, so it must not read out what the lock covers.
  it("gives the number of trips and nothing of them while the installed app is past its lock", async () => {
    installedLastUsed(3_600_000);
    progress.mockResolvedValue({ saved: 2, total: 2, complete: true, build: "b1" });
    render(<OfflineStatus />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(lines()).toContain("1 saved, hidden while the app is locked.");
    expect(lines().join()).not.toMatch(COVERED);
  });

  // The page stops asking once the files are saved; the lock still runs.
  it("covers them when the idle time passes with the page left open, asking nothing more", async () => {
    installedLastUsed(0);
    progress.mockResolvedValue({ saved: 2, total: 2, complete: true, build: "b1" });
    render(<OfflineStatus />);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(lines().join()).toMatch(COVERED);
    await act(() => vi.advanceTimersByTimeAsync(16 * 60_000));
    expect(lines().join()).not.toMatch(COVERED);
    expect(progress).toHaveBeenCalledTimes(1);
  });
});
