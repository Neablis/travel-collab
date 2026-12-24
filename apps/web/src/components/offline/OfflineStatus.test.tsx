import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const progress = vi.hoisted(() => vi.fn());
vi.mock("@/lib/offline/codeSet", () => ({ codeSetProgress: progress }));

import { OfflineStatus } from "./OfflineStatus";

describe("OfflineStatus", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("caches", {});
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    progress.mockReset();
  });

  // Each ask fetches the file list and opens the caches: not for ever, once there is nothing left to see.
  it("asks until the files are saved, and no longer", async () => {
    progress.mockResolvedValueOnce({ saved: 1, total: 2, complete: false }).mockResolvedValue({ saved: 2, total: 2, complete: true });
    render(<OfflineStatus />);
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(screen.getByRole("status").textContent).toBe("Offline files saved");
    expect(progress).toHaveBeenCalledTimes(2);
  });
});
