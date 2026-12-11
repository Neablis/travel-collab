// Pure id resolution for the chat model (M59 part 4). No client and no key here,
// so it sits outside ADR-019's chokepoint: `gateway.ts` builds the Anthropic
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
 * The Anthropic model name for a chat id in Gateway form
 * (`anthropic/claude-haiku-5.5`), refusing every other provider: the env keeps
 * its form so no setting changes, but only Anthropic is wired.
 *
 * @returns `id` is the cleaned Gateway-form id, which the ledger and rate table
 *   key on; `model` is the bare, hyphenated name Anthropic takes.
 */
export function resolveChatModel(rawId: string): { provider: "anthropic"; model: string; id: string } {
  const id = cleanId(rawId);
  const { provider, model } = splitId(id);
  if (provider !== "anthropic" || model === "") {
    throw new Error(`Unsupported chat model "${id}": only anthropic/<model> ids are served`);
  }
  // Anthropic spells a version with hyphens (`claude-haiku-5-5`); the Gateway form
  // the env keeps uses a dot. `id` stays dotted: the rate table keys on it.
  return { provider, model: model.replace(/(\d)\.(?=\d)/g, "$1-"), id };
}
