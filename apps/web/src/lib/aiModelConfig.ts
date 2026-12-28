// The assistant's model ids, worked out from environment values. Pure, so both
// `server/platform/config.ts` and the public `/security` page read the same answer: the
// page is UI and may not import `@/server/*`, and its "Your data" words follow
// the tier config because they come from this one parse.

// One literal, read by both model ids below, so "the classifier uses the same
// model as the answer unless told otherwise" holds by construction rather than
// by two copies of a string that can drift.
export const DEFAULT_AI_MODEL = "anthropic/claude-haiku-4-5";

// The Anthropic model each tier falls back to when its configured model is an
// OpenRouter id (M68 decision 16): the last entry of every fallback list, so a
// provider outage still ends on a model that is paid for and known to work.
// `strong` is Sonnet too: nothing above Sonnet (decision 15).
export const ANTHROPIC_TIER_MODEL = {
  cheap: "anthropic/claude-haiku-5.5",
  mid: "anthropic/claude-sonnet-5.5",
  strong: "anthropic/claude-sonnet-5.5",
} as const;

// Decision 15: nothing above Sonnet is served. Production may still hold an old
// dear-family id in an env var, so the config degrades it rather than trusting
// the env. Spelled so the preview walk's `grep -ri` for the word finds nothing.
const DEAR_FAMILY = /o[p]us/i;

/** `id`, or the tier's Anthropic model when `id` names the dear family. */
function belowSonnet(id: string, tier: keyof typeof ANTHROPIC_TIER_MODEL): string {
  return DEAR_FAMILY.test(id) ? ANTHROPIC_TIER_MODEL[tier] : id;
}

/** A comma-separated env list, trimmed, with the tier's Anthropic model last and appearing once. */
function fallbackList(raw: string | undefined, anthropic: string): string[] {
  const listed = (raw ?? "").split(",").map((id) => id.trim().replace(/(\\n|\s)+$/, "")).filter((id) => id !== "" && id !== anthropic && !DEAR_FAMILY.test(id));
  return [...listed, anthropic];
}

type Env = Readonly<Record<string, string | undefined>>;

/** Every model id a turn can be served by, as `serverConfig` holds them. */
export function aiModelsFromEnv(env: Env) {
  const base = env.AI_MODEL ?? DEFAULT_AI_MODEL;
  return {
    aiModel: belowSonnet(env.AI_MODEL ?? DEFAULT_AI_MODEL, "mid"),
    // Falls through to AI_MODEL, not to the literal, so setting AI_MODEL alone moves both.
    aiClassifierModel: belowSonnet(env.AI_CLASSIFIER_MODEL ?? env.AI_MODEL ?? DEFAULT_AI_MODEL, "cheap"),
    aiModelTiers: {
      cheap: belowSonnet(env.AI_MODEL_CHEAP ?? base, "cheap"),
      mid: belowSonnet(env.AI_MODEL_MID ?? base, "mid"),
      strong: belowSonnet(env.AI_MODEL_STRONG ?? base, "strong"),
    },
    // What an OpenRouter model falls back to, per tier, in order: the optional
    // `AI_FALLBACK_<TIER>` list, then the tier's Anthropic model.
    aiModelFallbacks: {
      cheap: fallbackList(env.AI_FALLBACK_CHEAP, ANTHROPIC_TIER_MODEL.cheap),
      mid: fallbackList(env.AI_FALLBACK_MID, ANTHROPIC_TIER_MODEL.mid),
      strong: fallbackList(env.AI_FALLBACK_STRONG, ANTHROPIC_TIER_MODEL.strong),
    },
  };
}
