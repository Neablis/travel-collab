import "fake-indexeddb/auto";
import { tripDetailFixture } from "@tc/factories";
import { openDeviceStore, openIndexedDbAdapter } from "@/lib/offline/store";
import { tripKeys } from "@/lib/queryKeys";
import { cleanup, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountScreen, accountTabFrom } from "./AccountScreen";
import { loadAskDraft, loadAskThread, saveAskDraft, saveAskThread } from "@/components/assistant/askThreadStore";
import { ownedAskName } from "@/lib/askOwnership";

// The tab is the route (SPEC §34.4, DRIFT §6 build-check 4), so the thing under
// test is the relationship between `?tab=` and what is on the page. The router
// is stubbed at the boundary: what matters is the URL this screen asks for, not
// that Next honours it.
let params = new URLSearchParams();
const push = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: (href: string) => push(href) }),
  useSearchParams: () => params,
}));

vi.mock("./useSessionUser", () => ({ useSessionUser: () => ({ id: "user-a", email: "sam@example.com" }) }));

const signOutMock = vi.fn();
vi.mock("next-auth/react", () => ({ signOut: (...args: unknown[]) => signOutMock(...args) }));

// Sign-out must go through `signOutHere`, which wipes the device copy first
// (ADR-098 decision 6): a path that calls next-auth directly leaves it behind.
// The copy is on disk and attached to nothing, as on a page with no AppShell.
async function keepATripOnDevice() {
  const adapter = openIndexedDbAdapter();
  const store = await openDeviceStore("acct-a", adapter);
  await store.write(tripKeys.detail("11111111-1111-4111-8111-111111111111"), tripDetailFixture());
  return adapter;
}

// The panels self-fetch and have their own suites; stubbing them keeps this
// file about the tabs. Each renders a marker so "which panel is mounted" is
// observable.
vi.mock("./ProfileSection", () => ({
  ProfileSection: ({ email }: { email: string }) => (
    <div data-testid="profile-panel">
      <span data-testid="profile-email">{email}</span>
    </div>
  ),
}));
vi.mock("./PlanSection", () => ({ PlanSection: () => <div data-testid="plan-panel" /> }));
// The two lists count their mounts, since each reads on mount: a second mount is a second read.
const mounts = vi.hoisted(() => ({ tokens: 0, apps: 0 }));
vi.mock("./TokensSection", async () => {
  const { useEffect } = await import("react");
  return {
    TokensSection: () => {
      useEffect(() => void (mounts.tokens += 1), []);
      return <div data-testid="tokens-panel" />;
    },
  };
});
vi.mock("./ConnectedAppsSection", async () => {
  const { useEffect } = await import("react");
  return {
    ConnectedAppsSection: () => {
      useEffect(() => void (mounts.apps += 1), []);
      return <div data-testid="apps-panel" />;
    },
  };
});
vi.mock("./TwoStepSection", () => ({
  TwoStepSection: ({ onRevoked }: { onRevoked?: () => void }) => (
    <div data-testid="two-step-panel">
      <button type="button" onClick={onRevoked}>
        Revoke everything
      </button>
    </div>
  ),
}));

function mount(tab?: string) {
  params = new URLSearchParams(tab === undefined ? "" : `tab=${tab}`);
  return render(<AccountScreen />);
}

// `PremiumSecurity` reads the plan itself, outside the stubbed panels. The read used to fail
// quietly on its relative URL in jsdom; through `send()` it reaches the unit lane's own-origin
// guard, so answer it, with a refusal the screen already copes with.
beforeEach(() => {
  push.mockClear();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("accountTabFrom", () => {
  it("reads the three tabs", () => {
    expect(accountTabFrom("profile")).toBe("profile");
    expect(accountTabFrom("plan")).toBe("plan");
    expect(accountTabFrom("security")).toBe("security");
  });

  // API tokens and Connected apps were Profile's sub-views at `?tab=tokens`
  // and `?tab=apps` until M55 part 6; links and bookmarks from then land on
  // the tab that holds them now.
  it("sends the old tokens and connected apps URLs to Security", () => {
    expect(accountTabFrom("tokens")).toBe("security");
    expect(accountTabFrom("apps")).toBe("security");
  });

  // A settings URL somebody bookmarked must not be able to rot into a blank
  // screen when a tab is renamed.
  it("falls back to Profile for anything it does not recognise", () => {
    expect(accountTabFrom(null)).toBe("profile");
    expect(accountTabFrom("")).toBe("profile");
    expect(accountTabFrom("billing")).toBe("profile");
    expect(accountTabFrom("PROFILE")).toBe("profile");
    expect(accountTabFrom("toString")).toBe("profile");
  });
});

describe("AccountScreen", () => {
  it("is a page with three tabs, Profile first", () => {
    mount();
    // Inside the page's `main` (axe landmark-one-main on every /account view).
    expect(within(screen.getByRole("main")).getByRole("heading", { name: "Account", level: 1 })).toBeTruthy();
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Profile", "Plan & usage", "Security"]);
    expect(screen.getByTestId("profile-panel")).toBeTruthy();
  });

  // §35.4 removed the heading's explanatory paragraph.
  it("does not explain itself under the heading", () => {
    mount();
    expect(screen.queryByText(/Everything true of you across every trip/)).toBeNull();
  });

  it.each([
    ["plan", "plan-panel"],
    ["security", "tokens-panel"],
    ["security", "apps-panel"],
    ["profile", "profile-panel"],
  ])("?tab=%s renders %s", (tab, panel) => {
    mount(tab);
    expect(screen.getByTestId(panel)).toBeTruthy();
  });

  // One mounted panel, not three hidden ones: `PlanSection` and `TokensSection`
  // both self-fetch on mount, so rendering all three would fire every request
  // on arrival to show one — and the token list is the one surface here whose
  // contents are credentials.
  it("mounts only the selected panel", () => {
    mount("plan");
    expect(screen.queryByTestId("profile-panel")).toBeNull();
    expect(screen.queryByTestId("tokens-panel")).toBeNull();
  });

  // The whole reason the tab is in the URL rather than in component state.
  it("navigates to a URL when a tab is taken, so the back button walks them", () => {
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Plan & usage" }));
    expect(push).toHaveBeenCalledWith("/account?tab=plan");
  });

  // `/account` and `/account?tab=profile` are the same page, and the bare path
  // is the one to leave in the address bar.
  it("drops the parameter for the default tab rather than writing ?tab=profile", () => {
    mount("plan");
    fireEvent.click(screen.getByRole("tab", { name: "Profile" }));
    expect(push).toHaveBeenCalledWith("/account");
  });

  it("takes the Security tab to its URL", () => {
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Security" }));
    expect(push).toHaveBeenCalledWith("/account?tab=security");
  });

  // Mitchell, M55 part 6: tokens and connected apps were buried at the foot of
  // Profile. Security holds both, tokens first, each a section under its own
  // heading — drawn here rather than inside the sections, which render nothing
  // until they have fetched — and Profile holds neither.
  describe("the Security tab", () => {
    it("holds Two-step sign-in, API tokens, then Connected apps, each a section named by its heading", () => {
      mount("security");
      const panel = screen.getByRole("tabpanel", { name: "Security" });
      expect(within(panel).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
        "Two-step sign-in",
        "API tokens",
        "Connected apps",
      ]);
      const tokens = within(panel).getByRole("region", { name: "API tokens" });
      const apps = within(panel).getByRole("region", { name: "Connected apps" });
      expect(tokens.contains(screen.getByTestId("tokens-panel"))).toBe(true);
      expect(apps.contains(screen.getByTestId("apps-panel"))).toBe(true);
    });

    it.each(["tokens", "apps"])("is what an old ?tab=%s link lands on", (old) => {
      mount(old);
      expect(screen.getByRole("tab", { name: "Security" }).getAttribute("aria-selected")).toBe("true");
      expect(screen.getByTestId("tokens-panel")).toBeTruthy();
      expect(screen.getByTestId("apps-panel")).toBeTruthy();
    });

    // M62 D8: the tick on the recovery-codes sheet revokes every token and app, and
    // lists that read only on mount would still show them live until a reload.
    it("reads the token and connected-app lists again once two-step sign-in has revoked everything", () => {
      mounts.tokens = 0;
      mounts.apps = 0;
      mount("security");
      expect(mounts).toEqual({ tokens: 1, apps: 1 });
      fireEvent.click(screen.getByRole("button", { name: "Revoke everything" }));
      expect(mounts).toEqual({ tokens: 2, apps: 2 });
    });

    it("is not on Profile", () => {
      mount();
      expect(screen.queryByTestId("tokens-panel")).toBeNull();
      expect(screen.queryByTestId("apps-panel")).toBeNull();
      expect(screen.queryByRole("heading", { name: "API tokens" })).toBeNull();
    });
  });

  it("passes the signed-in address to Profile", () => {
    mount();
    expect(screen.getByTestId("profile-email").textContent).toBe("sam@example.com");
  });

  // §34.4: a tab's label IS the section's heading, so the panel takes its
  // accessible name from the tab. Without the wiring the panel is an unlabelled
  // region and the heading it replaced is simply gone.
  it("labels the panel with its tab", () => {
    mount("plan");
    const panel = screen.getByRole("tabpanel");
    const tab = screen.getByRole("tab", { name: "Plan & usage" });
    expect(panel.getAttribute("aria-labelledby")).toBe(tab.id);
    expect(tab.getAttribute("aria-controls")).toBe(panel.id);
  });

  // **This asserted no sign out at all, and Wave 2's link 11 added one — for
  // the phone only.** Link 1's decision has two halves and this file now holds
  // both: the desktop's sign out stays in the avatar popover (the artboard has
  // none on `/account`), and the phone screen carries its own because §34.3
  // makes it a task the tab bar steps aside for, leaving no popover to hold it.
  //
  // **Which surface it renders on is NOT asserted here, and that is the lint
  // wall being right.** `md:hidden` is a class, jsdom has no media queries, and
  // this file is not a `components/ui/**` primitive — so "phone only" is a
  // claim this layer cannot honestly make. It belongs to the `phone` Playwright
  // project at 411px, which is link 16's work.
  //
  // What IS testable here is the half that would break the decision: that the
  // screen grows exactly one sign out. A second, always-visible one would be
  // the rule-4 duplication link 1 decided against, and it would be a real
  // regression a unit test can see.
  it("grows exactly one sign out, never a second alongside the popover's", () => {
    mount();
    expect(screen.getByTestId("account-sign-out").textContent).toBe("Sign out");
    expect(screen.getAllByRole("button", { name: /sign out/i })).toHaveLength(1);
  });

  it("asks before signing out while something on this device has not been sent", async () => {
    signOutMock.mockClear();
    const device = openIndexedDbAdapter();
    await device.put({ key: "outbox:one" } as never);
    mount();
    fireEvent.click(screen.getByTestId("account-sign-out"));
    expect(await screen.findByText(/^1 change hasn't been sent\./)).toBeTruthy();
    expect(signOutMock).not.toHaveBeenCalled();
    await device.clear();
  });

  it("signs out to the landing, clearing the signed-in hint first", async () => {
    document.cookie = "tc_signed_in=1; Path=/";
    mount();
    fireEvent.click(screen.getByTestId("account-sign-out"));
    // With the hint left behind, the landing's script would send the visitor
    // straight back to Home (ADR-078).
    await waitFor(() => expect(signOutMock).toHaveBeenCalledWith({ callbackUrl: "/" }));
    expect(document.cookie).not.toContain("tc_signed_in");
  });

  it("empties the trips kept on this device before it signs out", async () => {
    const adapter = await keepATripOnDevice();
    let keptAtSignOut: string[] | null = null;
    signOutMock.mockImplementation(async () => {
      keptAtSignOut = await adapter.keys();
    });
    mount();
    fireEvent.click(screen.getByTestId("account-sign-out"));
    await waitFor(() => expect(keptAtSignOut).toEqual([]));
  });

  // PR 426 review, finding 1: a shared browser keeps nothing this account
  // asked once it signs out, and nothing of another account goes with it.
  it("forgets this account's conversations and drafts on sign-out, and only this account's", async () => {
    saveAskThread(ownedAskName("user-a", "account"), [{ id: "u1", role: "user", text: "what did I spend?" }]);
    saveAskDraft(ownedAskName("user-a", "trip:t1"), "and dinner?");
    saveAskDraft(ownedAskName("user-b", "account"), "where next?");
    mount();
    fireEvent.click(screen.getByTestId("account-sign-out"));
    await waitFor(() => expect(loadAskThread(ownedAskName("user-a", "account"))).toEqual([]));
    expect(loadAskDraft(ownedAskName("user-a", "trip:t1"))).toBeNull();
    expect(loadAskDraft(ownedAskName("user-b", "account"))).toBe("where next?");
    window.localStorage.clear();
  });

  // §34.3: *"Done returns you to Trips."* The tab bar steps aside for this
  // screen, so without a way out the only one left is the browser's own
  // gesture — on the surface that has just removed the app's navigation.
  // §34.3: *"Done returns you to Trips."* The tab bar steps aside for this
  // screen, so without a way out the only one left is the browser's own
  // gesture — on the surface that has just removed the app's navigation.
  //
  // The destination is the testable half. That it is phone-only and 44px are
  // both class claims this layer cannot hold; link 16 walks them at 411px.
  it("gives the screen a way back to Trips", () => {
    mount();
    expect(screen.getByTestId("account-done").getAttribute("href")).toBe("/home");
  });
});
