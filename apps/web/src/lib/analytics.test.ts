// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANALYTICS_COLLECT_PATH, ANALYTICS_SCRIPT_PATH, doNotTrackIsSet, track } from "./analytics";

/** A page's `navigator`, with one privacy signal set the way a browser sets it. */
function signal(name: "doNotTrack" | "globalPrivacyControl" | "msDoNotTrack", value: unknown) {
  Object.defineProperty(window.navigator, name, { value, configurable: true });
}

afterEach(() => {
  // jsdom's navigator has none of these of its own: removing ours restores it.
  for (const name of ["doNotTrack", "globalPrivacyControl", "msDoNotTrack"]) {
    Reflect.deleteProperty(window.navigator, name);
  }
  Reflect.deleteProperty(window, "doNotTrack");
  Reflect.deleteProperty(window, "umami");
});

function stubUmami() {
  const umami = { track: vi.fn(), identify: vi.fn() };
  Object.defineProperty(window, "umami", { value: umami, configurable: true });
  return umami;
}

describe("track()", () => {
  it("hands the event name and its data to Umami's tracker", () => {
    const umami = stubUmami();
    track("cta-click", { where: "landing-hero" });
    expect(umami.track).toHaveBeenCalledWith("cta-click", { where: "landing-hero" });
  });

  it("sends an event with no payload without data", () => {
    const umami = stubUmami();
    track("discover-search");
    expect(umami.track).toHaveBeenCalledWith("discover-search", undefined);
  });

  it("is a no-op without the script (local, CI, forks)", () => {
    expect(() => track("cta-click", { where: "landing-hero" })).not.toThrow();
  });

  it("never throws when the tracker does", () => {
    const umami = stubUmami();
    umami.track.mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(() => track("demo-opened", { slug: "japan" })).not.toThrow();
  });

  // Umami's `data-do-not-track` reads Do Not Track and not Global Privacy
  // Control, so the page checks both itself, before the script mounts and
  // before every event (M65 decision 13).
  it.each([
    ["Do Not Track", () => signal("doNotTrack", "1")],
    ["Do Not Track on window (older Firefox and Safari)", () => Object.defineProperty(window, "doNotTrack", { value: "1", configurable: true })],
    ["Do Not Track in IE and old Edge", () => signal("msDoNotTrack", "1")],
    ["Global Privacy Control", () => signal("globalPrivacyControl", true)],
  ])("sends nothing under %s, even with the tracker loaded", (_name, set) => {
    const umami = stubUmami();
    set();
    track("cta-click", { where: "landing-hero" });
    expect(umami.track).not.toHaveBeenCalled();
  });
});

describe("doNotTrackIsSet()", () => {
  it("is false for a browser that sets neither signal, or sets them off", () => {
    expect(doNotTrackIsSet()).toBe(false);
    signal("doNotTrack", "0");
    signal("globalPrivacyControl", false);
    expect(doNotTrackIsSet()).toBe(false);
  });

  it("is true for Global Privacy Control alone, which Umami's own attribute would miss", () => {
    signal("globalPrivacyControl", true);
    expect(doNotTrackIsSet()).toBe(true);
  });
});

describe("the first-party paths", () => {
  it("are our own paths, and name neither Umami nor analytics", () => {
    for (const path of [ANALYTICS_SCRIPT_PATH, ANALYTICS_COLLECT_PATH]) {
      expect(path).toMatch(/^\/[a-z0-9/._-]+$/);
      expect(path).not.toMatch(/umami|analytic|stats|track|collect/i);
    }
    expect(ANALYTICS_SCRIPT_PATH).not.toBe(ANALYTICS_COLLECT_PATH);
  });
});
