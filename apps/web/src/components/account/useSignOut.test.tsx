import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const unsent = vi.hoisted(() => vi.fn());
const signOutHere = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/lib/offline/outbox", () => ({ countUnsentChanges: unsent }));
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

  it("says how many changes would be lost, and Stay keeps the person signed in", async () => {
    unsent.mockResolvedValue(2);
    render(<Button />);
    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    expect(await screen.findByText(/^2 changes haven't been saved/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stay" }));
    expect(signOutHere).not.toHaveBeenCalled();
  });

  it("says a connection is needed, and wipes nothing, with no signal", async () => {
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    unsent.mockResolvedValue(2);
    render(<Button />);
    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    expect(await screen.findByText("You need a connection to sign out")).toBeTruthy();
    expect(signOutHere).not.toHaveBeenCalled();
    onLine.mockRestore();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    // Back to the question it had not asked yet.
    expect(await screen.findByText(/^2 changes haven't been saved/)).toBeTruthy();
  });

  it("says the same when the server did not answer", async () => {
    unsent.mockResolvedValue(0);
    signOutHere.mockResolvedValueOnce(false);
    render(<Button />);
    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    expect(await screen.findByText("You need a connection to sign out")).toBeTruthy();
  });

  it("says it is signing out while the server is slow, and asks once however often it is pressed", async () => {
    unsent.mockResolvedValue(0);
    signOutHere.mockClear();
    signOutHere.mockReturnValueOnce(new Promise<boolean>(() => {}));
    render(<Button />);
    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    expect(await screen.findByText("Signing out", undefined, { timeout: 3_000 })).toBeTruthy();
    expect(signOutHere).toHaveBeenCalledTimes(1);
  });

  it("says so when Try again finds no signal either", async () => {
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    render(<Button />);
    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/^Still no connection/)).toBeTruthy();
    onLine.mockRestore();
  });

  // A suggestion not yet sent asks "Leave site?" as the page goes, and the person can stay.
  it("can be pressed again when leaving the page was cancelled", async () => {
    unsent.mockResolvedValue(0);
    signOutHere.mockClear();
    render(<Button />);
    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(signOutHere).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(signOutHere).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
