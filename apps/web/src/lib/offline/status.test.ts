import { beforeEach, describe, expect, it, vi } from "vitest";
import { offlineStatus } from "@/lib/offline/status";

const TRIP = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

beforeEach(() => offlineStatus.reset());

describe("offlineStatus", () => {
  it("records when each trip's copy was last saved", () => {
    offlineStatus.noteSaved(TRIP, 100);
    offlineStatus.noteSaved(TRIP, 250);
    offlineStatus.noteSaved(OTHER, 50);
    expect(offlineStatus.getSnapshot().savedAt).toEqual({ [TRIP]: 250, [OTHER]: 50 });
  });

  // The bar says "as saved at HH:MM", so it must name the OLDEST thing on screen.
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

  it("forgets one trip's saved and served times when its copy goes", () => {
    offlineStatus.noteSaved(TRIP, 100);
    offlineStatus.noteServed(TRIP, 100);
    offlineStatus.noteSaved(OTHER, 50);
    offlineStatus.forget(TRIP);
    expect(offlineStatus.getSnapshot()).toEqual({ savedAt: { [OTHER]: 50 }, served: {}, held: false });
  });

  it("hands a subscriber a new snapshot only when something changed", () => {
    const listener = vi.fn();
    const stop = offlineStatus.subscribe(listener);
    const before = offlineStatus.getSnapshot();
    offlineStatus.noteSaved(TRIP, 100);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(offlineStatus.getSnapshot()).not.toBe(before);
    // Nothing moves: no notice, and the same object, which `useSyncExternalStore` needs.
    const settled = offlineStatus.getSnapshot();
    offlineStatus.noteSaved(TRIP, 100);
    offlineStatus.clearServed(OTHER);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(offlineStatus.getSnapshot()).toBe(settled);
    stop();
    offlineStatus.noteSaved(TRIP, 999);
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
