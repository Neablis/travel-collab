import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonLdNode } from "@/lib/jsonLd";

// The page's JSON-LD, captured as data rather than parsed out of a script tag.
const jsonLd = vi.fn<(data: JsonLdNode | JsonLdNode[]) => void>();
vi.mock("@/components/JsonLd", () => ({
  JsonLd: ({ data }: { data: JsonLdNode | JsonLdNode[] }) => {
    jsonLd(data);
    return null;
  },
}));

import SecurityPage, { dynamic, metadata } from "./page";

afterEach(() => {
  vi.unstubAllEnvs();
  cleanup();
  jsonLd.mockReset();
});

// Out of the Next file convention on purpose: in the (front) group the convention serves a hashed URL, and the unhashed one 404s.
const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../public");

describe("/security metadata", () => {
  it("keeps the title to 60 characters and the description to 160", () => {
    const title =
      typeof metadata.title === "object" && metadata.title !== null && "absolute" in metadata.title
        ? metadata.title.absolute
        : String(metadata.title);
    expect(title.length).toBeGreaterThan(0);
    expect(title.length).toBeLessThanOrEqual(60);
    expect(String(metadata.description).length).toBeGreaterThan(0);
    expect(String(metadata.description).length).toBeLessThanOrEqual(160);
  });

  it("has a canonical and an og:url for /security", () => {
    expect(metadata.alternates?.canonical).toBe("/security");
    expect(metadata.openGraph?.url).toBe("/security");
  });

  it("ships its own share image from public/, with alt text, and points og:image at it", () => {
    const images = metadata.openGraph?.images;
    const first = Array.isArray(images) ? images[0] : images;
    expect(first).toMatchObject({ url: "/og/security.png", alt: expect.stringMatching(/\S/) });
    expect(readFileSync(path.join(PUBLIC, "og/security.png")).length).toBeGreaterThan(0);
  });

  // The picture reads "Your account, your data" over "Security at Caesura"; the alt must say the same.
  it("describes the image it ships, and names no AI line the picture lacks", () => {
    const images = metadata.openGraph?.images;
    const first = Array.isArray(images) ? images[0] : images;
    const alt = typeof first === "object" && first !== null && "alt" in first ? String(first.alt) : "";
    expect(alt).toBe("Security at Caesura. Your account, your data.");
    expect(alt).not.toContain("AI");
  });
});

describe("/security structured data", () => {
  it("is a WebPage plus a FAQPage whose questions are the visible ones", () => {
    render(<SecurityPage />);
    const nodes = jsonLd.mock.calls[0]![0] as JsonLdNode[];
    expect(nodes.map((node) => node["@type"])).toEqual(["WebPage", "FAQPage"]);

    const visible = within(screen.getByRole("region", { name: "Questions" }))
      .getAllByRole("heading", { level: 3 })
      .map((h) => h.textContent);
    const marked = (nodes[1]!.mainEntity as { name: string }[]).map((q) => q.name);
    expect(visible.length).toBeGreaterThan(0);
    expect(marked).toEqual(visible);
  });
});

// M65 decision 13: one plain sentence on what Caesura measures and that no name
// or email reaches its analytics, in the words of the person, never naming the tool.
describe("/security on measurement", () => {
  it("says what is counted, that no name or email is sent, and that Do Not Track and Global Privacy Control are honoured", () => {
    render(<SecurityPage />);
    const data = screen.getByRole("region", { name: "Your data" }).textContent!;
    expect(data).toContain("never includes your name or email address");
    expect(data).toContain("Do Not Track");
    expect(data).toContain("Global Privacy Control");
  });

  it("does not name the analytics tool", () => {
    render(<SecurityPage />);
    const text = (document.body.textContent ?? "").toLowerCase();
    for (const word of ["umami", "plausible", "google analytics"]) expect(text, word).not.toContain(word);
  });
});

// M68 decision 12: the page says truthfully who sees an assistant turn, and
// follows the tier config rather than a list typed beside it.
describe("/security on where the assistant runs", () => {
  const ANTHROPIC = ["anthropic/claude-haiku-5.5", "anthropic/claude-sonnet-5.5"];
  // Every vendor prefix the host map knows, with the name the page prints for it.
  const NAMES: Record<string, string> = {
    anthropic: "Anthropic",
    deepseek: "DeepSeek",
    qwen: "Alibaba (Qwen)",
    moonshotai: "Moonshot (Kimi)",
    "z-ai": "Zhipu (GLM)",
  };

  // The page parses the same env the server config does, so a case sets the
  // variables the way a deployment would. Every variable the parse reads is set,
  // or removed when the case does not use it, so a developer's or CI's ambient env
  // cannot flip a case.
  function dataFor(config: { tiers: string[]; model?: string; fallbacks?: string }) {
    const [cheap, mid, strong = mid] = config.tiers;
    vi.stubEnv("AI_MODEL", config.model);
    vi.stubEnv("AI_MODEL_CHEAP", cheap);
    vi.stubEnv("AI_MODEL_MID", mid);
    vi.stubEnv("AI_MODEL_STRONG", strong);
    vi.stubEnv("AI_CLASSIFIER_MODEL", cheap);
    for (const tier of ["CHEAP", "MID", "STRONG"]) vi.stubEnv(`AI_FALLBACK_${tier}`, config.fallbacks);
    render(<SecurityPage />);
    return screen.getByRole("region", { name: "Your data" }).textContent!;
  }

  // The image is built without the AI_* variables (they are runtime-only on
  // Coolify), so a static page would always print Anthropic only (PR 861).
  it("is rendered per request, not prerendered at build", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("reads the env when it renders: the words follow a change between two renders", () => {
    expect(dataFor({ tiers: ANTHROPIC })).not.toContain("DeepSeek");
    cleanup();
    expect(dataFor({ tiers: ["deepseek/deepseek-v3.2", ...ANTHROPIC] })).toContain("DeepSeek");
  });

  it("with every tier on Anthropic, names Anthropic only: no OpenRouter, no other vendor, no China", () => {
    const data = dataFor({ tiers: ANTHROPIC });
    expect(data).toContain("written by Anthropic's models");
    expect(data).not.toContain("OpenRouter");
    expect(data).not.toContain("China");
    for (const [prefix, name] of Object.entries(NAMES)) {
      if (prefix !== "anthropic") expect(data, name).not.toContain(name);
    }
  });

  it("with OpenRouter ids in the config, names OpenRouter and exactly the vendors those ids belong to", () => {
    const ids = ["deepseek/deepseek-v3.2", "moonshotai/kimi-k2", "anthropic/claude-sonnet-5.5"];
    const data = dataFor({ tiers: ids });
    expect(data).toContain("OpenRouter");
    expect(data).toContain("may route a request to a host of that model");
    expect(data).toContain("only hosts that do not store prompts");
    for (const prefix of ["deepseek", "moonshotai", "anthropic"]) expect(data, prefix).toContain(NAMES[prefix]!);
    for (const prefix of ["qwen", "z-ai"]) expect(data, prefix).not.toContain(NAMES[prefix]!);
    expect(data).toContain("DeepSeek and Moonshot (Kimi) are companies in China");
  });

  it("says the classifier step and tool results go to the same hosts, and claims nothing about training, price or never leaving", () => {
    const data = dataFor({ tiers: ANTHROPIC });
    expect(data).toContain("the results of the tools it uses");
    expect(data).toContain("the first step that sorts what you asked all go to the same hosts");
    for (const word of ["train", "retain", "retention", "for the price", "never leaves"]) {
      expect(data.toLowerCase(), word).not.toContain(word);
    }
  });

  it("names a China-flagged vendor that only AI_FALLBACK_* holds, once OpenRouter is in the path", () => {
    const data = dataFor({ tiers: ["moonshotai/kimi-k2", ...ANTHROPIC], fallbacks: "z-ai/glm-4.6" });
    expect(data).toContain("Zhipu (GLM)");
    expect(data).toContain("Moonshot (Kimi) and Zhipu (GLM) are companies in China");
  });

  it("prints a neutral label for a vendor the host map lacks: no raw id, no blank, no claim about China", () => {
    const data = dataFor({ tiers: ["acme-ai/model-1", ...ANTHROPIC] });
    expect(data).toContain("another provider");
    expect(data).not.toContain("acme-ai");
    expect(data).not.toContain("China");
    expect(data).not.toMatch(/models from\s*(,| and |\.)/);
  });

  it("does not print a blank name for an empty fallback entry or an id with no vendor", () => {
    const data = dataFor({ tiers: ["/model-1", ...ANTHROPIC] });
    expect(data).toContain("another provider");
    expect(data).not.toContain("China");
  });
});
