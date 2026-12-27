import { beforeEach, describe, expect, it, vi } from "vitest";
import { offlineStatus } from "@/lib/offline/status";

const TRIP = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

beforeEach(() => offlineStatus.reset());

describe("offlineStatus", () => {
  it("keeps the trip to save, and the whole one before it, and forgets a trip that is gone", () => {
    offlineStatus.setSaved({ target: TRIP, tripId: OTHER, confirmedAt: 5, missing: null });
    expect([offlineStatus.keeps(TRIP), offlineStatus.keeps(OTHER)]).toEqual([true, true]);
    offlineStatus.forget(OTHER);
    expect(offlineStatus.getSnapshot().saved).toEqual({ target: TRIP, tripId: null, confirmedAt: null, missing: null });
    expect(offlineStatus.keeps(OTHER)).toBe(false);
  });

  it("records the oldest saved time among the entries answered from the device", () => {
    offlineStatus.noteServed(TRIP, 300);
    offlineStatus.noteServed(TRIP, 100);
    offlineStatus.noteServed(TRIP, 200);
    expect(offlineStatus.getSnapshot().served).toEqual({ [TRIP]: 100 });
  });

  it("forgets that a trip was served once the network answers for it again", () => {
    offlineStatus.noteServed(TRIP, 100);
    offlineStatus.noteServed(OTHER, 100);
    offlineStatus.clearServed(TRIP);
    expect(offlineStatus.getSnapshot().served).toEqual({ [OTHER]: 100 });
  });

  it("forgets one trip's served time when its copy goes", () => {
    offlineStatus.noteServed(TRIP, 100);
    offlineStatus.noteServed(OTHER, 50);
    offlineStatus.forget(TRIP);
    expect(offlineStatus.getSnapshot().served).toEqual({ [OTHER]: 50 });
  });

  it("hands a subscriber a new snapshot only when something changed", () => {
    const listener = vi.fn();
    const stop = offlineStatus.subscribe(listener);
    const before = offlineStatus.getSnapshot();
    offlineStatus.setSaving(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(offlineStatus.getSnapshot()).not.toBe(before);
    // Nothing moves: no notice, and the same object, which `useSyncExternalStore` needs.
    const settled = offlineStatus.getSnapshot();
    offlineStatus.setSaving(true);
    offlineStatus.clearServed(OTHER);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(offlineStatus.getSnapshot()).toBe(settled);
    stop();
    offlineStatus.setSaving(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("forgets every key once the signal is back, so an old age cannot come back", () => {
    offlineStatus.noteServed(TRIP, 100, "a");
    offlineStatus.clearAllServed();
    offlineStatus.noteServed(TRIP, 300, "b");
    offlineStatus.noteServed(TRIP, 400, "c");
    offlineStatus.clearServed(TRIP, "b");
    expect(offlineStatus.getSnapshot().served).toEqual({ [TRIP]: 400 });
  });
});
