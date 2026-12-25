import { afterEach, describe, expect, it, vi } from "vitest";
import { chooseTrip } from "@/lib/offline/chosenTrip";
import { offlineStatus } from "@/lib/offline/status";
import { memoryAdapter } from "@/lib/offline/store";

const adapter = memoryAdapter();
const save = vi.fn(async () => undefined);
vi.mock("@/lib/offline/device", () => ({ deviceStore: async () => ({ adapter }) }));
vi.mock("@/lib/offline/warm", () => ({ keepSavedTripAfresh: () => save() }));

afterEach(() => offlineStatus.reset());

describe("chooseTrip", () => {
  it("keeps the choice for the account, says it, and saves afresh", async () => {
    await adapter.setAccount("acct-a");
    await chooseTrip("trip-a");
    expect(await adapter.chosen()).toBe("trip-a");
    expect(offlineStatus.getSnapshot().chosen).toBe("trip-a");
    expect(save).toHaveBeenCalledTimes(1);
  });

  // PR 917 review: nothing catches it on the screens that call this.
  it("does not reject when the device will not keep the choice", async () => {
    await adapter.setAccount("acct-a");
    const refused = vi.spyOn(adapter, "setChosen").mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"));
    await expect(chooseTrip("trip-b")).resolves.toBeUndefined();
    expect(offlineStatus.getSnapshot().chosen).not.toBe("trip-b");
    refused.mockRestore();
  });
});
