// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasSavedTrip } from "@/lib/offline/hasSavedTrip";
import { writeSavedRecord } from "@/lib/offline/status";
import { memoryAdapter } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import { SIGNED_IN_HINT_COOKIE } from "@/lib/sessionHint";

const adapter = memoryAdapter();

vi.mock("@/lib/offline/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/offline/store")>()),
  defaultAdapter: () => adapter,
}));

afterEach(async () => {
  document.cookie = `${SIGNED_IN_HINT_COOKIE}=; Path=/; Max-Age=0`;
  await adapter.clear();
});

// PR 918: a signed-out browser still holding a copy must not offer to open it.
describe("hasSavedTrip", () => {
  it("answers no to a browser with no signed-in hint, whatever the device still holds", async () => {
    await adapter.setAccount("acct-a");
    await writeSavedRecord(adapter, { target: "x", tripId: "x", confirmedAt: 1, missing: null }, "acct-a");
    await adapter.put({ key: tripKeys.detail("x"), value: {}, savedAt: 1, schemaVersion: 1 }, "acct-a");

    expect(await hasSavedTrip()).toBe(false);

    // The same copy, signed in: the refusal above was the hint's and nothing else's.
    document.cookie = `${SIGNED_IN_HINT_COOKIE}=1; Path=/`;
    expect(await hasSavedTrip()).toBe(true);
  });
});
