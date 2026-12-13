// Pure id resolution for the chat model (M59 part 4). No client and no key here,
// so it sits outside ADR-019's chokepoint: `gateway.ts` builds the provider
// client, and the eval harness may resolve an id without importing it.
// Embedding model ids resolve in `embeddingModels.ts`.

/**
 * Drop the whitespace and the literal two-character `\n` a pasted secret leaves
 * on an env value (observed on a production value, 2026-11-08).
 */
function cleanId(raw: string): string {
  return raw.trim().replace(/(\\n|\s)+$/, "");
}

function splitId(id: string): { provider: string; model: string } {
  const slash = id.indexOf("/");
  if (slash <= 0) return { provider: "", model: "" };
  return { provider: id.slice(0, slash), model: id.slice(slash + 1) };
}

/**
 * Which provider serves a chat id, and what that provider calls the model.
 * Ids are Gateway-form `vendor/model`: `anthropic/…` goes to Anthropic direct,
 * every other vendor to OpenRouter, whose slugs have the same shape (M68 part 12).
 *
 * @returns `id` is the cleaned id, which the ledger and rate table key on;
 *   `model` is the name the provider takes: Anthropic's bare, hyphenated name,
 *   or OpenRouter's own slug unchanged.
 */
export function resolveChatModel(rawId: string): { provider: "anthropic" | "openrouter"; model: string; id: string } {
  const id = cleanId(rawId);
  const { provider, model } = splitId(id);
  if (model === "") {
    throw new Error(`Unsupported chat model "${id}": expected vendor/model`);
  }
  if (provider !== "anthropic") return { provider: "openrouter", model: id, id };
  // Anthropic spells a version with hyphens (`claude-haiku-5-5`); the Gateway form
  // the env keeps uses a dot. `id` stays dotted: the rate table keys on it.
  return { provider, model: model.replace(/(\d)\.(?=\d)/g, "$1-"), id };
}
