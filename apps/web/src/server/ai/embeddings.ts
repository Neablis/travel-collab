// Server-only: never import from UI code. One embedding call to our own
// text-embeddings-inference (TEI) box, for the plan-retrieval RAG stack
// (ADR-094). No provider key: the box is reachable only on the internal network.
import { serverConfig } from "@/server/config";
import { embeddingModelSpec } from "./embeddingModels";

/**
 * Embed one text into a 384-dimension vector, or null when TEI cannot be
 * reached in time.
 *
 * **The contract is fail-open, like the retrieval query beside it.** This
 * function returns `null` — never throws — on anything the box does: a
 * timeout, a refused connection, a 4xx/5xx, a malformed response, a
 * wrong-dimensioned vector. Every one of those is logged, and the caller
 * treats `null` as "no examples this turn", which is today's behaviour
 * exactly. The turn must never be more expensive for having tried.
 *
 * It throws only on programmer or deployment errors: empty text (nothing to
 * embed), a missing `EMBEDDING_URL`, and a model id with no entry in
 * `EMBEDDING_MODELS`.
 *
 * Why this does not go through `@/server/ai/gateway`: that module is the
 * ADR-019 chokepoint for *language* models, and the lint wall permits only
 * `modelSelection.ts` to import it. An embedding model is a different job —
 * no tier, no simulated-model seam — so it is a plain `fetch`.
 *
 * @param text The chunk or question to embed. Must be non-empty.
 * @param kind `query` for a user's question, `passage` for a stored day: the
 *   models expect a different prefix on each side.
 * @returns The embedding, or null when TEI failed (logged).
 */
export async function embedText(text: string, kind: "query" | "passage"): Promise<number[] | null> {
  if (text.trim() === "") {
    throw new Error("embedText: cannot embed empty text");
  }
  if (!serverConfig.embeddingUrl) {
    throw new Error("EMBEDDING_URL not set");
  }
  const modelId = serverConfig.embeddingModel;
  const spec = embeddingModelSpec(modelId);
  const prefix = kind === "query" ? spec.queryPrefix : spec.passagePrefix;
  try {
    const response = await fetch(`${serverConfig.embeddingUrl}/embed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // `normalize` so cosine distance is a plain dot product; `truncate` so an
      // over-long chunk is cut to the model's window rather than refused.
      body: JSON.stringify({ inputs: [`${prefix}${text}`], normalize: true, truncate: true }),
      signal: AbortSignal.timeout(serverConfig.embeddingTimeoutMs),
    });
    if (!response.ok) {
      throw new Error(`TEI answered ${response.status}`);
    }
    const body: unknown = await response.json();
    const embedding = Array.isArray(body) && Array.isArray(body[0]) ? (body[0] as unknown[]) : null;
    if (embedding === null || !embedding.every((n) => typeof n === "number")) {
      throw new Error("TEI answered something other than an array of vectors");
    }
    if (embedding.length !== spec.dimensions) {
      console.error("rag: embedding provider returned wrong dimensions", {
        modelId,
        expected: spec.dimensions,
        actual: embedding.length,
      });
      return null;
    }
    return embedding as number[];
  } catch (error) {
    // Fail-open: the box is down, slow, still loading its model, or answered
    // garbage. The log is the record; the turn goes on without examples.
    console.error("rag: embedding failed, continuing without retrieval", {
      modelId,
      error,
    });
    return null;
  }
}
