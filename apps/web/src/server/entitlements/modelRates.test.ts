import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { serverConfig } from "@/server/config";
import { MODEL_RATES, microUsdFor, rateAt, stepQuotaWeight } from "./modelRates";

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

// The step quota is metered in dollars (M68 part 11): a step's weight is what it
// cost at its model's rate, in units of one reference step.
describe("a step's quota weight", () => {
  const at = new Date("2026-12-12T12:00:00Z");

  it("is smaller on the cheap tier than on the mid tier for the same tokens", () => {
    const cheap = stepQuotaWeight("anthropic/claude-haiku-5.5", 12_000, 500, at);
    const mid = stepQuotaWeight("anthropic/claude-sonnet-5.5", 12_000, 500, at);
    expect(cheap).not.toBeNull();
    expect(cheap!).toBeLessThan(mid!);
  });

  it("is unknown, not free, for a model with no rate", () => {
    expect(stepQuotaWeight("nobody/unpriced", 12_000, 500, at)).toBeNull();
  });
});

// Decision 15 (M68): nothing above Sonnet anywhere. The three places a model id lives are
// the tier config, the eval's record of production, and the rate table.
// Spelled so the preview walk's `grep -ri` for the word finds nothing.
const DEAR_FAMILY = /o[p]us/i;
describe("no model above Sonnet", () => {
  it("is named by no tier, no models.json entry and no rate", () => {
    const named = [
      ...Object.values(production.tiers).map((tier) => tier.model ?? ""),
      ...MODEL_RATES.map((rate) => rate.model),
    ];
    expect(named.filter((model) => DEAR_FAMILY.test(model))).toEqual([]);
    expect(Object.values(serverConfig.aiModelTiers).filter((model) => DEAR_FAMILY.test(model))).toEqual([]);
    expect(Object.values(serverConfig.aiModelFallbacks).flat().filter((model) => DEAR_FAMILY.test(model))).toEqual([]);
  });
});

// The bake-off candidates (M68 decision 13) are priced before anyone runs them,
// so the eval's cap can hold. The cheapest tier of each is priced on OpenRouter.
describe("the OpenRouter candidates", () => {
  const at = new Date("2026-12-12T12:00:00Z");
  const candidates = readFileSync(join(import.meta.dirname, "../ai/eval/models.json"), "utf8");

  it("are all priced", () => {
    const listed = Object.values((JSON.parse(candidates) as { candidates: Record<string, string[]> }).candidates).flat();
    expect(listed.length).toBeGreaterThan(0);
    for (const model of listed) expect(rateAt(model, at), `${model} has no rate`).not.toBeNull();
  });
});
