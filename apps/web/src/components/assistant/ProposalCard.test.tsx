import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandCard, MissingDays, ProposalCard, proposalUndoFor, proposalWords, type ProposalState } from "./ProposalCard";
import { registerPaletteCommands } from "@/components/palette/paletteRegistry";
import { notebookEditingCommand } from "@/components/palette/commands";
import { ProposalPreviewProvider } from "@/components/trip/context/ProposalPreview";
import { offerPaletteCommand } from "./runPaletteCommands";
import type { AssistantProposal, HistoryEntry, TripHistory } from "@tc/contracts";

afterEach(cleanup);

const TRIP_ID = "11111111-1111-4111-8111-111111111111";
const UUID = "22222222-2222-4222-8222-222222222222";
const MINE = "33333333-3333-4333-8333-333333333333";
const THEIRS = "44444444-4444-4444-8444-444444444444";

const PROPOSAL: AssistantProposal = {
  proposalId: "p1",
  changes: [
    { type: "AddActivity", text: "Add “Sample: coffee stop” to day 2" },
    { type: "AddActivity", text: "Add “Sample: evening stroll” to day 2" },
  ],
  commands: [
    { type: "AddActivity", tripId: TRIP_ID, activityId: UUID, dayId: UUID, title: "Sample: coffee stop" },
    { type: "AddActivity", tripId: TRIP_ID, activityId: UUID, dayId: UUID, title: "Sample: evening stroll" },
  ],
  inserts: [],
  skipped: [],
};

function state(overrides: Partial<ProposalState> = {}): ProposalState {
  return { proposal: PROPOSAL, status: "pending", note: null, ...overrides };
}

function renderCard(overrides: Partial<React.ComponentProps<typeof ProposalCard>> = {}) {
  const props = { state: state(), onApprove: vi.fn(), onReject: vi.fn(), ...overrides };
  render(<ProposalCard {...props} />);
  return props;
}

const card = () => screen.getByRole("group", { name: "Suggested change" });

describe("ProposalCard", () => {
  // ADR-067: several changes the server could not put on the board come back
  // as this card, and it says why so the user knows where they did not go.
  it("says why changes meant for the board are on a card instead", () => {
    const why = "This trip already has 199 suggested changes waiting, and holds up to 200. Wait for a decision. So they are here to review instead of on the board.";
    renderCard({ state: state({ proposal: { ...PROPOSAL, notSuggested: why } }) });
    expect(card().textContent).toContain(why);
    expect(within(card()).getByRole("button", { name: "Make the change" })).toBeTruthy();
  });

  // Off the sheet (`touch` false) the card is the docked rail's — which a wide
  // touch screen shows too. The smaller 34px target is a mouse's only, behind
  // `fine:`; unprefixed it beat `Button`'s 44px floor under a finger
  // (CodeRabbit, PR #365). jsdom matches no media query, so this reads the one
  // thing it can: that the unconditional floor is 44px.
  it("keeps its actions at 44px unless the pointer is a mouse", () => {
    renderCard();
    for (const action of within(card()).getAllByRole("button")) {
      const classes = action.className.split(/\s+/);
      expect(classes).toContain("min-h-11");
      expect(classes).not.toContain("min-h-8.5");
      expect(classes).toContain("fine:min-h-8.5");
    }
  });

  // M27 D16: the words are derived from the proposal — the contract carries
  // only the server's sentence per change, and is not widened for a title.
  it("counts several changes in the title and lists every one under it", () => {
    renderCard();
    expect(card().textContent).toContain("2 changes");
    expect(card().textContent).toContain("Add “Sample: coffee stop” to day 2");
    expect(card().textContent).toContain("Add “Sample: evening stroll” to day 2");
  });

  it("makes a single change its own title, and puts what was skipped under it", () => {
    expect(
      proposalWords({
        ...PROPOSAL,
        changes: [{ type: "AddActivity", text: "Move it 30 minutes later" }],
        skipped: ["No activity named “Nope”."],
      }),
    ).toEqual({ title: "Move it 30 minutes later", detail: "No activity named “Nope”." });
  });

  // KI-2026-09-08-c: a guess and a sourced answer used to look the same on
  // this card. A library day names the saved day and who wrote it; a stop the
  // model made up says it is the assistant's suggestion.
  describe("where each change came from", () => {
    const LIBRARY_DAY: AssistantProposal = {
      proposalId: "p2",
      changes: [{ type: "AddDay", text: "Add “Temples on foot” from the library (2 stops) as a new day" }],
      commands: [],
      inserts: [{ savedDayId: THEIRS, name: "Temples on foot", author: "Alice" }],
      skipped: [],
    };

    it("names a library day and its author, and calls it no suggestion", () => {
      renderCard({ state: state({ proposal: LIBRARY_DAY }) });
      expect(card().textContent).toContain("From the library: “Temples on foot”, a saved day by Alice.");
      expect(card().textContent).not.toContain("The assistant's suggestion");
    });

    it("still names a library day drafted before its author was carried", () => {
      renderCard({ state: state({ proposal: { ...LIBRARY_DAY, inserts: [{ savedDayId: THEIRS, name: "Temples on foot" }] } }) });
      expect(card().textContent).toContain("From the library: “Temples on foot”, a saved day.");
    });

    it("marks stops the assistant made up as its suggestion, by title", () => {
      renderCard();
      expect(card().textContent).toContain(
        "The assistant's suggestion: “Sample: coffee stop” and “Sample: evening stroll” are not saved days or places it looked up.",
      );
      expect(card().textContent).not.toContain("From the library");
    });

    it("does not mark a stop at a place its search found, or a change to a stop already there", () => {
      const grounded: AssistantProposal = {
        ...PROPOSAL,
        changes: [
          { type: "AddActivity", text: "Add “Fuglen” to day 2" },
          { type: "UpdateActivity", text: "Move “Museum” to 10:00" },
        ],
        commands: [
          {
            type: "AddActivity",
            tripId: TRIP_ID,
            activityId: UUID,
            dayId: UUID,
            title: "Fuglen",
            location: { name: "Fuglen Tokyo", lat: 35.66, lng: 139.69, precision: "venue" },
          },
          { type: "UpdateActivity", tripId: TRIP_ID, activityId: UUID, timeWindow: { start: "10:00", end: "11:00" } },
        ],
      };
      renderCard({ state: state({ proposal: grounded }) });
      expect(card().textContent).not.toContain("The assistant's suggestion");
    });
  });

  it("shows two identical changes as two", () => {
    const words = proposalWords({
      ...PROPOSAL,
      changes: [
        { type: "AddDay", text: "Add a day" },
        { type: "AddDay", text: "Add a day" },
      ],
    });
    expect(words).toEqual({ title: "2 changes", detail: "Add a day · Add a day" });
  });

  // The one thing this card exists to say before it is decided: nothing has
  // happened yet. The prose above it is the model's.
  it("says it is waiting on you, and never that it is done", () => {
    renderCard();
    expect(within(card()).getByText("Ready when you are")).not.toBeNull();
    expect(card().textContent).not.toContain("✓");
  });

  it("makes the change and declines it through the buttons, by CLICK", () => {
    const props = renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Make the change" }));
    expect(props.onApprove).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(props.onReject).toHaveBeenCalledTimes(1);
  });

  it("disables the change and says why when the board cannot take an outcome", () => {
    renderCard({ disabled: true, disabledReason: "Finish saving your changes before applying this." });
    expect((screen.getByRole("button", { name: "Make the change" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Finish saving your changes before applying this.")).not.toBeNull();
    // Declining is always available: it sends nothing.
    expect((screen.getByRole("button", { name: "Not now" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("settles to the server's receipt once applied, with no second chance to apply", () => {
    renderCard({ state: state({ status: "applied", note: "Done — added “Sample: coffee stop” to day 2." }) });
    expect(card().textContent).toContain("✓ Done — added “Sample: coffee stop” to day 2.");
    expect(screen.queryByRole("button", { name: "Make the change" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Not now" })).toBeNull();
  });

  // The claim the whole decline path rests on, said on screen: nothing
  // happened, so there is nothing to undo.
  it("says the trip was left alone when declined", () => {
    renderCard({ state: state({ status: "rejected" }) });
    expect(card().textContent).toBe("Left as it is.");
    expect(screen.queryByRole("button")).toBeNull();
  });

  // M68 decision 3: a newer card holds this one's changes, so this one is
  // history. Approving both would apply the draft's changes twice.
  it("reads Replaced once a newer card holds its changes, and offers nothing to approve", () => {
    renderCard({ state: state({ status: "replaced" }) });
    expect(card().textContent).toContain("Replaced");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("stays open after a refused batch, and says why it was refused", () => {
    renderCard({ state: state({ status: "failed", note: "someone else changed this trip" }) });
    expect(screen.getByText("someone else changed this trip")).not.toBeNull();
    // Atomic: a refusal applied nothing, so trying again is the honest affordance.
    expect(screen.getByRole("button", { name: "Make the change" })).not.toBeNull();
    expect(within(card()).getByText("Ready when you are")).not.toBeNull();
  });

  it("holds both buttons while the batch is in flight", () => {
    renderCard({ state: state({ status: "applying" }) });
    const applying = screen.getByRole("button", { name: "Applying…" });
    // Pending, not a label swap: the visible words hold so the button keeps its box.
    expect(applying.getAttribute("aria-busy")).toBe("true");
    expect(applying.textContent).toBe("Make the change");
    expect((screen.getByRole("button", { name: "Not now" }) as HTMLButtonElement).disabled).toBe(true);
  });

  // M27 D17, drawn: Undo while it is honest, a pointer at History when it is
  // not, and the trip's own word for it once it has happened.
  describe("once applied", () => {
    const applied = state({ status: "applied", note: "Moved 30 minutes later on Day 8.", batchId: MINE });

    it("offers Undo while the change is still the last one", () => {
      const onUndo = vi.fn();
      renderCard({ state: applied, undo: "available", onUndo });
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(onUndo).toHaveBeenCalledTimes(1);
      expect(card().textContent).not.toContain("Changed since");
    });

    it("withholds Undo once something has changed since, and says where to go", () => {
      renderCard({ state: applied, undo: "changed", onUndo: vi.fn() });
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
      expect(card().textContent).toContain("Changed since — undo it from History.");
    });

    it("says it was put back once it has been undone", () => {
      renderCard({ state: applied, undo: "undone", onUndo: vi.fn() });
      expect(card().textContent).toBe("Put back the way it was.");
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    });
  });
});

// M68 decision 4: the card's sentences find the board's ghosts, which the
// board draws; a stand-in marked as the board marks one is enough here.
describe("ProposalCard previewing on the board", () => {
  it("shows hidden ghosts again, and takes the tapped sentence's ghost into focus", async () => {
    render(
      <ProposalPreviewProvider>
        <ProposalCard state={state()} onApprove={vi.fn()} onReject={vi.fn()} />
        <ul>
          <li data-proposal-ghost="proposal:p1:1">
            <button type="button">Ghost of the second</button>
          </li>
        </ul>
      </ProposalPreviewProvider>,
    );
    const eye = screen.getByRole("button", { name: "Preview on the board" });
    expect(eye.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(eye);
    expect(eye.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(within(card()).getByRole("button", { name: "Add “Sample: evening stroll” to day 2" }));

    expect(eye.getAttribute("aria-pressed")).toBe("true");
    // `:focus` asked of a queried element: reading `document.activeElement` is banned and there is no jest-dom.
    expect(screen.getByRole("button", { name: "Ghost of the second" }).matches(":focus")).toBe(true);
  });

  it("has no eye and no tappable sentences where there is no board to draw on", () => {
    renderCard();
    expect(screen.queryByRole("button", { name: "Preview on the board" })).toBeNull();
    expect(within(card()).queryByRole("button", { name: /^Add “Sample: coffee stop”/ })).toBeNull();
  });
});

describe("proposalUndoFor", () => {
  function entry(batchId: string, overrides: Partial<HistoryEntry> = {}): HistoryEntry {
    return {
      batchId,
      fromSeq: 1,
      toSeq: 2,
      actorId: "dev-alice",
      occurredAt: "2026-09-23T10:00:00.000Z",
      origin: { kind: "user" },
      description: "A change",
      undone: false,
      ...overrides,
    };
  }
  const history = (entries: HistoryEntry[], canUndo = true): TripHistory => ({
    tripId: TRIP_ID,
    entries,
    canUndo,
    canRedo: false,
  });
  const applied = state({ status: "applied", note: "Done.", batchId: MINE });

  it("is available while this card's batch is the head of the trip's history", () => {
    expect(proposalUndoFor(applied, history([entry(MINE), entry(THEIRS)]))).toBe("available");
  });

  // The reason D17 exists: `UndoLastChange` undoes the LAST batch, whoever
  // made it, so once somebody has written since, Undo here would take back
  // THEIR change.
  it("is withheld once anyone has written since", () => {
    expect(proposalUndoFor(applied, history([entry(THEIRS), entry(MINE)]))).toBe("changed");
  });

  // KI-2026-09-23-f defect 1. A notebook autosave is a page-only batch: it goes
  // to the head of `entries`, but the server's `deriveUndoRedo` never stacks it,
  // so `UndoLastChange { undoesBatchId: MINE }` still undoes this card's batch.
  // One keystroke in a notebook must not hide an Undo that still works.
  it("stays available when only a notebook save has landed on top", () => {
    const notebookSave = entry(THEIRS, { pageId: UUID });
    expect(proposalUndoFor(applied, history([notebookSave, entry(MINE)]))).toBe("available");
  });

  // KI-2026-09-24-h. A page-only batch touching two notebooks (the first save
  // on a trip whose legacy pages are backfilled, a `PageCreated` each) has no
  // single `pageId`, but the server steps over it all the same. The entry is
  // the one `buildHistoryEntries` serves for that batch.
  it("stays available when a page-only batch touching two notebooks has landed on top", () => {
    const backfill = entry(THEIRS, {
      description: 'Added the notebook "A" and 1 more notebook change',
      pageOnly: true,
    });
    expect(proposalUndoFor(applied, history([backfill, entry(MINE)]))).toBe("available");
  });

  it("reads undone off the history, however it was undone", () => {
    const undoneBatch = entry(UUID, { origin: { kind: "undo", undoesBatchId: MINE } });
    expect(proposalUndoFor(applied, history([undoneBatch, entry(MINE, { undone: true })]))).toBe("undone");
  });

  it("says nothing for a card that is not applied, or whose batch is unknown", () => {
    expect(proposalUndoFor(state(), history([entry(MINE)]))).toBeNull();
    expect(proposalUndoFor({ ...applied, batchId: null }, history([entry(MINE)]))).toBeNull();
    expect(proposalUndoFor(applied, null)).toBeNull();
  });
});

// ADR-072 §4: a change to the app, not the trip, asks on a card of its own and
// runs the page's registered command on Approve. M45's gate: "Edit mode turns
// on only after Approve".
describe("CommandCard", () => {
  const taken: Array<() => void> = [];
  afterEach(() => taken.splice(0).forEach((takeBack) => takeBack()));
  const action = () => screen.getByRole("group", { name: "Suggested action" });

  function offerEditing(label = "Turn editing on") {
    const toggle = vi.fn();
    taken.push(registerPaletteCommands("test", [{ id: "notebook-editing", action: "Edit", type: "Notebook", target: { label }, run: toggle }]));
    return toggle;
  }

  it("names what Approve will do, and runs the page's own command only when approved", () => {
    const toggle = offerEditing();
    render(<CommandCard offer={{ id: "notebook-editing", key: offerPaletteCommand() }} />);

    expect(action().textContent).toContain("Turn editing on");
    expect(toggle).not.toHaveBeenCalled();
    fireEvent.click(within(action()).getByRole("button", { name: "Approve" }));
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(within(action()).getByRole("status").textContent).toBe("✓ Done.");
    expect(within(action()).queryByRole("button")).toBeNull();
  });

  it("runs nothing on Not now", () => {
    const toggle = offerEditing();
    render(<CommandCard offer={{ id: "notebook-editing", key: offerPaletteCommand() }} />);
    fireEvent.click(within(action()).getByRole("button", { name: "Not now" }));
    expect(toggle).not.toHaveBeenCalled();
    expect(within(action()).getByRole("status").textContent).toBe("Left as it is.");
  });

  // §5: a command the page withholds (a viewer, history preview) is withheld
  // from the assistant too: no Approve to press.
  it("offers no Approve for a command this page does not offer", () => {
    render(<CommandCard offer={{ id: "notebook-editing", key: offerPaletteCommand() }} />);
    expect(within(action()).queryByRole("button")).toBeNull();
    expect(within(action()).getByRole("status").textContent).toBe("I couldn't do that from this page.");
  });

  // The toggle reads "Turn editing off" while editing is on, so a card asked to
  // turn it ON would otherwise offer to turn it off. It says where it is instead.
  it.each([
    [true, "Editing is already on."],
    [false, "Editing is already off."],
  ])("offers no Approve when the page is already where it was asked to go (on: %s)", (on, said) => {
    const toggle = vi.fn();
    taken.push(registerPaletteCommands("test", [notebookEditingCommand(on, toggle)]));
    render(<CommandCard offer={{ id: "notebook-editing", key: offerPaletteCommand(), on }} />);
    expect(within(action()).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(within(action()).getByRole("status").textContent).toBe(said);
  });

  it("offers Approve when the page is the other way", () => {
    taken.push(registerPaletteCommands("test", [notebookEditingCommand(false, vi.fn())]));
    render(<CommandCard offer={{ id: "notebook-editing", key: offerPaletteCommand(), on: true }} />);
    expect(within(action()).getByRole("button", { name: "Approve" })).toBeTruthy();
  });

  // A card restored after a reload is not a live offer, like a restored proposal.
  it("does not offer Approve again for an offer this page never made", () => {
    offerEditing();
    render(<CommandCard offer={{ id: "notebook-editing", key: "from-before-the-reload" }} />);
    expect(within(action()).queryByRole("button")).toBeNull();
  });
});

describe("MissingDays", () => {
  it("names the days left and sends them back as the continuation", () => {
    const onContinue = vi.fn();
    render(<MissingDays days={[12, 13, 14]} onContinue={onContinue} />);
    const group = screen.getByRole("group", { name: "Days still to plan" });
    expect(group.textContent).toContain("Missing days 12–14");
    fireEvent.click(within(group).getByRole("button", { name: "Continue with days 12–14" }));
    expect(onContinue).toHaveBeenCalledWith([12, 13, 14]);
  });

  it("says day, not days, for one, and holds still while a turn is in flight", () => {
    const onContinue = vi.fn();
    render(<MissingDays days={[3]} onContinue={onContinue} disabled />);
    const button = screen.getByRole("button", { name: "Continue with day 3" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("group", { name: "Days still to plan" }).textContent).toContain("Missing day 3");
  });
});
