import { afterEach, describe, expect, it, vi } from "vitest";
import { serverConfig } from "./config";

// DATABASE_URL is set by vitest.setup.ts; the Umami getters read per call, so
// each case stubs the env and reads again with no module reload.
afterEach(() => vi.unstubAllEnvs());

describe("serverConfig, Umami identity secret", () => {
  it("is empty when unset, which leaves every visitor anonymous", () => {
    vi.stubEnv("UMAMI_ID_SECRET", "");
    expect(serverConfig.umamiIdSecret).toBe("");
  });

  it("trims a pasted newline, since a different secret is a different id for everyone", () => {
    vi.stubEnv("UMAMI_ID_SECRET", " s3cret\n");
    expect(serverConfig.umamiIdSecret).toBe("s3cret");
  });
});

describe("serverConfig, Umami send settings", () => {
  it("is empty when nothing is set, which makes every send a no-op", () => {
    vi.stubEnv("UMAMI_INTERNAL_URL", "");
    vi.stubEnv("UMAMI_WEBSITE_ID", "");
    vi.stubEnv("NEXT_PUBLIC_UMAMI_WEBSITE_ID", "");
    expect(serverConfig.umamiInternalUrl).toBe("");
    expect(serverConfig.umamiWebsiteId).toBe("");
  });

  it("trims whitespace and trailing slashes off the internal URL", () => {
    vi.stubEnv("UMAMI_INTERNAL_URL", " http://umami:3000//\n");
    expect(serverConfig.umamiInternalUrl).toBe("http://umami:3000");
  });

  it("prefers UMAMI_WEBSITE_ID and falls back to the public one", () => {
    vi.stubEnv("NEXT_PUBLIC_UMAMI_WEBSITE_ID", "public-id");
    vi.stubEnv("UMAMI_WEBSITE_ID", "");
    expect(serverConfig.umamiWebsiteId).toBe("public-id");
    vi.stubEnv("UMAMI_WEBSITE_ID", "server-id\n");
    expect(serverConfig.umamiWebsiteId).toBe("server-id");
  });
});

describe("serverConfig, Umami boards and links", () => {
  it("are empty when unset", () => {
    vi.stubEnv("UMAMI_BOARD_SHARE_URLS", "");
    vi.stubEnv("UMAMI_PUBLIC_URL", "");
    expect(serverConfig.umamiBoardShareUrls).toBe("");
    expect(serverConfig.umamiPublicUrl).toBe("");
  });

  it("trim both, and the public URL loses its trailing slashes", () => {
    vi.stubEnv("UMAMI_BOARD_SHARE_URLS", ' {"growth":"x"}\n');
    vi.stubEnv("UMAMI_PUBLIC_URL", " https://stats.example.com//\n");
    expect(serverConfig.umamiBoardShareUrls).toBe('{"growth":"x"}');
    expect(serverConfig.umamiPublicUrl).toBe("https://stats.example.com");
  });
});

describe("serverConfig, Search performance keys", () => {
  it("are empty when unset, which reads as Search Console unavailable and no markers", () => {
    vi.stubEnv("GSC_SERVICE_ACCOUNT_JSON", "");
    vi.stubEnv("UMAMI_API_KEY", "");
    expect(serverConfig.gscServiceAccountJson).toBe("");
    expect(serverConfig.umamiApiKey).toBe("");
  });

  it("trims a pasted newline off each", () => {
    vi.stubEnv("GSC_SERVICE_ACCOUNT_JSON", ' {"a":1}\n');
    vi.stubEnv("UMAMI_API_KEY", " key\n");
    expect(serverConfig.gscServiceAccountJson).toBe('{"a":1}');
    expect(serverConfig.umamiApiKey).toBe("key");
  });
});

// M68 part 12: an OpenRouter model falls back, and the list always ends on the
// tier's Anthropic model, so a provider outage never leaves a tier with nothing.
describe("serverConfig, OpenRouter", () => {
  // Read once at module load, so each case re-imports after stubbing.
  it("is empty when OPENROUTER_API_KEY is unset, and trims a pasted newline", async () => {
    vi.resetModules();
    vi.stubEnv("OPENROUTER_API_KEY", "");
    expect((await import("./config")).serverConfig.openrouterApiKey).toBe("");
    vi.resetModules();
    vi.stubEnv("OPENROUTER_API_KEY", " or-key\n");
    expect((await import("./config")).serverConfig.openrouterApiKey).toBe("or-key");
    vi.resetModules();
  });

  it("ends each tier's fallback list on that tier's Anthropic model, with nothing above Sonnet", async () => {
    vi.resetModules();
    for (const name of ["AI_FALLBACK_CHEAP", "AI_FALLBACK_MID", "AI_FALLBACK_STRONG"]) vi.stubEnv(name, undefined);
    const { serverConfig: fresh } = await import("./config");
    expect(fresh.aiModelFallbacks).toEqual({
      cheap: ["anthropic/claude-haiku-5.5"],
      mid: ["anthropic/claude-sonnet-5.5"],
      strong: ["anthropic/claude-sonnet-5.5"],
    });
  });

  it("puts the configured fallbacks before the Anthropic model, once", async () => {
    vi.resetModules();
    vi.stubEnv("AI_FALLBACK_MID", " qwen/qwen3-x , anthropic/claude-sonnet-5.5\n");
    const { serverConfig: fresh } = await import("./config");
    expect(fresh.aiModelFallbacks.mid).toEqual(["qwen/qwen3-x", "anthropic/claude-sonnet-5.5"]);
    vi.resetModules();
  });
});

// Decision 15 (M68): nothing above Sonnet. Production may still hold an old
// Opus id in AI_MODEL_STRONG, so the config itself must degrade it; reading the
// test process's own env would prove nothing.
describe("serverConfig, nothing above Sonnet", () => {
  const OPUS = "anthropic/claude-" + "o" + "pus-5.5";
  async function fresh(env: Record<string, string | undefined>) {
    vi.resetModules();
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    return (await import("./config")).serverConfig;
  }
  afterEach(() => vi.resetModules());

  it("serves the tier's Anthropic Sonnet when a tier, AI_MODEL or the classifier names the dear family", async () => {
    const config = await fresh({ AI_MODEL_STRONG: OPUS, AI_MODEL_MID: OPUS, AI_MODEL_CHEAP: OPUS, AI_MODEL: OPUS, AI_CLASSIFIER_MODEL: OPUS });
    expect(config.aiModelTiers).toEqual({
      cheap: "anthropic/claude-haiku-5.5",
      mid: "anthropic/claude-sonnet-5.5",
      strong: "anthropic/claude-sonnet-5.5",
    });
    expect(config.aiModel).toBe("anthropic/claude-sonnet-5.5");
    expect(config.aiClassifierModel).toBe("anthropic/claude-haiku-5.5");
  });

  it("drops the dear family from a fallback list, which still ends on the tier's Anthropic model", async () => {
    const config = await fresh({ AI_FALLBACK_MID: `qwen/qwen3-x, ${OPUS}` });
    expect(config.aiModelFallbacks.mid).toEqual(["qwen/qwen3-x", "anthropic/claude-sonnet-5.5"]);
  });
});
