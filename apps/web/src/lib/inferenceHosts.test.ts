import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANTHROPIC_TIER_MODEL, DEFAULT_AI_MODEL } from "@/lib/aiModelConfig";
import { inferenceHosts, KNOWN_VENDORS } from "@/lib/inferenceHosts";

const MODELS = JSON.parse(readFileSync(join(import.meta.dirname, "../server/ai/eval/models.json"), "utf8")) as {
  tiers: Record<string, { model: string | null }>;
  candidates: Record<string, string[]>;
};

const prefixOf = (id: string) => id.split("/")[0]!;

describe("the vendor map behind the /security page", () => {
  // A new bake-off candidate or default whose vendor is missing here would print
  // as "another provider" on a public page: this is what fails first (PR 861).
  it("has an entry for every vendor the eval candidates and the config defaults can name", () => {
    const ids = [
      DEFAULT_AI_MODEL,
      ...Object.values(ANTHROPIC_TIER_MODEL),
      ...Object.entries(MODELS.tiers).map(([tier, t]) => t.model ?? `${tier}: no model set`),
      ...Object.values(MODELS.candidates).flat(),
    ];
    expect(ids.length).toBeGreaterThan(5);
    for (const id of ids) expect(Object.keys(KNOWN_VENDORS), id).toContain(prefixOf(id));
  });

  // One row per entry, so deleting a row or flipping its flag is a named failure.
  it.each([
    ["anthropic", "Anthropic", false],
    ["deepseek", "DeepSeek", true],
    ["qwen", "Alibaba (Qwen)", true],
    ["moonshotai", "Moonshot (Kimi)", true],
    ["z-ai", "Zhipu (GLM)", true],
    ["minimax", "MiniMax", true],
    ["google", "Google", false],
  ])("%s is named %s, and in China is %s", (prefix, name, inChina) => {
    const hosts = inferenceHosts([`${prefix}/some-model`], []);
    expect(hosts.vendors).toEqual([name]);
    expect(hosts.inChina).toEqual(inChina ? [name] : []);
  });

  it("labels an unmapped vendor neutrally, once, and makes no claim about China", () => {
    const hosts = inferenceHosts(["acme/a", "other/b", "anthropic/c"], []);
    expect(hosts.vendors).toEqual(["another provider", "Anthropic"]);
    expect(hosts.inChina).toEqual([]);
    expect(hosts.viaOpenRouter).toBe(true);
  });

  it("never returns a blank name", () => {
    const hosts = inferenceHosts(["", "  /x"], [""]);
    expect(hosts.vendors).toEqual(["another provider"]);
  });
});
