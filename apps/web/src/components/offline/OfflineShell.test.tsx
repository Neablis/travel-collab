import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryAdapter, type StoreAdapter } from "@/lib/offline/store";

const device = vi.hoisted(() => ({ adapter: null as StoreAdapter | null, realRouter: false }));
vi.mock("@/lib/offline/store", async (original) => ({
  ...(await original<typeof import("@/lib/offline/store")>()),
  defaultAdapter: () => device.adapter,
}));
// The chrome and the router are their own tests' subjects; what is under test is what the shell tells them.
vi.mock("@/components/AppShell", () => ({ AppShell: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/offline/OfflineRouter", async (original) => {
  const real = await original<typeof import("@/components/offline/OfflineRouter")>();
  return {
    ...real,
    OfflineRouter: (props: React.ComponentProps<typeof real.OfflineRouter>) =>
      device.realRouter ? <real.OfflineRouter {...props} /> : props.account === null ? props.children : <p>{`drawn for ${props.account}`}</p>,
  };
});
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("next-auth/react", () => ({ signOut: vi.fn() }));

import { shellPage } from "./OfflineRouter";
import { OfflineShell } from "./OfflineShell";

async function kept(...keys: string[]): Promise<void> {
  document.cookie = "tc_signed_in=1; Path=/";
  device.adapter = memoryAdapter();
  await device.adapter.setAccount("acct-a");
  for (const key of keys) await device.adapter.put({ key, value: {}, savedAt: 0, schemaVersion: 1 });
}

afterEach(() => {
  cleanup();
  device.realRouter = false;
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  document.cookie = "tc_signed_in=; Path=/; Max-Age=0";
});

describe("OfflineShell", () => {
  it("draws for the account that owns the device copy", async () => {
    await kept("trips:list");
    render(<OfflineShell />);
    expect(await screen.findByText("drawn for acct-a")).toBeTruthy();
  });

  // A wipe that failed or timed out at sign-out leaves the copy; the hint is cleared before it, at once.
  it("draws nothing of a copy nobody is signed in to", async () => {
    await kept("trips:list");
    document.cookie = "tc_signed_in=; Path=/; Max-Age=0";
    render(<OfflineShell />);
    expect(await screen.findByText(/^No trip is saved on this phone/)).toBeTruthy();
  });

  it.each([
    ["no copy at all", [] as string[]],
    ["only what waits to be sent", ["outbox:1"]],
  ])("says nothing is saved with %s", async (_name, keys) => {
    await kept(...keys);
    render(<OfflineShell />);
    expect(await screen.findByText(/^No trip is saved on this phone/)).toBeTruthy();
    expect(screen.queryByText(/^drawn for/)).toBeNull();
  });

  it("says the copy could not be read, not that there is none, and reads it again when asked", async () => {
    await kept("trips:list");
    const good = device.adapter!;
    device.adapter = {
      ...good,
      account: async () => {
        throw new DOMException("tc-device did not answer", "TimeoutError");
      },
    };
    render(<OfflineShell />);
    expect(await screen.findByText(/could not be read/)).toBeTruthy();
    expect(screen.queryByText(/^No trip is saved/)).toBeNull();
    device.adapter = good;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("drawn for acct-a")).toBeTruthy();
  });

  it("leaves the unreadable screen for the real page once the server answers", async () => {
    device.realRouter = true;
    const loadAgain = vi.spyOn(shellPage, "loadAgain").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ user: { id: "acct-a" } })))));
    await kept("trips:list");
    device.adapter = {
      ...device.adapter!,
      account: async () => {
        throw new DOMException("tc-device did not answer", "TimeoutError");
      },
    };
    render(<OfflineShell />);
    await vi.waitFor(() => expect(loadAgain).toHaveBeenCalled());
  });

  // The lock is not skipped because there is no server: it stays shut here until part 7.
  it("keeps the installed app's lock in front of the saved copy", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(display-mode: standalone)" }));
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("offline"))));
    window.localStorage.setItem("caesura_lock_after", "15m");
    window.localStorage.setItem("caesura_last_active", String(Date.now() - 3_600_000));
    await kept("trips:list");
    render(<OfflineShell />);
    expect(await screen.findByRole("dialog", { name: "Caesura is locked" })).toBeTruthy();
  });
});
