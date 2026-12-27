import { act, cleanup, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insertPreset, insertWidget } from "@tc/pages";
import { newPageDoc, type PageNode } from "@tc/contracts";
import { everyRepeat, everyWidget } from "@/test-support/rawSyntax";
import { savedTripFixture } from "@/test-support/savedTrip";
import { SavedNotebook } from "./SavedNotebook";

const fetchSpy = vi.fn(() => Promise.reject(new TypeError("Failed to fetch")));
beforeEach(() => vi.stubGlobal("fetch", fetchSpy));
afterEach(() => {
  cleanup();
  fetchSpy.mockClear();
  vi.unstubAllGlobals();
});

const paragraph = (node: PageNode | ReturnType<typeof everyWidget>[number]) =>
  ({ type: "paragraph", content: [node] }) as PageNode;

async function draw(content: PageNode[]) {
  const trip = savedTripFixture([{ title: "Here", content: newPageDoc(content) }, { title: "Money" }]);
  const [here, money] = trip.pages;
  render(<SavedNotebook trip={trip} pageId={here!.id} />);
  // Anything a widget asks for on mount has been asked by now.
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
  return { moneyId: money!.id };
}

/** Nothing asked the network, nothing is still waiting, and nothing is offered that cannot be done here. */
function expectSettled(): void {
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(screen.queryByText(/Failed to fetch|couldn't be loaded|^loading /)).toBeNull();
  expect(screen.queryAllByRole("img", { busy: true })).toEqual([]);
  expect(screen.queryAllByRole("group", { busy: true })).toEqual([]);
  expect(screen.queryAllByRole("button")).toEqual([]);
  for (const link of screen.queryAllByRole("link")) {
    const href = link.getAttribute("href")!;
    // Into the app only through this view's own `#`; maps are not part of it.
    expect(href).toMatch(/^(https?:\/\/|#notebooks\/)/);
    expect(href).not.toContain("google.com/maps");
  }
}

describe("a widget in the saved trip, with no network", () => {
  it.each(everyWidget().map((node) => [`${node.attrs.name} ${JSON.stringify(node.attrs.params)}`, node] as const))(
    "draws %s",
    async (_name, node) => {
      await draw([paragraph(node)]);
      expectSettled();
    },
  );

  it.each(everyRepeat().map((node) => [node.attrs.name, node] as const))("writes the lines of %s", async (_name, node) => {
    await draw([node]);
    expectSettled();
    expect(screen.queryByText("A line for every day")).toBeNull();
    expect(screen.getAllByText(/Each \{literal\}/).length).toBeGreaterThan(0);
  });

  const widget = (name: string, params: Record<string, unknown>) => {
    const made = insertWidget(name, params);
    if (!made.ok) throw new Error(JSON.stringify(made.error));
    return paragraph(made.node as ReturnType<typeof everyWidget>[number]);
  };

  it("says a poll and the trip chat need a connection", async () => {
    const poll = insertPreset("poll");
    await draw([
      widget("poll", { question: "Where to eat?", options: [{ id: "a", label: "Fish" }, { id: "b", label: "Soup" }] }),
      widget("chat.recent", {}),
    ]);
    expect(poll.ok).toBe(true);
    expect(screen.getAllByText("Needs a connection")).toHaveLength(2);
    expectSettled();
  });

  it("opens a link to another notebook of the trip here, and leaves a link to the board as text", async () => {
    const trip = savedTripFixture([{ title: "Here" }, { title: "Money" }]);
    const money = trip.pages[1]!.id;
    const content = newPageDoc([
      widget("link.internal", { to: { kind: "notebook", pageId: money } }),
      widget("link.internal", { to: { kind: "view", view: "Map" } }),
    ]);
    trip.views.set(trip.pages[0]!.id, { ...trip.views.get(trip.pages[0]!.id)!, content });
    render(<SavedNotebook trip={trip} pageId={trip.pages[0]!.id} />);
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    expect(screen.getAllByRole("link").map((l) => l.getAttribute("href"))).toEqual([`#notebooks/${money}`]);
    expectSettled();
  });

  it("offers no way to add a missing notebook", async () => {
    await draw([widget("link.internal", { to: { kind: "seed", seedKey: "money" } })]);
    expect(screen.getByText("Notebook · not in this trip yet")).toBeTruthy();
    expectSettled();
  });

  it("draws the weather from the forecast that was kept", async () => {
    const forecast = { source: "met-norway" as const, asOf: "2027-05-30T05:00:00Z", highC: 24, lowC: 15, precipitationMm: 0, symbol: null, hours: [] };
    const trip = savedTripFixture([{ title: "Here", content: newPageDoc([widget("day.weather", {})]) }], {
      weather: { points: [{ date: "2027-06-01", city: "Lisbon", forecast, typical: { unavailable: "source" } }] },
    });
    render(<SavedNotebook trip={trip} pageId={trip.pages[0]!.id} />);
    expect(screen.getByRole("note", { name: "Weather sources" })).toBeTruthy();
    expectSettled();
  });

  it("says a notebook written by a newer version could not be read", () => {
    const trip = savedTripFixture([{ title: "Here", content: { ...newPageDoc([]), v: 999 } }]);
    render(<SavedNotebook trip={trip} pageId={trip.pages[0]!.id} />);
    expect(screen.getByText("This notebook could not be read.")).toBeTruthy();
  });

  it("says a notebook that was not kept is not saved", () => {
    const trip = savedTripFixture();
    render(<SavedNotebook trip={{ ...trip, views: new Map() }} pageId={trip.pages[0]!.id} />);
    expect(screen.getByText("This notebook is not saved on this phone.")).toBeTruthy();
  });
});

// Opening one from the list takes the link away, so what opens must be there to be focused.
describe("a notebook listed but not kept", () => {
  it("is named, and can take focus", () => {
    const trip = savedTripFixture([{ title: "Packing" }]);
    const headingRef = createRef<HTMLHeadingElement>();
    render(<SavedNotebook trip={{ ...trip, views: new Map() }} pageId={trip.pages[0]!.id} headingRef={headingRef} />);
    headingRef.current!.focus();
    expect(screen.getByRole("heading", { name: "Packing" }).matches(":focus")).toBe(true);
    expect(screen.getByText("This notebook is not saved on this phone.")).toBeTruthy();
  });
});
