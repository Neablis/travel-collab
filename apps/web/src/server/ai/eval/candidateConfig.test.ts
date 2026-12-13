import { describe, expect, it } from "vitest";
import { withCandidateModels, type CandidateConfig } from "./candidateConfig";

// A failed candidate's turn was answered by Sonnet (2026-12-13): only the
// candidate tier's fallback list had been emptied, so an escalation, a pivot, a
// persona switch and a mid-routed plan turn all reached Anthropic at
// Anthropic's price and hid the candidate's own error. The classifier is not a
// candidate slot: it stays on production's model (a small Haiku cost), so the
// turn is routed as the baseline's was.
const CANDIDATE = "qwen/qwen3.7-flash";

function config(): CandidateConfig {
  return {
    aiClassifierModel: "anthropic/claude-haiku-5.5",
    aiModelTiers: { cheap: "anthropic/claude-haiku-5.5", mid: "anthropic/claude-sonnet-5.5", strong: "anthropic/claude-sonnet-5.5" },
    aiModelFallbacks: { cheap: ["anthropic/claude-haiku-5.5"], mid: ["anthropic/claude-sonnet-5.5"], strong: ["anthropic/claude-sonnet-5.5"] },
  };
}

describe("withCandidateModels", () => {
  // PR 868 review: the baseline was classified by Haiku and production keeps
  // Haiku, so a candidate replaces a tier and never the classifier.
  it("points all three tiers and all three fallback lists at the candidate while it runs, and leaves the classifier where production has it", async () => {
    const live = config();
    const seen = await withCandidateModels(live, CANDIDATE, async () => structuredClone(live));
    expect(seen).toEqual({
      aiClassifierModel: "anthropic/claude-haiku-5.5",
      aiModelTiers: { cheap: CANDIDATE, mid: CANDIDATE, strong: CANDIDATE },
      aiModelFallbacks: { cheap: [], mid: [], strong: [] },
    });
  });

  it("restores every model and every fallback list afterwards, the same lists", async () => {
    const live = config();
    const before = { tiers: { ...live.aiModelTiers }, lists: { ...live.aiModelFallbacks } };
    await withCandidateModels(live, CANDIDATE, async () => undefined);
    expect(live.aiClassifierModel).toBe("anthropic/claude-haiku-5.5");
    expect(live.aiModelTiers).toEqual(before.tiers);
    expect(live.aiModelFallbacks.cheap).toBe(before.lists.cheap);
    expect(live.aiModelFallbacks.mid).toBe(before.lists.mid);
    expect(live.aiModelFallbacks.strong).toBe(before.lists.strong);
  });

  it("restores them when the run throws, and lets the error through", async () => {
    const live = config();
    await expect(withCandidateModels(live, CANDIDATE, async () => { throw new Error("No eligible endpoint"); })).rejects.toThrow("No eligible endpoint");
    expect(live).toEqual(config());
  });
});
