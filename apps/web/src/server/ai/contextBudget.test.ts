// **The context budget: what every step of a turn pays before the model has
// read anything, held in a committed baseline so growth is a reviewed diff.**
//
// A turn re-sends its system instruction and every offered tool's schema on
// every step. That fixed cost was cut hard in August (askIntent.ts records
// 4,911 → 1,332 input tokens for a question turn) and then grew back unseen:
// the first live production turns on 2026-10-03 paid ~8,700 input tokens per
// step on an `edit` turn, and AddActivity plus UpdateActivity alone were over
// half of it. Nothing measured it, so nothing complained.
//
// This test measures it the way the SDK sends it, not the way a reader would
// estimate it: each tool goes through `aiToolsFor` (the registry's real
// adapter) and is serialized as `ai`'s `prepareToolsAndToolChoice` does —
// `{ type, name, inputSchema: await asSchema(tool.inputSchema).jsonSchema,
// description }` — and the instruction comes from `instructionsFor` itself.
// The tool sets are `toolsFor` over the same caps `admission.ts`'s
// `grantTools` resolves for each turn shape.
//
// **Any change fails until the baseline is regenerated**, in either direction:
//
//   UPDATE_CONTEXT_BUDGET=1 pnpm --filter web exec vitest run \
//     --config vitest.unit.config.ts src/server/ai/contextBudget.test.ts
//
// Growth is allowed — a new tool may well earn its tokens — but it lands as a
// visible change to `contextBudget.baseline.json` that review has to accept.
// A saving fails too, so it is locked in rather than quietly given back by the
// next change. The unit is serialized characters, which are exact and
// deterministic; tokens are shown beside them for reading, converted at the
// ratio measured against production (below), and are approximate.
import { describe, expect, it } from "vitest";
import { asSchema } from "ai";
import { readFileSync, writeFileSync } from "node:fs";
import { tripDetailFactory } from "@tc/factories";
import {
  accountInstructionBlocks,
  instructionBlocks,
  instructionsFor,
  playbookInstructionBlocks,
  type PageBrief,
  turnContextBlocks,
} from "@/server/ai/handleAskRequest";
import type { TaskClass } from "@/server/assistant/taskClass";
import type { AskScope } from "@/server/assistant/context";
import { nowBlocks, turnNowOf } from "@/server/assistant/context";
import { TURN_DEP_KEYS, type TurnDeps } from "@/server/assistant/deps";
import { withheldByClass } from "@/server/assistant/admission";
import { grantForPersona, postureFor, toolsFor, type EffectCaps } from "@/server/assistant/grants";
import { switchedBlock } from "@/server/assistant/capabilities";
import { ENTRY, entryFor, type PersonaId } from "@/server/assistant/personas";
import { renderMessage, renderPrompt } from "@/server/assistant/prompt";
import { ASSISTANT_TOOLS, aiToolsFor } from "@/server/assistant/registry";
import { SWITCH_INTENT_TOOL_NAME } from "@/server/assistant/tools/intent";
import { SWITCH_PERSONA_TOOL_NAME } from "@/server/assistant/tools/switchPersona";

/**
 * What an `edit` step cost before the persona split (M57's gate, "The split
 * pays"): the single assistant's 31,630 characters. No persona's edit step may
 * carry more, so the split cannot be a net cost on the step that dominates.
 */
const PRE_SPLIT_EDIT_CHARS = 31_630;

const BASELINE = new URL("./contextBudget.baseline.json", import.meta.url);

/**
 * Characters of serialized request per input token, measured 2026-10-03: the
 * `trip · edit` shape below, as it stood that day, against the 8,738 input
 * tokens production's `zai/glm-5.3-flash` reported for that turn's first step
 * (a one-sentence opening question). Another tokenizer will differ; re-measure
 * against a real `usageByStep[0]` rather than trusting this blind.
 */
const CHARS_PER_TOKEN = 3.31;

/** A turn shape: the caps admission resolves, and the class it narrows by. */
interface Shape {
  caps: EffectCaps;
  /** `undefined` = not narrowed (a viewer, or a class resolved upward). */
  narrowBy: TaskClass | undefined;
  /**
   * Which instruction the turn is told: a trip's (`instructionsFor` on a
   * board), a page's (built from `PAGE_BRIEF`), the account-wide assistant's
   * (`accountInstructionBlocks`), or a playbook page's
   * (`playbookInstructionBlocks`, for `caps.surface` and `scope`).
   */
  prompt: "board" | "page" | "account" | "playbook";
  /** A playbook shape's page, as admission verifies it. */
  scope?: AskScope;
  /** On a trip under way: offered what only such a turn is, and told `UNDERWAY_NOW`. */
  underway?: true;
  /**
   * A step run after `switch_persona` crossed to this persona (M57): its tools
   * without the switch tool (the turn's one switch is spent), and its
   * instruction with the line `switchedBlock` adds. Absent means the entry
   * persona of `caps.surface`.
   */
  switchedTo?: PersonaId;
}

// A fixed page and trip shape, so a page shape's instruction is measured like a
// board shape's and its growth fails the same way (Copilot on #310: page totals
// had left the instruction out). A real brief carries the page's title and the
// trip's vocabulary; these are typical sizes, held constant so the baseline
// moves only when the instruction's own text does.
const PAGE_BRIEF: Omit<PageBrief, "intent"> = {
  title: "Kyoto, day by day",
  shape: { days: 10, startDate: "2026-11-03", cities: ["Kyoto", "Osaka", "Nara"], tags: ["meal", "museum", "temple"], kinds: ["planned", "pending", "transit"] },
};

// An under-way day's *now* (M52 decision 14a): a stop under way and the next,
// with titles of a typical length fixed here so the shape moves only when the
// Now rule or its data does (PR 534 review, finding 3).
const UNDERWAY_NOW = (() => {
  const trip = tripDetailFactory.build({}, { transient: { dayCount: 1, activitiesPerDay: 3, startDate: "2026-11-03" } });
  const titles = ["Fushimi Inari at dawn", "Lunch at Nishiki Market", "Kiyomizu-dera and Sannenzaka"];
  trip.days[0]!.activityIds.forEach((id, index) => {
    trip.activities[id] = { ...trip.activities[id]!, title: titles[index]! };
  });
  return nowBlocks(turnNowOf(trip, null, Date.parse("2026-11-03T10:30:00Z"), "UTC"), trip);
})();

const editor = { role: "propose", plan: "propose" } as const;

const SHAPES: Record<string, Shape> = {
  "trip · viewer": { caps: { surface: "trip", role: "read", plan: "propose", classifier: "read" }, narrowBy: undefined, prompt: "board" },
  "trip · question": { caps: { surface: "trip", ...editor, classifier: "read" }, narrowBy: "question", prompt: "board" },
  "trip · question · under way": { caps: { surface: "trip", ...editor, classifier: "read" }, narrowBy: "question", prompt: "board", underway: true },
  "trip · edit": { caps: { surface: "trip", ...editor, classifier: "propose" }, narrowBy: "edit", prompt: "board" },
  "trip · plan": { caps: { surface: "trip", ...editor, classifier: "propose" }, narrowBy: "plan", prompt: "board" },
  "trip · unsure": { caps: { surface: "trip", ...editor, classifier: "propose" }, narrowBy: undefined, prompt: "board" },
  // The step after a Schedule turn switched (M57 part 4): the old trip planner's
  // sets, which is what Discover holds. Measured with the entry shapes above so
  // a turn's cost before and after the split reads off one file.
  "trip · question · switched to discover": { caps: { surface: "trip", ...editor, classifier: "read" }, narrowBy: "question", prompt: "board", switchedTo: "discover" },
  "trip · edit · switched to discover": { caps: { surface: "trip", ...editor, classifier: "propose" }, narrowBy: "edit", prompt: "board", switchedTo: "discover" },
  "page · compose": { caps: { surface: "page", ...editor, classifier: "propose" }, narrowBy: "compose", prompt: "page" },
  "page · question": { caps: { surface: "page", ...editor, classifier: "propose" }, narrowBy: "question", prompt: "page" },
  // M45 and M45 D9, at the account door, with the caps `grantTools` resolves
  // there: an account turn holds no trip a role is held on (`canWrite` is
  // false), and a playbook page's role and classifier caps are `propose`, its
  // class the classifier's only verdict, `question`. Both are told `VOICE_RULE`
  // (M50 decision 16), which no shape measured before KI-2026-10-19-e.
  "account · question": { caps: { surface: "account", role: "read", plan: "propose", classifier: "read" }, narrowBy: "question", prompt: "account" },
  "playbook day · question": {
    caps: { surface: "playbook-day", ...editor, classifier: "propose" },
    narrowBy: "question",
    prompt: "playbook",
    scope: { kind: "playbook", page: { kind: "day", savedDayId: "00000000-0000-4000-8000-000000000001" } },
  },
  "playbook list · question": {
    caps: { surface: "city", ...editor, classifier: "propose" },
    narrowBy: "question",
    prompt: "playbook",
    scope: { kind: "playbook", page: { kind: "city", slug: "kyoto", page: 1 } },
  },
};

// Schemas are all this test reads, so every turn dependency is an empty stub:
// `aiToolsFor` checks a declared dep was supplied, and nothing here executes.
const STUB_TURN = Object.fromEntries(TURN_DEP_KEYS.map((key) => [key, {}])) as unknown as TurnDeps;

/** One tool exactly as the SDK hands it to the provider, serialized. */
async function wireCharsOf(names: readonly string[]): Promise<Record<string, number>> {
  const definitions = names.map((name) => ASSISTANT_TOOLS.find((tool) => tool.name === name)!);
  const tools = aiToolsFor(definitions, STUB_TURN);
  const out: Record<string, number> = {};
  for (const [name, tool] of Object.entries(tools)) {
    const wire = {
      type: "function",
      name,
      inputSchema: await asSchema(tool.inputSchema).jsonSchema,
      ...(tool.description != null ? { description: tool.description } : {}),
    };
    out[name] = JSON.stringify(wire).length;
  }
  return out;
}

// A plan turn enters Discover (M68 part 10), so "trip · plan" is measured as the
// persona it is served as, and there is no plan turn that switches into it.
const personaOf = (shape: Shape): PersonaId =>
  shape.switchedTo ?? entryFor(shape.caps.surface, shape.narrowBy ?? "question", {
    role: shape.caps.role,
    plan: shape.caps.plan,
    classifier: shape.caps.classifier,
  });

/**
 * What a turn of this shape sends besides the tools on every step: the
 * instruction, and for a trip the per-turn message that rides after the history
 * (`turnContextBlocks`), so moving a line between the two moves no total.
 */
function instructionOf(shape: Shape, posture: ReturnType<typeof postureFor>, classWithheld: boolean): string {
  const message = shape.prompt === "page" ? null : renderMessage(turnContextBlocks("12h", shape.underway ? UNDERWAY_NOW : [], []));
  return `${systemOf(shape, posture, classWithheld)}${message === null ? "" : `\n${message}`}`;
}

/** The system instruction a turn of this shape is sent, rendered. */
function systemOf(shape: Shape, posture: ReturnType<typeof postureFor>, classWithheld: boolean): string {
  switch (shape.prompt) {
    case "board":
      return shape.switchedTo === undefined
        ? instructionsFor({ kind: "trip" }, 10, posture, null, classWithheld, undefined, undefined, personaOf(shape), shape.narrowBy === "plan")
        : renderPrompt([
            ...instructionBlocks({ kind: "trip" }, 10, posture, null, classWithheld, undefined, undefined, shape.switchedTo, shape.narrowBy === "plan"),
            ...switchedBlock(shape.switchedTo),
          ]);
    case "page":
      return instructionsFor({ kind: "page", pageId: "page-1" }, 10, posture, { ...PAGE_BRIEF, intent: shape.narrowBy });
    case "account":
      return renderPrompt(accountInstructionBlocks({ kind: "account" }));
    case "playbook":
      return renderPrompt(playbookInstructionBlocks(shape.scope!, shape.caps.surface));
  }
}

const approxTokens = (chars: number) => Math.round(chars / CHARS_PER_TOKEN);

async function measure() {
  const toolChars = await wireCharsOf(ASSISTANT_TOOLS.map((tool) => tool.name));
  const shapes: Record<string, { tools: string[]; toolChars: number; instructionChars: number; totalChars: number; approxTokens: number }> = {};
  for (const [label, shape] of Object.entries(SHAPES)) {
    const grants = grantForPersona(personaOf(shape), shape.caps);
    const posture = postureFor(shape.caps);
    const phase = shape.underway ? ("underway" as const) : undefined;
    // Spent by getting to a switched persona; and a persona with no edge out has none to offer.
    // A plan turn that entered Discover is offered no switch either: it is there already.
    const unspent = (tool: { name: string }) =>
      (shape.switchedTo === undefined && personaOf(shape) === ENTRY[shape.caps.surface]) || tool.name !== SWITCH_PERSONA_TOOL_NAME;
    const offerable = toolsFor(grants, undefined, posture, "ask", phase).filter(unspent);
    const held = toolsFor(grants, shape.narrowBy, posture, "ask", phase)
      // admission drops the pivot when a page has nowhere to pivot to; every
      // page here can pivot (compose ↔ question), so it is kept. Nothing else
      // is a page, so nothing else can pivot.
      .filter((tool) => shape.prompt === "page" || tool.name !== SWITCH_INTENT_TOOL_NAME)
      .filter(unspent);
    const tools = held.map((tool) => tool.name);
    const toolsTotal = tools.reduce((sum, name) => sum + toolChars[name]!, 0);
    const instructionChars = instructionOf(shape, posture, withheldByClass(offerable, held)).length;
    const totalChars = toolsTotal + instructionChars;
    shapes[label] = { tools, toolChars: toolsTotal, instructionChars, totalChars, approxTokens: approxTokens(totalChars) };
  }
  const perTool = Object.fromEntries(
    Object.entries(toolChars)
      .sort(([, a], [, b]) => b - a)
      .map(([name, chars]) => [name, { chars, approxTokens: approxTokens(chars) }]),
  );
  return { charsPerToken: CHARS_PER_TOKEN, shapes, tools: perTool };
}

type Budget = Awaited<ReturnType<typeof measure>>;

/** Every number that moved, as a line a reviewer can read without the JSON. */
function changesBetween(baseline: Budget, current: Budget): string[] {
  const lines: string[] = [];
  const delta = (what: string, before: number | undefined, after: number | undefined) => {
    if (before === after) return;
    if (before === undefined) return lines.push(`${what}: new, ${after} chars (~${approxTokens(after!)} tokens)`);
    if (after === undefined) return lines.push(`${what}: gone (was ${before} chars)`);
    const d = after - before;
    lines.push(`${what}: ${before} → ${after} chars (${d > 0 ? "+" : ""}${d}, ~${d > 0 ? "+" : ""}${approxTokens(d)} tokens)`);
  };
  for (const label of new Set([...Object.keys(baseline.shapes), ...Object.keys(current.shapes)])) {
    const before = baseline.shapes[label];
    const after = current.shapes[label];
    delta(`shape "${label}"`, before?.totalChars, after?.totalChars);
    if (before && after && before.tools.join() !== after.tools.join()) {
      lines.push(`shape "${label}" tools: [${before.tools.join(", ")}] → [${after.tools.join(", ")}]`);
    }
  }
  for (const name of new Set([...Object.keys(baseline.tools), ...Object.keys(current.tools)])) {
    delta(`tool ${name}`, baseline.tools[name]?.chars, current.tools[name]?.chars);
  }
  return lines;
}

describe("the context budget", () => {
  it("matches the committed baseline, so any growth or saving is a reviewed diff", async () => {
    const current = await measure();
    if (process.env.UPDATE_CONTEXT_BUDGET === "1") {
      writeFileSync(BASELINE, `${JSON.stringify(current, null, 2)}\n`);
      return;
    }
    const baseline = JSON.parse(readFileSync(BASELINE, "utf8")) as Budget;
    expect(
      changesBetween(baseline, current),
      "The context a turn pays on every step moved. If that is intended, regenerate " +
        "contextBudget.baseline.json (UPDATE_CONTEXT_BUDGET=1, see this file's header) and " +
        "let review see the numbers; if it is not, find what grew.",
    ).toEqual([]);
  });

  it("keeps every persona's edit step under the pre-split edit step", async () => {
    const current = await measure();
    const over = Object.entries(current.shapes)
      .filter(([label]) => label.includes(" · edit"))
      .filter(([, shape]) => shape.totalChars >= PRE_SPLIT_EDIT_CHARS)
      .map(([label, shape]) => `${label}: ${shape.totalChars} chars, not under ${PRE_SPLIT_EDIT_CHARS}`);
    expect(over, "A persona's edit step must carry fewer characters than the single assistant's did before the split.").toEqual([]);
  });
});
