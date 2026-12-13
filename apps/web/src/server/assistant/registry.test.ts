// The registry, and the two things it has to keep true in P1.
//
// **Derivation is unchanged.** ADR-015 invariant 5 says tool schemas are
// derived, never hand-written twice, and `defineTool` is the envelope rather
// than an escape from it. The two assertions that matter are measured against
// the registries themselves — a thirteenth `BatchableCommand` and a new macro
// each have to arrive here with no edit to any file.
//
// **`needs` is legible and closed.** Every definition's declared dependencies
// are keys of `AssistantDeps` and nothing else, so "what can this tool touch?"
// is answerable by reading the registry rather than by tracing which builder
// constructed it.
//
// The tags themselves — `domain`, `effect`, `spend` — are RECORDED in P1 and
// read by nothing. What is asserted here is that every tool carries them, so
// P2's filter is a filter over complete data rather than one with holes.
import { describe, expect, it } from "vitest";
import { BatchableCommand } from "@tc/contracts";
import { MACRO_NAMES } from "@tc/pages";
import { ASSISTANT_TOOLS, aiToolsFor } from "./registry";
import { newTurnMeter } from "./ledger";
import { defineTool } from "./defineTool";
import { z } from "zod";
import {
  AMBIENT_DEP_KEYS,
  TURN_DEP_KEYS,
  newAccountTrips,
  newDayReadBudget,
  newEscalationBuffer,
  newNotebookRefs,
  newPageBuffer,
  newPaletteCommandBuffer,
  newPlaceCache,
  newPlaybookPageReads,
  newPlaybookProposalBuffer,
  newProposalBuffer,
  newUiOutcomeBuffer,
} from "./deps";
import { PLANNING_TOOLS, scheduleDayTool } from "./tools/planning";
import { PAGE_TOOLS } from "./tools/page";
import { WIDGET_TOOLS } from "./tools/widgets";
import { typedAddressesIn } from "./typedAddresses";
import { PLACE_TOOLS } from "./tools/places";
import { PERSONA_TOOLS } from "./tools/switchPersona";
import { ESCALATION_TOOLS } from "./tools/escalate";
import { INTENT_TOOLS } from "./tools/intent";
import { newIntentLatch } from "./intents";
import { READ_TOOLS } from "./tools/read";
import { insertPlaybookDayTool } from "./tools/insertPlaybookDay";
import { ACROSS_TRIP_TOOLS } from "./tools/acrossTrips";
import { NAVIGATION_TOOLS } from "./tools/navigate";
import { PLAYBOOK_TOOLS } from "./tools/playbook";
import { CHAT_TOOLS } from "./tools/chat";
import { UI_TOOLS } from "./tools/ui";

// **Derived from the two runtime lists, not written out.** This was a
// hand-typed array of seven strings, which is the manifest shape ADR-043
// decision 2 deleted everywhere else — and it behaved like one: M9's grounding
// added two keys to `AssistantDeps` and the assertion below failed for the
// definition that used them rather than for the list that was stale.
// `AMBIENT_DEP_KEYS` and `TURN_DEP_KEYS` together ARE `DepKey`, and
// `TURN_DEP_KEY_SET`'s `Record<TurnDepKey, true>` is what makes the second half
// exhaustive at compile time.
const DEP_KEYS: readonly string[] = [...AMBIENT_DEP_KEYS, ...TURN_DEP_KEYS];

/** Everything a turn supplies, for the adapter tests that build the whole registry. */
const TURN_DEPS = {
  proposalBuffer: newProposalBuffer(),
  pageBuffer: newPageBuffer(),
  playbooks: { discover: async () => [] },
  savedDays: { readable: async () => null },
  placeSearch: { search: async () => [] },
  placeCache: newPlaceCache(),
  escalation: newEscalationBuffer(),
  notebooks: newNotebookRefs(async () => [], null),
  typedAddresses: typedAddressesIn(""),
  intent: newIntentLatch("compose", ["compose"], () => 0, { entry: "page-writer", caps: { role: "propose", plan: "propose", classifier: "propose" } }),
  readBudget: newDayReadBudget(15),
  trips: newAccountTrips("registry-reader", async () => []),
  paletteCommands: newPaletteCommandBuffer(),
  uiOutcome: newUiOutcomeBuffer(["nowhere"], async () => ({ refused: "No trip here." })),
  playbookPage: newPlaybookPageReads({ kind: "discover", search: { cities: [], countries: [], scope: "everyone", sort: "most-added", budget: "any", length: "any", rating: "any", tag: "any", visibility: "all", after: null } }, { day: async () => null, list: async () => [] }),
  playbookProposal: newPlaybookProposalBuffer(),
  chatLog: { recent: async () => [] },
  now: { phase: "planning" as const, dayIndex: null, local: { date: "2026-01-01", time: "00:00", timeZone: "UTC" }, current: null, next: null, passed: null, city: null },
};

/** The widget names `insert_widget`'s schema will accept, read off the schema. */
function insertWidgetNameOptions(): readonly string[] | undefined {
  const widget = PAGE_TOOLS.find((t) => t.name === "insert_widget");
  if (!widget) throw new Error("insert_widget is missing from PAGE_TOOLS");
  const shape = (widget.input as unknown as { shape: { name: { options?: readonly string[] } } }).shape;
  return shape.name.options;
}

describe("the registry", () => {
  it("holds every tool once, under the name the model calls", () => {
    const names = ASSISTANT_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.sort()).toEqual(
      [
        ...READ_TOOLS.map((t) => t.name),
        ...CHAT_TOOLS.map((t) => t.name),
        ...ACROSS_TRIP_TOOLS.map((t) => t.name),
        ...PLAYBOOK_TOOLS.map((t) => t.name),
        ...PLACE_TOOLS.map((t) => t.name),
        scheduleDayTool.name,
        ...PLANNING_TOOLS.map((t) => t.name),
        insertPlaybookDayTool.name,
        ...WIDGET_TOOLS.map((t) => t.name),
        ...PAGE_TOOLS.map((t) => t.name),
        ...INTENT_TOOLS.map((t) => t.name),
        ...NAVIGATION_TOOLS.map((t) => t.name),
        ...UI_TOOLS.map((t) => t.name),
        ...ESCALATION_TOOLS.map((t) => t.name),
        ...PERSONA_TOOLS.map((t) => t.name),
      ].sort(),
    );
  });

  // MEASURED against the contract, not listed: this is what makes a thirteenth
  // command a thirteenth tool for free, and it is the assertion that fails if
  // someone ever replaces the generator with a hand-written manifest.
  it("derives one planning tool per BatchableCommand member", () => {
    expect(PLANNING_TOOLS.map((t) => t.name).sort()).toEqual(
      BatchableCommand.options.map((o) => o.shape.type.value as string).sort(),
    );
  });

  // The page half of the same rule (@tc/pages macro registry). The tools are
  // two, but the vocabulary they can insert is the registry's, so the check is
  // that `insert_widget` still enumerates it rather than a copy of it.
  it("derives insert_widget's widget names from the live macro registry", () => {
    // Every widget a person can insert, the assistant can too (ADR-057) — the
    // enum is the registry's own list, not a copy of it.
    expect([...(insertWidgetNameOptions() ?? [])].sort()).toEqual([...MACRO_NAMES].sort());
  });

  it("declares only real AssistantDeps keys, on every tool", () => {
    for (const tool of ASSISTANT_TOOLS) {
      for (const key of tool.needs) {
        expect(DEP_KEYS, `${tool.name} needs`).toContain(key);
      }
    }
  });

  it("tags every tool for the grant filter, with no holes", () => {
    for (const tool of ASSISTANT_TOOLS) {
      expect(["itinerary", "library", "pages", "places", "account", "system", "playbook", "playbookList", "ui"], tool.name).toContain(tool.domain);
      expect(["read", "steer", "spend", "propose", "write"], tool.name).toContain(tool.effect);
      expect(["none", "vendor"], tool.name).toContain(tool.spend);
      // A tool that spends at a vendor cannot call itself a pure read: the
      // read-only turn's filter is keyed on `effect` (ADR-058 decision 9).
      if (tool.spend === "vendor") expect(tool.effect, tool.name).toBe("spend");
      expect(["viewer", "editor", "owner"], tool.name).toContain(tool.minimumRole);
    }
  });
});

describe("the AI SDK adapter", () => {
  // A builder that offers a write tool without minting a buffer is a wiring
  // mistake, and it must not surface as a tool call that throws mid-turn on
  // the operator's key several steps in. Failing when the set is BUILT makes it
  // a test failure instead.
  it("refuses to build a tool whose declared collector the turn did not supply", () => {
    expect(() => aiToolsFor(PLANNING_TOOLS, {})).toThrow(/proposalBuffer/);
    expect(() => aiToolsFor([scheduleDayTool], { proposalBuffer: newProposalBuffer() })).toThrow(/placeCache/);
    expect(() => aiToolsFor(PAGE_TOOLS, {})).toThrow(/pageBuffer/);
    // The same rule over M9's grounding pair: `search_places` cannot be built
    // without the port it spends through OR the cache that numbers what it
    // found, and a turn that minted one and forgot the other is the wiring
    // mistake this check is for.
    expect(() => aiToolsFor(PLACE_TOOLS, {})).toThrow(/placeSearch/);
    expect(() => aiToolsFor(PLACE_TOOLS, { placeSearch: { search: async () => [] } })).toThrow(/placeCache/);
  });

  // Identity arrives on the context channel and nowhere else (ADR-022 §3), so
  // a tool that declares an ambient dep must carry a `contextSchema` — and one
  // that declares none must not, or the turn would have to supply a context
  // for a tool that reads nothing from it.
  it("attaches the context channel to exactly the tools that need it", () => {
    const built = aiToolsFor(ASSISTANT_TOOLS, TURN_DEPS);
    for (const definition of ASSISTANT_TOOLS) {
      const wantsContext = definition.needs.some((key) => (AMBIENT_DEP_KEYS as readonly string[]).includes(key));
      const attached = (built[definition.name] as { contextSchema?: unknown }).contextSchema !== undefined;
      expect(attached, `${definition.name} contextSchema`).toBe(wantsContext);
    }
  });

  // **The ledger's efficiency half is measured where the tool actually runs.**
  // `onStepEnd` sees a tool's NAME and its input, because that is what the
  // model emitted; it cannot see how long the call took or whether it threw,
  // and those are the whole difference between "the model asked for this tool"
  // and "this tool earned its schema".
  describe("the turn meter", () => {
    const okTool = defineTool({
      name: "meter_ok",
      domain: "system",
      effect: "read",
      spend: "none",
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      needs: [] as const,
      minimumRole: "viewer",
      description: "A tool that returns.",
      run: async () => ({ ok: true }),
    });

    const throwingTool = defineTool({
      name: "meter_throws",
      domain: "system",
      effect: "read",
      spend: "none",
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      needs: [] as const,
      minimumRole: "viewer",
      description: "A tool that throws.",
      run: async () => {
        throw new Error("tool exploded");
      },
    });

    async function execute(tool: unknown): Promise<unknown> {
      return (tool as { execute: (input: unknown, options: unknown) => Promise<unknown> }).execute({}, {});
    }

    it("records a successful call with its name and outcome", async () => {
      const meter = newTurnMeter();
      const built = aiToolsFor([okTool], {}, meter);
      await execute(built.meter_ok);

      expect(meter.toolCalls()).toHaveLength(1);
      expect(meter.toolCalls()[0]).toMatchObject({ name: "meter_ok", ok: true });
      expect(meter.toolCalls()[0]!.ms).toBeGreaterThanOrEqual(0);
    });

    // **Recorded, then re-thrown unchanged.** The SDK turns a throwing tool
    // into a tool-error result the model can react to; swallowing one here to
    // keep the ledger tidy would be telemetry changing behaviour, which is the
    // one thing every sink in this codebase is written not to do.
    it("records a failed call as ok: false and re-throws it", async () => {
      const meter = newTurnMeter();
      const built = aiToolsFor([throwingTool], {}, meter);

      await expect(execute(built.meter_throws)).rejects.toThrow("tool exploded");
      expect(meter.toolCalls()).toEqual([
        expect.objectContaining({ name: "meter_throws", ms: expect.any(Number), ok: false, outcome: "failed" }),
      ]);
    });

    // M31 Phase 1: the SDK's `toolCallId` and the sizes of what went in and
    // came out — never the content — are what the per-tool row is keyed and
    // measured by.
    it("records the call's SDK id and the byte sizes of its input and result", async () => {
      const meter = newTurnMeter();
      const built = aiToolsFor([okTool], {}, meter);
      await (built.meter_ok as unknown as { execute: (i: unknown, o: unknown) => Promise<unknown> }).execute(
        {},
        { toolCallId: "call-7" },
      );
      expect(meter.toolCalls()[0]).toMatchObject({
        callId: "call-7",
        inputBytes: Buffer.byteLength("{}"),
        outputBytes: Buffer.byteLength(JSON.stringify({ ok: true })),
      });
    });

    // A caller that is not measuring a turn — every test that builds a tool set
    // to inspect its schemas — must not have to mint a meter.
    it("runs unmeasured when no meter is supplied", async () => {
      const built = aiToolsFor([okTool], {});
      await expect(execute(built.meter_ok)).resolves.toBeDefined();
    });
  });
});
