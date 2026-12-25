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
});
