import { describe, expect, it } from "vitest";
import type { AssistantProposal, BatchableCommand, TripDetail } from "@tc/contracts";
import { tripDetailFactory, uuidFrom } from "@tc/factories";
import { isProposalGhost, proposalToSuggestionChanges } from "./proposalGhosts";
import { suggestionOverlay } from "./suggestionOverlay";

// The mapper's job is to let the suggestions' own overlay draw a proposal, so
// these read what that overlay makes of its output: the ghost kinds the board
// draws, not the shape of the objects in between.

const trip = (): TripDetail =>
  tripDetailFactory.build({}, { transient: { dayCount: 2, activitiesPerDay: 2, unscheduledCount: 0 } });

function proposal(commands: BatchableCommand[]): AssistantProposal {
  return {
    proposalId: "p1",
    changes: commands.map((c) => ({ type: c.type, text: `Sentence for ${c.type}` })),
    commands,
    inserts: [],
    skipped: [],
  };
}

const kinds = (confirmed: TripDetail, p: AssistantProposal) =>
  [...suggestionOverlay(confirmed, proposalToSuggestionChanges(p)).byActivity.values()].flat().map((g) => g.kind);

describe("proposalToSuggestionChanges", () => {
  it("turns an add, a retime, a move and a removal into the ghosts the board draws", () => {
    const t = trip();
    const [day1, day2] = t.days;
    const [a1, a2] = day1!.activityIds;
    const [b1] = day2!.activityIds;
    const fresh = uuidFrom(8800, 7);
    const p = proposal([
      { type: "AddActivity", tripId: t.tripId, activityId: fresh, dayId: day2!.dayId, title: "Museum", timeWindow: { start: "10:00", end: "11:00" } },
      { type: "UpdateActivity", tripId: t.tripId, activityId: a1!, timeWindow: { start: "12:00", end: "13:00" } },
      { type: "MoveActivity", tripId: t.tripId, activityId: a2!, toDayId: day2!.dayId, position: 0 },
      { type: "RemoveActivity", tripId: t.tripId, activityId: b1! },
    ]);

    const overlay = suggestionOverlay(t, proposalToSuggestionChanges(p));
    const kindOf = (id: string) => overlay.byActivity.get(id)?.map((g) => g.kind);
    expect(kindOf(fresh)).toEqual(["add"]);
    expect(kindOf(a1!)).toEqual(["update"]);
    expect(kindOf(a2!)).toEqual(["move"]);
    expect(kindOf(b1!)).toEqual(["remove"]);
  });

  it("carries the card's own sentence for each, so a ghost reads as the card does", () => {
    const t = trip();
    const p = proposal([{ type: "RemoveActivity", tripId: t.tripId, activityId: t.days[0]!.activityIds[0]! }]);
    const [only] = proposalToSuggestionChanges(p);
    expect(only?.description).toBe("Sentence for RemoveActivity");
    expect(isProposalGhost({ changeId: only!.id })).toBe(true);
    expect(isProposalGhost({ changeId: uuidFrom(1, 7) })).toBe(false);
  });

  // The card's commands can add a stop and, later, take it away again (a draft
  // carried into the next turn). Drawing a ghost for a stop that ends up
  // nowhere would be a ghost for nothing.
  it("nets an add and the removal of the same stop to nothing, and what was done to it between", () => {
    const t = trip();
    const fresh = uuidFrom(8801, 7);
    const day = t.days[0]!.dayId;
    const p = proposal([
      { type: "AddActivity", tripId: t.tripId, activityId: fresh, dayId: day, title: "Museum", timeWindow: { start: "10:00", end: "11:00" } },
      { type: "UpdateActivity", tripId: t.tripId, activityId: fresh, title: "Big museum" },
      { type: "RemoveActivity", tripId: t.tripId, activityId: fresh },
    ]);
    expect(proposalToSuggestionChanges(p)).toEqual([]);
    expect(kinds(t, p)).toEqual([]);
  });

  it("keeps a stop on a day the same proposal adds, after the day it needs", () => {
    const t = trip();
    const newDay = uuidFrom(8802, 7);
    const fresh = uuidFrom(8803, 7);
    const p = proposal([
      { type: "AddDay", tripId: t.tripId, dayId: newDay },
      { type: "AddActivity", tripId: t.tripId, activityId: fresh, dayId: newDay, title: "Dinner", timeWindow: { start: "19:00", end: "20:00" } },
    ]);
    const overlay = suggestionOverlay(t, proposalToSuggestionChanges(p));
    expect(overlay.stale).toEqual([]);
    expect(overlay.newDays.map((g) => g.dayId)).toEqual([newDay]);
    expect(overlay.byActivity.get(fresh)?.map((g) => g.kind)).toEqual(["add"]);
  });
});
