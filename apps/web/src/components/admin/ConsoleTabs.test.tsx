import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

import { ConsoleTabs } from "./ConsoleTabs";

// jsdom lays nothing out and has no `scrollIntoView`.
const scrollIntoView = vi.fn();
beforeEach(() => {
  Element.prototype.scrollIntoView = scrollIntoView;
});
afterEach(() => {
  cleanup();
  push.mockReset();
  scrollIntoView.mockReset();
});

describe("the console's tab strip", () => {
  // The strip is rendered from wherever the operator is, an open account page
  // included; the push is the whole of what drops `account` (M36 D1).
  it("navigates to the chosen tab alone", async () => {
    render(<ConsoleTabs value="users" />);
    expect(screen.getByRole("tab", { name: "Users" }).getAttribute("aria-selected")).toBe("true");
    await userEvent.click(screen.getByRole("tab", { name: "Library" }));
    expect(push).toHaveBeenCalledWith("/admin?tab=library");
  });

  it("offers Discover rank (M61 part 5)", async () => {
    render(<ConsoleTabs value="users" />);
    await userEvent.click(screen.getByRole("tab", { name: "Discover rank" }));
    expect(push).toHaveBeenCalledWith("/admin?tab=discover-rank");
  });

  it("offers Analytics last (M65 part 5)", async () => {
    render(<ConsoleTabs value="users" />);
    expect(screen.getAllByRole("tab").at(-1)?.textContent).toBe("Analytics");
    await userEvent.click(screen.getByRole("tab", { name: "Analytics" }));
    expect(push).toHaveBeenCalledWith("/admin?tab=analytics");
  });

  // Eight tabs overflow a phone and Analytics is last, so a landing on
  // `?tab=analytics` would otherwise leave the selected tab off-screen.
  it("scrolls the selected tab into view on arrival", () => {
    render(<ConsoleTabs value="analytics" />);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(screen.getByRole("tab", { name: "Analytics" }));
  });
});
