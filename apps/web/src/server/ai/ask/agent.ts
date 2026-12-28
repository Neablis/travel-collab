// The one agent construction every ask door shares. The trip and beyond-trip
// turns used to each build a `ToolLoopAgent` inline, duplicating the cache,
// reasoning, output-cap, repair and telemetry wiring with small divergences
// (2026-12-27 review) — a wiring change had to be made twice or silently
// applied to one door. What genuinely differs per door (instructions, tools,
// `prepareStep`, stop conditions, step/end callbacks, telemetry name) is a
// parameter; everything else is decided here, once.
import { NoSuchToolError, ToolLoopAgent, type LanguageModel, type ToolCallRepairFunction, type ToolLoopAgentSettings } from "ai";
import { ASSISTANT_TOOLS, type AssistantToolSet } from "@/server/assistant/registry";
import { repairToolInput } from "@/server/assistant/repairToolInput";
import { REASONING_FOR, type ModelTier } from "@/server/assistant/taskClass";
import type { TurnMeter } from "@/server/assistant/ledger";
import { MAX_STEP_OUTPUT_TOKENS } from "@/server/ai/ask/shared";

type AskAgentSettings = ToolLoopAgentSettings<never, AssistantToolSet>;

/** What a door hands the shared agent construction; the rest is wiring decided once, below. */
export interface AskAgentWiring {
  /** The admitted model. */
  model: LanguageModel;
  /** The admitted tier, for its thinking budget. */
  tier: ModelTier;
  /** The turn's meter, for the repair hook's ledger verdicts. */
  meter: TurnMeter;
  /** The rendered system instruction. */
  instructions: AskAgentSettings["instructions"];
  /** Every tool the turn built; `activeTools` is the narrow set step 1 sends. */
  tools: AssistantToolSet;
  /** The tool names step 1 offers. */
  activeTools: AskAgentSettings["activeTools"];
  /** Ambient context per tool, where the door's tools declare it. */
  toolsContext?: AskAgentSettings["toolsContext"];
  /** Per-step widening: escalation, pivots and the wrap-up step live here. */
  prepareStep: AskAgentSettings["prepareStep"];
  /** When the loop stops: the step budget and the wrap-up step. */
  stopWhen: AskAgentSettings["stopWhen"];
  /** The run's name in Sentry's AI Agents view, one per door. */
  functionId: string;
  /** Per-step bookkeeping: the recorder, and the trip door's plan steering. */
  onStepEnd: AskAgentSettings["onStepEnd"];
  /** End-of-run settlement. */
  onEnd: AskAgentSettings["onEnd"];
}

/**
 * Build an ask door's agent with the shared wiring: prompt caching, the
 * tier's reasoning budget, the per-step output ceiling, tool-call repair
 * metered into the ledger, and telemetry naming.
 */
export function buildAskAgent(wiring: AskAgentWiring): ToolLoopAgent<never, AssistantToolSet> {
  return new ToolLoopAgent({
    model: wiring.model,
    // **Prompt caching, and it is the one saving that trades nothing.**
    //
    // A turn re-sends its whole prefix on every step: the system instruction
    // plus every offered tool's schema, byte-identical each time. A measured
    // five-step planning turn spent 41,794 input tokens, of which roughly
    // 21,600 were that prefix sent again — ~85% of a step's fixed cost is tool
    // schemas (askIntent.ts's measurement), and the loop pays for it per step.
    //
    // `cacheControl` is Anthropic's request-level option (M59 part 4: the
    // Gateway's `caching: "auto"` went with the Gateway). It sits here and not
    // in `gateway.ts` beside a model id because it is a per-call setting. It is
    // the direct Anthropic path's; the OpenRouter provider ignores it and has its
    // own `cache_control` setting, set in `gateway.ts` (M68 part 12).
    //
    // Cached reads are roughly a tenth of input price across the catalogue
    // (our current model lists $0.028/MTok against $0.13 input), so this is
    // worth more the stronger the tier gets, not less.
    providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    // The admitted tier's thinking budget (`REASONING_FOR`). A step escalated
    // to another tier keeps it: escalation is about the tool set, and the
    // stronger model does not need licence to over-think a bounded edit.
    reasoning: REASONING_FOR[wiring.tier],
    // **A ceiling on what one step may write** (2026-10-10), thinking
    // included. Without one, "write me a 3,000-word essay" phrased as a trip
    // request runs as long as the model likes on the operator's key. Set well
    // above a real step: production's largest so far was ~3,900 output tokens,
    // an itinerary's worth of tool calls on the mid tier.
    maxOutputTokens: MAX_STEP_OUTPUT_TOKENS,
    // **One malformed argument is not the end of a turn.** The SDK throws
    // `AI_InvalidToolInputError` and `ToolLoopAgent` aborts the run, so before
    // this the user got nothing at all — twice, on 2026-09-12's first two live
    // turns. `repairToolInput` says what it will and will not fix, and returning
    // null here is deliberately still a failure: a call the model meant that the
    // tool does not offer should end the turn rather than be made to look valid.
    //
    // **The ledger reads its verdict here** (M31 Phase 1), because this hook is
    // the only place a call that never runs is seen at all. The SDK parses a
    // call against the step's ACTIVE tools, so a tool the model was not handed
    // this step arrives as `NoSuchToolError` — refused by the grant, whatever
    // repair makes of it, since a re-parse against the same set refuses again.
    // A name that is not a tool at all also arrives as `NoSuchToolError`; that
    // is the model inventing a tool, a broken call rather than a refusal, so it
    // is recorded `invalid` and counts as failed (Copilot on #301). "A tool"
    // means any in the registry, not only the ones this turn built: a viewer's
    // turn never builds the write tools, and calling one is still a refusal.
    repairToolCall: repairToolCallFor(wiring.meter),
    instructions: wiring.instructions,
    tools: wiring.tools,
    activeTools: wiring.activeTools,
    ...(wiring.toolsContext === undefined ? {} : { toolsContext: wiring.toolsContext }),
    prepareStep: wiring.prepareStep,
    stopWhen: wiring.stopWhen,
    // **This is the whole of our AI-agent tracing, and it is one line.**
    //
    // Sentry's `VercelAI` integration (on by default) subscribes to the AI
    // SDK's own `ai:telemetry` diagnostics channel and emits the
    // `gen_ai.invoke_agent` / `gen_ai.generate_content` / `gen_ai.execute_tool`
    // spans for this run, with token usage, finish reasons and provider,
    // without any wiring here. `functionId` is the one thing it cannot infer:
    // without it the run's span is named the bare `invoke_agent`, and this
    // endpoint's turn is indistinguishable from the classifier's call and from
    // `/ai`'s planning run in the AI Agents view.
    //
    // See ADR-032 — including the version note, since the channel this rides
    // on is `ai` >= 7 only.
    telemetry: { functionId: wiring.functionId },
    onStepEnd: wiring.onStepEnd,
    onEnd: wiring.onEnd,
  });
}

/**
 * The agent's tool-call repair, and the ledger's verdict on every call that
 * never ran — `buildAskAgent`'s `repairToolCall` says why each branch is what
 * it is. Shared, so a call the grant refused is metered alike on both doors.
 */
function repairToolCallFor(meter: TurnMeter): ToolCallRepairFunction<AssistantToolSet> {
  return async ({ toolCall, error }) => {
    const definition = ASSISTANT_TOOLS.find((tool) => tool.name === toolCall.toolName);
    const proposes = definition !== undefined && (definition.needs as readonly string[]).includes("proposalBuffer");
    if (NoSuchToolError.isInstance(error)) {
      meter.callIssue(toolCall.toolCallId, toolCall.toolName, definition === undefined ? "invalid" : "refused-by-grant", proposes);
      return null;
    }
    let parsed: unknown;
    try {
      parsed = typeof toolCall.input === "string" ? JSON.parse(toolCall.input) : toolCall.input;
    } catch {
      // Not even JSON. Nothing downstream can read it either.
      meter.callIssue(toolCall.toolCallId, toolCall.toolName, "invalid", proposes);
      return null;
    }
    const repaired = repairToolInput(toolCall.toolName, parsed);
    meter.callIssue(toolCall.toolCallId, toolCall.toolName, repaired === null ? "invalid" : "repaired", proposes);
    return repaired === null ? null : { ...toolCall, input: JSON.stringify(repaired) };
  };
}
