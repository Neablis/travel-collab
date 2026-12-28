import { afterEach, describe, expect, it, vi } from "vitest";

// `serverConfig` reads process.env once at module load, so every case here
// stubs the env and re-imports — the same pattern as gateway.test.ts.
// DATABASE_URL and API_TOKEN_PEPPER are set by vitest.setup.ts.
//
// TEI cannot run in the unit lane (networkGuard allows loopback only, and
// nothing listens), so `fetch` is stubbed and the request it receives is what
// the cases read: the URL, the body, and the prefix each kind carries.

const TEI = "http://127.0.0.1:8080";
const BGE_QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";

type FetchStub = (url: string, init: RequestInit) => Promise<Response>;

const seam = vi.hoisted(() => ({
  calls: [] as { url: string; body: { inputs: string[]; normalize: boolean; truncate: boolean } | null }[],
}));

function vector(dims: number): number[] {
  return Array.from({ length: dims }, (_, j) => (j + 1) / dims);
}

/** Install a fetch that records each request and answers with `respond`. */
function stubFetch(respond: FetchStub) {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    // `/info` is a GET with no body.
    seam.calls.push({ url, body: init.body === undefined ? null : JSON.parse(String(init.body)) });
    return respond(url, init);
  });
}

const okVector = (dims = 384): FetchStub => async () => Response.json([vector(dims)]);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
  seam.calls = [];
});

async function embedTextWithEnv(env: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else vi.stubEnv(key, value);
  }
  // Both imports come AFTER the stubs: `serverConfig` reads the env once at
  // module load, and importing it first would cache a config built from the
  // real environment.
  const { serverConfig } = await import("@/server/platform/config");
  const { embedText } = await import("./embeddings");
  return { embedText, serverConfig };
}

describe("embedText", () => {
  it("posts to TEI's /embed and returns the 384-dim vector", async () => {
    stubFetch(okVector());
    const { embedText } = await embedTextWithEnv({ EMBEDDING_URL: `${TEI}/` });
    const embedding = await embedText("a food day in Tokyo", "passage");
    expect(embedding).toHaveLength(384);
    expect(seam.calls).toHaveLength(1);
    // The trailing slash on the env value must not double up in the path.
    expect(seam.calls[0]!.url).toBe(`${TEI}/embed`);
    expect(seam.calls[0]!.body).toMatchObject({ normalize: true, truncate: true });
  });

  it("prefixes a query with the model's instruction", async () => {
    stubFetch(okVector());
    const { embedText } = await embedTextWithEnv({
      EMBEDDING_URL: TEI,
      EMBEDDING_MODEL: "BAAI/bge-small-en-v1.5",
    });
    await embedText("quiet day in Kyoto", "query");
    expect(seam.calls[0]!.body?.inputs).toEqual([`${BGE_QUERY_PREFIX}quiet day in Kyoto`]);
  });

  it("sends a bge passage bare, and an e5 passage with its own prefix", async () => {
    stubFetch(okVector());
    const bge = await embedTextWithEnv({ EMBEDDING_URL: TEI, EMBEDDING_MODEL: "BAAI/bge-small-en-v1.5" });
    await bge.embedText("a food day in Tokyo", "passage");
    expect(seam.calls[0]!.body?.inputs).toEqual(["a food day in Tokyo"]);

    vi.resetModules();
    const e5 = await embedTextWithEnv({ EMBEDDING_URL: TEI, EMBEDDING_MODEL: "intfloat/multilingual-e5-small" });
    await e5.embedText("a food day in Tokyo", "passage");
    await e5.embedText("food in Tokyo", "query");
    expect(seam.calls[1]!.body?.inputs).toEqual(["passage: a food day in Tokyo"]);
    expect(seam.calls[2]!.body?.inputs).toEqual(["query: food in Tokyo"]);
  });

  it("returns null when TEI answers 5xx (fail-open)", async () => {
    // A valid-looking body, so only the status check can turn this into null.
    stubFetch(async () => Response.json([vector(384)], { status: 503 }));
    const { embedText } = await embedTextWithEnv({ EMBEDDING_URL: TEI });
    await expect(embedText("a food day in Tokyo", "query")).resolves.toBeNull();
  });

  it("returns null when the connection is refused (fail-open)", async () => {
    stubFetch(async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    });
    const { embedText } = await embedTextWithEnv({ EMBEDDING_URL: TEI });
    await expect(embedText("a food day in Tokyo", "query")).resolves.toBeNull();
  });

  it("returns null when TEI hangs past the timeout (fail-open)", async () => {
    stubFetch(
      (_url, init) =>
        // Never resolves; the AbortSignal.timeout in embedText is what ends it.
        new Promise<Response>((_, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("the operation was aborted", "AbortError")),
            { once: true },
          );
        }),
    );
    const { embedText } = await embedTextWithEnv({ EMBEDDING_URL: TEI, AI_EMBEDDING_TIMEOUT_MS: "50" });
    await expect(embedText("a food day in Tokyo", "query")).resolves.toBeNull();
  }, 10_000);

  it("returns null when the vector has the wrong dimension", async () => {
    stubFetch(okVector(10));
    const { embedText } = await embedTextWithEnv({ EMBEDDING_URL: TEI });
    await expect(embedText("a food day in Tokyo", "passage")).resolves.toBeNull();
  });

  it("returns null when the body is not an array of vectors", async () => {
    stubFetch(async () => Response.json({ error: "nope" }));
    const { embedText } = await embedTextWithEnv({ EMBEDDING_URL: TEI });
    await expect(embedText("a food day in Tokyo", "passage")).resolves.toBeNull();
  });

  it("returns null when the body is an object that merely has a valid vector at key 0", async () => {
    // Indexable like an array, so only the Array.isArray(body) guard turns it into null.
    stubFetch(async () => Response.json({ "0": vector(384) }));
    const { embedText } = await embedTextWithEnv({ EMBEDDING_URL: TEI });
    await expect(embedText("a food day in Tokyo", "passage")).resolves.toBeNull();
  });

  it("returns null when a vector of the right length holds a non-number", async () => {
    // Right width, wrong element: only the element check can turn this into null.
    stubFetch(async () => Response.json([["a", ...vector(383)]]));
    const { embedText } = await embedTextWithEnv({ EMBEDDING_URL: TEI });
    await expect(embedText("a food day in Tokyo", "passage")).resolves.toBeNull();
  });

  it("throws on empty text — a programmer error, not a provider failure", async () => {
    const { embedText } = await embedTextWithEnv({ EMBEDDING_URL: TEI });
    await expect(embedText("", "query")).rejects.toThrow("empty");
    await expect(embedText("   ", "passage")).rejects.toThrow("empty");
  });

  it("throws when EMBEDDING_URL is unset — a deployment misconfiguration", async () => {
    const { embedText } = await embedTextWithEnv({ EMBEDDING_URL: undefined });
    await expect(embedText("hello", "query")).rejects.toThrow("EMBEDDING_URL not set");
  });
});

describe("checkEmbeddingBox", () => {
  const info = (modelId: string): FetchStub => async () => Response.json({ model_id: modelId });

  it("passes when TEI serves the configured model", async () => {
    stubFetch(info("BAAI/bge-small-en-v1.5"));
    const { checkEmbeddingBox } = await embedBoxWithEnv({ EMBEDDING_URL: `${TEI}/` });
    await expect(checkEmbeddingBox()).resolves.toEqual({ ok: true });
    expect(seam.calls[0]!.url).toBe(`${TEI}/info`);
  });

  it("refuses a model id with no entry in the table, without calling TEI", async () => {
    stubFetch(info("bge-small-en-v1.5"));
    const { checkEmbeddingBox } = await embedBoxWithEnv({
      EMBEDDING_URL: TEI,
      EMBEDDING_MODEL: "bge-small-en-v1.5",
    });
    const result = await checkEmbeddingBox();
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("Unsupported embedding model") });
    expect(seam.calls).toHaveLength(0);
  });

  it("refuses when TEI serves a different model than the app is configured for", async () => {
    // The two-service model switch: caesura-web moved to e5, the TEI box has not.
    stubFetch(info("BAAI/bge-small-en-v1.5"));
    const { checkEmbeddingBox } = await embedBoxWithEnv({
      EMBEDDING_URL: TEI,
      EMBEDDING_MODEL: "intfloat/multilingual-e5-small",
    });
    const result = await checkEmbeddingBox();
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("BAAI/bge-small-en-v1.5") });
  });

  it("refuses when TEI is down or still loading, rather than spending rows' attempts", async () => {
    stubFetch(async () => new Response("loading", { status: 503 }));
    const { checkEmbeddingBox } = await embedBoxWithEnv({ EMBEDDING_URL: TEI });
    await expect(checkEmbeddingBox()).resolves.toMatchObject({ ok: false });
    stubFetch(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(checkEmbeddingBox()).resolves.toMatchObject({ ok: false });
  });
});

async function embedBoxWithEnv(env: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else vi.stubEnv(key, value);
  }
  return import("./embeddings");
}
