import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CloseAccountSection } from "./CloseAccountSection";

// Closing an account from Account: the confirm says what the terms say
// (2026-12-12 decision 3) before anything is sent.

const signOut = vi.fn(async () => undefined);
vi.mock("next-auth/react", () => ({ signOut: (...args: unknown[]) => signOut(...(args as [])) }));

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
