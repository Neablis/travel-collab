import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSendFailures, send } from "@/lib/net";
import { cachedRead } from "@/lib/queryCache";

const TRIP = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const refresh = vi.fn();
const replace = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh, replace }),
  usePathname: () => window.location.pathname,
}));

// The screens are the route table's concern only as far as which one is drawn, with what.
// `mounts` counts how often the board is built from nothing, which is what a needless remount costs.
const mounts = vi.hoisted(() => ({ board: 0 }));
vi.mock("@/components/board/TripBoardScreen", () => ({
  TripBoardScreen: () => {
    useEffect(() => {
      mounts.board += 1;
    }, []);
    return <p>board screen</p>;
  },
}));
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

vi.mock("@/components/home/HomeScreen", () => ({ HomeScreen: () => <p>home screen</p> }));

const attached = vi.hoisted(() => ({ keys: [] as string[] }));
vi.mock("@/lib/offline/store", async (original) => ({
  ...(await original<typeof import("@/lib/offline/store")>()),
  defaultAdapter: () => ({ keys: async () => attached.keys }),
}));

import { loadOfflineScreens, OfflineRouter, shellPage } from "./OfflineRouter";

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
      <a href={`/trips/${TRIP}?view=map`}>Board map</a>
      <a href={`/trips/${TRIP}#top`}>Board top</a>
      <a href={`/trips/${TRIP}/pages`} download>Download</a>
      <a href={`/trips/${TRIP}/settings`}>Settings</a>
      <a href={`/trips/${OTHER}/pages`}>Other trip</a>
      <a href="/home">Home</a>
      <a href="https://example.com/trips/x">Away</a>
      <a href={`/trips/${TRIP}/pages`} target="_blank">New tab</a>
      <OfflineRouter>
        <p>server screen</p>
      </OfflineRouter>
    </>,
  );
}

beforeAll(loadOfflineScreens);
beforeEach(() => {
  refresh.mockReset();
  replace.mockReset();
  mounts.board = 0;
  setOnLine(true);
  window.history.replaceState(null, "", `/trips/${TRIP}`);
});
afterEach(() => {
  cleanup();
  setOnLine(true);
});

describe("OfflineRouter", () => {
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
    ["another origin", "Away"],
    ["a new tab", "New tab"],
  ])("leaves %s to the browser", (_name, label) => {
    mount();
    act(() => setOnLine(false));
    expect(click(screen.getByRole("link", { name: label }))).toBe(false);
    expect(screen.getByText("server screen")).toBeTruthy();
  });

  // KI-2026-12-22-h: a router per trip could not draw Home, nor another trip from it.
  it("draws Home, then a trip from it, when the signal is gone", () => {
    mount();
    act(() => setOnLine(false));
    expect(click(screen.getByRole("link", { name: "Home" }))).toBe(true);
    expect(screen.getByText("home screen")).toBeTruthy();
    expect(click(screen.getByRole("link", { name: "Other trip" }))).toBe(true);
    expect(screen.getByText("notebook list")).toBeTruthy();
    expect(window.location.pathname).toBe(`/trips/${OTHER}/pages`);
  });

  it("leaves a modified click to the browser", () => {
    mount();
    act(() => setOnLine(false));
    expect(click(screen.getByRole("link", { name: "Notebook" }), { ctrlKey: true })).toBe(false);
    expect(screen.getByText("server screen")).toBeTruthy();
  });

  it("leaves a download link to the browser", () => {
    mount();
    act(() => setOnLine(false));
    expect(click(screen.getByRole("link", { name: "Download" }))).toBe(false);
    expect(screen.getByText("server screen")).toBeTruthy();
  });

  it("leaves a #fragment link on the screen already shown to the browser", () => {
    mount();
    act(() => setOnLine(false));
    expect(click(screen.getByRole("link", { name: "Board top" }))).toBe(false);
    expect(screen.getByText("server screen")).toBeTruthy();
  });

  it("takes a link to the address already shown without pushing or remounting", () => {
    window.history.replaceState(null, "", `/trips/${TRIP}/pages`);
    mount();
    act(() => setOnLine(false));
    click(screen.getByRole("link", { name: "Board" }));
    const length = window.history.length;
    expect(click(screen.getByRole("link", { name: "Board" }))).toBe(true);
    expect(window.history.length).toBe(length);
    expect(mounts.board).toBe(1);
  });

  it("keeps the board mounted when only its query changes", () => {
    window.history.replaceState(null, "", `/trips/${TRIP}/pages`);
    mount();
    act(() => setOnLine(false));
    click(screen.getByRole("link", { name: "Board" }));
    expect(click(screen.getByRole("link", { name: "Board map" }))).toBe(true);
    expect(window.location.search).toBe("?view=map");
    expect(mounts.board).toBe(1);
  });

  // The first offline tap on a tab-bar view must not swap Next's board for the table's: that remounts
  // it, losing scroll, the open editor and the send queue.
  it("leaves the server's board mounted when the first offline link changes only its query", () => {
    mount();
    act(() => setOnLine(false));
    expect(click(screen.getByRole("link", { name: "Board map" }))).toBe(true);
    expect(window.location.search).toBe("?view=map");
    expect(screen.getByText("server screen")).toBeTruthy();
    expect(mounts.board).toBe(0);
  });

  it("sets the tab's title to the screen drawn", () => {
    mount();
    act(() => setOnLine(false));
    click(screen.getByRole("link", { name: "Notebook" }));
    expect(document.title).toBe("Caesura");
    click(screen.getByRole("link", { name: "Board" }));
    expect(document.title).toBe("Trip plan — Caesura");
  });

  describe("back and forward", () => {
    // Next adds its popstate listener once, when the app mounts, so on a client navigation into the trip it is
    // registered before the router's, and Chromium runs `window` listeners in the order added. `next` stands for
    // it, added before the router mounts; jsdom runs capture listeners first, so it is added as one.
    const next = vi.fn();
    beforeEach(() => {
      next.mockReset();
      window.addEventListener("popstate", next, true);
    });
    afterEach(() => window.removeEventListener("popstate", next, true));

    const back = () =>
      act(() => {
        window.history.replaceState(null, "", `/trips/${TRIP}`);
        window.dispatchEvent(new PopStateEvent("popstate"));
      });

    it("draws the screen of the entry it lands on, and keeps Next's earlier listener from fetching it", () => {
      mount();
      act(() => setOnLine(false));
      click(screen.getByRole("link", { name: "Notebook" }));
      back();
      expect(screen.getByText("board screen")).toBeTruthy();
      expect(next).not.toHaveBeenCalled();
    });

    // PR 900 review: stopped, the traversal left Next's idea of the address on the screen before, so the
    // board drew from the notebook's URL and its tabs wrote it. A replace has Next adopt it, without the
    // entry's own tree: Next would render that, and fetch what it no longer holds.
    it("hands Next the address it drew on a traversal it stopped", () => {
      mount();
      act(() => setOnLine(false));
      click(screen.getByRole("link", { name: "Notebook" }));
      const replaced = vi.spyOn(window.history, "replaceState");
      act(() => {
        window.history.pushState(null, "", `/trips/${TRIP}?view=Plan`);
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(replaced.mock.calls).toEqual([
        [{ __NA: true }, "", window.location.href],
        [{ tcDrawn: true }, "", window.location.href],
      ]);
      replaced.mockRestore();
    });

    // PR 900 review: an offline link from a scrolled notebook opened the next screen part-way down.
    it("opens a screen it draws from a click at the top", () => {
      const scrolled = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
      mount();
      act(() => setOnLine(false));
      click(screen.getByRole("link", { name: "Notebook" }));
      expect(scrolled).toHaveBeenCalledWith(0, 0);
      scrolled.mockRestore();
    });

    // M69 last review: an entry drawn here carries another screen's tree even when only its query differs from
    // the screen Next shows, as after a reconnect that left the address on the notebook list.
    it("draws an entry drawn here though its path is the server screen's", () => {
      mount();
      act(() => setOnLine(false));
      click(screen.getByRole("link", { name: "Notebook" }));
      const drawn = window.history.state as unknown;
      act(() => setOnLine(true));
      act(() => setOnLine(false));
      next.mockReset();
      act(() => void window.dispatchEvent(new PopStateEvent("popstate", { state: drawn })));
      expect(screen.getByText("notebook list")).toBeTruthy();
      expect(next).not.toHaveBeenCalled();
    });

    it("leaves a traversal between queries of the server's screen to Next", () => {
      window.history.replaceState(null, "", `/trips/${TRIP}?view=map`);
      mount();
      act(() => setOnLine(false));
      back();
      expect(next).toHaveBeenCalledTimes(1);
      expect(screen.getByText("server screen")).toBeTruthy();
    });

    // An entry drawn offline carries the tree of the screen Next had, not of its address.
    it("has Next read the screen again on a traversal to an entry drawn here, once the signal is back", () => {
      mount();
      act(() => setOnLine(false));
      click(screen.getByRole("link", { name: "Notebook" }));
      const drawn = window.history.state as unknown;
      act(() => setOnLine(true));
      next.mockReset();
      act(() => void window.dispatchEvent(new PopStateEvent("popstate", { state: drawn })));
      expect(replace).toHaveBeenCalledWith(`/trips/${TRIP}/pages`, { scroll: false });
      expect(next).not.toHaveBeenCalled();
    });

    it("leaves a traversal to Next while there is a signal", () => {
      mount();
      act(() => setOnLine(false));
      click(screen.getByRole("link", { name: "Notebook" }));
      act(() => setOnLine(true));
      next.mockReset();
      back();
      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  // KI-2026-12-22-f: Next's tree is still the screen left, so `router.refresh()` there stored this address's
  // data under that screen, and Back showed it. A navigation to the address reads its own tree.
  it("drops what it drew and has Next navigate to the address when the signal returns", () => {
    mount();
    act(() => setOnLine(false));
    click(screen.getByRole("link", { name: "A page" }));
    expect(replace).not.toHaveBeenCalled();
    act(() => setOnLine(true));
    expect(replace).toHaveBeenCalledWith(`/trips/${TRIP}/pages/p-1?from=overview`, { scroll: false });
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.getByText("server screen")).toBeTruthy();
  });

  // It outlives the screen it drew over now, so a move Next makes itself has to take the screen back.
  it("gives way when Next moves to a route outside the table", () => {
    const tree = () => (
      <>
        <a href={`/trips/${TRIP}/pages`}>Notebook</a>
        <OfflineRouter>
          <p>server screen</p>
        </OfflineRouter>
      </>
    );
    const view = render(tree());
    act(() => setOnLine(false));
    click(screen.getByRole("link", { name: "Notebook" }));
    window.history.pushState(null, "", "/plans");
    view.rerender(tree());
    expect(screen.getByText("server screen")).toBeTruthy();
  });

  it("does not navigate on a return of signal when it drew nothing", () => {
    mount();
    act(() => setOnLine(false));
    act(() => setOnLine(true));
    expect(replace).not.toHaveBeenCalled();
  });
});

// M70 (ADR-100 decision 3): in the offline shell there is no server screen under the router.
describe("OfflineRouter in the offline shell", () => {
  const session = (user: string | null) =>
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(user === null ? null : { user: { id: user } }))));
  const shell = (account: string | null = "acct-a") =>
    render(
      <>
        <a href={`/trips/${TRIP}/pages`}>Notebook</a>
        <OfflineRouter cold account={account}>
          <p>nothing to draw</p>
        </OfflineRouter>
      </>,
    );
  let loadAgain: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    loadAgain = vi.spyOn(shellPage, "loadAgain").mockImplementation(() => undefined);
    attached.keys = [];
    window.sessionStorage.clear();
  });
  afterEach(() => {
    loadAgain.mockRestore();
    vi.unstubAllGlobals();
  });

  it("draws the address it was opened at, and takes a link whatever the browser says of the signal", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))));
    shell();
    expect(await screen.findByText("board screen")).toBeTruthy();
    expect(click(screen.getByRole("link", { name: "Notebook" }))).toBe(true);
    expect(screen.getByText("notebook list")).toBeTruthy();
    expect(loadAgain).not.toHaveBeenCalled();
  });

  it("draws nothing for a device with no copy", () => {
    setOnLine(false);
    shell(null);
    expect(screen.getByText("nothing to draw")).toBeTruthy();
    expect(screen.queryByText("board screen")).toBeNull();
  });

  it("loads the address properly once the signal is back", async () => {
    setOnLine(false);
    shell();
    session("acct-a");
    expect(loadAgain).not.toHaveBeenCalled();
    act(() => setOnLine(true));
    await vi.waitFor(() => expect(loadAgain).toHaveBeenCalledTimes(1));
    // The server is slower than the worker's wait: the shell comes back, and must not load again at once.
    cleanup();
    shell();
    await screen.findByText("board screen");
    expect(loadAgain).toHaveBeenCalledTimes(1);
  });

  it("waits while something this account typed is unsent, and not for another account", async () => {
    attached.keys = ["outbox:1"];
    session("acct-a");
    shell();
    await screen.findByText("board screen");
    expect(loadAgain).not.toHaveBeenCalled();
    cleanup();
    session("acct-b");
    shell();
    await vi.waitFor(() => expect(loadAgain).toHaveBeenCalledTimes(1));
  });

  // Android can fire `online` when the radio attaches, before a request gets through.
  it("asks again after a read that failed, with no further event", async () => {
    vi.useFakeTimers();
    try {
      setOnLine(false);
      shell();
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockRejectedValueOnce(new TypeError("Failed to fetch"))
          .mockImplementation(async () => new Response(JSON.stringify({ user: { id: "acct-a" } }))),
      );
      await act(async () => setOnLine(true));
      expect(loadAgain).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(loadAgain).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reload over a field being typed in, and does once it is left", async () => {
    vi.useFakeTimers();
    const field = document.body.appendChild(document.createElement("textarea"));
    try {
      field.focus();
      session("acct-a");
      shell();
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      expect(loadAgain).not.toHaveBeenCalled();
      field.blur();
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(loadAgain).toHaveBeenCalledTimes(1);
    } finally {
      field.remove();
      vi.useRealTimers();
    }
  });

  // PR 912 re-review: a weak signal can answer the session read, which needs no database, and nothing else.
  it("still gives up on a read after the session answers, while the shell is on screen", async () => {
    vi.useFakeTimers();
    try {
      session("acct-a");
      shell();
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(loadAgain).toHaveBeenCalledTimes(1);
      let got: unknown = "nothing yet";
      void cachedRead("never-answered", () => new Promise<never>(() => undefined)).then((r) => (got = r));
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(got).toMatchObject({ ok: false, error: { status: 0 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets the wait before loading again once a real page has drawn", () => {
    window.sessionStorage.setItem("tc-shell-loaded", JSON.stringify({ address: window.location.href, at: Date.now(), times: 4 }));
    mount();
    expect(window.sessionStorage.getItem("tc-shell-loaded")).toBeNull();
  });

  // A failed write and its Retry are held in memory only: a reload would drop both without a word.
  it("does not reload while the save light holds a failed write, and does once it is gone", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))));
    await send(
      { path: "/api/account/preferences", method: "PATCH", body: "{}" },
      { family: "preferences", affects: [{ key: "preferences" }] },
    ).catch(() => undefined);
    session("acct-a");
    shell();
    try {
      await screen.findByText("board screen");
      expect(loadAgain).not.toHaveBeenCalled();
      act(() => clearSendFailures());
      await vi.waitFor(() => expect(loadAgain).toHaveBeenCalledTimes(1));
    } finally {
      clearSendFailures();
    }
  });

  // The preview's password, asked again after the browser was killed: only a page load can ask for it.
  it("loads properly when something in front of the app wants a password", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401 })));
    shell();
    await vi.waitFor(() => expect(loadAgain).toHaveBeenCalledTimes(1));
  });
});
