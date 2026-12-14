// **The bake-off's routing, pinned to the baseline's** (2026-12-13).
//
// The intent classifier picks a turn's tier, and it used to run live again on
// every candidate turn: the same case could be classed differently and land on
// another tier ("route differed"). Over two runs one such turn of six decided
// whether a candidate passed, and the winner flipped. A bake-off compares models
// on a tier, not the classifier against itself, so a candidate's turn on a case
// now gets exactly the classification the baseline's turn on that case and run
// got, and the classifier is not called for it.
//
// `live.eval.ts` wraps `admissionPorts.classify` with `classify` below through
// `vi.mock`: production's port is untouched, and outside a bake-off (and on the
// baseline's own turns) every call reaches the real classifier.
import type { AskIntentRecord } from "@/server/assistant/askAnalytics";

/** The key a baseline turn's classification is kept under: its case and its run, so `EVAL_REPEAT` replays each run's own. */
export function routingKey(promptId: string, run: number): string {
  return `${promptId}#${run}`;
}

export interface RoutingPins {
  /** Every call reaches the classifier and nothing is kept: the live set, and between turns. */
  live(): void;
  /** The next calls reach the classifier and the first answer is kept under `key`: a baseline turn. */
  record(key: string): void;
  /** The next calls get what was kept under `key`, and the classifier is not called: a candidate turn. */
  replay(key: string): void;
  /** The port's body: `call` is the real classifier, called only when nothing is replayed. */
  classify(call: () => Promise<AskIntentRecord>): Promise<AskIntentRecord>;
  /** How many classifications were replayed rather than called. */
  readonly replayed: number;
}

/**
 * The record a candidate's turn is handed: the baseline's class, certainty,
 * source and fail-open flag, so admission routes and narrows exactly as it did,
 * but no model, no usage and no latency, because nothing was called. With
 * `model: null` the ledger records no classifier spend (`askAnalytics.ts`), so
 * the replay is not charged again.
 */
function pinned(record: AskIntentRecord): AskIntentRecord {
  return {
    ...record,
    model: null,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    latencyMs: 0,
    verdict: `pinned to the baseline's: ${record.verdict}`,
  };
}

/**
 * A fresh set of pins, live until a key is set. A key's first classification is
 * the one kept; a replay of a key nothing was kept under throws rather than
 * calling the classifier, since a live call is the noise this removes.
 */
export function createRoutingPins(): RoutingPins {
  const kept = new Map<string, AskIntentRecord>();
  let mode: { kind: "live" } | { kind: "record" | "replay"; key: string } = { kind: "live" };
  let replayed = 0;
  return {
    live: () => {
      mode = { kind: "live" };
    },
    record: (key) => {
      mode = { kind: "record", key };
    },
    replay: (key) => {
      mode = { kind: "replay", key };
    },
    classify: async (call) => {
      if (mode.kind === "replay") {
        const record = kept.get(mode.key);
        // Never a live call in its place: that is the noise this exists to remove.
        if (record === undefined) throw new Error(`no baseline classification for ${mode.key} to replay; the candidate's turn is not classified live`);
        replayed += 1;
        return pinned(record);
      }
      const record = await call();
      if (mode.kind === "record" && !kept.has(mode.key)) kept.set(mode.key, record);
      return record;
    },
    get replayed() {
      return replayed;
    },
  };
}

/** The one set of pins `live.eval.ts` and its `admissionPorts` mock share. */
export const evalRouting = createRoutingPins();
