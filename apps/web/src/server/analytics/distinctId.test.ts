import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { distinctIdFor } from "./distinctId";

afterEach(() => vi.unstubAllEnvs());

describe("distinctIdFor (ADR-094 decision 1)", () => {
  it("is HMAC-SHA256 of the account id under the secret, first 32 hex characters", () => {
    vi.stubEnv("UMAMI_ID_SECRET", "test-secret");
    const expected = createHmac("sha256", "test-secret").update("user-1").digest("hex").slice(0, 32);
    expect(distinctIdFor("user-1")).toBe(expected);
    expect(distinctIdFor("user-1")).toMatch(/^[0-9a-f]{32}$/);
  });

  it("is stable for one account and differs between accounts", () => {
    vi.stubEnv("UMAMI_ID_SECRET", "test-secret");
    expect(distinctIdFor("user-1")).toBe(distinctIdFor("user-1"));
    expect(distinctIdFor("user-1")).not.toBe(distinctIdFor("user-2"));
  });

  it("is never the raw id, and does not contain it", () => {
    vi.stubEnv("UMAMI_ID_SECRET", "test-secret");
    const rawId = "0123456789abcdef0123456789abcdef";
    expect(distinctIdFor(rawId)).not.toBe(rawId);
    expect(distinctIdFor(rawId)).not.toContain(rawId);
  });

  it("changes with the secret, so the id reveals no account without it", () => {
    vi.stubEnv("UMAMI_ID_SECRET", "one");
    const first = distinctIdFor("user-1");
    vi.stubEnv("UMAMI_ID_SECRET", "two");
    expect(distinctIdFor("user-1")).not.toBe(first);
  });

  it("is null without the secret: nobody is identified", () => {
    vi.stubEnv("UMAMI_ID_SECRET", "");
    expect(distinctIdFor("user-1")).toBeNull();
  });
});
