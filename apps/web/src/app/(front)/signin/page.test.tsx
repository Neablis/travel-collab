import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const wipeMock = vi.fn(async () => undefined);
vi.mock("@/lib/offline/store", () => ({ wipeDeviceStore: () => wipeMock() }));
vi.mock("@/lib/offline/device", () => ({ attachAccount: vi.fn(), detachAccount: vi.fn() }));
vi.mock("@/components/front/AuthScreen", () => ({ AuthScreen: () => null }));

import SignInPage from "./page";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SignInPage", () => {
  // A session that ends elsewhere (expired, the account closed, a second step reset) redirects here
  // before any app shell renders, so this is the only screen that can empty the copy it left behind.
  it("empties the device copy of a session that has ended", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 200 })));
    render(await SignInPage({ searchParams: Promise.resolve({}) }));
    await vi.waitFor(() => expect(wipeMock).toHaveBeenCalledTimes(1));
  });
});
