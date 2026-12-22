import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConflictRecord } from "@/lib/offline/conflicts";
import { CONFLICT_UNDO_MS, ConflictBar } from "./ConflictBar";

const conflict: ConflictRecord = {
  key: "trip:t:page:p",
  kind: "changed",
  mine: { content: "mine" },
  base: "rev-1",
  message: "This page changed since you opened it.",
  at: "2026-12-20T10:05:00.000Z",
  adopted: true,
};

function mount(over: Partial<ConflictRecord> = {}) {
  const onKeepMine = vi.fn();
  const onKeepTheirs = vi.fn();
  const view = render(
    <ConflictBar conflict={{ ...conflict, ...over }} mineText="my words" theirsText="their words" onKeepMine={onKeepMine} onKeepTheirs={onKeepTheirs} />,
  );
  return { onKeepMine, onKeepTheirs, view };
}

// Fake timers drive the ten seconds; `advanceTimers` lets userEvent wait on them.
const user = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ConflictBar", () => {
  it("shows both versions on See both, and only then", async () => {
    mount();
    expect(screen.queryByText("their words")).toBeNull();
    await user().click(screen.getByRole("button", { name: "See both" }));
    expect(screen.getByText("my words")).toBeTruthy();
    expect(screen.getByText("their words")).toBeTruthy();
  });

  it("offers no choice until theirs is on screen", () => {
    mount({ adopted: false });
    expect(screen.queryByRole("button", { name: "Keep theirs" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Keep mine" })).toBeNull();
  });

  it("shows the words to copy or discard where there is no page to put them on", async () => {
    const onKeepTheirs = vi.fn();
    render(<ConflictBar conflict={{ ...conflict, adopted: false }} mineText="my words" theirsText="" onKeepTheirs={onKeepTheirs} />);
    expect(screen.getByText("my words")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Keep mine" })).toBeNull();
    await user().click(screen.getByRole("button", { name: "Discard" }));
    act(() => void vi.advanceTimersByTime(CONFLICT_UNDO_MS + 500));
    expect(onKeepTheirs).toHaveBeenCalledTimes(1);
  });

  it("holds Keep mine for ten seconds, then acts on it", async () => {
    const { onKeepMine, onKeepTheirs } = mount();
    await user().click(screen.getByRole("button", { name: "Keep mine" }));
    act(() => void vi.advanceTimersByTime(CONFLICT_UNDO_MS - 500));
    expect(onKeepMine).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1_000));
    expect(onKeepMine).toHaveBeenCalledTimes(1);
    expect(onKeepTheirs).not.toHaveBeenCalled();
  });

  it("holds Keep theirs the same way", async () => {
    const { onKeepMine, onKeepTheirs } = mount();
    await user().click(screen.getByRole("button", { name: "Keep theirs" }));
    act(() => void vi.advanceTimersByTime(CONFLICT_UNDO_MS));
    expect(onKeepTheirs).toHaveBeenCalledTimes(1);
    expect(onKeepMine).not.toHaveBeenCalled();
  });

  // Said through the keyboard (the wall bans reading focus): Enter works only on what has it.
  it("moves focus to Undo, and back to the choice on Undo", async () => {
    mount();
    await user().click(screen.getByRole("button", { name: "Keep theirs" }));
    await user().keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Keep mine" })).toBeTruthy();
    await user().keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Keeping theirs");
  });

  it("takes a choice back on Undo, and acts on nothing", async () => {
    const { onKeepMine, onKeepTheirs } = mount();
    await user().click(screen.getByRole("button", { name: "Keep theirs" }));
    await user().click(screen.getByRole("button", { name: "Undo" }));
    act(() => void vi.advanceTimersByTime(CONFLICT_UNDO_MS * 2));
    expect(onKeepMine).not.toHaveBeenCalled();
    expect(onKeepTheirs).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Keep mine" })).toBeTruthy();
  });

  it("keeps the draft when the person leaves: nothing is acted on after it unmounts", async () => {
    const { onKeepMine, onKeepTheirs, view } = mount();
    await user().click(screen.getByRole("button", { name: "Keep theirs" }));
    view.unmount();
    act(() => void vi.advanceTimersByTime(CONFLICT_UNDO_MS * 2));
    expect(onKeepMine).not.toHaveBeenCalled();
    expect(onKeepTheirs).not.toHaveBeenCalled();
  });

  // PR 902 review: choosing unmounts the button, so a choice that could not be acted on has to hand focus back.
  it("gives Keep mine its focus back when the words could not be put back", async () => {
    const { onKeepMine } = mount();
    onKeepMine.mockResolvedValue(false);
    await user().click(screen.getByRole("button", { name: "Keep mine" }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(CONFLICT_UNDO_MS)));
    expect(screen.getByRole("status").textContent).toContain("can't be put back");
    await user().keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
  });

  // PR 902 review: the rename was already sent, yet Undo and then Keep theirs were still offered,
  // and its answer landed over whichever was chosen.
  it("offers nothing to take back or choose while Keep mine is being sent", async () => {
    const { onKeepMine } = mount();
    let answer!: (taken: boolean) => void;
    onKeepMine.mockReturnValue(new Promise<boolean>((resolve) => (answer = resolve)));
    await user().click(screen.getByRole("button", { name: "Keep mine" }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(CONFLICT_UNDO_MS)));
    for (const name of ["Undo", "Keep theirs", "Keep mine", "See both"]) expect(screen.queryByRole("button", { name })).toBeNull();
    await act(async () => answer(false));
    expect(screen.getByRole("button", { name: "Keep theirs" })).toBeTruthy();
  });

  it("does not say the words are kept on this device when this browser cannot keep them", () => {
    mount({ unkept: true });
    const said = screen.getByRole("status").textContent;
    expect(said).not.toContain("on this device");
    expect(said).toContain("until this page is reloaded");
  });

  it("ends a server's code with a full stop before the sentence after it", () => {
    mount({ kind: "refused", message: "not-found" });
    expect(screen.getByRole("status").textContent).toContain("couldn't be saved: not-found. They're kept");
  });

  it("says what the server said when the write was refused for another reason", () => {
    mount({ kind: "refused", message: "forbidden." });
    expect(screen.getByText(/couldn't be saved: forbidden\./)).toBeTruthy();
  });
});
