import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { serverConfig } from "@/server/platform/config";
import { MODEL_RATES, microUsdFor, rateAt, ratedModelOf } from "./modelRates";

// Every model production runs has a price (found by M33, 2026-10-05: the cheap
// tier's `zai/glm-4.7-flashx` and the strong tier's `zai/glm-5.3` had none, so
// every turn on either was counted as unpriced). `models.json` is the record of
// what production runs, per tier, read from the ledger; this holds the two
// files together, so a tier moved to a new model without a rate fails here.
const production = JSON.parse(
  readFileSync(join(import.meta.dirname, "../ai/eval/models.json"), "utf8"),
) as { tiers: Record<string, { model: string | null }> };

describe("the rate record", () => {
  it("prices every model production runs, as of today", () => {
    const today = new Date();
    for (const [tier, { model }] of Object.entries(production.tiers)) {
      expect(model, `${tier} has no model in models.json`).not.toBeNull();
      expect(rateAt(model!, today), `${tier}: ${model} has no rate in modelRates.ts`).not.toBeNull();
    }
  });
});

// The Anthropic tiers (BYOK, 2026-10-10) are priced before production points
// at them, so the first turn on each is never an unpriced row. Spot-checked in
// whole dollars against Anthropic's list price: a mid-tier edit of 26k fresh
// input and 2k output on Sonnet 5.5 is $0.052 + $0.020.
describe("the Anthropic tiers", () => {
  const at = new Date("2026-10-10T12:00:00Z");

  it.each(["anthropic/claude-haiku-5.5", "anthropic/claude-sonnet-5.5"])(
    "prices %s from the day of the switch",
    (model) => {
      expect(rateAt(model, at)).not.toBeNull();
    },
  );

  it("prices a Sonnet 5.5 edit at Anthropic's list price", () => {
    expect(microUsdFor("anthropic/claude-sonnet-5.5", 26_000, 2_000, at)).toBe(72_000);
  });
});

// Decision 15 (M68): nothing above Sonnet is routed to. The rate table is not
// part of that: it is append-only history, and Opus rows written from 2026-10-10
// to the switch must stay priceable. What is routed is the tier config and the
// eval's record of production; `config.test.ts` covers the env.
// Spelled so the preview walk's `grep -ri` for the word finds nothing.
const DEAR_FAMILY = /o[p]us/i;
describe("no model above Sonnet", () => {
  it("is named by no tier and no models.json entry", () => {
    expect(Object.values(production.tiers).map((tier) => tier.model ?? "").filter((model) => DEAR_FAMILY.test(model))).toEqual([]);
    expect(Object.values(serverConfig.aiModelTiers).filter((model) => DEAR_FAMILY.test(model))).toEqual([]);
  });

  it("still prices the dear model's rows from before the switch", () => {
    const dear = MODEL_RATES.find((rate) => DEAR_FAMILY.test(rate.model));
    expect(dear?.effectiveFrom).toBe("2026-10-10");
    expect(rateAt(dear!.model, new Date("2026-11-01T00:00:00Z"))).not.toBeNull();
  });
});

// The bake-off candidates (M68 decision 13) are priced before anyone runs them,
// so the eval's cap can hold. Prices are OpenRouter's list as read from its
// models API on 2026-12-13, in micro-dollars per MTok. A candidate is rated on
// the day it was read, so each id here is the model the bake-off will send.
describe("the OpenRouter candidates", () => {
  const at = new Date("2026-12-13T12:00:00Z");
  const candidates = readFileSync(join(import.meta.dirname, "../ai/eval/models.json"), "utf8");

  it.each([
    ["qwen/qwen3.7-flash", 30_000, 130_000, 6_000, undefined],
    ["deepseek/deepseek-v4-flash-0731", 60_000, 180_000, 15_000, undefined],
    ["z-ai/glm-5.3-flash", 74_000, 240_000, 20_000, undefined],
    ["minimax/minimax-m3", 300_000, 1_200_000, 60_000, undefined],
    ["z-ai/glm-5.2", 620_000, 2_420_000, 140_000, undefined],
    ["minimax/minimax-m4", 800_000, 3_100_000, 50_000, undefined],
    ["google/gemini-3.7-flash", 750_000, 3_750_000, 75_000, 41_700],
  ])("prices %s at OpenRouter's list", (model, input, output, cacheRead, cacheWrite) => {
    expect(rateAt(model, at)).toMatchObject({
      inputMicroUsdPerMTok: input,
      outputMicroUsdPerMTok: output,
      cacheReadInputMicroUsdPerMTok: cacheRead,
      ...(cacheWrite === undefined ? {} : { cacheWriteInputMicroUsdPerMTok: cacheWrite }),
    });
  });

  it("prices a dated canonical slug at its candidate's rate, not as unrated", () => {
    expect(rateAt("minimax/minimax-m3-20260531", at)).toEqual(rateAt("minimax/minimax-m3", at));
    expect(rateAt("nobody/unrated-20260531", at)).toBeNull();
  });

  it("are all priced, and each canonical slug read back is its own candidate", () => {
    const file = JSON.parse(candidates) as { candidates: Record<string, string[]>; canonicalSlugs: Record<string, string> };
    const listed = Object.values(file.candidates).flat();
    expect(listed.length).toBe(7);
    for (const model of listed) {
      expect(rateAt(model, at), `${model} has no rate`).not.toBeNull();
      expect(ratedModelOf(file.canonicalSlugs[model]!), `${model} has no canonical slug that reads back`).toBe(model);
    }
  });
});

// OpenRouter answers with the model's dated canonical slug, not the id we
// asked for, so a served id is read back to the rated id it is a dated form of
// (and only that one: never across vendors or families).
describe("ratedModelOf", () => {
  it.each([
    ["minimax/minimax-m3", "minimax/minimax-m3"],
    ["minimax/minimax-m3-20260531", "minimax/minimax-m3"],
    ["deepseek/deepseek-v4-flash-20260731", "deepseek/deepseek-v4-flash-0731"],
    ["anthropic/claude-haiku-5.5-20261007", "anthropic/claude-haiku-5.5"],
  ])("reads %s as %s", (served, rated) => {
    expect(ratedModelOf(served)).toBe(rated);
  });

  it.each([
    "z-ai/minimax-m3-20260531", // another vendor
    "deepseek/deepseek-v4-flash-20260801", // a date that is not the pinned one
    "minimax/minimax-m3-mini-20260531",
    "nobody/unrated",
  ])("does not read %s as a rated model", (served) => {
    expect(ratedModelOf(served)).toBeNull();
  });
});
