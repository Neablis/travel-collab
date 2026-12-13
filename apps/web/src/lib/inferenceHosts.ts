// Who may see an assistant turn, worked out from the model ids the config holds
// (M68 decision 12), so the `/security` page follows the config instead of a
// hand-typed list. Pure: the page reads the config and passes ids in.

// Company names for the people who read the page, keyed by the vendor prefix of a
// `vendor/model` id. A prefix missing here prints as "another provider" and makes
// no claim about China either way: a public page must not 500 on a config value,
// and must not say "not in China" about a company nobody checked. The test in
// `inferenceHosts.test.ts` fails when an eval candidate names a vendor missing here.
export const KNOWN_VENDORS: Readonly<Record<string, { name: string; inChina: boolean }>> = {
  anthropic: { name: "Anthropic", inChina: false },
  deepseek: { name: "DeepSeek", inChina: true },
  qwen: { name: "Alibaba (Qwen)", inChina: true },
  moonshotai: { name: "Moonshot (Kimi)", inChina: true },
  "z-ai": { name: "Zhipu (GLM)", inChina: true },
  minimax: { name: "MiniMax", inChina: true },
  google: { name: "Google", inChina: false },
};

export interface InferenceHosts {
  /** Company names, in the order the config names them, each once. */
  readonly vendors: readonly string[];
  /** True when any model is not Anthropic's: those go through OpenRouter (`resolveChatModel`). */
  readonly viaOpenRouter: boolean;
  /** Names of the vendors above that are companies in China. */
  readonly inChina: readonly string[];
}

const UNKNOWN_VENDOR = "another provider";

const vendorOf = (id: string) => id.trim().split("/")[0]?.trim() ?? "";

/**
 * @param models Every model id a turn can be served by: the tiers and the classifier.
 * @param fallbacks The ids OpenRouter falls back to. Only counted when OpenRouter is
 *   in the path, since an all-Anthropic config never reads them.
 */
export function inferenceHosts(models: readonly string[], fallbacks: readonly string[]): InferenceHosts {
  const viaOpenRouter = models.some((id) => vendorOf(id) !== "anthropic");
  const prefixes = [...new Set([...models, ...(viaOpenRouter ? fallbacks : [])].map(vendorOf))];
  // An unmapped prefix, and an empty one, share one neutral name so it appears once.
  const named = prefixes.map((prefix) => KNOWN_VENDORS[prefix] ?? { name: UNKNOWN_VENDOR, inChina: false });
  return {
    vendors: [...new Set(named.map((v) => v.name))],
    viaOpenRouter,
    inChina: named.filter((v) => v.inChina).map((v) => v.name),
  };
}
