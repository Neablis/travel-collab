// **M50 decision 10, the voice, on every surface the assistant answers from.**
// The line was written into the trip turn's instruction first; the account and
// playbook-page turns build their own instructions, so a line added to one of
// the three reaches neither of the others unless something checks.
import type { ModelMessage } from "ai";
import { describe, expect, it } from "vitest";
import { tripDetailFactory } from "@tc/factories";
import { accountInstructionBlocks, instructionsFor, playbookInstructionBlocks, turnContextBlocks, withTurnContext } from "@/server/ai/handleAskRequest";
import { clockTimesLine, nowBlocks, turnNowOf } from "@/server/assistant/context";
import { renderMessage, renderPrompt } from "@/server/assistant/prompt";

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
    instructionsFor({ kind: "trip" }, 3, "propose", null, false, undefined, undefined, undefined, true);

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

// M68 part 10: the provider caches the request's prefix, and the instruction is
// the front of it. Anything that differs between two turns of the same trip and
// sits in the instruction makes the second turn's cache a miss, so the clock
// the person reads, where the trip is now and the retrieved examples ride in a
// message after the history instead.
describe("what a turn brings that the instruction must not hold", () => {
  const trip = tripDetailFactory.build({}, { transient: { dayCount: 1, activitiesPerDay: 1, startDate: "2026-11-03" } });
  const example = {
    id: "chunk-1", sourceType: "playbook" as const, sourceId: "pb-1", dayIndex: 0, city: "Tokyo", countryCode: "JP", tags: ["food"], score: 1,
    chunkText: "Morning at the Tsukiji outer market, then ramen near the station.",
  };
  const turnAt = (time: string, clock: "12h" | "24h", examples: (typeof example)[]) => {
    const now = nowBlocks(turnNowOf(trip, null, Date.parse(`2026-11-03T${time}:00Z`), "UTC"), trip);
    return {
      instruction: instructionsFor({ kind: "trip" }, 3, "propose", null, false, undefined, undefined, undefined, true),
      message: renderMessage(turnContextBlocks(clock, now, examples)),
    };
  };

  it("keeps the same instruction on two turns at different times, clocks and examples", () => {
    const morning = turnAt("09:00", "12h", []);
    const evening = turnAt("20:30", "24h", [example]);

    expect(evening.instruction).toBe(morning.instruction);
    expect(evening.message).not.toBe(morning.message);
  });

  it("holds no clock line, now line or example in the instruction of any surface", () => {
    for (const text of [
      instructionsFor({ kind: "trip" }, 3, "propose", null, false, undefined, undefined, undefined, true),
      renderPrompt(accountInstructionBlocks({ kind: "trip" })),
      renderPrompt(playbookInstructionBlocks({ kind: "trip" }, "playbook-day")),
    ]) {
      expect(text).not.toContain(clockTimesLine("12h"));
      expect(text).not.toContain(clockTimesLine("24h"));
      expect(text).not.toContain("Now: ");
      expect(text).not.toContain("Example days");
    }
  });

  it("carries them in the message instead", () => {
    const message = turnAt("20:30", "24h", [example]).message!;

    expect(message).toContain(clockTimesLine("24h"));
    expect(message).not.toContain(clockTimesLine("12h"));
    expect(message).toContain('Now: {"date":"2026-11-03","time":"20:30"');
    expect(message).toContain("Tsukiji outer market");
  });
});

// The cache needs the history byte-identical up to the question, so the context
// has to sit directly before the last message: first would shift every earlier
// message, last (or after the question) would put it where the model answers it.
describe("withTurnContext", () => {
  const history: ModelMessage[] = [
    { role: "user", content: "first question" },
    { role: "assistant", content: "first answer" },
    { role: "user", content: "the question now" },
  ];

  it("puts the context as a user message just before the last message and leaves the rest alone", () => {
    const out = withTurnContext(history, "Turn context: now");

    expect(out).toEqual([history[0], history[1], { role: "user", content: "Turn context: now" }, history[2]]);
  });

  it("returns the history itself when a turn has no context, and never edits the one it was given", () => {
    expect(withTurnContext(history, null)).toBe(history);
    withTurnContext(history, "Turn context: now");
    expect(history).toHaveLength(3);
  });
});
