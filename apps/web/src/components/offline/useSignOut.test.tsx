import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const unsent = vi.hoisted(() => vi.fn());
const signOutHere = vi.hoisted(() => vi.fn());
vi.mock("@/lib/offline/outbox", () => ({ hasUnsentChanges: unsent }));
vi.mock("@/lib/offline/store", () => ({ defaultAdapter: () => ({}) }));
vi.mock("@/lib/signOutHere", () => ({ signOutHere }));

import { useSignOut } from "./useSignOut";

function Button() {
  const { signOut, dialog } = useSignOut("acct-a");
  return (
    <>
      <button onClick={signOut}>Leave</button>
      {dialog}
    </>
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("useSignOut", () => {
  // Signing out wipes the device, so a device that could not be asked may still hold unsent words.
  it("asks before signing out when the device cannot say whether anything is unsent", async () => {
    unsent.mockRejectedValue(new DOMException("tc-device did not answer", "TimeoutError"));
    render(<Button />);
    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    expect(await screen.findByText(/could not check/i)).toBeTruthy();
    expect(signOutHere).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(signOutHere).toHaveBeenCalledWith("acct-a");
  });
});
