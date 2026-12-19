import { describe, expect, it } from "vitest";
import { bakeOffTiersFrom } from "./bakeOffTiers";

// A confirmed bake-off paid for every tier's candidates, with no way to run one
// tier alone (2026-12-14: Mitchell approved the cheap tier only, and the four mid
// candidates would have been paid for too). `EVAL_TIERS` names the tiers to run.
describe("bakeOffTiersFrom (EVAL_TIERS)", () => {
  it("runs both tiers when EVAL_TIERS is unset", () => {
    expect(bakeOffTiersFrom(undefined)).toEqual({ ok: true, tiers: ["cheap", "mid"] });
  });

  // `EVAL_TIERS=$TIER` with TIER unset, or `EVAL_TIERS=` left in .env.local, read
  // as unset and paid for the mid candidates a cheap-only run exists to skip.
  it("refuses a set but blank EVAL_TIERS, rather than reading it as every tier", () => {
    for (const blank of ["", "   "]) {
      const parsed = bakeOffTiersFrom(blank);
      expect(parsed.ok).toBe(false);
      expect(parsed.ok ? "" : parsed.error).toMatch(/names no tier.*Nothing was sent\.$/s);
    }
  });

  it("selects the cheap tier alone", () => {
    expect(bakeOffTiersFrom("cheap")).toEqual({ ok: true, tiers: ["cheap"] });
  });

  it("keeps the run's tier order and drops a repeat, whatever order the list names them in", () => {
    expect(bakeOffTiersFrom(" mid , cheap,mid")).toEqual({ ok: true, tiers: ["cheap", "mid"] });
  });

  it("refuses a tier it has no candidates for, naming it and the tiers it knows", () => {
    const parsed = bakeOffTiersFrom("cheap,strong");
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.error).toMatch(/EVAL_TIERS names "strong".*cheap, mid.*Nothing was sent\./s);
  });

  it("refuses a list that names no tier, rather than reading it as every tier", () => {
    expect(bakeOffTiersFrom(" , ").ok).toBe(false);
  });
});
