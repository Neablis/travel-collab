import { describe, expect, it, vi } from "vitest";
import type { AskIntentRecord } from "@/server/assistant/askAnalytics";
import { createRoutingPins, routingKey } from "./pinnedRouting";

const record = (taskClass: AskIntentRecord["taskClass"], verdict: string): AskIntentRecord => ({
  intent: taskClass === "question" ? "question" : "write",
  taskClass,
  certainty: "sure",
  offTopic: false,
  source: "model",
  context: null,
  model: "anthropic/claude-haiku-5.5",
  verdict,
  failedOpen: false,
  latencyMs: 412,
  usage: { inputTokens: 900, outputTokens: 12, totalTokens: 912 },
});

// The bake-off's noise (2026-12-13): a candidate's turn was classified again,
// live, and one case routed to another tier decided which candidate passed.
describe("routing pins", () => {
  it("passes every call through to the classifier until a key is set", async () => {
    const pins = createRoutingPins();
    const live = vi.fn(async () => record("question", "q"));
    expect(await pins.classify(live)).toEqual(record("question", "q"));
    expect(live).toHaveBeenCalledTimes(1);
  });

  it("replays to a candidate the classification the baseline got on the same case and run, without calling the classifier", async () => {
    const pins = createRoutingPins();
    pins.record(routingKey("q-first-stop", 1));
    await pins.classify(async () => record("question", "first run"));
    pins.record(routingKey("q-first-stop", 2));
    await pins.classify(async () => record("edit", "second run"));

    const live = vi.fn(async () => record("plan", "a live call would route elsewhere"));
    pins.replay(routingKey("q-first-stop", 2));
    const second = await pins.classify(live);
    pins.replay(routingKey("q-first-stop", 1));
    const first = await pins.classify(live);

    expect(live).not.toHaveBeenCalled();
    expect([first.taskClass, second.taskClass]).toEqual(["question", "edit"]);
    // Replayed, not paid for: no model, no usage, so the ledger charges no classifier round-trip.
    expect(second).toMatchObject({ model: null, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, latencyMs: 0, verdict: "pinned to the baseline's: second run", source: "model" });
    expect(pins.replayed).toBe(2);
  });

  it("refuses to replay a case and run the baseline never classified, rather than classify it live", async () => {
    const pins = createRoutingPins();
    pins.replay(routingKey("q-length", 1));
    const live = vi.fn(async () => record("question", "q"));
    await expect(pins.classify(live)).rejects.toThrow("no baseline classification for q-length#1");
    expect(live).not.toHaveBeenCalled();
  });

  it("goes back to live classification once a candidate's turn is over", async () => {
    const pins = createRoutingPins();
    pins.record(routingKey("q-cost", 1));
    await pins.classify(async () => record("question", "q"));
    pins.replay(routingKey("q-cost", 1));
    await pins.classify(async () => record("plan", "unused"));
    pins.live();
    const live = vi.fn(async () => record("plan", "live"));
    expect((await pins.classify(live)).taskClass).toBe("plan");
    expect(live).toHaveBeenCalledTimes(1);
  });
});
