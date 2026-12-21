import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TRIP = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

// The screens are the route table's concern only as far as which one is drawn, with what.
vi.mock("@/components/board/TripBoardScreen", () => ({ TripBoardScreen: () => <p>board screen</p> }));
vi.mock("@/components/pages/NotebookScreen", () => ({ NotebookScreen: () => <p>notebook list</p> }));
vi.mock("@/components/pages/PageScreen", () => ({
  PageScreen: ({ pageId, from }: { pageId: string; from: string | null }) => <p>{`page ${pageId} from ${from}`}</p>,
}));
vi.mock("@/components/trip/context/TripProvider", () => ({
  TripProvider: ({ initial, children }: { initial: unknown; children: React.ReactNode }) => (
    <div data-testid="trip-provider" data-initial={String(initial)}>
      {children}
    </div>
  ),
}));
vi.mock("@/components/trip/context/FocusProvider", () => ({ FocusProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/trip/context/EditorHost", () => ({ EditorHost: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/trip/context/LensRouter", () => ({ LensRouter: ({ children }: { children: React.ReactNode }) => children }));

import { OfflineTripRouter } from "./OfflineTripRouter";

function setOnLine(value: boolean) {
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => value });
  window.dispatchEvent(new Event(value ? "online" : "offline"));
}

/**
 * Clicks, and says whether the router took it: it stops the click on its way down, so a click
 * that is the browser's still reaches the window, where the test ends it (jsdom has no navigation).
 */
function click(target: Element, init: MouseEventInit = {}): boolean {
  let reached = false;
  const end = (event: Event) => {
    reached = true;
    event.preventDefault();
  };
  window.addEventListener("click", end);
  fireEvent.click(target, init);
  window.removeEventListener("click", end);
  return !reached;
}

function mount() {
  render(
    <>
      <a href={`/trips/${TRIP}`}>Board</a>
      <a href={`/trips/${TRIP}/pages`}>Notebook</a>
      <a href={`/trips/${TRIP}/pages/p-1?from=overview`}>A page</a>
      <a href={`/trips/${TRIP}/settings`}>Settings</a>
      <a href={`/trips/${OTHER}/pages`}>Other trip</a>
      <a href="https://example.com/trips/x">Away</a>
      <a href={`/trips/${TRIP}/pages`} target="_blank">New tab</a>
      <OfflineTripRouter tripId={TRIP}>
        <p>server screen</p>
      </OfflineTripRouter>
    </>,
  );
}

beforeEach(() => {
  refresh.mockReset();
  setOnLine(true);
  window.history.replaceState(null, "", `/trips/${TRIP}`);
});
afterEach(() => {
  cleanup();
  setOnLine(true);
});

describe("OfflineTripRouter", () => {
  it("draws the server's screen and takes no click while there is a signal", () => {
    mount();
    expect(click(screen.getByRole("link", { name: "Notebook" }))).toBe(false);
    expect(screen.getByText("server screen")).toBeTruthy();
    expect(window.location.pathname).toBe(`/trips/${TRIP}`);
  });

  it("draws the notebook, then a page, from the route table when a same-trip link is clicked offline", () => {
    mount();
    act(() => setOnLine(false));
    expect(click(screen.getByRole("link", { name: "Notebook" }))).toBe(true);
    expect(screen.getByText("notebook list")).toBeTruthy();
    expect(screen.queryByText("server screen")).toBeNull();
    expect(window.location.pathname).toBe(`/trips/${TRIP}/pages`);

    expect(click(screen.getByRole("link", { name: "A page" }))).toBe(true);
    expect(screen.getByText("page p-1 from overview")).toBeTruthy();
    expect(window.location.pathname + window.location.search).toBe(`/trips/${TRIP}/pages/p-1?from=overview`);
  });

  it("draws the board with no first data, so its provider reads for itself", () => {
    window.history.replaceState(null, "", `/trips/${TRIP}/pages`);
    mount();
    act(() => setOnLine(false));
    click(screen.getByRole("link", { name: "Board" }));
    expect(screen.getByText("board screen")).toBeTruthy();
    expect(screen.getByTestId("trip-provider").getAttribute("data-initial")).toBe("null");
  });

  it.each([
    ["a route outside the table", "Settings"],
    ["another trip", "Other trip"],
    ["another origin", "Away"],
    ["a new tab", "New tab"],
  ])("leaves %s to the browser", (_name, label) => {
    mount();
    act(() => setOnLine(false));
    expect(click(screen.getByRole("link", { name: label }))).toBe(false);
    expect(screen.getByText("server screen")).toBeTruthy();
  });

  it("leaves a modified click to the browser", () => {
    mount();
    act(() => setOnLine(false));
    expect(click(screen.getByRole("link", { name: "Notebook" }), { ctrlKey: true })).toBe(false);
    expect(screen.getByText("server screen")).toBeTruthy();
  });

  it("draws the screen of the entry back and forward land on", () => {
    mount();
    act(() => setOnLine(false));
    click(screen.getByRole("link", { name: "Notebook" }));
    act(() => {
      window.history.replaceState(null, "", `/trips/${TRIP}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(screen.getByText("board screen")).toBeTruthy();
  });

  it("drops what it drew and refreshes when the signal returns", () => {
    mount();
    act(() => setOnLine(false));
    click(screen.getByRole("link", { name: "Notebook" }));
    expect(refresh).not.toHaveBeenCalled();
    act(() => setOnLine(true));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByText("server screen")).toBeTruthy();
  });

  it("does not refresh on a return of signal when it drew nothing", () => {
    mount();
    act(() => setOnLine(false));
    act(() => setOnLine(true));
    expect(refresh).not.toHaveBeenCalled();
  });
});
