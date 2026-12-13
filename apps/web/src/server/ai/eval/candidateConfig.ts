// Found 2026-12-13: the bake-off had emptied only the candidate tier's fallback
// list, so a failed candidate's turn ended on Sonnet (production escalation,
// pivots, persona switches, mid-routed plan turns), and the classifier ran on
// Haiku. The turn then looked answered, cost Anthropic money, and hid the
// candidate's own error. While a candidate runs, EVERY slot that picks a model
// is the candidate and nothing falls back, so a candidate that cannot serve a
// turn fails it, for free of Anthropic spend.
/** The slice of `serverConfig` that decides which model serves a turn; `serverConfig` fits it as it is. */
export interface CandidateConfig {
  aiClassifierModel: string;
  aiModelTiers: { cheap: string; mid: string; strong: string };
  aiModelFallbacks: { cheap: string[]; mid: string[]; strong: string[] };
}

const TIERS = ["cheap", "mid", "strong"] as const;

/**
 * Runs `run` with all three tiers and the classifier on `candidate` and all
 * three fallback lists empty, then puts back exactly what was there (the same
 * arrays), also when `run` throws.
 */
export async function withCandidateModels<T>(config: CandidateConfig, candidate: string, run: () => Promise<T>): Promise<T> {
  const classifier = config.aiClassifierModel;
  const tiers = { ...config.aiModelTiers };
  const fallbacks = { ...config.aiModelFallbacks };
  config.aiClassifierModel = candidate;
  for (const tier of TIERS) {
    config.aiModelTiers[tier] = candidate;
    config.aiModelFallbacks[tier] = [];
  }
  try {
    return await run();
  } finally {
    config.aiClassifierModel = classifier;
    for (const tier of TIERS) {
      config.aiModelTiers[tier] = tiers[tier];
      config.aiModelFallbacks[tier] = fallbacks[tier];
    }
  }
}
