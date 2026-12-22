import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The real empties, on one store this test can look into.
vi.mock("@/lib/offline/store", async (original) => {
  const real = await original<typeof import("@/lib/offline/store")>();
  const adapter = real.memoryAdapter();
  return { ...real, adapter, wipeDeviceStore: () => real.wipeDeviceStore(adapter), shedDeviceCopy: () => real.shedDeviceCopy(adapter) };
});
vi.mock("@/lib/offline/device", () => ({
  attachAccount: vi.fn(),
  detachAccount: vi.fn(),
  // What `net.ts`'s outbox asks of the same module as it loads: no copy, so nothing to replay.
  deviceCopy: { subscribe: () => () => {} },
  deviceStore: async () => null,
  attachedAccount: () => null,
}));
vi.mock("@/components/front/AuthScreen", () => ({ AuthScreen: () => null }));

import * as store from "@/lib/offline/store";
import type { StoreAdapter } from "@/lib/offline/store";
import SignInPage from "./page";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SignInPage", () => {
  // A session that ends elsewhere (expired, the account closed, a second step reset) redirects here
  // before any app shell renders, so this is the only screen that can empty the copy it left behind.
  it("empties what an ended session had read, and keeps what it had not sent", async () => {
    const { adapter } = store as unknown as { adapter: StoreAdapter };
    for (const key of ["trip:t:detail", "outbox:trip:t:page:p#1", "conflict:trip:t:page:p"]) {
      await adapter.put({ key, value: {}, savedAt: 0, schemaVersion: store.SCHEMA_VERSION });
    }
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 200 })));
    render(await SignInPage({ searchParams: Promise.resolve({}) }));
    await vi.waitFor(async () => expect(await adapter.keys()).not.toContain("trip:t:detail"));
    expect(await adapter.keys()).toEqual(["outbox:trip:t:page:p#1", "conflict:trip:t:page:p"]);
  });
});
