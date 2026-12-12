// Who may see an assistant turn, worked out from the model ids the config holds
// (M68 decision 12), so the `/security` page follows the config instead of a
// hand-typed list. Pure: the page reads the config and passes ids in.

// Company names for the people who read the page, keyed by the vendor prefix of a
// `vendor/model` id. A prefix missing here prints as itself, which is wrong in
// public on purpose: add the vendor here when the config first names it.
const VENDORS: Readonly<Record<string, { name: string; inChina: boolean }>> = {
  anthropic: { name: "Anthropic", inChina: false },
  deepseek: { name: "DeepSeek", inChina: true },
  qwen: { name: "Alibaba (Qwen)", inChina: true },
  moonshotai: { name: "Moonshot (Kimi)", inChina: true },
  "z-ai": { name: "Zhipu (GLM)", inChina: true },
};

export interface InferenceHosts {
  /** Company names, in the order the config names them, each once. */
  readonly vendors: readonly string[];
  /** True when any model is not Anthropic's: those go through OpenRouter (`resolveChatModel`). */
  readonly viaOpenRouter: boolean;
  /** Names of the vendors above that are companies in China. */
  readonly inChina: readonly string[];
}

const vendorOf = (id: string) => id.trim().split("/")[0] ?? "";

/**
 * @param models Every model id a turn can be served by: the tiers and the classifier.
 * @param fallbacks The ids OpenRouter falls back to. Only counted when OpenRouter is
 *   in the path, since an all-Anthropic config never reads them.
 */
export function inferenceHosts(models: readonly string[], fallbacks: readonly string[]): InferenceHosts {
  const viaOpenRouter = models.some((id) => vendorOf(id) !== "anthropic");
  const prefixes = [...new Set([...models, ...(viaOpenRouter ? fallbacks : [])].map(vendorOf))];
  const named = prefixes.map((prefix) => ({ prefix, ...(VENDORS[prefix] ?? { name: prefix, inChina: false }) }));
  return {
    vendors: named.map((v) => v.name),
    viaOpenRouter,
    inChina: named.filter((v) => v.inChina).map((v) => v.name),
  };
}
