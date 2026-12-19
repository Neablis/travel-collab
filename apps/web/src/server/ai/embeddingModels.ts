// Pure: what each embedding model the app may be pointed at needs from its
// caller. No client, no key, no network — `embeddings.ts` does the call.

export interface EmbeddingModelSpec {
  /** The vector width `day_embeddings.embedding` is sized for (`vector(384)`). */
  dimensions: 384;
  /** Prepended to a search question: the model was trained to see queries differently from documents. */
  queryPrefix: string;
  /** Prepended to a stored day's chunk text. */
  passagePrefix: string;
}

/**
 * The two candidates the recall eval chooses between (ADR-094, D3). Both are
 * 384-wide, so either fits the one column; adding a model of another width
 * means a new column migration, which is why an unknown id throws instead of
 * guessing a prefix.
 */
export const EMBEDDING_MODELS: Record<string, EmbeddingModelSpec> = {
  "BAAI/bge-small-en-v1.5": {
    dimensions: 384,
    // bge asks for an instruction on queries only; passages go in bare.
    queryPrefix: "Represent this sentence for searching relevant passages: ",
    passagePrefix: "",
  },
  "intfloat/multilingual-e5-small": {
    dimensions: 384,
    queryPrefix: "query: ",
    passagePrefix: "passage: ",
  },
};

/** A configured id without the whitespace or literal `\n` a pasted env value can carry (see modelId.ts). */
export function normalizeEmbeddingModelId(rawId: string): string {
  return rawId.trim().replace(/(\\n|\s)+$/, "");
}

/** The spec for a configured model id; throws for one the column was not sized for. */
export function embeddingModelSpec(rawId: string): EmbeddingModelSpec {
  const id = normalizeEmbeddingModelId(rawId);
  const spec = EMBEDDING_MODELS[id];
  if (spec === undefined) {
    throw new Error(
      `Unsupported embedding model "${id}": expected one of ${Object.keys(EMBEDDING_MODELS).join(", ")}`,
    );
  }
  return spec;
}
