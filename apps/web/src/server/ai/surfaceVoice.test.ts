// **M50 decision 10, the voice, on every surface the assistant answers from.**
// The line was written into the trip turn's instruction first; the account and
// playbook-page turns build their own instructions, so a line added to one of
// the three reaches neither of the others unless something checks.
import { describe, expect, it } from "vitest";
import { accountInstructionBlocks, instructionsFor, playbookInstructionBlocks } from "@/server/ai/handleAskRequest";
import { renderPrompt } from "@/server/assistant/prompt";

const VOICE = "Talk like a friend who has been there, plain, specific, no filler.";
// Personas are the assistant's own business (Mitchell, 2026-11-01): the person never chooses one or is asked to.
const NO_ASKING = "Never ask the person whether to switch, never offer them a choice of persona or mode, and never ask which one to use: switch yourself when the task needs it.";

describe("the assistant's voice", () => {
  it.each([
    ["a trip turn", () => instructionsFor({ kind: "trip" }, 3)],
    ["the account turn", () => renderPrompt(accountInstructionBlocks({ kind: "trip" }))],
    ["a shared playbook day", () => renderPrompt(playbookInstructionBlocks({ kind: "trip" }, "playbook-day"))],
    ["a playbook list page", () => renderPrompt(playbookInstructionBlocks({ kind: "trip" }, "discover"))],
  ])("is in the instruction for %s", (_surface, instruction) => {
    expect(instruction().split("\n")).toContain(VOICE);
  });

  it.each([
    ["a trip turn", () => instructionsFor({ kind: "trip" }, 3)],
    ["the account turn", () => renderPrompt(accountInstructionBlocks({ kind: "trip" }))],
    ["a playbook list page", () => renderPrompt(playbookInstructionBlocks({ kind: "trip" }, "discover"))],
  ])("tells the model never to ask the person to switch, in %s", (_surface, instruction) => {
    expect(instruction().split("\n")).toContain(NO_ASKING);
  });
});

// M68 part 9: the plan turn orders a day's places and `schedule_day` sets the
// times. If the instruction still says "give every activity a timeWindow" the
// model times by hand, which is the 200-token-a-stop path the tool replaces.
describe("the plan turn's instruction", () => {
  const planInstruction = () =>
    instructionsFor({ kind: "trip" }, 3, "propose", null, false, undefined, undefined, [], [], undefined, undefined, true);

  it("tells the model to order the places and call schedule_day, and not to time them", () => {
    const text = planInstruction();
    expect(text).toContain("schedule_day");
    expect(text).toMatch(/order/i);
    expect(text).toContain("Do not time them yourself");
    expect(text).not.toContain("gets a `timeWindow`");
  });

  // The failure this guards: the rules still asking for a transit leg between
  // every pair of stops, which the model can only time by hand, in a gap it was
  // never told the size of, and which a slower mode makes a tight transfer.
  it("does not ask for a transit leg between stops schedule_day timed", () => {
    const text = planInstruction();
    expect(text).not.toContain("using the trip's mode");
    expect(text).toContain("add no transit leg between them");
  });

  it("leaves the edit turn's instruction without schedule_day, which it does not hold", () => {
    expect(instructionsFor({ kind: "trip" }, 3, "propose")).not.toContain("schedule_day");
  });
});
