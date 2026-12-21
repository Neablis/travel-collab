import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionUserProvider } from "@/components/account/useSessionUser";

const attachAccountMock = vi.fn();
const detachAccountMock = vi.fn();
vi.mock("@/lib/offline/device", () => ({
  attachAccount: (...args: unknown[]) => attachAccountMock(...args),
  detachAccount: () => detachAccountMock(),
}));

import { DeviceCopy } from "./DeviceCopy";

afterEach(() => {
  cleanup();
  attachAccountMock.mockReset();
  detachAccountMock.mockReset();
});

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
});
