import { describe, expect, it } from "vitest";
import { resolveChatModel } from "./modelId";

describe("resolveChatModel", () => {
  it("maps a Gateway-form Anthropic id to Anthropic's hyphenated name, keeping the dotted id for the ledger", () => {
    expect(resolveChatModel("anthropic/claude-haiku-5.5")).toEqual({
      provider: "anthropic",
      model: "claude-haiku-5-5",
      id: "anthropic/claude-haiku-5.5",
    });
  });

  it("passes an already-hyphenated id through unchanged", () => {
    expect(resolveChatModel("anthropic/claude-haiku-4-5").model).toBe("claude-haiku-4-5");
  });

  it("resolves any other vendor/model id to OpenRouter, unchanged", () => {
    expect(resolveChatModel("deepseek/deepseek-v3.2")).toEqual({
      provider: "openrouter",
      model: "deepseek/deepseek-v3.2",
      id: "deepseek/deepseek-v3.2",
    });
  });

  it("throws for an id with no vendor prefix", () => {
    expect(() => resolveChatModel("claude-haiku-5.5")).toThrow(/vendor\/model/);
    expect(() => resolveChatModel("anthropic/")).toThrow(/vendor\/model/);
  });

  it("trims whitespace and a literal trailing backslash-n a pasted value carried", () => {
    expect(resolveChatModel("anthropic/claude-haiku-5.5\\n").model).toBe("claude-haiku-5-5");
    expect(resolveChatModel("  anthropic/claude-haiku-5.5 \n").id).toBe("anthropic/claude-haiku-5.5");
  });
});
