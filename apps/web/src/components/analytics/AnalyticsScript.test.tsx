import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGNED_IN_HINT_COOKIE } from "@/lib/sessionHint";

// `next/script` injects the tag after load, which jsdom does not run; what is
// asserted is the props the mount gives it.
const scripts: Array<Record<string, unknown>> = [];
vi.mock("next/script", () => ({
  default: (props: Record<string, unknown>) => {
    scripts.push(props);
    return <span data-testid="umami-script" />;
  },
}));

import AnalyticsScript from "./AnalyticsScript";

const IDENTITY = { distinctId: "a".repeat(32), identity: { plan: "plus", signup_week: "2026-W48", ref: "direct" } };

const fetchMock = vi.fn();

function signal(name: "doNotTrack" | "globalPrivacyControl", value: unknown) {
  Object.defineProperty(window.navigator, name, { value, configurable: true });
}

beforeEach(() => {
  scripts.length = 0;
  fetchMock.mockReset().mockResolvedValue(new Response(JSON.stringify(IDENTITY), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.cookie = `${SIGNED_IN_HINT_COOKIE}=; Path=/; Max-Age=0`;
  Reflect.deleteProperty(window.navigator, "doNotTrack");
  Reflect.deleteProperty(window.navigator, "globalPrivacyControl");
  Reflect.deleteProperty(window, "umami");
});

const signedIn = () => {
  document.cookie = `${SIGNED_IN_HINT_COOKIE}=1; Path=/`;
};

describe("AnalyticsScript", () => {
  it("mounts the script from our own path, anonymous, for a browser with no signed-in hint", async () => {
    render(<AnalyticsScript src="/m/s.js" websiteId="site-1" />);
    await screen.findByTestId("umami-script");
    expect(scripts.at(-1)).toMatchObject({
      src: "/m/s.js",
      "data-website-id": "site-1",
      "data-host-url": window.location.origin,
      "data-do-not-track": "true",
      defer: true,
    });
    expect(scripts.at(-1)).not.toHaveProperty("data-distinct-id");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("carries the distinct id on the tag, and identifies with the three properties once loaded", async () => {
    signedIn();
    const identify = vi.fn();
    Object.defineProperty(window, "umami", { value: { track: vi.fn(), identify }, configurable: true });
    render(<AnalyticsScript src="/m/s.js" websiteId="site-1" />);
    await screen.findByTestId("umami-script");
    expect(scripts.at(-1)).toMatchObject({ "data-distinct-id": IDENTITY.distinctId });
    expect(fetchMock).toHaveBeenCalledWith(
      `${window.location.origin}/api/analytics/identity`,
      expect.objectContaining({ credentials: "same-origin" }),
    );

    act(() => (scripts.at(-1)!.onLoad as () => void)());
    expect(identify).toHaveBeenCalledWith(IDENTITY.distinctId, IDENTITY.identity);
  });

  it.each([
    ["answers 204", () => fetchMock.mockResolvedValue(new Response(null, { status: 204 }))],
    ["fails", () => fetchMock.mockRejectedValue(new Error("offline"))],
    ["answers 500", () => fetchMock.mockResolvedValue(new Response("no", { status: 500 }))],
  ])("still counts the visit, anonymously, when the identity route %s", async (_name, arrange) => {
    signedIn();
    arrange();
    render(<AnalyticsScript src="/m/s.js" websiteId="site-1" />);
    await screen.findByTestId("umami-script");
    expect(scripts.at(-1)).not.toHaveProperty("data-distinct-id");
  });

  // Umami's attribute reads Do Not Track only, so the mount checks both.
  it.each([
    ["Do Not Track", () => signal("doNotTrack", "1")],
    ["Global Privacy Control", () => signal("globalPrivacyControl", true)],
  ])("mounts nothing and fetches nothing under %s, signed in or not", async (_name, set) => {
    set();
    signedIn();
    render(<AnalyticsScript src="/m/s.js" websiteId="site-1" />);
    await waitFor(() => expect(fetchMock).not.toHaveBeenCalled());
    expect(screen.queryByTestId("umami-script")).toBeNull();
    expect(scripts).toEqual([]);
  });
});
