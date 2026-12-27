import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { offlineStatus } from "@/lib/offline/status";
import { OfflineLinks } from "./OfflineLinks";

const followed = vi.fn();
const closed = vi.fn();

/**
 * A link standing for Next's `<Link>`: its own `onClick` (a popover closing) runs first, then it follows
 * only if nothing prevented the click. It keeps jsdom from navigating.
 */
function click(href: string) {
  render(
    <>
      <OfflineLinks />
      <a
        href={href}
        onClick={(event) => {
          closed();
          if (event.defaultPrevented) return;
          followed();
          event.preventDefault();
        }}
      >
        Go
      </a>
    </>,
  );
  fireEvent.click(screen.getByRole("link", { name: "Go" }));
}

const held = () => offlineStatus.getSnapshot().held;
const onLine = (value: boolean) => Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });

beforeEach(() => {
  window.history.replaceState(null, "", "/trips/abc");
  offlineStatus.reset();
  followed.mockClear();
  closed.mockClear();
  onLine(false);
});
afterEach(() => {
  cleanup();
  onLine(true);
});

describe("OfflineLinks", () => {
  it.each(["/home", "/trips/abc/pages", "https://example.com/trips/abc"])("holds a link to %s with no signal, and says so", (href) => {
    click(href);
    expect(followed).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/trips/abc");
    expect(held()).toBe(true);
  });

  // The account and notebook popovers close in their link's `onClick`; left open they cover the bar.
  it("still runs a held link's own click handler", () => {
    click("/account");
    expect(closed).toHaveBeenCalled();
    expect(followed).not.toHaveBeenCalled();
  });

  it("keeps the fragment of a view it pushes", () => {
    click("/trips/abc?view=Plan#day-2");
    expect(window.location.hash).toBe("#day-2");
  });

  it("switches to another view of the screen shown, without Next fetching it", () => {
    click("/trips/abc?view=Plan");
    expect(followed).not.toHaveBeenCalled();
    expect(window.location.search).toBe("?view=Plan");
    expect(held()).toBe(false);
  });

  it.each(["/offline-trip", "mailto:sam@example.com", "#day-2"])("leaves %s alone", (href) => {
    click(href);
    expect(followed).toHaveBeenCalled();
    expect(held()).toBe(false);
  });

  it("leaves every link alone while there is a signal", () => {
    onLine(true);
    click("/home");
    expect(followed).toHaveBeenCalled();
    expect(held()).toBe(false);
  });
});
