import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSendFailures, send } from "@/lib/net";
import { conflicts } from "@/lib/offline/conflicts";
import { outbox } from "@/lib/offline/outbox";
import { memoryAdapter } from "@/lib/offline/store";
import * as device from "@/lib/offline/device";
import { clearQueryCache, peekCached, primeCached } from "@/lib/queryCache";
import { SaveLightMark, SaveLightProvider, usePublishSaveState, type SaveState } from "./SaveLight";

afterEach(cleanup);

// Ported from SyncIndicator.test.tsx, which this replaces: SPEC "The logo is
// the save light" removed the trip header's own dot and gave the job to the
// logo mark. The states and their accessible names are unchanged — what moved
// is where they render and how the state gets there (published up from
// TripProvider rather than passed down as props).
const failure = { at: "2026-08-25T12:00:00.000Z", message: "Server rejected AddDay" };

function Publisher({ sync }: { sync: SaveState }) {
  usePublishSaveState(sync);
  return null;
}

function renderLight(sync: SaveState | null, opts: { publisherMounted?: boolean } = {}) {
  const mounted = opts.publisherMounted ?? true;
  return render(
    <SaveLightProvider>
      <SaveLightMark />
      {sync && mounted ? <Publisher sync={sync} /> : null}
    </SaveLightProvider>,
  );
}

describe("SaveLightMark", () => {
  // M69 part 10: a write waiting in the outbox is not saved, and the light must not say it is.
  it("says Saved on this device while a write waits in the outbox", async () => {
    const adapter = memoryAdapter();
    await adapter.setAccount("acct");
    vi.spyOn(device, "deviceStore").mockResolvedValue({ adapter } as never);
    renderLight(null);
    await act(async () => void (await outbox.enqueue("trip:t:page:p", { path: "/p", method: "PATCH", headers: {}, body: "{}" }, {})));
    expect(screen.getByRole("status").textContent).toBe("Saved on this device");
    await act(async () => {
      await outbox.replay(async () => ({ kind: "sent", body: null }), async () => true);
    });
    expect(screen.getByRole("status").textContent).toBe("All changes saved");
  });

  // ADR-100: a board unit is kept while it is on its way, which is not worth saying. With no signal it is.
  it("says nothing of a kept board unit until there is no signal", async () => {
    const adapter = memoryAdapter();
    await adapter.setAccount("acct");
    vi.spyOn(device, "deviceStore").mockResolvedValue({ adapter } as never);
    renderLight(null);
    await act(async () => void (await outbox.keep("unit:t:u", { path: "/p", method: "POST", headers: {}, body: "{}" }, {})));
    expect(screen.getByRole("status").textContent).toBe("All changes saved");
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    act(() => void window.dispatchEvent(new Event("offline")));
    expect(screen.getByRole("status").textContent).toBe("Saved on this device");
    online.mockRestore();
    await act(async () => void (await outbox.drop("unit:t:u")));
  });

  it("does not say all is saved while a kept board unit has no sender here", async () => {
    const adapter = memoryAdapter();
    await adapter.setAccount("acct");
    vi.spyOn(device, "deviceStore").mockResolvedValue({ adapter } as never);
    renderLight(null);
    await act(async () => void (await outbox.keep("unit:t:v", { path: "/p", method: "POST", headers: {}, body: "{}" }, {})));
    act(() => outbox.release("unit:t:v"));
    expect(screen.getByRole("status").textContent).toBe("Saved on this device");
    await act(async () => void (await outbox.drop("unit:t:v")));
  });

  // A refused write leaves the outbox for a record only its own page shows.
  it("counts writes waiting for a choice, rather than saying all is saved", async () => {
    renderLight(null);
    await act(async () => void (await conflicts.record({ key: "trip:t:page:p", kind: "refused", mine: {}, base: null, message: "no", at: "2026-12-21T00:00:00.000Z", adopted: false })));
    expect(screen.getByRole("status").textContent).toBe("1 change needs your choice");
    conflicts.forget();
  });

  it("rests as a link home, with nothing to announce but 'All changes saved'", () => {
    renderLight(null);

    expect(screen.getByRole("link", { name: /Caesura/ }).getAttribute("href")).toBe("/home");
    expect(screen.getByRole("status").textContent).toBe("All changes saved");
  });

  it("names the link home by the brand alone, not by the save state beside it", () => {
    renderLight({ unsent: 2, failure: null, retry: () => {} });

    // Exact: with the status inside the link, its name was "Saving… Caesura".
    expect(screen.getByRole("link", { name: "Caesura" })).toBeTruthy();
  });

  it("breathes while there is unsent work, and does not become a spinner", () => {
    const { container } = renderLight({ unsent: 2, failure: null, retry: () => {} });

    expect(screen.getByRole("status").textContent).toBe("Saving…");
    // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
    expect(container.querySelectorAll(".save-light-breathing")).toHaveLength(1);
    // Still the logo, still a link home — SPEC: "One mark, two jobs."
    expect(screen.getByRole("link", { name: /Caesura/ })).toBeTruthy();
  });

  // M54: the breathing stopping is the moment work landed, so the mark takes
  // one short beat there. Only there: not on the page's first rest.
  it("takes one 'saved' beat when the breathing stops, and not at rest", () => {
    const rest = { unsent: 0, failure: null, retry: () => {} };
    const { rerender } = renderLight(rest);
    const link = screen.getByRole("link", { name: "Caesura" });
    expect(link.getAttribute("data-save-beat")).toBeNull();

    rerender(
      <SaveLightProvider>
        <SaveLightMark />
        <Publisher sync={{ ...rest, unsent: 2 }} />
      </SaveLightProvider>,
    );
    const breathing = screen.getByRole("link", { name: "Caesura" });
    expect(breathing.getAttribute("data-save-beat")).toBeNull();

    rerender(
      <SaveLightProvider>
        <SaveLightMark />
        <Publisher sync={rest} />
      </SaveLightProvider>,
    );
    const saved = screen.getByRole("link", { name: "Caesura" });
    expect(saved.getAttribute("data-save-beat")).not.toBeNull();

    // Spent once its animation ends, so the next save beats again. Prefixed
    // and bubbling, as jsdom needs (KeepDayFlag.test.tsx says why).
    fireEvent(saved, new Event("webkitAnimationEnd", { bubbles: true }));
    expect(saved.getAttribute("data-save-beat")).toBeNull();
  });

  // The breathing also stops when the queue fails, and a beat there would say
  // "saved" about work that was not.
  it("takes no beat when the breathing stops on a failure", () => {
    const saving = { unsent: 2, failure: null, retry: () => {} };
    const { rerender } = renderLight(saving);

    rerender(
      <SaveLightProvider>
        <SaveLightMark />
        <Publisher sync={{ ...saving, failure }} />
      </SaveLightProvider>,
    );
    // While failed the mark is the retry button, so the beat could only show
    // once the failure clears; resting from there must not beat either.
    rerender(
      <SaveLightProvider>
        <SaveLightMark />
        <Publisher sync={{ ...saving, unsent: 0 }} />
      </SaveLightProvider>,
    );
    const rested = screen.getByRole("link", { name: "Caesura" });
    expect(rested.getAttribute("data-save-beat")).toBeNull();
  });

  describe("when the queue has failed", () => {
    it("turns danger and names the count the mark has no room to draw", () => {
      const { container } = renderLight({ unsent: 3, failure, retry: () => {} });

      expect(screen.getByRole("status").textContent).toBe("Couldn't save — 3 changes not sent");
      // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
      expect(container.querySelector(".bg-danger")).toBeTruthy();
      // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
      expect(container.querySelector(".bg-brand")).toBeNull();
    });

    it("counts one change in the singular", () => {
      renderLight({ unsent: 1, failure, retry: () => {} });
      expect(screen.getByRole("status").textContent).toBe("Couldn't save — 1 change not sent");
    });

    // The deliberate deviation from SPEC, which colours the failure but gives
    // no way out of it. RULES.md 6 asks every screen to recover from the
    // worst, and the queue only ever retries when asked (KI-36) — so the mark
    // itself becomes the retry control rather than the affordance vanishing
    // with the indicator it used to live on.
    it("makes the mark a retry button, so unsent work is never a dead end", async () => {
      const retry = vi.fn();
      renderLight({ unsent: 2, failure, retry });

      const button = screen.getByRole("button", { name: "Retry saving 2 changes" });
      await userEvent.click(button);
      expect(retry).toHaveBeenCalledTimes(1);
      // It is a button *instead of* the link home, not as well — one mark.
      expect(screen.queryByRole("link", { name: /Caesura/ })).toBeNull();
    });

    it("suppresses the breathing — a failed queue is not in flight", () => {
      const { container } = renderLight({ unsent: 2, failure, retry: () => {} });
      // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- KI-2026-09-02-b: pre-existing, grandfathered. Do not add more.
      expect(container.querySelectorAll(".save-light-breathing")).toHaveLength(0);
      expect(screen.getByRole("status").textContent).not.toMatch(/saving…/i);
    });

    it("stays a polite role=status region rather than flipping to role=alert", () => {
      // Deliberate, carried over: the page already raises the server's
      // rejection in its own role="alert" (TripBoardScreen), and a live
      // region's role is registered at mount, so swapping it mid-life is
      // unreliable in assistive tech.
      renderLight({ unsent: 1, failure, retry: () => {} });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("status")).toBeTruthy();
    });

    it("does not render a timestamp it cannot keep honest", () => {
      // `failure.at` is real and is exposed on the trip context, but a
      // relative "(since …)" needs a ticking clock this has not got.
      renderLight({ unsent: 1, failure, retry: () => {} });
      expect(screen.getByRole("status").textContent).not.toContain("2026");
      expect(screen.getByRole("status").textContent).not.toMatch(/ago|since/i);
    });
  });

  // The failure mode this whole indirection has that a prop did not: the
  // light outlives the trip that wrote to it, so leaving a trip has to hand
  // it back. Without the cleanup, the header would still be announcing the
  // last trip's unsent work on the trips list.
  it("returns to rest when the publishing trip unmounts", () => {
    const sync = { unsent: 2, failure: null, retry: () => {} };
    const { rerender } = render(
      <SaveLightProvider>
        <SaveLightMark />
        <Publisher sync={sync} />
      </SaveLightProvider>,
    );
    expect(screen.getByRole("status").textContent).toBe("Saving…");

    rerender(
      <SaveLightProvider>
        <SaveLightMark />
      </SaveLightProvider>,
    );
    expect(screen.getByRole("status").textContent).toBe("All changes saved");
  });

  // The cost this indirection could have had, pinned so a refactor can't
  // reintroduce it. Publishing sets state on a provider that sits ABOVE the
  // whole page, so the obvious worry is that every save re-renders (or worse,
  // remounts) the entire trip below it. It does neither: `children` reaches
  // the provider as an already-built element from the layout, and React bails
  // out of re-rendering a child whose element identity has not changed, so
  // only the context's real consumer — the mark — re-renders.
  //
  // What would break it: giving SaveLightProvider a prop that changes with the
  // light, or wrapping `children` in something the provider itself builds
  // during render. Either would make this count climb.
  it("does not re-render the page below it when the light changes", () => {
    let renders = 0;
    function PageBelow() {
      renders++;
      return <div />;
    }

    render(
      <SaveLightProvider>
        <SaveLightMark />
        <PageBelow />
        <Publisher sync={{ unsent: 3, failure: null, retry: () => {} }} />
      </SaveLightProvider>,
    );

    // The publish effect has already fired — the light is showing its result.
    expect(screen.getByRole("status").textContent).toBe("Saving…");
    expect(renders).toBe(1);
  });

  it("rests rather than throwing when rendered with no provider above it", () => {
    // AppHeader renders on every route; a page that forgets the provider
    // should lose the light, not the header.
    render(<SaveLightMark />);
    expect(screen.getByRole("status").textContent).toBe("All changes saved");
  });
});

// ADR-099 decision 3: an optimistic write `send()` could not confirm has left the screen,
// and what the person did is still unsent, so the one light says so and Retry sends it again.
describe("a write send() could not confirm", () => {
  const key = "cover:trip:t1";
  const COVER = { source: "url", url: "https://x.test/a.jpg", position: 50 };
  const WRITE = {
    request: { path: "/api/trips/t1/cover", method: "PATCH", body: JSON.stringify({ position: 80 }) },
    options: { family: "cover", affects: [{ key }] },
  } as const;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    clearSendFailures();
    clearQueryCache();
  });

  it("reports Couldn't save, with Retry, and Retry sends the write again", async () => {
    primeCached(key, COVER);
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 500 }));
    renderLight(null);
    expect(screen.getByRole("status").textContent).toBe("All changes saved");

    await act(async () => {
      await send(WRITE.request, WRITE.options);
    });
    expect(screen.getByRole("status").textContent).toBe("Couldn't save — 1 change not sent");
    // The screen already lost the change: the light is what says it was not saved.
    expect(peekCached(key)).toEqual(COVER);

    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 200 }));
    await userEvent.click(screen.getByRole("button", { name: "Retry saving 1 change" }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole("link", { name: "Caesura" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("All changes saved");
  });

  it("adds to what the screen itself reports, and Retry sends both", async () => {
    const screenRetry = vi.fn();
    primeCached(key, COVER);
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    renderLight({ unsent: 2, failure: null, retry: screenRetry });

    await act(async () => {
      await send(WRITE.request, WRITE.options).catch(() => {});
    });
    expect(screen.getByRole("status").textContent).toBe("Couldn't save — 3 changes not sent");

    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 200 }));
    await userEvent.click(screen.getByRole("button", { name: "Retry saving 3 changes" }));
    expect(screenRetry).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // PR 897 review: a slow optimistic write (a cover, a member) read "All changes saved" while unconfirmed.
  it("is saving while an optimistic write has no answer", async () => {
    let answer!: (res: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))));
    renderLight(null);
    let sending!: Promise<unknown>;
    act(() => {
      sending = send({ path: "/api/x", method: "PATCH" }, { family: "cover", affects: [{ key: "k" }] });
    });
    expect(screen.getByRole("status").textContent).toBe("Saving…");
    await act(async () => {
      answer(new Response("{}", { status: 200 }));
      await sending;
    });
    expect(screen.getByRole("status").textContent).toBe("All changes saved");
    vi.unstubAllGlobals();
  });

  it("says why a retried write was refused, and lets it be dismissed", async () => {
    const answers = [new Response("{}", { status: 500 }), new Response(JSON.stringify({ error: "no access" }), { status: 403 })];
    vi.stubGlobal("fetch", vi.fn(async () => answers.shift()!));
    renderLight(null);
    await act(async () => {
      await send({ path: "/api/x", method: "PATCH" }, { family: "cover", affects: [{ key: "k" }] });
    });
    await userEvent.click(screen.getByRole("button", { name: "Retry saving 1 change" }));
    const dismiss = await screen.findByRole("button", { name: "Dismiss 1 refused change" });
    expect(screen.getByRole("status").textContent).toBe("Couldn't save — 1 change refused: no access");
    await userEvent.click(dismiss);
    expect(screen.getByRole("status").textContent).toBe("All changes saved");
    vi.unstubAllGlobals();
    clearSendFailures();
  });

  // PR 897 review: Retry over one refused and one retryable write let the refused one go unread.
  it("keeps a refused write, and its reason, through a Retry of the others", async () => {
    const refused = new Response(JSON.stringify({ error: "no access" }), { status: 403 });
    const down = () => new Response("{}", { status: 500 });
    const answers = [down(), down(), refused, down(), new Response("{}", { status: 200 })];
    vi.stubGlobal("fetch", vi.fn(async () => answers.shift()!));
    renderLight(null);
    await act(async () => {
      await send({ path: "/api/a", method: "PATCH" }, { family: "cover", affects: [{ key: "a" }] });
      await send({ path: "/api/b", method: "PATCH" }, { family: "cover", affects: [{ key: "b" }] });
    });
    await userEvent.click(screen.getByRole("button", { name: "Retry saving 2 changes" }));
    await userEvent.click(await screen.findByRole("button", { name: "Retry saving 2 changes" }));
    expect(await screen.findByRole("button", { name: "Dismiss 1 refused change" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Couldn't save — 1 change refused: no access");
    vi.unstubAllGlobals();
    clearSendFailures();
  });

  it("does not dismiss a refused write on a Retry that is for the screen's own failure", async () => {
    const answers = [new Response("{}", { status: 500 }), new Response(JSON.stringify({ error: "no access" }), { status: 403 })];
    vi.stubGlobal("fetch", vi.fn(async () => answers.shift()!));
    const screenRetry = vi.fn();
    const view = renderLight(null);
    await act(async () => {
      await send({ path: "/api/x", method: "PATCH" }, { family: "cover", affects: [{ key: "k" }] });
    });
    await userEvent.click(screen.getByRole("button", { name: "Retry saving 1 change" }));
    await screen.findByRole("button", { name: "Dismiss 1 refused change" });
    view.rerender(
      <SaveLightProvider>
        <SaveLightMark />
        <Publisher sync={{ unsent: 1, failure, retry: screenRetry }} />
      </SaveLightProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Retry saving 2 changes" }));
    expect(screenRetry).toHaveBeenCalledTimes(1);
    view.rerender(
      <SaveLightProvider>
        <SaveLightMark />
      </SaveLightProvider>,
    );
    expect(screen.getByRole("status").textContent).toBe("Couldn't save — 1 change refused: no access");
    vi.unstubAllGlobals();
    clearSendFailures();
  });
});
