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
