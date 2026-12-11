import { describe, expect, it } from "vitest";
import { EMBEDDING_MODELS, embeddingModelSpec } from "./embeddingModels";

describe("embeddingModelSpec", () => {
  it("gives bge queries an instruction and leaves its passages bare", () => {
    const bge = embeddingModelSpec("BAAI/bge-small-en-v1.5");
    expect(bge.dimensions).toBe(384);
    expect(bge.queryPrefix).toBe("Represent this sentence for searching relevant passages: ");
    expect(bge.passagePrefix).toBe("");
  });

  it("gives e5 a prefix on both sides", () => {
    const e5 = embeddingModelSpec("intfloat/multilingual-e5-small");
    expect(e5.dimensions).toBe(384);
    expect(e5.queryPrefix).toBe("query: ");
    expect(e5.passagePrefix).toBe("passage: ");
  });

  it("trims a pasted id, as every other env-held model id is", () => {
    expect(embeddingModelSpec(" BAAI/bge-small-en-v1.5\\n")).toBe(EMBEDDING_MODELS["BAAI/bge-small-en-v1.5"]);
  });

  it("throws for a model the column was not sized for", () => {
    expect(() => embeddingModelSpec("openai/text-embedding-3-small")).toThrow(/Unsupported embedding model/);
  });
});
