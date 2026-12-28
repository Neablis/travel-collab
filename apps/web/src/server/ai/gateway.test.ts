import { afterEach, describe, expect, it, vi } from "vitest";

// `serverConfig` reads process.env once at module load, so every case here
// stubs the env and re-imports. `DATABASE_URL` is set by vitest.setup.ts —
// config.ts throws without it.
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("aiModel", () => {
  it("throws when ANTHROPIC_API_KEY is unset", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const { aiModel } = await import("./gateway");
    expect(() => aiModel()).toThrow("ANTHROPIC_API_KEY not set");
  });

  it("returns a model handle when ANTHROPIC_API_KEY is set", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    const { aiModel } = await import("./gateway");
    expect(aiModel()).toBeDefined();
  });
});

// The classifier's model id is configurable SEPARATELY from the answer
// model's, and Mitchell's explicit call is that nothing changes until he sets
// the var. That makes the defaulting the load-bearing part of this feature,
// not the override — so it is asserted on the resolved model id rather than on
// "a handle came back".
describe("aiClassifierModel", () => {
  async function classifierId(env: Record<string, string | undefined>) {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const { aiClassifierModel } = await import("./gateway");
    return aiClassifierModel().modelId;
  }

  it("defaults to AI_MODEL, so setting AI_MODEL alone still moves both", async () => {
    await expect(classifierId({ AI_MODEL: "anthropic/answer-model", AI_CLASSIFIER_MODEL: undefined })).resolves.toBe(
      "anthropic/answer-model",
    );
  });

  it("falls back to the same built-in default when neither is set", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    vi.stubEnv("AI_MODEL", undefined);
    vi.stubEnv("AI_CLASSIFIER_MODEL", undefined);
    // Both imports come AFTER the stubs: `serverConfig` reads the env once at
    // module load, and importing it first would cache a config built from the
    // real environment.
    const { serverConfig } = await import("@/server/platform/config");
    const { aiClassifierModel } = await import("./gateway");
    // Against `serverConfig.aiModel` rather than the literal, so the assertion
    // is "the same default", which is the property, not "this string".
    expect(aiClassifierModel().modelId).toBe(serverConfig.aiModel);
  });

  it("uses AI_CLASSIFIER_MODEL when it is set, leaving the answer model alone", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    vi.stubEnv("AI_MODEL", "anthropic/answer-model");
    vi.stubEnv("AI_CLASSIFIER_MODEL", "anthropic/tiny-classifier");
    const { aiModel, aiClassifierModel } = await import("./gateway");
    expect(aiClassifierModel().modelId).toBe("anthropic/tiny-classifier");
    expect(aiModel().modelId).toBe("anthropic/answer-model");
  });

  // A second model id must not become a second door to the provider: it goes
  // through `aiModel`, so it inherits the key check rather than restating it.
  it("throws the same missing-key error as the answer model", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("AI_CLASSIFIER_MODEL", "anthropic/tiny-classifier");
    const { aiClassifierModel } = await import("./gateway");
    expect(() => aiClassifierModel()).toThrow("ANTHROPIC_API_KEY not set");
  });
});

// The handle reaches Anthropic directly, but keeps the Gateway-form id: the
// ledger's `turn_model` and the rate table key on it.
describe("aiModel provider", () => {
  it("is served by Anthropic and keeps the Gateway-form model id", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    const { aiModel } = await import("./gateway");
    const model = aiModel("anthropic/claude-haiku-5.5");
    expect(model.provider).toContain("anthropic");
    expect(model.modelId).toBe("anthropic/claude-haiku-5.5");
  });

  it("refuses a non-Anthropic chat model while OPENROUTER_API_KEY is unset, so today's path is unchanged", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    vi.stubEnv("OPENROUTER_API_KEY", "");
    const { aiModel } = await import("./gateway");
    expect(() => aiModel("deepseek/deepseek-v3.2")).toThrow("OPENROUTER_API_KEY not set");
  });
});

// M68 part 12: a tier whose configured model is an OpenRouter id is served by
// OpenRouter, and the request carries a fallback list that ends on the tier's
// Anthropic model. Read off the wire body, because the handle is wrapped and
// its settings are not reachable.
describe("aiModel on OpenRouter", () => {
  async function requestBody(tier: "cheap" | "mid" | "strong", primary: string) {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    vi.stubEnv("OPENROUTER_API_KEY", "or-key");
    for (const name of ["AI_FALLBACK_CHEAP", "AI_FALLBACK_MID", "AI_FALLBACK_STRONG"]) vi.stubEnv(name, undefined);
    let body: { model?: string; models?: string[]; provider?: Record<string, unknown>; cache_control?: unknown } = {};
    vi.stubGlobal("fetch", async (_url: unknown, init: { body: string }) => {
      body = JSON.parse(init.body);
      return new Response("{}", { status: 500 });
    });
    const { aiModel } = await import("./gateway");
    const model = aiModel(primary, tier);
    // The stubbed 500 rejects; the body was captured before that.
    await Promise.resolve(model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })).catch(() => undefined);
    return { model, body };
  }

  it("builds an OpenRouter-backed model, keeping the id the ledger prices on", async () => {
    const { model, body } = await requestBody("cheap", "deepseek/deepseek-v3.2");
    expect(model.provider).toContain("openrouter");
    expect(model.modelId).toBe("deepseek/deepseek-v3.2");
    expect(body.model).toBe("deepseek/deepseek-v3.2");
  });

  it("ends the cheap tier's fallback list on Haiku", async () => {
    const { body } = await requestBody("cheap", "deepseek/deepseek-v3.2");
    expect(body.models?.at(-1)).toBe("anthropic/claude-haiku-5.5");
  });

  it("ends the mid tier's fallback list on Sonnet", async () => {
    const { body } = await requestBody("mid", "qwen/qwen3-235b-a22b-2507");
    expect(body.models?.at(-1)).toBe("anthropic/claude-sonnet-5.5");
  });

  // Without these the router may pick a host that ignores `tools` (a bake-off
  // would then measure the router) and one that keeps prompts, which carry trip
  // content and chat.
  it("requires every parameter of the request to be supported, and refuses hosts that collect data", async () => {
    const { body } = await requestBody("mid", "qwen/qwen3-235b-a22b-2507");
    expect(body.provider).toMatchObject({ require_parameters: true, data_collection: "deny" });
  });

  // The provider ignores `providerOptions.anthropic` at the request level, so a
  // fallback served by Anthropic would otherwise run uncached on every step.
  it("asks for Anthropic's prompt cache, which only an Anthropic-served fallback acts on", async () => {
    const { body } = await requestBody("mid", "qwen/qwen3-235b-a22b-2507");
    expect(body.cache_control).toEqual({ type: "ephemeral" });
  });

  it("sends no fallback list when the tier's is empty, which is how the bake-off runs a candidate alone", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    vi.stubEnv("OPENROUTER_API_KEY", "or-key");
    let body: { models?: string[] } = { models: ["unset"] };
    vi.stubGlobal("fetch", async (_url: unknown, init: { body: string }) => {
      body = JSON.parse(init.body);
      return new Response("{}", { status: 500 });
    });
    const { serverConfig } = await import("@/server/platform/config");
    serverConfig.aiModelFallbacks.cheap = [];
    const { aiModel } = await import("./gateway");
    await Promise.resolve(aiModel("deepseek/deepseek-v3.2", "cheap").doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })).catch(() => undefined);
    expect(body.models).toBeUndefined();
  });
});
