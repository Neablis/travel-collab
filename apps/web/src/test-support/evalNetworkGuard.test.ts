import { afterEach, describe, expect, it, vi } from "vitest";
import { evalMayFetch } from "./evalNetworkGuard.setup";

// The eval lane reaches one third party, the model, and nothing else: weather,
// place search and link previews would spend money and vary between runs for
// reasons that are not the model's.
describe("evalMayFetch", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("admits this machine and the chat model provider", () => {
    expect(evalMayFetch("http://localhost:3000/api")).toBe(true);
    expect(evalMayFetch("https://api.anthropic.com/v1/messages")).toBe(true);
    expect(evalMayFetch("https://openrouter.ai/api/v1/chat/completions")).toBe(true);
  });

  // Embeddings are our own box now (ADR-094): OpenAI is no longer a provider,
  // and the one extra host is whatever EMBEDDING_URL names.
  it("refuses OpenAI and admits only the host EMBEDDING_URL names", () => {
    vi.stubEnv("EMBEDDING_URL", "http://embeddings:8080");
    expect(evalMayFetch("https://api.openai.com/v1/embeddings")).toBe(false);
    expect(evalMayFetch("http://embeddings:8080/embed")).toBe(true);
    expect(evalMayFetch("http://embeddings.evil.example/embed")).toBe(false);
  });

  it("admits no embedding host when EMBEDDING_URL is unset", () => {
    vi.stubEnv("EMBEDDING_URL", "");
    expect(evalMayFetch("http://embeddings:8080/embed")).toBe(false);
  });

  it("refuses every other host, including look-alikes", () => {
    expect(evalMayFetch("https://api.met.no/weatherapi")).toBe(false);
    expect(evalMayFetch("https://us1.locationiq.com/v1/search")).toBe(false);
    expect(evalMayFetch("https://api.anthropic.com.evil.example/")).toBe(false);
    expect(evalMayFetch("https://evil.example/?api.anthropic.com")).toBe(false);
  });
});
