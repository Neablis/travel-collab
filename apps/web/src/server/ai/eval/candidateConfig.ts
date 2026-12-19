// Found 2026-12-13: the bake-off had emptied only the candidate tier's fallback
// list, so a failed candidate's turn ended on Sonnet (production escalation,
// pivots, persona switches, mid-routed plan turns). The turn then looked
// answered, cost Anthropic money, and hid the candidate's own error. While a
// candidate runs, every slot that serves a TURN is the candidate and nothing
// falls back, so a candidate that cannot serve a turn fails it. The intent
// classifier is not one of them (PR 868 review): the baseline was classified by
// Haiku and production keeps Haiku, so it stays put. A candidate's turn does not
// call it at all: it replays the baseline's classification of the same case and
// run (`pinnedRouting.ts`), so every row starts on the route the baseline's did.
// A candidate that classified its own turns would fail open to a mid-tier plan
// turn with the full tool set whenever its classifier call failed, and measure
// a pipeline that would never ship.
/** The slice of `serverConfig` that decides which model serves a turn; `serverConfig` fits it as it is. */
export interface CandidateConfig {
  aiClassifierModel: string;
  aiModelTiers: { cheap: string; mid: string; strong: string };
  aiModelFallbacks: { cheap: string[]; mid: string[]; strong: string[] };
}

const TIERS = ["cheap", "mid", "strong"] as const;

/**
 * Runs `run` with all three tiers on `candidate` and all three fallback lists
 * empty, the classifier left on its own model, then puts back exactly what was
 * there (the same arrays), also when `run` throws.
 */
export async function withCandidateModels<T>(config: CandidateConfig, candidate: string, run: () => Promise<T>): Promise<T> {
  const tiers = { ...config.aiModelTiers };
  const fallbacks = { ...config.aiModelFallbacks };
  for (const tier of TIERS) {
    config.aiModelTiers[tier] = candidate;
    // The classifier's fallbacks are the cheap list (`aiClassifierModel`, gateway.ts), so it loses them too: a classifier failure fails open, and `bakeOffErrorsOf` names it.
    config.aiModelFallbacks[tier] = [];
  }
  try {
    return await run();
  } finally {
    for (const tier of TIERS) {
      config.aiModelTiers[tier] = tiers[tier];
      config.aiModelFallbacks[tier] = fallbacks[tier];
    }
  }
}
