import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionUserProvider } from "@/components/account/useSessionUser";

const attachAccountMock = vi.fn();
const detachAccountMock = vi.fn();
vi.mock("@/lib/offline/device", () => ({
  attachAccount: (...args: unknown[]) => attachAccountMock(...args),
  detachAccount: () => detachAccountMock(),
}));

const wipeMock = vi.fn(async () => undefined);
vi.mock("@/lib/offline/store", () => ({ wipeDeviceStore: () => wipeMock() }));

import { DeviceCopy } from "./DeviceCopy";

afterEach(() => {
  cleanup();
  attachAccountMock.mockReset();
  detachAccountMock.mockReset();
  wipeMock.mockClear();
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => true });
});

function setOnLine(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
}

describe("DeviceCopy", () => {
  it("opens the copy for the signed-in account", () => {
    render(
      <SessionUserProvider initialUser={{ id: "acct-a" }}>
        <DeviceCopy />
      </SessionUserProvider>,
    );
    expect(attachAccountMock).toHaveBeenCalledWith("acct-a");
    expect(detachAccountMock).not.toHaveBeenCalled();
  });

  it("detaches for a reader nobody is signed in as", () => {
    render(
      <SessionUserProvider noSessionCookie>
        <DeviceCopy />
      </SessionUserProvider>,
    );
    expect(detachAccountMock).toHaveBeenCalled();
    expect(attachAccountMock).not.toHaveBeenCalled();
  });

  it("leaves the copy alone while the session is still being asked", () => {
    // No provider and no served user: `useSessionUser` is `undefined` until its read answers.
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => undefined)));
    render(<DeviceCopy />);
    vi.unstubAllGlobals();
    expect(attachAccountMock).not.toHaveBeenCalled();
    expect(detachAccountMock).not.toHaveBeenCalled();
  });

  // A session that ended elsewhere (expired, the account closed on another device, an admin's MFA
  // reset) never reaches this page's Sign out, so the copy would stay on the disk, readable.
  it("empties the copy, not only detaches it, once the session is confirmed gone while online", async () => {
    render(
      <SessionUserProvider noSessionCookie>
        <DeviceCopy />
      </SessionUserProvider>,
    );
    await vi.waitFor(() => expect(wipeMock).toHaveBeenCalledTimes(1));
  });

  it("never empties the copy offline: a session that could not be confirmed is not one that ended", () => {
    setOnLine(false);
    render(
      <SessionUserProvider noSessionCookie>
        <DeviceCopy />
      </SessionUserProvider>,
    );
    expect(detachAccountMock).toHaveBeenCalled();
    expect(wipeMock).not.toHaveBeenCalled();
  });

  // Another tab may have signed in since: its copy is not this signed-out tab's to empty on every blip.
  it("empties the copy once, not again each time the signal comes and goes", async () => {
    render(
      <SessionUserProvider noSessionCookie>
        <DeviceCopy />
      </SessionUserProvider>,
    );
    await vi.waitFor(() => expect(wipeMock).toHaveBeenCalledTimes(1));
    for (const value of [false, true]) {
      setOnLine(value);
      act(() => void window.dispatchEvent(new Event(value ? "online" : "offline")));
    }
    expect(wipeMock).toHaveBeenCalledTimes(1);
  });

  it("never empties the copy while the session is still being asked, or for a signed-in account", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => undefined)));
    render(<DeviceCopy />);
    render(
      <SessionUserProvider initialUser={{ id: "acct-a" }}>
        <DeviceCopy />
      </SessionUserProvider>,
    );
    vi.unstubAllGlobals();
    expect(wipeMock).not.toHaveBeenCalled();
  });
});
