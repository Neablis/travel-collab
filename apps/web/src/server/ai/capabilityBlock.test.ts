// **ADR-084 §4: every surface's instruction says what it can change and where
// the rest is done**, generated from `SURFACES` and the registry. Beside
// `surfaceVoice.test.ts` for that file's reason: each surface builds its own
// instruction, so a block added to one reaches the others only if checked.
import { describe, expect, it } from "vitest";
import { accountInstructionBlocks, instructionBlocks, instructionsFor, playbookInstructionBlocks } from "@/server/ai/handleAskRequest";
import { CHANGE_IN, capabilitiesOf, capabilityBlock, changeDomains, switchedBlock, type ChangeLimit } from "@/server/assistant/capabilities";
import { SURFACES, grantFor, postureFor, toolsFor, type SurfaceKind } from "@/server/assistant/grants";
import { renderPrompt } from "@/server/assistant/prompt";
import type { PersonaId } from "@/server/assistant/personas";

const PAGE_ID = "11111111-1111-4111-8111-111111111111";

const INSTRUCTION: Readonly<Record<SurfaceKind, (limit: ChangeLimit) => string>> = {
  trip: (limit) => instructionsFor({ kind: "trip" }, 3, "propose", null, false, undefined, limit),
  day: (limit) => instructionsFor({ kind: "day", dayIndex: 0 }, 3, "propose", null, false, undefined, limit),
  page: (limit) => instructionsFor({ kind: "page", pageId: PAGE_ID }, 3, "propose", { title: "Food" }, false, undefined, limit),
  account: (limit) => renderPrompt(accountInstructionBlocks({ kind: "account" }, limit)),
  "playbook-day": (limit) => renderPrompt(playbookInstructionBlocks({ kind: "account" }, "playbook-day", limit)),
  playbook: (limit) => renderPrompt(playbookInstructionBlocks({ kind: "account" }, "playbook", limit)),
  discover: (limit) => renderPrompt(playbookInstructionBlocks({ kind: "account" }, "discover", limit)),
  city: (limit) => renderPrompt(playbookInstructionBlocks({ kind: "account" }, "city", limit)),
  tag: (limit) => renderPrompt(playbookInstructionBlocks({ kind: "account" }, "tag", limit)),
};

const SURFACE_KINDS = Object.keys(SURFACES) as SurfaceKind[];

describe("the capability block", () => {
  it.each(SURFACE_KINDS.flatMap((surface) => [[surface, null] as const, [surface, "plan"] as const, [surface, "role"] as const]))(
    "reaches the instruction on %s (limit: %s)",
    (surface, limit) => {
      const lines = INSTRUCTION[surface](limit).split("\n");
      // A page brief with no intent is a compose turn, so its block is that class's.
      const block = capabilityBlock(surface, limit, surface === "page" ? "compose" : undefined);
      for (const line of renderPrompt(block).split("\n")) expect(lines, surface).toContain(line);
    },
  );

  it("names a target for every change a surface cannot make, and a description for every change domain", () => {
    for (const domain of changeDomains()) expect(CHANGE_IN[domain], domain).not.toBeNull();
    for (const surface of SURFACE_KINDS) {
      const { changes, elsewhere } = capabilitiesOf(surface);
      for (const entry of elsewhere) expect(entry.to.length, `${surface}: ${entry.domain}`).toBeGreaterThan(0);
      // Every change domain is either made here or routed somewhere, except a
      // playbook where a trip's own library change already takes one in.
      expect(changes.length + elsewhere.length, surface).toBeGreaterThanOrEqual(changeDomains().length - 1);
    }
  });

  it("follows the surface table: Home sends a trip change to a trip or to New trip, and a notebook to the plan", () => {
    expect(capabilitiesOf("account").changes).toEqual([]);
    expect(capabilitiesOf("account").elsewhere.find((entry) => entry.domain === "itinerary")?.to).toEqual(["plan_page", "new_trip"]);
    expect(capabilitiesOf("page").elsewhere.find((entry) => entry.domain === "itinerary")?.to).toEqual(["plan_page"]);
    expect(capabilitiesOf("trip").elsewhere.map((entry) => entry.domain)).toEqual(["pages"]);
  });

  it("offers upgrade only to a turn whose plan holds no changes", () => {
    for (const surface of SURFACE_KINDS) {
      expect(capabilitiesOf(surface).targets, surface).not.toContain("upgrade");
      expect(capabilitiesOf(surface, "plan").targets, surface).toContain("upgrade");
      expect(capabilitiesOf(surface, "role").targets, surface).not.toContain("upgrade");
      expect(capabilitiesOf(surface).targets, surface).toContain("nowhere");
    }
  });

  // M56 part 5 review: a viewer's trip turn was told *"From this page you can
  // change the trip's plan"* beside *"You can READ this trip and nothing
  // else"*, and to hand off a change no page lets them make.
  it("tells a viewer, and a plan without changes, that this turn changes nothing", () => {
    for (const surface of ["trip", "day", "page"] as const) {
      for (const limit of ["role", "plan"] as const) {
        const { changes, elsewhere, targets } = capabilitiesOf(surface, limit);
        expect({ changes, elsewhere }, `${surface}, ${limit}`).toEqual({ changes: [], elsewhere: [] });
        expect(targets, `${surface}, ${limit}`).toEqual(limit === "role" ? ["new_trip", "nowhere"] : ["new_trip", "upgrade", "nowhere"]);
      }
    }
    // A read-only trip turn naming no cause is told the role's narrower line.
    const viewer = instructionsFor({ kind: "trip" }, 3, "read-only");
    expect(viewer).toContain("From this page you can change nothing.");
    expect(viewer).not.toContain("you can change the trip's plan");
    expect(viewer).toContain("Their role on this trip lets them read it, not change it");
    expect(viewer).not.toContain('"upgrade"');
  });

  // M56 part 5 review: a notebook compose turn was told to call `show_options`,
  // which that class's set never holds (no search feeds it there), so the call
  // came back as a grant refusal and a wasted step.
  it("names show_options only to a page turn whose class is offered it", () => {
    const caps = { surface: "page", role: "propose", plan: "propose", classifier: "propose" } as const;
    const told = (intent: "compose" | "question") =>
      instructionsFor({ kind: "page", pageId: PAGE_ID }, 3, "propose", { title: "Food", intent }).includes("show_options");
    const offered = (intent: "compose" | "question") => toolsFor(grantFor(caps), intent, postureFor(caps)).some((tool) => tool.name === "show_options");
    expect([told("compose"), told("question")]).toEqual([offered("compose"), offered("question")]);
    expect([told("compose"), told("question")]).toEqual([false, true]);
  });

  it("replaces Home's refusal line", () => {
    expect(INSTRUCTION.account(null)).not.toContain("changes are made inside a trip");
  });
});

// **The persona a step is served as decides what its instruction may say**
// (M57 part 4 review). An instruction naming a tool the step was not handed
// costs a charged step on a call the SDK refuses, and one that drops a rule the
// split moved loses the behaviour the rule bought.
describe("the instruction of a step served as a trip persona", () => {
  const asPersona = (persona?: PersonaId) =>
    instructionsFor({ kind: "trip" }, 3, "propose", null, false, undefined, null, persona);

  // Schedule holds no search, so the citation rule it lost ("call search_places
  // first for a named place") is replaced by the only route to one: a switch.
  it("tells Schedule to switch to Discover for a stop that names a real place", () => {
    const rule = asPersona("schedule")
      .split("\n")
      .find((line) => line.includes("stop names a real place"));
    expect(rule, "Schedule's instruction has the named-place rule").toBeDefined();
    expect(rule).toContain('switch_persona with to: "discover"');
    expect(rule).not.toContain("search_places");
    expect(asPersona("discover")).toContain("call search_places first");
  });

  // Discover is the persona a switch lands in, where the one switch is spent
  // and the tool is no longer in the set.
  it("does not tell a step served as Discover to call switch_persona", () => {
    expect(asPersona("schedule")).toContain("call switch_persona");
    expect(asPersona("discover")).not.toContain("switch_persona");
    expect(renderPrompt(capabilityBlock("trip", null, undefined, "discover"))).not.toContain("switch_persona");
  });

  // A plan turn enters Discover, so no `switchedBlock` follows it and the entry
  // instruction is the only place that can say when to call the tool. A switched
  // step reaches the same persona through `switchedBlock`, and says it once.
  it("tells a step served as Discover to call show_options, and says it once after a switch", () => {
    const callLine = "call show_options once you have its results";
    const count = (text: string) => text.split(callLine).length - 1;
    expect(count(asPersona("discover"))).toBe(1);
    expect(count(asPersona("schedule"))).toBe(0);
    const switched = renderPrompt([
      ...instructionBlocks({ kind: "trip" }, 3, "propose", null, false, undefined, null, "discover"),
      ...switchedBlock("discover"),
    ]);
    expect(count(switched)).toBe(1);
  });

  it("defaults to the persona a trip turn enters as", () => {
    expect(asPersona(undefined)).toBe(asPersona("schedule"));
  });
});
