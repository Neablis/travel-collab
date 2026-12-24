import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachAccount, detachAccount, deviceStore } from "@/lib/offline/device";
import { memoryAdapter, openDeviceStore } from "@/lib/offline/store";
import { clearQueryCache } from "@/lib/queryCache";
import { useWarmTrip } from "@/lib/offline/warm";

const fetchTripDetailMock = vi.fn();
vi.mock("@/lib/apiClient", () => ({
  fetchTrips: async () => ({ ok: false, error: { status: 500, message: "no" } }),
  fetchTripDetail: (...a: unknown[]) => fetchTripDetailMock(...a),
  fetchTripGlobals: async () => ({ ok: false, error: { status: 500, message: "no" } }),
  fetchTripAccess: async () => ({ ok: false, error: { status: 500, message: "no" } }),
}));
vi.mock("@/lib/pagesClient", () => ({
  fetchPages: async () => ({ ok: false, error: { status: 500, message: "no" } }),
  fetchPageView: async () => ({ ok: false, error: { status: 500, message: "no" } }),
}));

const TRIP = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  clearQueryCache();
  fetchTripDetailMock.mockResolvedValue({ ok: false, error: { status: 500, message: "no" } });
});
afterEach(() => {
  cleanup();
  detachAccount();
  fetchTripDetailMock.mockReset();
});

describe("useWarmTrip", () => {
  it("warms a trip that opened before the session was known, once the copy attaches", async () => {
    renderHook(() => useWarmTrip(TRIP, true));
    // No copy yet: the warm skips without reading anything.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchTripDetailMock).not.toHaveBeenCalled();

    await act(async () => {
      attachAccount("acct-a", (key) => openDeviceStore(key, memoryAdapter()));
      await deviceStore();
    });
    await vi.waitFor(() => expect(fetchTripDetailMock).toHaveBeenCalledTimes(1));
    // `waitFor` passes on the first call; a warm that re-ran itself has run its effect by the time `act` is done.
    await act(async () => undefined);
    expect(fetchTripDetailMock).toHaveBeenCalledTimes(1);
  });
});
