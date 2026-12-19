import { describe, expect, it } from "vitest";
import type { TurnLedger } from "@/server/assistant/ledger";
import { microUsdFor } from "@/server/entitlements/modelRates";
import { MAX_STEP_OUTPUT_TOKENS } from "@/server/ai/handleAskRequest";
import { bakeOffErrorsOf, bakeOffReport, bakeOffTurnFailed, classifierSpendOf, bakeOffResult, bakeOffTable, bakeOffTurnOf, canStartTurn, capMicroUsdFrom, turnReserveMicroUsd, DEFAULT_CAP_MICRO_USD, dollars, summariseRows, turnSpend, turnTokens, UNREPORTED_INPUT_TOKENS, unpricedModels } from "./spend";

const AT = new Date("2026-10-05T12:00:00Z");

function ledger(
  steps: { model: string; tokensIn: number | null; tokensOut: number | null; cacheRead?: number; tier?: string | null }[],
  classifier: TurnLedger["cost"]["classifier"],
  turnTokensIn: number | null = null,
): TurnLedger {
  return {
    cost: {
      turnId: "t1", userId: "u", endpoint: "ask", outcome: "completed", taskClass: "question", classifierCertainty: null,
      turn: { model: steps[0]?.model ?? "x", tokensIn: turnTokensIn, tokensOut: null },
      classifier, steps: steps.length, planVersionRef: null, latencyMs: 1, planExamples: null, entryPersona: "schedule",
    },
    capacity: [],
    toolCalls: [],
    stepSpend: steps.map((step, index) => ({
      index, model: step.model, tier: step.tier === undefined ? "cheap" : step.tier, tokensIn: step.tokensIn, cacheReadTokens: step.cacheRead ?? 0,
      cacheWriteTokens: 0, tokensOut: step.tokensOut, finishReason: "stop", escalated: false, pivoted: false, durationMs: 1,
      provider: null, gatewayGenerationId: null, persona: "schedule" as const,
    })),
  };
}

// The cap is only as good as this number, so it is the ledger's own price,
// not a second rule: per step at the model each ran on, plus the classifier.
const turnMicroUsd = (turn: TurnLedger, at: Date) => turnSpend(turn, at).microUsd;

describe("turnSpend", () => {
  it("prices each step at its own model, cached reads at the cached rate, and adds the classifier", () => {
    const turn = ledger(
      [
        { model: "zai/glm-4.7-flashx", tokensIn: 5_000, tokensOut: 100, cacheRead: 4_000 },
        { model: "zai/glm-5.3", tokensIn: 8_000, tokensOut: 500 },
      ],
      { model: "zai/glm-4.7-flash", tokensIn: 300, tokensOut: 40 },
    );
    const expected =
      microUsdFor("zai/glm-4.7-flashx", 5_000, 100, AT, undefined, 4_000, 0)! +
      microUsdFor("zai/glm-5.3", 8_000, 500, AT, undefined, 0, 0)! +
      microUsdFor("zai/glm-4.7-flash", 300, 40, AT)!;
    expect(turnMicroUsd(turn, AT)).toBe(expected);
    expect(expected).toBeGreaterThan(0);
  });

  // KI-2026-10-13-c: a step on a priced model that reported no usage was
  // null, and the runner added null to nothing — the cap never saw it.
  const SONNET = "anthropic/claude-sonnet-5.5";
  // Sonnet has a rate from 2026-10-10 on.
  const LATER = new Date("2026-10-20T12:00:00Z");
  const sonnet = (tokensIn: number, tokensOut: number) => microUsdFor(SONNET, tokensIn, tokensOut, LATER)!;

  it("charges a step that reported no usage the turn's unattributed input and the step output ceiling, and says so", () => {
    const turn = ledger(
      [
        { model: SONNET, tokensIn: 5_000, tokensOut: 100 },
        { model: SONNET, tokensIn: null, tokensOut: null },
      ],
      null,
      20_000,
    );
    expect(turnSpend(turn, LATER)).toEqual({
      microUsd: sonnet(5_000, 100) + sonnet(15_000, MAX_STEP_OUTPUT_TOKENS),
      estimated: [`step 2 (${SONNET}) reported no usage; charged 15000 in / ${MAX_STEP_OUTPUT_TOKENS} out`],
    });
  });

  // A turn total that leaves nothing over (the steps it summed were only the
  // reported ones) must not price the silent step's input at zero.
  it("charges at least the largest input another step reported", () => {
    const turn = ledger(
      [
        { model: SONNET, tokensIn: 12_000, tokensOut: 100 },
        { model: SONNET, tokensIn: null, tokensOut: 80 },
      ],
      null,
      12_000,
    );
    expect(turnSpend(turn, LATER).microUsd).toBe(sonnet(12_000, 100) + sonnet(12_000, 80));
  });

  it("charges the input ceiling when nothing in the turn says how large a step was", () => {
    const { microUsd, estimated } = turnSpend(
      ledger([{ model: SONNET, tokensIn: null, tokensOut: null }], { model: "zai/glm-4.7-flash", tokensIn: null, tokensOut: null }),
      LATER,
    );
    expect(microUsd).toBe(
      sonnet(UNREPORTED_INPUT_TOKENS, MAX_STEP_OUTPUT_TOKENS) + microUsdFor("zai/glm-4.7-flash", UNREPORTED_INPUT_TOKENS, MAX_STEP_OUTPUT_TOKENS, LATER)!,
    );
    expect(estimated).toHaveLength(2);
    expect(estimated[1]).toMatch(/^the classifier \(zai\/glm-4\.7-flash\) reported no usage/);
  });

  it("estimates nothing for a turn that reported everything", () => {
    expect(turnSpend(ledger([{ model: SONNET, tokensIn: 5_000, tokensOut: 100 }], null, 5_000), LATER).estimated).toEqual([]);
  });

  it("is null, not zero, when any part has no rate", () => {
    expect(turnMicroUsd(ledger([{ model: "nobody/unpriced", tokensIn: 10, tokensOut: 10 }], null), AT)).toBeNull();
    expect(
      turnMicroUsd(ledger([{ model: "zai/glm-5.3-flash", tokensIn: 10, tokensOut: 10 }], { model: "nobody/unpriced", tokensIn: 1, tokensOut: 1 }), AT),
    ).toBeNull();
  });
});

describe("unpricedModels", () => {
  it("names each configured model with no rate, once", () => {
    expect(unpricedModels(["zai/glm-5.3-flash", "nobody/unpriced", "nobody/unpriced"], AT)).toEqual(["nobody/unpriced"]);
    expect(unpricedModels(["zai/glm-4.7-flashx", "zai/glm-5.3", "zai/glm-4.7-flash"], AT)).toEqual([]);
  });
});

describe("dollars", () => {
  it("reads micro-dollars as dollars", () => {
    expect(dollars(250_000)).toBe("$0.2500");
    expect(dollars(1_234)).toBe("$0.0012");
  });
});

// A cap that parses to NaN is no cap: `spent >= NaN` is never true, so every
// turn would run and be paid (CodeRabbit, PR 327). Refused, never defaulted.
describe("capMicroUsdFrom", () => {
  it("reads dollars as micro-dollars, and defaults only when unset", () => {
    expect(capMicroUsdFrom("0.25")).toBe(250_000);
    expect(capMicroUsdFrom("0")).toBe(0);
    expect(capMicroUsdFrom(undefined)).toBe(DEFAULT_CAP_MICRO_USD);
    expect(capMicroUsdFrom(" ")).toBe(DEFAULT_CAP_MICRO_USD);
  });

  it("refuses a value that is not a finite, non-negative number", () => {
    for (const raw of ["abc", "$0.10", "-1", "Infinity", "NaN"]) expect(capMicroUsdFrom(raw), raw).toBeNull();
  });
});

describe("summariseRows", () => {
  it("means each figure over the turns that reported it, so an unpriced turn is not free", () => {
    expect(
      summariseRows([
        { inputTokens: 10_000, outputTokens: 200, steps: 3, microUsd: 4_000 },
        { inputTokens: 20_000, outputTokens: null, steps: 5, microUsd: null },
      ]),
    ).toEqual({
      turns: 2, meanInputTokens: 15_000, meanOutputTokens: 200, meanSteps: 4, meanMicroUsd: 4_000,
      counts: { inputTokens: 2, outputTokens: 1, steps: 2, microUsd: 1 },
    });
  });

  it("is null, not zero, where nothing was reported", () => {
    expect(summariseRows([])).toEqual({ turns: 0, meanInputTokens: null, meanOutputTokens: null, meanSteps: null, meanMicroUsd: null, counts: { inputTokens: 0, outputTokens: 0, steps: 0, microUsd: 0 } });
  });
});

describe("turnTokens", () => {
  // Cost counts the classifier call, so tokens must too or a comparison's
  // token and dollar deltas sit on different bases.
  it("adds the classifier's tokens to the agent's, the basis turnSpend prices", () => {
    const withClassifier = ledger([{ model: "m", tokensIn: 1, tokensOut: 1 }], { model: "c", tokensIn: 300, tokensOut: 20 });
    expect(turnTokens({ inputTokens: 1_000, outputTokens: 200 }, withClassifier)).toEqual({ inputTokens: 1_300, outputTokens: 220 });
  });

  it("is the agent's alone where no classifier ran, and null where the agent reported nothing", () => {
    const bare = ledger([{ model: "m", tokensIn: 1, tokensOut: 1 }], null);
    expect(turnTokens({ inputTokens: 1_000, outputTokens: 200 }, bare)).toEqual({ inputTokens: 1_000, outputTokens: 200 });
    const withClassifier = ledger([{ model: "m", tokensIn: 1, tokensOut: 1 }], { model: "c", tokensIn: 300, tokensOut: null });
    expect(turnTokens({ inputTokens: null, outputTokens: 200 }, withClassifier)).toEqual({ inputTokens: null, outputTokens: 200 });
    expect(turnTokens({ inputTokens: 5, outputTokens: 5 }, undefined)).toEqual({ inputTokens: 5, outputTokens: 5 });
  });
});

// M68 decisions 13 and 14: a candidate passes on a score within 5% of today's
// model and at least 98% valid tool calls, and the cheapest that passes wins.
describe("bakeOffTable", () => {
  const run = (model: string, score: number, validCalls: number, meanMicroUsd: number | null) => ({
    model, score, validCalls, totalCalls: 100, meanMicroUsd, meanAgentMicroUsd: null, steps: 0, escalatedSteps: 0, routeDiffered: 0, compared: 1, cases: [], errors: [] as string[], invalidCalls: [] as string[], servedBy: [] as string[],
  });
  const baseline = run("anthropic/claude-sonnet-5.5", 0.9, 100, 40_000);

  it("names the cheapest model that passes, not the best scorer", () => {
    const table = bakeOffTable("mid", baseline, [
      run("deepseek/a", 0.88, 99, 9_000),
      run("qwen/b", 0.95, 100, 12_000),
      run("moonshotai/c", 0.89, 98, 6_000),
    ]);
    expect(table.winner).toBe("moonshotai/c");
    expect(table.rows.map((row) => row.passes)).toEqual([true, true, true, true]);
  });

  it("fails a candidate that scores more than 5% below the baseline, or has under 98% valid calls", () => {
    const table = bakeOffTable("mid", baseline, [
      run("deepseek/low-score", 0.8549, 100, 1_000),
      run("qwen/bad-calls", 0.9, 97, 1_000),
      run("zai/edge", 0.855, 98, 2_000),
    ]);
    expect(table.rows.filter((row) => row.passes).map((row) => row.model)).toEqual([
      "anthropic/claude-sonnet-5.5",
      "zai/edge",
    ]);
    expect(table.winner).toBe("zai/edge");
  });

  // No tool call is nothing to validate, not a perfect record: a model that
  // never calls a tool the baseline needed must not clear the 98% bar.
  it("fails a candidate that made no tool calls where the baseline made some", () => {
    const none = { model: "deepseek/silent", score: 0.9, validCalls: 0, totalCalls: 0, meanMicroUsd: 1_000, meanAgentMicroUsd: null, steps: 0, escalatedSteps: 0, routeDiffered: 0, compared: 1, cases: [], errors: [], invalidCalls: [], servedBy: [] };
    const table = bakeOffTable("mid", baseline, [none]);
    expect(table.rows[1]).toMatchObject({ validShare: 0, passes: false });
    expect(table.winner).toBe("anthropic/claude-sonnet-5.5");
  });

  it("lets a candidate with no calls pass where the baseline made none either", () => {
    const noCalls = (model: string) => ({ model, score: 0.9, validCalls: 0, totalCalls: 0, meanMicroUsd: 1_000, meanAgentMicroUsd: null, steps: 0, escalatedSteps: 0, routeDiffered: 0, compared: 1, cases: [], errors: [], invalidCalls: [], servedBy: [] });
    const table = bakeOffTable("cheap", noCalls("anthropic/claude-haiku-5.5"), [noCalls("deepseek/a")]);
    expect(table.rows[1]!.passes).toBe(true);
  });

  it("keeps today's model when no candidate passes, and never ranks an unpriced one", () => {
    const table = bakeOffTable("mid", baseline, [run("deepseek/unpriced", 0.9, 100, null), run("qwen/weak", 0.5, 100, 1)]);
    expect(table.winner).toBe("anthropic/claude-sonnet-5.5");
  });
});

// The harness's pure parts: a candidate's turns become one result, and the
// tier's table is printed with its winner named.
describe("bakeOffResult", () => {
  const turn = (checksPassed: number, checks: number, validCalls: number, totalCalls: number, microUsd: number | null) => ({
    checksPassed, checks, validCalls, totalCalls, microUsd, agentMicroUsd: null, steps: 0, escalatedSteps: 0, routeDiffered: false, failed: false, errors: [] as string[], invalidCalls: [] as string[], servedBy: [] as string[],
  });

  it("scores the mean share of checks passed, pools the calls, and prices a turn from the ledger figures", () => {
    const result = bakeOffResult("deepseek/a", [turn(3, 4, 5, 5, 10_000), turn(4, 4, 4, 5, 20_000)]);
    expect(result).toEqual({
      model: "deepseek/a", score: 0.875, validCalls: 9, totalCalls: 10, meanMicroUsd: 15_000, meanAgentMicroUsd: null, steps: 0, escalatedSteps: 0, routeDiffered: 0, compared: 2,
      cases: [{ score: 0.75, escalatedSteps: 0, compared: true }, { score: 1, escalatedSteps: 0, compared: true }], errors: [], invalidCalls: [], servedBy: [],
    });
  });

  it("prices a candidate from a turn's own ledger, so the cost per turn is the ledger's arithmetic", () => {
    const priced = turnSpend(ledger([{ model: "deepseek/deepseek-v4-flash-0731", tokensIn: 1_000_000, tokensOut: 0 }], null), AT).microUsd;
    expect(priced).toBe(130_000);
    expect(bakeOffResult("m", [turn(1, 1, 1, 1, priced)]).meanMicroUsd).toBe(130_000);
  });

  it("carries every turn's errors in order and the models that served them, once each", () => {
    const failed = { ...turn(0, 1, 0, 0, null), errors: ["No eligible endpoint remains"], servedBy: [] as string[] };
    const leaked = { ...turn(0, 1, 0, 0, null), errors: ["q-busiest: HTTP 500"], servedBy: ["anthropic/claude-sonnet-5.5"] };
    const again = { ...turn(1, 1, 1, 1, 5_000), errors: [] as string[], servedBy: ["qwen/qwen3.7-flash-20260727", "anthropic/claude-sonnet-5.5"] };
    const result = bakeOffResult("qwen/qwen3.7-flash", [failed, leaked, again]);
    expect(result.errors).toEqual(["No eligible endpoint remains", "q-busiest: HTTP 500"]);
    expect(result.servedBy).toEqual(["anthropic/claude-sonnet-5.5", "qwen/qwen3.7-flash-20260727"]);
  });

  it("has no price when any turn had none, rather than a mean over the ones that did", () => {
    expect(bakeOffResult("m", [turn(1, 1, 1, 1, 5_000), turn(1, 1, 1, 1, null)]).meanMicroUsd).toBeNull();
  });
  // The valid-call share is over the compared turns, so the invalid calls listed under it are too.
  it("lists the compared turns' invalid calls in turn order, and not a dropped turn's", () => {
    const first = { ...turn(1, 1, 1, 2, 1_000), invalidCalls: ["q-first-stop#1: add_stop at step 2: invalid (x)"] };
    const dropped = { ...turn(1, 1, 0, 1, 1_000), routeDiffered: true, invalidCalls: ["q-length#1: read_day: refused by the grant (x)"] };
    const second = { ...turn(1, 1, 1, 2, 1_000), invalidCalls: ["q-first-stop#2: schedule_day at step 1: repaired (x)"] };
    expect(bakeOffResult("m", [first, dropped, second]).invalidCalls).toEqual([
      "q-first-stop#1: add_stop at step 2: invalid (x)",
      "q-first-stop#2: schedule_day at step 1: repaired (x)",
    ]);
  });
});

describe("bakeOffReport", () => {
  it("prints one line under a model that has errors or servedBy, so a failure says why and who answered", () => {
    const run = (model: string, errors: string[], servedBy: string[]) => ({ model, score: 0.9, validCalls: 100, totalCalls: 100, meanMicroUsd: 1_000, meanAgentMicroUsd: null, steps: 0, escalatedSteps: 0, routeDiffered: 0, compared: 1, cases: [], errors, invalidCalls: [], servedBy });
    const table = bakeOffTable("mid", run("anthropic/claude-sonnet-5.5", [], []), [run("minimax/minimax-m4", ["No eligible endpoint remains", "No eligible endpoint remains", "HTTP 500"], ["anthropic/claude-sonnet-5.5"])]);
    const lines = bakeOffReport(table);
    expect(lines).toContain("    served by: anthropic/claude-sonnet-5.5; errors: No eligible endpoint remains | HTTP 500");
    expect(lines.filter((line) => line.includes("served by:"))).toHaveLength(1);
  });

  it("prints a model's invalid calls on a line of their own, so a share under 100% says which calls and why", () => {
    const run = (model: string, invalidCalls: string[]) => ({ model, score: 0.9, validCalls: 5, totalCalls: 5, meanMicroUsd: 1_000, meanAgentMicroUsd: null, steps: 0, escalatedSteps: 0, routeDiffered: 0, compared: 1, cases: [], errors: [], invalidCalls, servedBy: [] });
    const table = bakeOffTable("cheap", run("anthropic/claude-haiku-5.5", []), [run("qwen/q", ["q-first-stop#1: add_stop at step 2: invalid (x)", "q-length#1: read_day: refused by the grant (y)"])]);
    const lines = bakeOffReport(table);
    expect(lines).toContain("    invalid calls: q-first-stop#1: add_stop at step 2: invalid (x) | q-length#1: read_day: refused by the grant (y)");
    expect(lines.filter((line) => line.includes("invalid calls:"))).toHaveLength(1);
  });

  it("prints each model's score, valid-call share and cost per turn, and names the winner", () => {
    const run = (model: string, score: number, validCalls: number, meanMicroUsd: number | null) => ({ model, score, validCalls, totalCalls: 100, meanMicroUsd, meanAgentMicroUsd: null, steps: 0, escalatedSteps: 0, routeDiffered: 0, compared: 1, cases: [], errors: [] as string[], invalidCalls: [] as string[], servedBy: [] as string[] });
    const table = bakeOffTable("mid", run("anthropic/claude-sonnet-5.5", 0.9, 100, 40_000), [
      run("deepseek/a", 0.88, 99, 9_000),
      run("qwen/bad-calls", 0.9, 90, 1_000),
    ]);
    expect(bakeOffReport(table)).toEqual([
      "bake-off, mid tier:",
      "  PASS anthropic/claude-sonnet-5.5  score 90.0%  valid calls 100.0%  $0.0400 a turn  (whole turn unpriced, 0 of 0 steps above mid)",
      "  PASS deepseek/a  score 88.0%  valid calls 99.0%  $0.0090 a turn  (whole turn unpriced, 0 of 0 steps above mid)",
      "  FAIL qwen/bad-calls  score 90.0%  valid calls 90.0%  $0.0010 a turn  (whole turn unpriced, 0 of 0 steps above mid)  failed on: valid calls 90.0% under 98.0%",
      "  winner: deepseek/a",
    ]);
  });
});

// A turn is graded on what the candidate itself served: OpenRouter's fallback,
// the classifier and another tier's steps in the same turn are not its calls or
// its cost, and a turn it served nothing of is a failed turn, not a pass.
// The candidates and the Anthropic tiers are priced from 2026-12-12 and 2026-10-10.
const LATER = new Date("2026-12-13T12:00:00Z");

describe("bakeOffTurnOf", () => {
  const CANDIDATE = "minimax/minimax-m3";
  const call = (stepIndex: number | null, outcome: "ok" | "repaired" | "failed") => ({
    callId: null, name: "schedule_day", ms: 1, ok: outcome === "ok", outcome, stepIndex, inputBytes: 1, outputBytes: 1, reachedProposal: null,
  });
  const checks = { passed: 3, total: 4 };

  it("counts only the calls and the cost of the steps the candidate served", () => {
    const turn = ledger(
      [
        { model: CANDIDATE, tokensIn: 1_000_000, tokensOut: 0 },
        { model: "anthropic/claude-sonnet-5.5", tokensIn: 1_000_000, tokensOut: 0 },
      ],
      { model: "anthropic/claude-haiku-5.5", tokensIn: 5_000, tokensOut: 100 },
    );
    turn.toolCalls = [call(0, "failed"), call(1, "ok"), call(1, "ok"), call(null, "ok")];
    expect(bakeOffTurnOf(turn, checks, CANDIDATE, LATER, [], "cheap", false)).toEqual({
      checksPassed: 3, checks: 4, validCalls: 0, totalCalls: 1, microUsd: 300_000,
      agentMicroUsd: 300_000 + microUsdFor("anthropic/claude-sonnet-5.5", 1_000_000, 0, LATER)!, steps: 2, escalatedSteps: 0, routeDiffered: false, failed: false,
      errors: [], invalidCalls: ["schedule_day at step 1: failed (it ran and threw after 1 ms)"], servedBy: [CANDIDATE, "anthropic/claude-sonnet-5.5"],
    });
  });

  // OpenRouter reports the dated canonical slug, not the id asked for; without
  // this every candidate turn counted as failed after real spend.
  it("counts a step served under the candidate's dated canonical slug as the candidate's own", () => {
    const turn = ledger([{ model: "minimax/minimax-m3-20260531", tokensIn: 1_000_000, tokensOut: 0 }], null);
    turn.toolCalls = [call(0, "ok")];
    expect(bakeOffTurnOf(turn, checks, CANDIDATE, LATER, [], "cheap", false)).toEqual({
      checksPassed: 3, checks: 4, validCalls: 1, totalCalls: 1, microUsd: 300_000,
      agentMicroUsd: 300_000, steps: 1, escalatedSteps: 0, routeDiffered: false, failed: false,
      errors: [], invalidCalls: [], servedBy: ["minimax/minimax-m3-20260531"],
    });
  });

  it("names each invalid call of the scored slice, led by the case and run, and none from another tier's steps", () => {
    const turn = ledger(
      [
        { model: CANDIDATE, tokensIn: 1_000, tokensOut: 10 },
        { model: CANDIDATE, tokensIn: 1_000, tokensOut: 10, tier: "mid" },
      ],
      null,
    );
    turn.toolCalls = [{ ...call(0, "failed"), name: "add_stop", ms: null }, call(0, "ok"), { ...call(1, "failed"), name: "plan_days", ms: null }];
    expect(bakeOffTurnOf(turn, checks, CANDIDATE, LATER, [], "cheap", false, "q-first-stop#2").invalidCalls).toEqual([
      "q-first-stop#2: add_stop at step 1: invalid (its input failed validation past repair, or it named no tool; it never ran)",
    ]);
  });

  it("does not count another vendor's step with the same date suffix", () => {
    const turn = ledger([{ model: "z-ai/minimax-m3-20260531", tokensIn: 1_000, tokensOut: 10 }], null);
    expect(bakeOffTurnOf(turn, checks, CANDIDATE, LATER, [], "cheap", false).totalCalls).toBe(0);
  });

  it("is a failed, unpriced turn when the candidate served no step, however the checks went", () => {
    const turn = ledger([{ model: "anthropic/claude-sonnet-5.5", tokensIn: 1_000, tokensOut: 10 }], null);
    expect(bakeOffTurnOf(turn, checks, CANDIDATE, LATER, [], "cheap", false)).toMatchObject({ checksPassed: 0, checks: 1, validCalls: 0, totalCalls: 0, microUsd: null });
    expect(bakeOffTurnOf(undefined, checks, CANDIDATE, LATER, [], "cheap", false)).toMatchObject({ checksPassed: 0, checks: 1, validCalls: 0, totalCalls: 0, microUsd: null });
  });

  // Review of PR 868: every tier is the candidate while it runs, so on a turn
  // that touched cheap and mid every step is "its own"; the baseline row counts
  // only the steps on its own model. Both rows must be the same slice: the
  // steps of the tier under test.
  describe("scores a model on the steps of one tier, on both sides", () => {
    const SONNET = "anthropic/claude-sonnet-5.5";
    const HAIKU = "anthropic/claude-haiku-5.5";

    it("counts a candidate's cheap-tier steps only, not the steps it also served at mid", () => {
      const turn = ledger(
        [
          { model: CANDIDATE, tokensIn: 1_000_000, tokensOut: 0, tier: "cheap" },
          { model: CANDIDATE, tokensIn: 1_000_000, tokensOut: 0, tier: "mid" },
        ],
        null,
      );
      turn.toolCalls = [call(0, "ok"), call(1, "failed"), call(1, "failed")];
      expect(bakeOffTurnOf(turn, checks, CANDIDATE, LATER, [], "cheap", false)).toMatchObject({ validCalls: 1, totalCalls: 1, microUsd: 300_000 });
    });

    it("counts the baseline's mid steps only, not its cheap or strong steps", () => {
      const turn = ledger(
        [
          { model: HAIKU, tokensIn: 1_000_000, tokensOut: 0, tier: "cheap" },
          { model: SONNET, tokensIn: 1_000_000, tokensOut: 0, tier: "mid" },
          { model: SONNET, tokensIn: 1_000_000, tokensOut: 0, tier: "strong" },
        ],
        null,
      );
      turn.toolCalls = [call(0, "ok"), call(1, "ok"), call(2, "failed")];
      const own = bakeOffTurnOf(turn, checks, SONNET, LATER, [], "mid", false);
      expect(own).toMatchObject({ validCalls: 1, totalCalls: 1 });
      expect(own.microUsd).toBe(microUsdFor(SONNET, 1_000_000, 0, LATER));
    });
  });

  // 2026-12-13: a failed candidate scored 0/1 and the reason ("No eligible
  // endpoint remains") was thrown away, so the table said failed and not why.
  describe("carries why a candidate failed and who really served the turn", () => {
    it("records the errors it is given verbatim on a turn the candidate served nothing of, and who answered instead", () => {
      const turn = ledger([{ model: "anthropic/claude-sonnet-5.5", tokensIn: 1_000, tokensOut: 10 }], null);
      const message = "No eligible endpoint remains for minimax/minimax-m4 outside provisional providers";
      const result = bakeOffTurnOf(turn, checks, CANDIDATE, LATER, [message], "cheap", true);
      expect(result.errors).toEqual([`${CANDIDATE} served no step of the turn; served by anthropic/claude-sonnet-5.5`, message]);
      expect(result.servedBy).toEqual(["anthropic/claude-sonnet-5.5"]);
      expect(result.checksPassed).toBe(0);
    });

    it("names the empty ledger as the reason when a failed turn gave nothing else", () => {
      const result = bakeOffTurnOf(undefined, checks, CANDIDATE, LATER, [], "cheap", false);
      expect(result.servedBy).toEqual([]);
      expect(result.errors).toEqual([`${CANDIDATE} served no step of the turn (no ledger was written)`]);
    });

    it("names who answered when the candidate served nothing and no error was recorded", () => {
      const turn = ledger([{ model: "anthropic/claude-sonnet-5.5", tokensIn: 1_000, tokensOut: 10 }], null);
      expect(bakeOffTurnOf(turn, checks, CANDIDATE, LATER, [], "cheap", false).errors).toEqual([`${CANDIDATE} served no step of the turn; served by anthropic/claude-sonnet-5.5`]);
    });

    it("does not call a candidate absent when its steps were recorded under a dated slug the rate table does not map", () => {
      // An unrated candidate (EVAL_ALLOW_UNPRICED=1): the rate table maps neither its id nor its dated slug.
      const unrated = "nobody/unrated-model";
      const slug = `${unrated}-20260801`;
      const turn = ledger([{ model: slug, tokensIn: 1_000, tokensOut: 10 }], null);
      const [line] = bakeOffTurnOf(turn, checks, unrated, LATER, [], "cheap", false).errors;
      expect(line).toContain(`its steps were recorded as ${slug}`);
      expect(line).not.toContain("served by");
    });

    it("marks a turn the model served only on another tier as a route that differed, not as a failure", () => {
      const turn = ledger([{ model: CANDIDATE, tokensIn: 1_000, tokensOut: 10, tier: "mid" }], null);
      expect(bakeOffTurnOf(turn, checks, CANDIDATE, LATER, [], "cheap", false)).toMatchObject({ checksPassed: 3, checks: 4, routeDiffered: true, escalatedSteps: 1, errors: [] });
    });

    // Second review of PR 868: an unrated candidate's step under its exact id read "served no step; served by" itself.
    it("counts a step under the model's exact id as its own even when the rate table has no rate for it", () => {
      const unrated = "nobody/unrated-model";
      const turn = ledger([{ model: unrated, tokensIn: 1_000, tokensOut: 10 }], null);
      expect(bakeOffTurnOf(turn, checks, unrated, LATER, [], "cheap", false)).toMatchObject({ checksPassed: 3, checks: 4, microUsd: null, errors: [] });
    });

    it("leads with the served-nothing line even when failed checks are passed, so the checks do not replace it", () => {
      const turn = ledger([{ model: "anthropic/claude-sonnet-5.5", tokensIn: 1_000, tokensOut: 10 }], null);
      expect(bakeOffTurnOf(turn, checks, CANDIDATE, LATER, ["q-busiest: names-day: said Tuesday"], "cheap", true).errors).toEqual([
        `${CANDIDATE} served no step of the turn; served by anthropic/claude-sonnet-5.5`,
        "q-busiest: names-day: said Tuesday",
      ]);
    });

    it("keeps the errors of a turn the candidate did serve, such as a failed grade", () => {
      const turn = ledger([{ model: CANDIDATE, tokensIn: 1_000, tokensOut: 10 }], null);
      expect(bakeOffTurnOf(turn, checks, CANDIDATE, LATER, ["q-busiest: names-day: said Tuesday"], "cheap", true).errors).toEqual(["q-busiest: names-day: said Tuesday"]);
    });
  });
});

// Second review of PR 868: the score is the whole turn's, but the calls and the
// cost were only the tier's slice. A cheap candidate that hands most of a turn to
// mid looked cheaper than Haiku and passed, though in production that mid work
// would run on Sonnet. And a candidate that took another route than the baseline
// (answered at cheap where Haiku escalated to mid) lost the turn as a failed,
// unpriced 0/1, which nulled its row's price so it could never win that table.
describe("a bake-off row is the whole turn's work, not only the tier's slice", () => {
  const HAIKU = "anthropic/claude-haiku-5.5";
  const SONNET = "anthropic/claude-sonnet-5.5";
  const QWEN = "qwen/qwen3.7-flash";
  const allPass = { passed: 4, total: 4 };

  it("fails a cheap candidate that escalates more of its turn than the baseline did, however cheap its cheap slice", () => {
    const base = ledger([{ model: HAIKU, tokensIn: 1_000_000, tokensOut: 0, tier: "cheap" }, { model: HAIKU, tokensIn: 1_000_000, tokensOut: 0, tier: "cheap" }], null);
    const escalating = ledger(
      [
        { model: QWEN, tokensIn: 1_000_000, tokensOut: 0, tier: "cheap" },
        { model: QWEN, tokensIn: 1_000_000, tokensOut: 0, tier: "mid" },
        { model: QWEN, tokensIn: 1_000_000, tokensOut: 0, tier: "mid" },
        { model: QWEN, tokensIn: 1_000_000, tokensOut: 0, tier: "mid" },
      ],
      null,
    );
    const table = bakeOffTable(
      "cheap",
      bakeOffResult(HAIKU, [bakeOffTurnOf(base, allPass, HAIKU, LATER, [], "cheap", false)]),
      [bakeOffResult(QWEN, [bakeOffTurnOf(escalating, allPass, QWEN, LATER, [], "cheap", false)])],
    );
    expect(table.rows[1]).toMatchObject({ model: QWEN, passes: false });
    expect(table.winner).toBe(HAIKU);
  });

  it("passes a cheap candidate that escalates no more of its turn than the baseline did", () => {
    const halfUp = (model: string) =>
      ledger([{ model, tokensIn: 1_000_000, tokensOut: 0, tier: "cheap" }, { model: model === HAIKU ? SONNET : model, tokensIn: 1_000_000, tokensOut: 0, tier: "mid" }], null);
    const table = bakeOffTable(
      "cheap",
      bakeOffResult(HAIKU, [bakeOffTurnOf(halfUp(HAIKU), allPass, HAIKU, LATER, [], "cheap", false)]),
      [bakeOffResult(QWEN, [bakeOffTurnOf(halfUp(QWEN), allPass, QWEN, LATER, [], "cheap", false)])],
    );
    expect(table.rows.map((row) => row.escalatedShare)).toEqual([0.5, 0.5]);
    expect(table.winner).toBe(QWEN);
  });

  // Third review of PR 868: the bar compared a share, so a candidate that took
  // more steps of its own diluted three times the baseline's escalated work.
  it("fails a cheap candidate that escalates more steps than the baseline, even at the same share of its steps", () => {
    const step = (model: string, tier: string) => ({ model, tokensIn: 1_000_000, tokensOut: 0, tier });
    // Haiku: 2 cheap steps and 1 Sonnet mid step, 1 of 3 escalated. Qwen: 6 cheap and 3 mid, 3 of 9.
    const base = ledger([step(HAIKU, "cheap"), step(HAIKU, "cheap"), step(SONNET, "mid")], null);
    const diluted = ledger([...Array.from({ length: 6 }, () => step(QWEN, "cheap")), ...Array.from({ length: 3 }, () => step(QWEN, "mid"))], null);
    const table = bakeOffTable(
      "cheap",
      bakeOffResult(HAIKU, [bakeOffTurnOf(base, allPass, HAIKU, LATER, [], "cheap", false)]),
      [bakeOffResult(QWEN, [bakeOffTurnOf(diluted, allPass, QWEN, LATER, [], "cheap", false)])],
    );
    // The share is the same and qwen's slice is the cheaper one, so only an absolute bar fails it.
    expect(table.rows.map((row) => row.escalatedShare)).toEqual([1 / 3, 1 / 3]);
    expect(table.rows[1]!.meanMicroUsd!).toBeLessThan(table.rows[0]!.meanMicroUsd!);
    expect(table.rows[1]).toMatchObject({ model: QWEN, passes: false });
    expect(table.winner).toBe(HAIKU);
  });

  // Third review of PR 868: on the mid table a candidate that never escalated
  // past cheap won at $0.003 a turn against Sonnet's $0.40, on work that says
  // nothing of it as a mid model.
  it("does not let a mid candidate win on a turn it served only at cheap", () => {
    const base = ledger(
      [{ model: HAIKU, tokensIn: 100_000, tokensOut: 0, tier: "cheap" }, { model: SONNET, tokensIn: 100_000, tokensOut: 0, tier: "mid" }, { model: SONNET, tokensIn: 100_000, tokensOut: 0, tier: "mid" }],
      null,
    );
    const stayedCheap = ledger([{ model: QWEN, tokensIn: 100_000, tokensOut: 0, tier: "cheap" }], null);
    const table = bakeOffTable(
      "mid",
      bakeOffResult(SONNET, [bakeOffTurnOf(base, allPass, SONNET, LATER, [], "mid", false)]),
      [bakeOffResult(QWEN, [bakeOffTurnOf(stayedCheap, allPass, QWEN, LATER, [], "mid", false)])],
    );
    expect(table.rows[1]).toMatchObject({ model: QWEN, passes: false, routeDiffered: 1 });
    expect(table.winner).toBe(SONNET);
  });

  it("keeps a turn the candidate routed differently out of its score and price, and says so", () => {
    // In the mid table: on the first case the candidate escalated to mid as Haiku did; on the second it answered at cheap.
    const onTier = ledger([{ model: QWEN, tokensIn: 100_000, tokensOut: 0, tier: "cheap" }, { model: QWEN, tokensIn: 2_000_000, tokensOut: 0, tier: "mid" }], null);
    const routed = ledger([{ model: QWEN, tokensIn: 100_000, tokensOut: 0, tier: "cheap" }], null);
    const turns = [bakeOffTurnOf(onTier, { passed: 3, total: 4 }, QWEN, LATER, [], "mid", false), bakeOffTurnOf(routed, allPass, QWEN, LATER, [], "mid", false)];
    expect(turns[1]).toMatchObject({ checksPassed: 4, checks: 4, routeDiffered: true, errors: [] });
    const result = bakeOffResult(QWEN, turns);
    expect(result).toMatchObject({ score: 0.75, meanMicroUsd: microUsdFor(QWEN, 2_000_000, 0, LATER), routeDiffered: 1 });
    const sonnetTurn = () => bakeOffTurnOf(ledger([{ model: SONNET, tokensIn: 1_000, tokensOut: 10, tier: "mid" }], null), allPass, SONNET, LATER, [], "mid", false);
    const baseline = bakeOffResult(SONNET, [sonnetTurn(), sonnetTurn()]);
    expect(bakeOffReport(bakeOffTable("mid", baseline, [result])).join("\n")).toContain("route differed on 1 turn(s), left out of score and price");
  });

  // Third review of PR 868: a cheap-table turn the candidate ran wholly at mid
  // was admitted at mid by production's classifier, not escalated by the
  // candidate, yet every step of it counted as escalated, with no tolerance.
  it("does not count a turn admitted above the tier as the candidate's escalation", () => {
    const cheapStep = (model: string) => ({ model, tokensIn: 1_000_000, tokensOut: 0, tier: "cheap" });
    // Ten cases, so the one admitted at mid is within the share a row may drop.
    const base = Array.from({ length: 10 }, () => ledger([cheapStep(HAIKU)], null));
    const candidate = [...Array.from({ length: 9 }, () => ledger([cheapStep(QWEN)], null)), ledger([{ model: QWEN, tokensIn: 1_000_000, tokensOut: 0, tier: "mid" }], null)];
    const table = bakeOffTable(
      "cheap",
      bakeOffResult(HAIKU, base.map((turn) => bakeOffTurnOf(turn, allPass, HAIKU, LATER, [], "cheap", false))),
      [bakeOffResult(QWEN, candidate.map((turn) => bakeOffTurnOf(turn, allPass, QWEN, LATER, [], "cheap", false)))],
    );
    expect(table.rows[1]).toMatchObject({ model: QWEN, escalatedSteps: 0, routeDiffered: 1, passes: true });
    expect(table.winner).toBe(QWEN);
  });

  // Fourth review of PR 868: a mid candidate whose mid call threw recorded only
  // its cheap step, so the turn read as route-differed and was left out; nine
  // such failures and one good turn won the mid table at 100%.
  it("keeps a route-differed turn that failed in the row, as a failed turn, so a broken candidate cannot win", () => {
    const step = (model: string, tier: string) => ({ model, tokensIn: 100_000, tokensOut: 0, tier });
    const base = Array.from({ length: 10 }, () => bakeOffTurnOf(ledger([step(HAIKU, "cheap"), step(SONNET, "mid")], null), allPass, SONNET, LATER, [], "mid", false));
    const broken = Array.from({ length: 9 }, () =>
      bakeOffTurnOf(ledger([step(QWEN, "cheap")], null), { passed: 0, total: 4 }, QWEN, LATER, ["APICallError 400: tool schema rejected"], "mid", true),
    );
    const good = bakeOffTurnOf(ledger([step(QWEN, "cheap"), step(QWEN, "mid")], null), allPass, QWEN, LATER, [], "mid", false);
    const table = bakeOffTable("mid", bakeOffResult(SONNET, base), [bakeOffResult(QWEN, [...broken, good])]);
    expect(table.rows[1]).toMatchObject({ model: QWEN, passes: false, routeDiffered: 0, score: 0.1 });
    expect(table.rows[1]!.failedBars).toEqual(["score 10.0% under 95.0%"]);
    expect(table.winner).toBe(SONNET);
  });

  // Fifth review of PR 868: production's classifier failing open on the board
  // classes the turn plan, which routes to mid, so on the cheap table a turn that
  // passed every check ran wholly at mid and scored 0 for its fail-open line.
  it("drops a route-differed turn whose only error is the classifier failing open, so the classifier is charged to no candidate", () => {
    const step = (model: string, tier: string) => ({ model, tokensIn: 1_000_000, tokensOut: 0, tier });
    const base = Array.from({ length: 10 }, () => bakeOffTurnOf(ledger([step(HAIKU, "cheap")], null), allPass, HAIKU, LATER, [], "cheap", false));
    const failOpen = { cause: null, classification: { failedOpen: true, verdict: "", taskClass: "plan" }, failedChecks: [], promptId: "b-busiest" };
    const errors = bakeOffErrorsOf(failOpen);
    expect(errors).toHaveLength(1);
    const candidate = [
      ...Array.from({ length: 9 }, () => bakeOffTurnOf(ledger([step(QWEN, "cheap")], null), allPass, QWEN, LATER, [], "cheap", false)),
      bakeOffTurnOf(ledger([step(QWEN, "mid")], null), allPass, QWEN, LATER, errors, "cheap", bakeOffTurnFailed(failOpen)),
    ];
    const table = bakeOffTable("cheap", bakeOffResult(HAIKU, base), [bakeOffResult(QWEN, candidate)]);
    expect(table.rows[1]).toMatchObject({ model: QWEN, score: 1, routeDiffered: 1, compared: 9, failedBars: [], passes: true });
    // The line is still reported, only not charged.
    expect(table.rows[1]!.errors).toEqual(errors);
    expect(table.winner).toBe(QWEN);
  });

  it("fails a turn of its own cause or a failed check, never of the classifier failing open alone", () => {
    const cause = { name: "APICallError", statusCode: 400, message: "tool schema rejected" };
    expect(bakeOffTurnFailed({ cause: null, failedChecks: [] })).toBe(false);
    expect(bakeOffTurnFailed({ cause, failedChecks: [] })).toBe(true);
    expect(bakeOffTurnFailed({ cause: null, failedChecks: [{ name: "names-day", detail: "said Tuesday" }] })).toBe(true);
  });

  // Fifth review of PR 868: the case-count check threw, after the tier's money
  // was spent, and only where a row dropped a turn that was then compared.
  it("fails a candidate that played other cases than the baseline, without throwing, whether or not anything was compared or dropped", () => {
    const step = (model: string, tier: string) => ({ model, tokensIn: 100_000, tokensOut: 0, tier });
    const base = Array.from({ length: 3 }, () => bakeOffTurnOf(ledger([step(HAIKU, "cheap")], null), allPass, HAIKU, LATER, [], "cheap", false));
    const onTier = bakeOffTurnOf(ledger([step(QWEN, "cheap")], null), allPass, QWEN, LATER, [], "cheap", false);
    const dropped = bakeOffTurnOf(ledger([step(QWEN, "mid")], null), allPass, QWEN, LATER, [], "cheap", false);
    const rows = bakeOffTable("cheap", bakeOffResult(HAIKU, base), [
      { ...bakeOffResult(QWEN, [onTier, onTier]), model: "qwen/none-dropped" },
      { ...bakeOffResult(QWEN, [onTier, dropped]), model: "qwen/one-dropped" },
      { ...bakeOffResult(QWEN, [dropped]), model: "qwen/none-compared" },
    ]).rows;
    expect(rows.slice(1).map((row) => [row.model, row.passes, row.failedBars])).toEqual([
      ["qwen/none-dropped", false, ["played 2 case(s), the baseline 3: not comparable"]],
      ["qwen/one-dropped", false, ["played 2 case(s), the baseline 3: not comparable"]],
      ["qwen/none-compared", false, ["played 1 case(s), the baseline 3: not comparable"]],
    ]);
  });

  it("fails a candidate that routed differently on more than a tenth of the table's turns, even where nothing failed", () => {
    const step = (model: string, tier: string) => ({ model, tokensIn: 100_000, tokensOut: 0, tier });
    const base = Array.from({ length: 10 }, () => bakeOffTurnOf(ledger([step(HAIKU, "cheap"), step(SONNET, "mid")], null), allPass, SONNET, LATER, [], "mid", false));
    const stayedCheap = (n: number) => Array.from({ length: n }, () => bakeOffTurnOf(ledger([step(QWEN, "cheap")], null), allPass, QWEN, LATER, [], "mid", false));
    const onTier = (n: number) => Array.from({ length: n }, () => bakeOffTurnOf(ledger([step(QWEN, "cheap"), step(QWEN, "mid")], null), allPass, QWEN, LATER, [], "mid", false));
    const table = bakeOffTable("mid", bakeOffResult(SONNET, base), [
      { ...bakeOffResult(QWEN, [...stayedCheap(2), ...onTier(8)]), model: "qwen/two-dropped" },
      { ...bakeOffResult(QWEN, [...stayedCheap(1), ...onTier(9)]), model: "qwen/one-dropped" },
    ]);
    expect(table.rows[1]!.failedBars).toEqual(["route differed on 2 of 10 turns, over 10.0%"]);
    expect(table.rows[2]).toMatchObject({ passes: true, routeDiffered: 1 });
  });

  // Fourth review of PR 868: the candidate's escalated steps were summed over
  // its compared turns and the baseline's over every turn, so each dropped turn
  // left its share of the allowance in the baseline's count.
  it("bars a candidate's escalated steps against the baseline's on the same cases, not on every case", () => {
    const step = (model: string, tier: string) => ({ model, tokensIn: 1_000_000, tokensOut: 0, tier });
    const base = Array.from({ length: 10 }, () => bakeOffTurnOf(ledger([step(HAIKU, "cheap"), step(SONNET, "mid")], null), allPass, HAIKU, LATER, [], "cheap", false));
    const admittedAtMid = Array.from({ length: 8 }, () => bakeOffTurnOf(ledger([step(QWEN, "mid")], null), allPass, QWEN, LATER, [], "cheap", false));
    const handsUp = Array.from({ length: 2 }, () =>
      bakeOffTurnOf(ledger([step(QWEN, "cheap"), ...Array.from({ length: 5 }, () => step(QWEN, "mid"))], null), allPass, QWEN, LATER, [], "cheap", false),
    );
    const table = bakeOffTable("cheap", bakeOffResult(HAIKU, base), [bakeOffResult(QWEN, [...admittedAtMid, ...handsUp])]);
    expect(table.rows[1]).toMatchObject({ model: QWEN, passes: false });
    expect(table.rows[1]!.failedBars).toContain("10 step(s) above cheap, more than the baseline's 2 on the same cases");
    expect(table.winner).toBe(HAIKU);
  });

  it("sets the score bar from the baseline's score on the same cases the candidate was compared on", () => {
    // Haiku aced nine cases and failed the tenth; qwen played the nine and routed the tenth differently.
    const cheapStep = (model: string) => ({ model, tokensIn: 1_000_000, tokensOut: 0, tier: "cheap" });
    const base = [
      ...Array.from({ length: 9 }, () => bakeOffTurnOf(ledger([cheapStep(HAIKU)], null), { passed: 50, total: 50 }, HAIKU, LATER, [], "cheap", false)),
      bakeOffTurnOf(ledger([cheapStep(HAIKU)], null), { passed: 0, total: 50 }, HAIKU, LATER, [], "cheap", false),
    ];
    const candidate = [
      ...Array.from({ length: 9 }, () => bakeOffTurnOf(ledger([cheapStep(QWEN)], null), { passed: 44, total: 50 }, QWEN, LATER, [], "cheap", false)),
      bakeOffTurnOf(ledger([{ model: QWEN, tokensIn: 1_000_000, tokensOut: 0, tier: "mid" }], null), { passed: 50, total: 50 }, QWEN, LATER, [], "cheap", false),
    ];
    // Over every case Haiku scored 90%, which 88% clears; over the nine qwen played Haiku scored 100%.
    const table = bakeOffTable("cheap", bakeOffResult(HAIKU, base), [bakeOffResult(QWEN, candidate)]);
    expect(table.rows[1]!.failedBars).toEqual(["score 88.0% under 95.0%"]);
  });

  it("names a row with no compared turn as not compared, not as a zero score with no price", () => {
    const base = ledger([{ model: HAIKU, tokensIn: 100_000, tokensOut: 0, tier: "cheap" }, { model: SONNET, tokensIn: 100_000, tokensOut: 0, tier: "mid" }], null);
    const stayedCheap = ledger([{ model: QWEN, tokensIn: 100_000, tokensOut: 0, tier: "cheap" }], null);
    const table = bakeOffTable("mid", bakeOffResult(SONNET, [bakeOffTurnOf(base, allPass, SONNET, LATER, [], "mid", false)]), [
      bakeOffResult(QWEN, [bakeOffTurnOf(stayedCheap, allPass, QWEN, LATER, [], "mid", false)]),
    ]);
    expect(table.rows[1]!.failedBars).toEqual(["no turn compared on mid (route differed on 1 of 1)"]);
  });

  it("names the bar a failing row failed", () => {
    const base = ledger([{ model: HAIKU, tokensIn: 1_000_000, tokensOut: 0, tier: "cheap" }], null);
    const escalating = ledger([{ model: QWEN, tokensIn: 1_000_000, tokensOut: 0, tier: "cheap" }, { model: QWEN, tokensIn: 1_000_000, tokensOut: 0, tier: "mid" }], null);
    const lines = bakeOffReport(
      bakeOffTable("cheap", bakeOffResult(HAIKU, [bakeOffTurnOf(base, allPass, HAIKU, LATER, [], "cheap", false)]), [
        bakeOffResult(QWEN, [bakeOffTurnOf(escalating, allPass, QWEN, LATER, [], "cheap", false)]),
      ]),
    );
    expect(lines.find((line) => line.includes(`FAIL ${QWEN}`))).toContain("failed on: 1 step(s) above cheap, more than the baseline's 0");
  });
});

// A turn that throws still paid for the steps it ran, so the cap charges it a
// conservative figure and refuses a next turn that could cross it.
describe("the cap on a turn that may throw", () => {
  it("reserves the dearest configured model's turn: the input ceiling, fresh, and one step's output ceiling", () => {
    const sonnet = microUsdFor("anthropic/claude-sonnet-5.5", 150_000, MAX_STEP_OUTPUT_TOKENS, LATER)!;
    expect(turnReserveMicroUsd(["anthropic/claude-haiku-5.5", "anthropic/claude-sonnet-5.5"], LATER)).toBe(sonnet);
  });

  it("prices a model with no rate at Sonnet's, never at nothing", () => {
    expect(turnReserveMicroUsd(["nobody/unpriced"], LATER)).toBe(turnReserveMicroUsd(["anthropic/claude-sonnet-5.5"], LATER));
  });

  it("starts a turn only while what is spent plus the reserve fits the cap", () => {
    expect(canStartTurn(1_000, 600, 400)).toBe(true);
    expect(canStartTurn(1_000, 601, 400)).toBe(false);
    expect(canStartTurn(null, 0, 1)).toBe(false);
  });
});

// PR 868 review: with the classifier kept on production's model, a classifier
// that fails open still turns a plan question into a mid-tier full-tool turn.
// It was only in `classification.failedOpen`, never in `errors`.
describe("bakeOffErrorsOf", () => {
  const none = { cause: null, classification: null, failedChecks: [], promptId: "q-busiest" };

  it("is empty for a turn that went right", () => {
    expect(bakeOffErrorsOf(none)).toEqual([]);
  });

  it("names the provider's own failure, then each failed check", () => {
    expect(
      bakeOffErrorsOf({ ...none, cause: { name: "APICallError", statusCode: 404, message: "No eligible endpoint" }, failedChecks: [{ name: "names-day", detail: "said Tuesday" }] }),
    ).toEqual(["APICallError 404: No eligible endpoint", "q-busiest: names-day: said Tuesday"]);
  });

  it("records a classifier that failed open, with its verdict, so the turn is not read as an ordinary one", () => {
    expect(bakeOffErrorsOf({ ...none, classification: { failedOpen: true, verdict: "no structured verdict", taskClass: "plan" } })).toEqual([
      "q-busiest: the intent classifier failed open (no structured verdict), so the surface's fail-open default classed it plan: its tools were not narrowed, and it was not a plan turn (no plan instruction or budget)",
    ]);
  });

  // Second review of PR 868: only the board fails open to plan; a page fails open to compose, the account and playbook doors to question.
  // Third review: on the board that class is not a plan turn (handleAskRequest's planTurn excludes it), only the widest tools.
  it("names the surface's own fail-open class, and calls only the board's not a plan turn", () => {
    expect(bakeOffErrorsOf({ ...none, promptId: "a-trips", classification: { failedOpen: true, verdict: "", taskClass: "question" } })).toEqual([
      "a-trips: the intent classifier failed open (no verdict), so the surface's fail-open default classed it question",
    ]);
  });

  it("says nothing of a classifier that answered", () => {
    expect(bakeOffErrorsOf({ ...none, classification: { failedOpen: false, verdict: '{"result":"question"}', taskClass: "question" } })).toEqual([]);
  });
});

describe("classifierSpendOf", () => {
  it("prices the classifier's call alone, not the agent's steps", () => {
    const turn = ledger([{ model: "anthropic/claude-sonnet-5.5", tokensIn: 1_000_000, tokensOut: 0 }], { model: "anthropic/claude-haiku-5.5", tokensIn: 5_000, tokensOut: 100 });
    expect(classifierSpendOf(turn, LATER)).toBe(microUsdFor("anthropic/claude-haiku-5.5", 5_000, 100, LATER));
  });

  it("is zero for a turn with no classifier call or no ledger", () => {
    expect(classifierSpendOf(ledger([{ model: "anthropic/claude-sonnet-5.5", tokensIn: 1, tokensOut: 1 }], null), LATER)).toBe(0);
    expect(classifierSpendOf(undefined, LATER)).toBe(0);
  });
});
