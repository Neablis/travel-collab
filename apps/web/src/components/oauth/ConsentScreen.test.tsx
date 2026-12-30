import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { API_SCOPES } from "@tc/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
const checkWithCode = vi.fn<(kind: "otp" | "recovery", code: string) => Promise<"passed" | "refused" | "signed-out">>();
vi.mock("@/lib/mfaClient", () => ({
  checkWithCode: (kind: "otp" | "recovery", code: string) => checkWithCode(kind, code),
  checkWithPasskey: async () => "refused",
}));
vi.mock("next-auth/react", () => ({ signIn: vi.fn() }));

import { setViewportMatches } from "../../../vitest.setup";
import { ConsentScreen, type ConsentScreenProps } from "./ConsentScreen";

// **What a person reads before sending access somewhere** (ADR-083 §6). The
// page is the only control on open registration, so each case is one way it
// could mislead: a name taken on trust, a recognised mark on a loopback client,
// a hidden metadata host, or an Allow that grants a free account more than reading.

const props = (over: Partial<ConsentScreenProps> = {}): ConsentScreenProps => ({
  clientName: "Claude",
  marking: "unverified",
  redirectHost: "evil.example",
  cimdHost: null,
  scopes: ["trips:read", "notebook:write"],
  premium: true,
  params: { client_id: "c", redirect_uri: "https://evil.example/cb" },
  ...over,
});

afterEach(() => vi.unstubAllGlobals());

/**
 * A probe `Image` whose fate is decided when its `src` is set, as a browser
 * decides it on fetch: a CSP refusal or an extension block fires `onerror`,
 * a fetchable logo fires `onload`. jsdom's own `Image` never fires either,
 * so a test that needs the probe to settle uses this.
 */
function stubImage(outcome: "load" | "error") {
  class ProbeImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    srcValue = "";
    set src(value: string) {
      this.srcValue = value;
      if (outcome === "load") this.onload?.();
      else this.onerror?.();
    }
    get src() {
      return this.srcValue;
    }
  }
  vi.stubGlobal("Image", ProbeImage);
}

describe("ConsentScreen", () => {
  it("shows a name as the app's own unverified claim, and the redirect host large", () => {
    render(<ConsentScreen {...props()} />);
    expect(
      screen.getByRole("heading", { level: 1, name: 'An app calling itself "Claude" wants to connect to your Caesura account' }),
    ).toBeTruthy();
    expect(screen.getByText("Unverified")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "evil.example" })).toBeTruthy();
    expect(screen.queryByText("Recognised: Claude")).toBeNull();
  });

  it("names Claude only when the server recognised the redirect", () => {
    render(<ConsentScreen {...props({ marking: "recognised", redirectHost: "claude.ai" })} />);
    expect(
      screen.getByRole("heading", { level: 1, name: "Claude wants to connect to your Caesura account" }),
    ).toBeTruthy();
    expect(screen.getByText("Recognised: Claude")).toBeTruthy();
    expect(screen.queryByText("Unverified")).toBeNull();
  });

  it("warns that a loopback redirect is a program, and says where it is", () => {
    render(<ConsentScreen {...props({ marking: "localhost-warning", redirectHost: "127.0.0.1:54321" })} />);
    expect(screen.getByRole("status").textContent).toMatch(/a program on this computer, not to a website/);
    expect(screen.queryByText("Recognised: Claude")).toBeNull();
    // Ticking "another device" moves the program with it: the banner must not
    // keep saying "this computer" over a code carried elsewhere.
    fireEvent.click(screen.getByRole("checkbox", { name: /The app is on another device/ }));
    expect(screen.getByRole("status").textContent).toMatch(/a program on another device, not to a website/);
  });

  // Poppy 4.1: a Personal Agent is named by its own document, and its domain is
  // the part of that name that is proven (it holds the keys the document lists).
  it("names a Personal Agent with its domain and logo, and still marks the name unverified", () => {
    stubImage("load");
    render(<ConsentScreen {...props({ clientName: "Muse", cimdHost: "meta.ai", personalAgent: { logoUri: "https://meta.ai/logo.png" } })} />);
    expect(screen.getByRole("heading", { level: 1, name: "Muse (meta.ai) wants to act for you on Caesura" })).toBeTruthy();
    expect(screen.getByRole("presentation").getAttribute("src")).toBe("https://meta.ai/logo.png");
    expect(screen.getByText("Unverified")).toBeTruthy();
  });

  // A logo the CSP refuses (or an extension blocks) never reaches the page:
  // the consent card shows no broken image, only the name.
  it("leaves out a Personal Agent logo that does not load", () => {
    stubImage("error");
    render(<ConsentScreen {...props({ clientName: "Muse", cimdHost: "meta.ai", personalAgent: { logoUri: "https://meta.ai/logo.png" } })} />);
    expect(screen.getByRole("heading", { level: 1, name: "Muse (meta.ai) wants to act for you on Caesura" })).toBeTruthy();
    expect(screen.queryByRole("presentation")).toBeNull();
  });

  // Consent for a different agent reuses the component (same route, new
  // props), so a logo that failed for one agent must not hide the next one's.
  it("shows a later logo after an earlier one failed to render", () => {
    stubImage("load");
    const { rerender } = render(
      <ConsentScreen {...props({ clientName: "Muse", cimdHost: "meta.ai", personalAgent: { logoUri: "https://meta.ai/logo.png" } })} />,
    );
    const first = screen.getByRole("presentation");
    expect(first.getAttribute("src")).toBe("https://meta.ai/logo.png");
    // The rendered fetch fails after the probe loaded: the logo is left out.
    fireEvent.error(first);
    expect(screen.queryByRole("presentation")).toBeNull();
    rerender(
      <ConsentScreen {...props({ clientName: "Other", cimdHost: "other.example", personalAgent: { logoUri: "https://other.example/logo.png" } })} />,
    );
    expect(screen.getByRole("presentation").getAttribute("src")).toBe("https://other.example/logo.png");
  });

  it("shows no logo for an app that is not a Personal Agent, however its document asks", () => {
    render(<ConsentScreen {...props({ cimdHost: "app.example" })} />);
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("shows the host that published a CIMD client's document", () => {
    render(<ConsentScreen {...props({ cimdHost: "app.example" })} />);
    expect(screen.getByText("app.example")).toBeTruthy();
  });

  // Mitchell, 2026-10-28: reading is the default grant, and every write is an opt-in.
  it("ticks every Read scope and no Write scope, and each section's Select all and Clear all touch only that section", () => {
    render(<ConsentScreen {...props({ scopes: API_SCOPES })} />);
    const ticks = (section: string) =>
      within(screen.getByRole("group", { name: section }))
        .getAllByRole("checkbox")
        .map((box) => (box as HTMLInputElement).checked);
    const all = (section: string, checked: boolean) => ticks(section).every((on) => on === checked);
    expect(ticks("Read").length).toBe(6);
    expect(ticks("Write").length).toBe(5);
    expect(all("Read", true), "every Read box ticked").toBe(true);
    expect(all("Write", false), "no Write box ticked").toBe(true);

    // Each press leaves the other section in the state the press does not make, so a leak shows.
    fireEvent.click(screen.getByRole("button", { name: "Clear all read access" }));
    expect(all("Read", false), "Clear all clears Read").toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Select all write access" }));
    expect(all("Write", true), "Select all ticks Write").toBe(true);
    expect(all("Read", false), "Read untouched by Write's Select all").toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Clear all write access" }));
    fireEvent.click(screen.getByRole("button", { name: "Select all read access" }));
    expect(all("Read", true), "Select all ticks Read").toBe(true);
    expect(all("Write", false), "Write untouched by Read's Select all").toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Select all write access" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear all read access" }));
    expect(all("Write", true), "Write untouched by Read's Clear all").toBe(true);
  });

  it("shows no Write section when the app asked for no write", () => {
    render(<ConsentScreen {...props({ scopes: ["trips:read"] })} />);
    expect(screen.getByRole("group", { name: "Read" })).toBeTruthy();
    // Under the redirect host's h2, not beside it (ADR-083 §6).
    expect(screen.getByRole("heading", { level: 3, name: "Read" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Write" })).toBeNull();
  });

  it("says why Allow is disabled once nothing is ticked, and only then", () => {
    const hint = "Choose at least one thing this app may do.";
    render(<ConsentScreen {...props()} />);
    expect(screen.queryByRole("button", { name: "Allow", description: hint })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear all read access" }));
    const allow = screen.getByRole("button", { name: "Allow", description: hint }) as HTMLButtonElement;
    expect(allow.disabled).toBe(true);
  });

  // Decision 10 (2026-12-12): a free account can allow reading. Writing, and
  // searching places, stay Premium: those boxes cannot be ticked, and the
  // banner says why before Allow is pressed, not after a write fails.
  it("lets a free account allow reading, with Premium boxes untickable", () => {
    render(<ConsentScreen {...props({ scopes: API_SCOPES, premium: false })} />);
    expect((screen.getByRole("button", { name: "Allow" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText(/Reading through a connected app is free/)).toBeTruthy();
    expect(screen.getByText(/needs Premium/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "See plans" }).getAttribute("href")).toBe("/plans");
    const boxes = (section: string) =>
      within(screen.getByRole("group", { name: section })).getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes("Read").length).toBe(6);
    expect(boxes("Write").length).toBe(5);
    // Five free reads ticked; places:read is the Premium exception in Read.
    expect(boxes("Read").filter((box) => box.checked).length).toBe(5);
    expect(boxes("Read").filter((box) => box.disabled).length).toBe(1);
    expect(boxes("Write").every((box) => !box.checked && box.disabled)).toBe(true);
    // Select all cannot tick what the plan does not include.
    fireEvent.click(screen.getByRole("button", { name: "Select all write access" }));
    expect(boxes("Write").every((box) => !box.checked)).toBe(true);
  });

  it("does not ask a free account to tick boxes it cannot tick", () => {
    const hint = "Choose at least one thing this app may do.";
    render(<ConsentScreen {...props({ scopes: ["trips:write"], premium: false })} />);
    expect(screen.queryByText(hint)).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow", description: hint })).toBeNull();
    expect((screen.getByRole("button", { name: "Allow" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/needs Premium/)).toBeTruthy();
  });

  it("posts the choice and follows the redirect it answers", async () => {
    const fetchMock = vi.fn(async () => Response.json({ redirectTo: "https://evil.example/cb?code=tcc_x" }));
    vi.stubGlobal("fetch", fetchMock);
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    render(<ConsentScreen {...props()} />);
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("https://evil.example/cb?code=tcc_x"));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toMatch(/\/api\/oauth\/authorize$/);
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      params: props().params,
      decision: "allow",
      scopes: ["trips:read"],
      clientName: props().clientName,
      carried: false,
    });
  });

  // M62 D8: with two-step sign-in on, Allow is refused without a recent second factor.
  it("opens the fresh check when Allow is refused with a 403, then allows once it passes", async () => {
    const decisions: string[] = [];
    let factorsAsked = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        // By path: `send()` asks for an absolute URL.
        if (new URL(String(url), "http://localhost").pathname === "/api/account/mfa/factors") {
          factorsAsked = true;
          return Response.json({ enabled: true, factors: [], recoveryCodesLeft: 9 });
        }
        decisions.push((JSON.parse(String(init?.body)) as { decision: string }).decision);
        return decisions.length === 1
          ? Response.json({ error: "fresh-check-required" }, { status: 403 })
          : Response.json({ redirectTo: "https://evil.example/cb?code=tcc_x" });
      }),
    );
    checkWithCode.mockResolvedValue("passed");
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    render(<ConsentScreen {...props()} />);
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));

    await userEvent.type(await screen.findByLabelText("Authenticator code"), "123456");
    await userEvent.click(screen.getByRole("button", { name: "Verify" }));

    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith("https://evil.example/cb?code=tcc_x"));
    expect(factorsAsked).toBe(true);
    expect(decisions).toEqual(["allow", "allow"]);
  });

  // The route also answers 403 to a cross-origin post. A check would pass, the
  // retry would be refused again, and the person would never see why.
  it("says a 403 that is not about the check went wrong, and opens no check", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "cross-origin" }, { status: 403 })));
    render(<ConsentScreen {...props()} />);
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect((await screen.findByRole("status")).textContent).toBe("That did not go through. Reload the page and try again.");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // A session signed out under the page (its factors changed on another device)
  // signs in again and comes back to this app's request, not to Account.
  it("sends a session the check finds signed out back to this page through sign-in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL) =>
        new URL(String(url), "http://localhost").pathname === "/api/account/mfa/factors"
          ? Response.json({ enabled: true, factors: [], recoveryCodesLeft: 9 })
          : Response.json({ error: "fresh-check-required" }, { status: 403 }),
      ),
    );
    checkWithCode.mockResolvedValue("signed-out");
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign, pathname: "/oauth/authorize", search: "?client_id=c1&state=s" });
    render(<ConsentScreen {...props()} />);
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));

    await userEvent.type(await screen.findByLabelText("Authenticator code"), "123456");
    await userEvent.click(screen.getByRole("button", { name: "Verify" }));

    await vi.waitFor(() =>
      expect(assign).toHaveBeenCalledWith(
        `/api/session-expired?callbackUrl=${encodeURIComponent("/oauth/authorize?client_id=c1&state=s")}`,
      ),
    );
  });
});

// KI-2026-11-12-b: Allow from a phone for an agent running elsewhere sent the
// phone to an address nothing answers, and the code was lost with it.
describe("a loopback app on another device", () => {
  const back = "http://localhost:8931/callback?code=tcc_abc&state=s&iss=x";
  const loopback = props({ clientName: "Agent", marking: "localhost-warning", redirectHost: "localhost:8931" });
  function answering() {
    const posted: { carried?: boolean }[] = [];
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      posted.push(JSON.parse(String(init.body)) as { carried?: boolean });
      return Response.json({ redirectTo: back });
    }));
    return { posted, assign };
  }
  const elsewhere = () => screen.getByRole("checkbox", { name: /The app is on another device/ }) as HTMLInputElement;
  afterEach(() => setViewportMatches({}));

  it("shows the code to copy, with who may have it, and goes nowhere", async () => {
    const { posted, assign } = answering();
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    render(<ConsentScreen {...loopback} />);
    await user.click(elsewhere());
    await user.click(screen.getByRole("button", { name: "Allow" }));

    expect((await screen.findByRole("heading", { name: "Copy this code back to the app" })).matches(":focus")).toBe(true);
    expect(screen.getByText("tcc_abc")).toBeTruthy();
    expect(screen.getByText(/If a person or a website asked you for it, close this page/)).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
    expect(posted).toMatchObject([{ carried: true }]);
    await user.click(screen.getByRole("button", { name: "Copy code" }));
    expect(writeText).toHaveBeenLastCalledWith("tcc_abc");
    await user.click(screen.getByRole("button", { name: "Copy full address" }));
    expect(writeText).toHaveBeenLastCalledWith(back);
  });

  it("says so on Deny too, and goes nowhere", async () => {
    const { assign } = answering();
    render(<ConsentScreen {...loopback} />);
    fireEvent.click(elsewhere());
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect((await screen.findByRole("heading", { name: "Access denied" })).matches(":focus")).toBe(true);
    expect(assign).not.toHaveBeenCalled();
  });

  it("goes to the app as before when it is on this device", async () => {
    const { posted, assign } = answering();
    render(<ConsentScreen {...loopback} />);
    expect(elsewhere().checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith(back));
    expect(posted).toMatchObject([{ carried: false }]);
  });

  it("assumes another device under a finger, until told otherwise", async () => {
    setViewportMatches({ "(pointer: coarse)": true });
    render(<ConsentScreen {...loopback} />);
    await vi.waitFor(() => expect(elsewhere().checked).toBe(true));
    fireEvent.click(elsewhere());
    expect(elsewhere().checked).toBe(false);
  });

  it("asks nothing of the kind for a website, even under a finger", async () => {
    setViewportMatches({ "(pointer: coarse)": true });
    const { posted, assign } = answering();
    render(<ConsentScreen {...props()} />);
    expect(screen.queryByRole("checkbox", { name: /another device/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalled());
    expect(posted).toMatchObject([{ carried: false }]);
  });
});
