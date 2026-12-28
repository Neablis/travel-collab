// Server-only: never import from UI code (would ship the provider client to
// the client bundle). The configured model handle for AI generation (ADR-015).
// The file keeps its name — ADR-019's lint wall names it — but since M59 part 4
// it reaches Anthropic directly, not through Vercel's AI Gateway, and since
// M68 part 12 it reaches OpenRouter for any id that is not Anthropic's.
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { wrapLanguageModel } from "ai";
import { serverConfig } from "@/server/platform/config";
import type { ModelTier } from "@/server/assistant/taskClass";
import { resolveChatModel } from "./modelId";

export function aiModel(modelId: string = serverConfig.aiModel, tier: ModelTier = "mid") {
  const resolved = resolveChatModel(modelId);
  // The handle keeps the Gateway-form id (`anthropic/claude-…`): the ledger's
  // `turn_model`, the rate table and the metrics all key on it, and the
  // provider's bare name would make every row miss its price.
  if (resolved.provider === "openrouter") {
    if (!serverConfig.openrouterApiKey) {
      throw new Error("OPENROUTER_API_KEY not set");
    }
    // `models` is OpenRouter's own ordered fallback: it tries them when the
    // primary errors, and the list ends on the tier's Anthropic model. The
    // eval's bake-off empties it so a candidate is served alone, and an empty
    // list is left off the body.
    const fallbacks = serverConfig.aiModelFallbacks[tier];
    const model = createOpenRouter({ apiKey: serverConfig.openrouterApiKey }).chat(resolved.model, {
      ...(fallbacks.length > 0 ? { models: fallbacks } : {}),
      // Only a host that supports every parameter sent (`tools` above all), and
      // none that may keep or train on prompts, which carry trip content and chat.
      provider: { require_parameters: true, data_collection: "deny" },
      // This provider ignores the `anthropic` key of `providerOptions` that the
      // direct path sets, so the cache breakpoint is set here. Only a fallback
      // served by Anthropic acts on this parameter — that is not the whole
      // caching story: DeepSeek caches prefixes automatically and Gemini 2.5+
      // caches implicitly, both through OpenRouter with no configuration, and
      // the rate table prices their cache reads. The risk is routing: the
      // provider constraints above can land on a third-party host without
      // implicit caching, and warmth is per-host, so host hopping between
      // steps defeats it. The ledger records the serving host and the admin
      // AI tab shows cache-read share per model, which is where a miss shows.
      cache_control: { type: "ephemeral" },
    });
    return wrapLanguageModel({ model, middleware: {}, modelId: resolved.id });
  }
  if (!serverConfig.anthropicApiKey) {
    throw new Error("ANTHROPIC_API_KEY not set");
  }
  const model = createAnthropic({ apiKey: serverConfig.anthropicApiKey })(resolved.model);
  return wrapLanguageModel({ model, middleware: {}, modelId: resolved.id });
}

/**
 * The model handle for the pre-turn intent classifier (askIntent.ts).
 *
 * A second model ID, not a second way to reach a provider: it goes through
 * `aiModel` above, so the key check and the client that carries the key stay
 * in exactly one function. Both are still reachable only from
 * `modelSelection.ts` — ADR-019's chokepoint, enforced by the lint wall.
 */
export function aiClassifierModel() {
  return aiModel(serverConfig.aiClassifierModel, "cheap");
}
