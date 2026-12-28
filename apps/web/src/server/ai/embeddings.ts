// Server-only: never import from UI code. One embedding call to our own
// text-embeddings-inference (TEI) box, for the plan-retrieval RAG stack
// (ADR-094). No provider key: the box is reachable only on the internal network.
import { serverConfig } from "@/server/platform/config";
import { embeddingModelSpec, normalizeEmbeddingModelId } from "./embeddingModels";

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

/**
 * Whether the embedding box is fit to write vectors from: the configured model
 * has a table entry, TEI answers, and TEI is serving that same model.
 *
 * The sweep calls this once per run, before claiming anything. Without it a
 * typo'd `EMBEDDING_MODEL` or a TEI that is still loading would spend an
 * attempt on every re-queued row and dead-letter the corpus in five runs, and
 * a model switch applied to only one of the two services (TEI, `caesura-web`)
 * would stamp rows with a model that did not embed them. Returns the reason
 * rather than throwing: the caller logs it and skips the run.
 */
export async function checkEmbeddingBox(): Promise<{ ok: true } | { ok: false; reason: string }> {
  let modelId: string;
  try {
    embeddingModelSpec(serverConfig.embeddingModel);
    modelId = normalizeEmbeddingModelId(serverConfig.embeddingModel);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  try {
    const response = await fetch(`${serverConfig.embeddingUrl}/info`, {
      signal: AbortSignal.timeout(serverConfig.embeddingTimeoutMs),
    });
    if (!response.ok) {
      return { ok: false, reason: `TEI /info answered ${response.status}` };
    }
    const info: unknown = await response.json();
    const served =
      typeof info === "object" && info !== null && "model_id" in info ? (info as { model_id: unknown }).model_id : undefined;
    if (served !== modelId) {
      return { ok: false, reason: `TEI serves ${String(served)} but EMBEDDING_MODEL is ${modelId}` };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `TEI /info unreachable: ${error instanceof Error ? error.message : String(error)}` };
  }
}
