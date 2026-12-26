import "fake-indexeddb/auto";
import { tripDetailFixture } from "@tc/factories";
import { openDeviceStore, openIndexedDbAdapter, SCHEMA_VERSION } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CloseAccountSection } from "./CloseAccountSection";

// Closing an account from Account: the confirm says what the terms say
// (2026-12-12 decision 3) before anything is sent.

const signOut = vi.fn(async () => undefined);
vi.mock("next-auth/react", () => ({ signOut: (...args: unknown[]) => signOut(...(args as [])) }));

// Sign-out must go through `signOutHere`, which wipes the device copy first
// (ADR-098 decision 6): a path that calls next-auth directly leaves it behind.
// The copy is on disk and attached to nothing, as on a page with no AppShell.
async function keepATripOnDevice() {
  const adapter = openIndexedDbAdapter();
  const store = await openDeviceStore("acct-a", adapter);
  await store.write(tripKeys.detail("11111111-1111-4111-8111-111111111111"), tripDetailFixture());
  return adapter;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  signOut.mockClear();
});

describe("CloseAccountSection", () => {
  it("confirms with the retained-data wording, then closes and signs out", async () => {
    const calls: { url: string; method: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        calls.push({ url: new URL(String(url), "http://localhost").pathname, method: init?.method ?? "GET" });
        return new Response(JSON.stringify({ closed: true }), { status: 200 });
      }),
    );
    render(<CloseAccountSection />);

    fireEvent.click(screen.getByRole("button", { name: "Close account" }));
    const dialog = await screen.findByRole("dialog");
    // The terms' own claims: access ends, data is retained rather than
    // deleted, and restoring goes through support.
    expect(dialog.textContent).toContain("ends access");
    expect(dialog.textContent).toContain("does not delete your data");
    expect(dialog.textContent).toContain("retains your data after closing");
    expect(dialog.textContent).toContain("mitchell@demarcosoftware.com");
    // Shared content outlives the close, Playbooks included: the confirm
    // must not let someone close expecting their published Playbooks to
    // come down with the account.
    expect(dialog.textContent).toContain("Playbooks you have published stay public");

    fireEvent.click(screen.getByRole("button", { name: "Close my account" }));
    await waitFor(() => expect(signOut).toHaveBeenCalled());
    expect(calls).toEqual([{ url: "/api/account/close", method: "POST" }]);
  });

  // Closing wipes this device, so what it holds unsaved is said before the person agrees.
  it("says in the confirm that closing deletes the changes this device has not saved", async () => {
    const adapter = await keepATripOnDevice();
    await adapter.put({ key: "conflict:one", value: {}, savedAt: 1, schemaVersion: SCHEMA_VERSION }, "acct-a");
    render(<CloseAccountSection />);
    fireEvent.click(screen.getByRole("button", { name: "Close account" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(/1 change hasn't been saved.*Closing your account deletes it/);
    await adapter.remove(["conflict:one"]);
  });

  it("empties the trips kept on this device before it signs out", async () => {
    const adapter = await keepATripOnDevice();
    let keptAtSignOut: string[] | null = null;
    signOut.mockImplementationOnce(async () => {
      keptAtSignOut = await adapter.keys();
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ closed: true }), { status: 200 })));
    render(<CloseAccountSection />);
    fireEvent.click(screen.getByRole("button", { name: "Close account" }));
    fireEvent.click(await screen.findByRole("button", { name: "Close my account" }));
    await waitFor(() => expect(keptAtSignOut).toEqual([]));
  });

  // PR 898 review: sign-out waits on the wipe, and a second press got a 401 and said it was still open.
  it("stays busy once sign-out has started, so the account cannot be closed twice", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ closed: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<CloseAccountSection />);
    fireEvent.click(screen.getByRole("button", { name: "Close account" }));
    const confirm = await screen.findByRole("button", { name: "Close my account" });
    fireEvent.click(confirm);
    await waitFor(() => expect(signOut).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Close my account" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps the account open and says so when the close fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "close-failed" }), { status: 502 })),
    );
    render(<CloseAccountSection />);

    fireEvent.click(screen.getByRole("button", { name: "Close account" }));
    fireEvent.click(await screen.findByRole("button", { name: "Close my account" }));

    expect(await screen.findByText(/could not be closed/i)).toBeTruthy();
    expect(signOut).not.toHaveBeenCalled();
  });
});
