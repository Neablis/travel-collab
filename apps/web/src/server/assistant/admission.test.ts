// **The stage order, asserted by watching the stages run.**
//
// This is the test spec §3 exists for. Three of `ADMISSION`'s transitions are
// recorded incidents, and until P3 all three were defended by comments in a
// 455-line function body — which is to say defended by whoever next moved a
// line remembering to read them:
//
//   * charging the quota BEFORE model selection burned a caller's whole hourly
//     and daily allowance on retries against an outage that produced zero
//     provider calls. The incident outlived its own fix by a day.
//   * a malformed request must not cost the caller their allowance.
//   * a bad page id must cost nothing, which is why the page-scope claim is
//     verified before selection and before the quota.
//
// Each is asserted twice below: once as the declared sequence, and once as the
// consequence — a refusal at one stage means the ports after it were never
// reached. The consequence is the assertion that matters; the sequence is what
// makes a reorder fail with a diff a reader can act on.
//
// It is a UNIT test, which is itself new. The old handler's own comment said
// *"a unit test cannot import this module: `guard()` pulls in next-auth"* —
// true, and measured again here (the unit lane fails to resolve
// `next/server` through next-auth). `AdmissionPorts` is what changes that:
// every effect is injected, so the whole of the admission decision is
// observable without a database, a session or a model.
import { describe, expect, it } from "vitest";
import { tripDetailFactory, tripMemberFactory } from "@tc/factories";
import { ASK_FAILED_MESSAGE, type Page, type TripDetail, type TripRole } from "@tc/contracts";
import type { LanguageModel } from "ai";
import { DEMO_TRIP_ID } from "@/lib/demoTrip";
import { DISCOVER_URL_DEFAULTS } from "@/components/playbooks/discoverUrl";
import type { AskIntentRecord } from "@/server/assistant/askAnalytics";
import {
  ADMISSION,
  AskRequest,
  taskClassFor,
  DEMO_TRIP_UNSUPPORTED_CODE,
  PAGE_NOT_ON_TRIP_CODE,
  TRIP_DELETED_CODE,
  evaluateAiGrant,
  withheldByClass,
  PLAN_ONLY_TOOLS,
  type AdmissionPorts,
  type AdmissionStageName,
  type AiGrantRecord,
} from "./admission";
import { NO_CEILINGS, PERMITS_EVERYTHING, type EntitlementCeilings } from "./entitlements";
import { turnNowOf } from "./context";
import { ASSISTANT_TOOLS } from "./registry";
import { EDGES, type Edge } from "./personas";

const TRIP_ID = "11111111-1111-4111-8111-111111111111";
const PAGE_ID = "22222222-2222-4222-8222-222222222222";
const EDITOR = "grant-editor";
const VIEWER = "grant-viewer";

const CLASSIFIED_AS_WRITE: AskIntentRecord = {
  taskClass: "edit",
  certainty: "sure",
  intent: "write",
  source: "model",
  context: null,
  model: "test/classifier",
  verdict: '{"result":"edit"}',
  offTopic: false,
  failedOpen: false,
  latencyMs: 1,
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
};

const CLASSIFIED_AS_PLAN: AskIntentRecord = { ...CLASSIFIED_AS_WRITE, taskClass: "plan", verdict: '{"result":"plan"}' };

function detailFor(role: TripRole, userId: string): TripDetail {
  return tripDetailFactory.build(
    { tripId: TRIP_ID, members: [tripMemberFactory.build({ userId, role })] },
    { transient: { dayCount: 3 } },
  );
}

function pageOn(tripId: string): Page {
  return { id: PAGE_ID, tripId, title: "Overview", content: { type: "doc", content: [] } } as unknown as Page;
}

function askFor(body: unknown): Request {
  return new Request("https://example.test/api/trips/t/ask", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const TRIP_TURN = {
  messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "add a museum on day 2" }] }],
  scope: { kind: "trip" },
};

/**
 * Ports that record every call, in order, into `calls`.
 *
 * The recorder IS the assertion: a stage that ran is a port that was reached,
 * and a stage that was skipped is a name absent from the list. Overrides let
 * one port refuse while the rest stay honest.
 */
function spyPorts(overrides: Partial<AdmissionPorts> = {}): {
  ports: AdmissionPorts;
  calls: string[];
  records: AiGrantRecord[];
  admittedCeilings: EntitlementCeilings[];
} {
  const calls: string[] = [];
  const records: AiGrantRecord[] = [];
  const admittedCeilings: EntitlementCeilings[] = [];
  const base: AdmissionPorts = {
    identifyActor: async () => {
      calls.push("identifyActor");
      return { userId: EDITOR, detail: detailFor("editor", EDITOR) };
    },
    playbookDayCount: async () => null,
    loadPage: async () => {
      calls.push("loadPage");
      return pageOn(TRIP_ID);
    },
    selectModel: async () => {
      calls.push("selectModel");
      return {
        outcome: "live",
        // One id per slot, so a test can tell WHICH tier a turn resolved to
        // rather than only that some model came back.
        models: {
          cheap: "test/model-cheap" as LanguageModel,
          mid: "test/model-mid" as LanguageModel,
          strong: "test/model-strong" as LanguageModel,
        },
        classifierModel: "test/classifier" as LanguageModel,
        entitlements: PERMITS_EVERYTHING,
      };
    },
    admitQuota: async (_userId, ceilings) => {
      calls.push("admitQuota");
      // The ceilings this stage was HANDED, kept beside the call list rather
      // than in it: the order test asserts that list exactly, and spec §3b's
      // fourth gap needs the ARGUMENT to be observable, not the name.
      admittedCeilings.push(ceilings);
      // `reservation` is required, not optional (final review finding, P-minor):
      // a stub that forgot it used to type-check and silently charge every
      // turn with no refund path. This file asserts stage ORDER, not grant
      // shape, so `null` is enough to satisfy the type.
      return { allowed: true, reservation: null };
    },
    // The real adapter compares against `SIMULATED_MODEL_ID`; nothing injected
    // here is that model, so every turn in this file is a live one.
    isSimulated: () => false,
    classify: async () => {
      calls.push("classify");
      return CLASSIFIED_AS_WRITE;
    },
    audit: (record) => void records.push(record),
  };
  return { ports: { ...base, ...overrides }, calls, records, admittedCeilings };
}

describe("the admission pipeline's ORDER", () => {
  // The sequence itself, as data. It is the one assertion in this file that a
  // reorder fails with a readable diff rather than with a missing side effect,
  // and spec §7d is why it is pinned rather than derived: `selectModel` runs
  // before `admitQuota` because an incident forced it, AND because that is the
  // order M20's per-tier ceilings need — two independent reasons, neither of
  // them visible from the code that reads the result.
  it("declares the nine stages in the order the incidents forced", () => {
    expect(ADMISSION.map((stage) => stage.name)).toEqual([
      "refuseDemoTrip",
      "identifyActor",
      "capRawBody",
      "parseRequest",
      "resolveSurface",
      "selectModel",
      "admitQuota",
      "classifyTask",
      // The ninth, since P4 (spec §3b). It was an epilogue outside the array
      // while still being a name `AiRefusal.stage` could carry, which made it
      // the one refusal this test did not cover. It is LAST because its caps
      // are `min(surface, role, plan, classifier)` and `classifier` is what
      // `classifyTask` — the stage immediately above — produces.
      "grantTools",
    ]);
  });

  // **Every name a refusal may carry is a stage in the array.** The two were
  // allowed to disagree before P4, and the one that disagreed was the only
  // refusal the sequence above could not have caught being moved. Asserted as
  // a set equality rather than a containment so a stage added to the array
  // without a name, or a name added without a stage, both fail here.
  it("has a stage for every name a refusal can carry", () => {
    const names: AdmissionStageName[] = [
      "refuseDemoTrip",
      "identifyActor",
      "capRawBody",
      "parseRequest",
      "resolveSurface",
      "selectModel",
      "admitQuota",
      "classifyTask",
      "grantTools",
    ];
    expect([...ADMISSION.map((stage) => stage.name)].sort()).toEqual([...names].sort());
  });

  // The same claim as a consequence: every port, in the order its stage runs.
  // `loadPage` before `selectModel` before `admitQuota` before `classify` is
  // all three incidents in one line.
  it("reaches each port in that order on a turn that is admitted", async () => {
    const { ports, calls } = spyPorts();
    const admission = await evaluateAiGrant({
      request: askFor({ ...TRIP_TURN, scope: { kind: "page", pageId: PAGE_ID } }),
      tripId: TRIP_ID,
      ports,
    });

    expect(admission.ok).toBe(true);
    // `classify` last, and on a PAGE turn too since ADR-058: the page surface
    // chooses between its two intents before the turn starts.
    expect(calls).toEqual(["identifyActor", "loadPage", "selectModel", "admitQuota", "classify"]);
  });
});

describe("a refusal costs the caller nothing it should not", () => {
  // **The incident this pipeline is shaped around.** A missing
  // ANTHROPIC_API_KEY made `selectAiModel` throw, and the quota had already
  // been charged — so a caller retrying against an outage that produced zero
  // provider calls burned their whole hourly and daily allowance.
  it("does not charge the quota when model selection fails", async () => {
    const { ports, calls } = spyPorts({
      selectModel: async () => {
        calls.push("selectModel");
        throw new Error("ANTHROPIC_API_KEY is not set");
      },
    });
    const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(admission.ok).toBe(false);
    if (admission.ok) return;
    expect(admission.refusal.stage).toBe("selectModel");
    expect(admission.refusal.response.status).toBe(503);
    expect(calls).not.toContain("admitQuota");
    expect(calls).not.toContain("classify");
  });

  // The person is told the assistant failed; the audit line is told why. The
  // thrown message used to be the 503 body verbatim ("model selection failed:
  // ANTHROPIC_API_KEY is not set"), which is operator detail on a user's screen.
  it("sends the fixed failure sentence, and keeps the thrown detail on the audit record", async () => {
    const { ports, records } = spyPorts({
      selectModel: async () => {
        throw new Error("some provider detail: 529 overloaded req_abc123");
      },
    });
    const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(admission.ok).toBe(false);
    if (admission.ok) return;
    const body = await admission.refusal.response.text();
    expect(JSON.parse(body)).toEqual({ error: ASK_FAILED_MESSAGE, simulated: false });
    expect(body).not.toContain("some provider detail");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ refusedBy: "selectModel", status: 503 });
    expect(records[0]!.reason).toContain("some provider detail");
  });

  it("does not charge the quota, or select a model, for a malformed request", async () => {
    const { ports, calls } = spyPorts();
    const admission = await evaluateAiGrant({ request: askFor("{not json"), tripId: TRIP_ID, ports });

    expect(admission.ok).toBe(false);
    if (admission.ok) return;
    expect(admission.refusal.stage).toBe("parseRequest");
    expect(admission.refusal.response.status).toBe(400);
    expect(calls).toEqual(["identifyActor"]);
  });

  it("does not charge the quota, or select a model, for a page id it cannot resolve", async () => {
    const { ports, calls } = spyPorts({
      loadPage: async () => {
        calls.push("loadPage");
        return null;
      },
    });
    const admission = await evaluateAiGrant({
      request: askFor({ ...TRIP_TURN, scope: { kind: "page", pageId: PAGE_ID } }),
      tripId: TRIP_ID,
      ports,
    });

    expect(admission.ok).toBe(false);
    if (admission.ok) return;
    expect(admission.refusal.stage).toBe("resolveSurface");
    expect(admission.refusal.code).toBe(PAGE_NOT_ON_TRIP_CODE);
    expect(calls).toEqual(["identifyActor", "loadPage"]);
  });

  // A page on a DIFFERENT trip is the same 404 as no page at all: `loadPage` is
  // keyed by id alone, so answering them differently confirms the existence of
  // a page on a trip this actor cannot see.
  it("refuses a page that belongs to another trip with the same code", async () => {
    const { ports } = spyPorts({ loadPage: async () => pageOn("99999999-9999-4999-8999-999999999999") });
    const admission = await evaluateAiGrant({
      request: askFor({ ...TRIP_TURN, scope: { kind: "page", pageId: PAGE_ID } }),
      tripId: TRIP_ID,
      ports,
    });

    expect(admission.ok).toBe(false);
    if (admission.ok) return;
    expect(admission.refusal.response.status).toBe(404);
    expect(admission.refusal.code).toBe(PAGE_NOT_ON_TRIP_CODE);
  });

  // Before the guard, which is what keeps /ask off the anonymous /demo path
  // (ADR-031, KI-79) — and, since `identifyActor` is where the quota bucket's
  // owner is decided, before anything a visitor could exhaust.
  it("refuses the demo trip before the guard is even asked", async () => {
    const { ports, calls } = spyPorts();
    const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: DEMO_TRIP_ID, ports });

    expect(admission.ok).toBe(false);
    if (admission.ok) return;
    expect(admission.refusal.stage).toBe("refuseDemoTrip");
    expect(admission.refusal.code).toBe(DEMO_TRIP_UNSUPPORTED_CODE);
    expect(admission.refusal.response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  // A deleted trip is served (200, so the page can offer a restore), and every
  // write on one is refused by the domain — so before this, a turn on one paid
  // for the classifier and every agent step to change nothing (2026-10-10).
  // Refused once the guard has read the trip, before any port that costs.
  it("refuses a deleted trip before a model is chosen, charged or asked", async () => {
    const { ports, calls } = spyPorts({
      identifyActor: async () => {
        calls.push("identifyActor");
        return { userId: EDITOR, detail: { ...detailFor("editor", EDITOR), status: "deleted" } };
      },
    });
    const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(admission.ok).toBe(false);
    if (admission.ok) return;
    expect(admission.refusal.stage).toBe("identifyActor");
    expect(admission.refusal.code).toBe(TRIP_DELETED_CODE);
    expect(admission.refusal.response.status).toBe(409);
    expect(calls).toEqual(["identifyActor"]);
  });
});

describe("the ai.grant record", () => {
  it("names the actor, the granted pairs, the tools offered and the model", async () => {
    const { ports, records } = spyPorts();
    const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(admission.ok).toBe(true);
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record.event).toBe("ai.grant");
    expect(record.outcome).toBe("granted");
    expect(record.userId).toBe(EDITOR);
    expect(record.surface).toBe("trip");
    // The (domain, effect) pairs, not a boolean and not a set name. `places` is
    // capped at `read` by the surface table and can never be anything else —
    // there is no `places` tool that proposes — so an editor's turn and a
    // viewer's carry the same value in that slot.
    // `system` is granted at `read` on trip and day and carries exactly one
    // tool, which `defineTool`'s `postures` narrows further to the `withheld`
    // turn. A granted DOMAIN and an offered TOOL are different facts, and this
    // is the record of the first: `record.tools` below is the second.
    // What the turn may do over all of it (M57 part 4): Schedule's row, and the
    // lookup domains a switch to Discover adds. `grant.grants` stays Schedule's.
    expect(record.grants).toEqual({ itinerary: "propose", library: "propose", places: "read", system: "read", ui: "read" });
    expect(record.tools).not.toContain("request_change_tools");
    expect(record.tools).toContain("read_trip");
    expect(record.tools).toContain("AddActivity");
    expect(record.tools).not.toContain("insert_widget");
    // `edit` proposes a tier, the tier resolves to a slot, and the slot is
    // where the model id came from — the record names all three so "which model
    // answered, and why that one" is one line rather than a re-derivation.
    expect(record.taskClass).toBe("edit");
    expect(record.tier).toBe("mid");
    expect(record.model).toBe("test/model-mid");
    expect(record.refusedBy).toBeNull();
  });

  // **What an unsure verdict does to a turn** (M9's `certainty` band).
  //
  // The class the classifier chose is KEPT — that is the point of the band,
  // against the old behaviour of forcing `plan` to buy the write tools — and
  // the tier floor rises to `mid`. Uncertainty resolves upward on both axes,
  // by as much as the doubt warrants and no more.
  //
  // **What this test does NOT cover, said plainly rather than implied.** The
  // third half of the fix — `resolvedUpward` treating `unsure` as a class
  // nobody determined, so it cannot narrow — is **not falsifiable here**.
  // Narrowing by `question` removes nothing today, because every
  // `TASK_CLASSES_FOR` entry includes it; deleting the `certainty` clause from
  // `resolvedUpward` leaves every assertion below green (measured, not
  // assumed). The clause is kept because the rule it serves is the one
  // `resolvedUpward` exists to state, and because the hazard is real the moment
  // a tool is tagged for `edit`/`plan` only. **The tripwire for that day lives
  // in `grants.test.ts`** — "narrowing by a class never removes a tool the
  // ungoverned grant allowed" pins that `question` is a no-op, so the first
  // tool that changes it goes red there and leads back here.
  //
  // The write-tools half is `askIntent.test.ts`'s: `intentOf` is what resolves
  // it, and this file stubs the classifier's record rather than running it.
  it("keeps an unsure verdict's class and raises its tier floor", async () => {
    const unsure: AskIntentRecord = { ...CLASSIFIED_AS_WRITE, taskClass: "question", certainty: "unsure", intent: "write" };
    const { ports, records } = spyPorts({ classify: async () => unsure });
    const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    expect(admission.grant.taskClass).toBe("question");
    expect(records[0]!.taskClass).toBe("question");
    // `mid`, not `strong`: the floor rises, it does not jump.
    expect(admission.grant.tier).toBe("mid");
    // Nothing was taken away, so the model is not told a partial story it has
    // no way to recover from — an unsure turn's posture is `propose`, so the
    // escalation tool is not offered and could not rescue one.
    expect(admission.grant.classWithheld).toBe(false);
  });

  // `schedule_day` is tagged for `plan` alone, so an edit turn's class filter
  // removes it. That is not a change the person lost: on an edit turn
  // AddActivity does the job, so the instruction must not tell the model
  // "some change tools are not available" (it cost every edit step 307 chars).
  it("reports nothing withheld on an edit turn whose only class-filtered tool is plan-only", async () => {
    const { ports } = spyPorts({ classify: async () => CLASSIFIED_AS_WRITE });
    const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    expect(admission.grant.taskClass).toBe("edit");
    expect(admission.grant.tools.map((tool) => tool.name)).not.toContain("schedule_day");
    expect(admission.grant.classWithheld).toBe(false);
  });

  // M68 part 10: a plan turn enters Discover, so its first step already holds the
  // search tools and the turn never spends a step (and the cached prefix) on
  // `switch_persona`. An edit turn on the same page still enters Schedule.
  it("enters a plan turn in Discover with the plan set, and offers no switch_persona", async () => {
    const { ports } = spyPorts({ classify: async () => CLASSIFIED_AS_PLAN });
    const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    const names = admission.grant.tools.map((tool) => tool.name);
    expect(admission.grant.taskClass).toBe("plan");
    expect(admission.grant.persona).toBe("discover");
    expect(names).toContain("search_places");
    expect(names).toContain("schedule_day");
    expect(names).not.toContain("switch_persona");
    expect(admission.grant.switches).toEqual({});
  });

  it("keeps a plan nobody determined in Schedule, with the whole set", async () => {
    const { ports } = spyPorts({ classify: async () => ({ ...CLASSIFIED_AS_PLAN, certainty: "unsure" }) });
    const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    expect(admission.grant.persona).toBe("schedule");
    expect(admission.grant.tools.map((tool) => tool.name)).toContain("switch_persona");
  });

  it("keeps an edit turn's entry in Schedule", async () => {
    const { ports } = spyPorts({ classify: async () => CLASSIFIED_AS_WRITE });
    const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    expect(admission.grant.persona).toBe("schedule");
    expect(admission.grant.tools.map((tool) => tool.name)).toContain("switch_persona");
  });

  // The exception is one named tool, not "any tool tagged plan alone": a second
  // one must be added to the list on purpose, or the edit turn is told it lost it.
  it("reports a class-filtered tool withheld unless it is a named plan-only one", () => {
    const tagged = (name: string) => ({ name, taskClasses: ["plan"] }) as never;
    expect(withheldByClass([tagged("schedule_day")], [])).toBe(false);
    expect(withheldByClass([tagged("some_future_plan_tool")], [])).toBe(true);
  });

  it("lists every tool tagged for plan alone as a named plan-only tool", () => {
    const planOnly = ASSISTANT_TOOLS.filter((tool) => tool.taskClasses?.length === 1 && tool.taskClasses[0] === "plan").map((tool) => tool.name);
    expect(planOnly.sort()).toEqual([...PLAN_ONLY_TOOLS].sort());
  });

  // A viewer's turn is read-only, and the record says so in the same field an
  // editor's does — which is what makes "what is and isn't allowed" one query.
  it("records a viewer's narrower grant, and never classifies their turn", async () => {
    const { ports, calls, records } = spyPorts({
      identifyActor: async () => {
        calls.push("identifyActor");
        return { userId: VIEWER, detail: detailFor("viewer", VIEWER) };
      },
    });
    const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(records[0]!.grants).toEqual({ itinerary: "read", system: "read", ui: "read" });
    // Escalation is impossible, not merely unoffered: nothing to escalate TO.
    if (!admission.ok) throw new Error("refused");
    expect(admission.grant.escalation).toBeNull();
    expect(admission.grant.intents).toBeNull();
    // A viewer resolves to `read-only`, never `withheld`, so they are never
    // offered the escalation tool — rephrasing would recover nothing for them,
    // and neither would escalating.
    expect(records[0]!.tools).not.toContain("request_change_tools");
    expect(records[0]!.tools).not.toContain("AddActivity");
    // ADR-058 decision 9: the minimal read set, and no way to widen it.
    // The two widgets that need no search to feed them (ADR-084 §3).
    expect(records[0]!.tools).toEqual(["read_trip", "read_day", "ask_user", "hand_off"]);
    // **A viewer's unclassified turn is a `question`, not an absence.** No model
    // was asked — there was no write half to withhold — and a turn holding only
    // read tools is a question whatever it sounds like, so it routes to the
    // cheapest slot rather than to a null nobody can price.
    expect(records[0]!.taskClass).toBe("question");
    expect(records[0]!.tier).toBe("cheap");
    expect(calls).not.toContain("classify");
  });

  // **Which stage refused, and why.** This is the half of the record that
  // replaces tracing thirteen steps, and it is why `AiRefusal` carries a stage
  // name at all rather than only a Response.
  it("names the stage that refused, its code and its status", async () => {
    const { ports, records } = spyPorts({
      // The 429 is the ADAPTER's now (`quotaRefusal`, quota.ts), so the port
      // hands the pipeline the Response it renders rather than a reason the
      // kernel would have to know the status for.
      admitQuota: async () => ({
        allowed: false,
        reason: "user",
        response: Response.json({ error: "too many" }, { status: 429 }),
      }),
    });
    await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(records).toHaveLength(1);
    expect(records[0]!.outcome).toBe("refused");
    expect(records[0]!.refusedBy).toBe("admitQuota");
    expect(records[0]!.status).toBe(429);
    // The model was already chosen when the quota refused, and the record says
    // so — a refusal after selection and one before it are different events.
    // The MID slot, because a turn refused before `grantTools` has no task
    // class and therefore no tier: `tier` is null and the id names the
    // fallback rather than implying a routing decision that never happened.
    expect(records[0]!.model).toBe("test/model-mid");
    expect(records[0]!.tier).toBeNull();
    expect(records[0]!.tools).toBeNull();
  });

  it("emits exactly one record per turn, granted or refused", async () => {
    const granted = spyPorts();
    await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports: granted.ports });
    expect(granted.records).toHaveLength(1);

    const refused = spyPorts();
    await evaluateAiGrant({ request: askFor("{"), tripId: TRIP_ID, ports: refused.ports });
    expect(refused.records).toHaveLength(1);
  });
});

describe("the grant a turn holds", () => {
  it("caps the itinerary at read when the classifier read the turn as a question", async () => {
    const { ports } = spyPorts({
      classify: async () => ({ ...CLASSIFIED_AS_WRITE, intent: "question" as const }),
    });
    const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    expect(admission.grant.grants.itinerary).toBe("read");
    // An EDITOR whose turn was withheld, which is not the same sentence as a
    // viewer's — see `ACCESS_LINE` in handleAskRequest.ts.
    expect(admission.grant.posture).toBe("withheld");
    expect(admission.grant.tools.map((tool) => tool.name)).not.toContain("AddActivity");
  });

  // `canSwitch` is the graph's answer, not a copy of the tool's own posture: the
  // registry would offer `switch_persona` to this editor whether or not an edge
  // leaves Schedule. Every real graph has the edge, so the test removes it.
  it("offers switch_persona only where an edge leaves the entry persona under the turn's caps", async () => {
    const offered = async () => {
      const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports: spyPorts().ports });
      if (!admission.ok) throw new Error("not admitted");
      return admission.grant;
    };
    const withEdge = await offered();
    expect(withEdge.tools.map((tool) => tool.name)).toContain("switch_persona");
    expect(Object.keys(withEdge.switches)).toEqual(["discover"]);

    const edges = EDGES as Edge[];
    const all = [...edges];
    edges.splice(0, edges.length, ...all.filter((edge) => edge.via !== "switch_persona"));
    try {
      const without = await offered();
      expect(without.tools.map((tool) => tool.name)).not.toContain("switch_persona");
      expect(without.switches).toEqual({});
    } finally {
      edges.splice(0, edges.length, ...all);
    }
  });

  // A page turn reads the trip and writes the page: `itinerary` capped at
  // `read`, `pages` at `propose`, and the two halves therefore disjoint.
  it("grants a page turn the page tools and no planning write tool", async () => {
    const { ports } = spyPorts();
    const admission = await evaluateAiGrant({
      request: askFor({ ...TRIP_TURN, scope: { kind: "page", pageId: PAGE_ID } }),
      tripId: TRIP_ID,
      ports,
    });

    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    const names = admission.grant.tools.map((tool) => tool.name);
    expect(names).toContain("insert_widget");
    expect(names).not.toContain("RemoveActivity");
    expect(admission.grant.page?.id).toBe(PAGE_ID);
  });

  // M52 decision 18: the chat is read by a tool only a chat-started turn
  // holds. An Ask turn never carries it, escalated or not.
  it("offers read_chat on a turn the chat started, and never on an Ask turn", async () => {
    const tools = async (origin: "chat" | undefined, ports: AdmissionPorts) => {
      const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports, ...(origin ? { origin } : {}) });
      if (!admission.ok) throw new Error(admission.refusal.reason);
      // Schedule holds no place search (M57 part 4): what a switch to Discover
      // would hold is part of what the turn can be offered, and is checked too.
      const { tools, escalation, switches } = admission.grant;
      return [...tools, ...(escalation?.tools ?? []), ...Object.values(switches).flatMap((entry) => [...entry.tools, ...(entry.escalation?.tools ?? [])])].map(
        (tool) => tool.name,
      );
    };
    const asQuestion = () => spyPorts({ classify: async () => ({ ...CLASSIFIED_AS_WRITE, intent: "question" as const }) }).ports;
    const viewer = () =>
      spyPorts({ identifyActor: async () => ({ userId: VIEWER, detail: detailFor("viewer", VIEWER) }) }).ports;

    expect(await tools("chat", spyPorts().ports)).toContain("read_chat");
    expect(await tools("chat", viewer())).toContain("read_chat");
    expect(await tools(undefined, spyPorts().ports)).not.toContain("read_chat");
    expect(await tools(undefined, asQuestion())).not.toContain("read_chat");
    expect(await tools(undefined, viewer())).not.toContain("read_chat");
  });

  // M52 decisions 6 and 13: *near here* means where the plan says the trip is,
  // so the tool that knows it is offered only while the trip is under way, and
  // a planning turn never pays for its schema.
  it("offers find_places_near_now only while the trip is under way", async () => {
    const trip = tripDetailFactory.build(
      { tripId: TRIP_ID, members: [tripMemberFactory.build({ userId: EDITOR, role: "editor" })] },
      { transient: { dayCount: 1, activitiesPerDay: 3, located: true, startDate: "2026-06-10" } },
    );
    const offered = async (at: string | null, classify?: AdmissionPorts["classify"]) => {
      const { ports } = spyPorts({
        identifyActor: async () => ({ userId: EDITOR, detail: trip }),
        ...(classify ? { classify } : {}),
      });
      const admission = await evaluateAiGrant({
        request: askFor(TRIP_TURN),
        tripId: TRIP_ID,
        ports,
        ...(at === null ? {} : { now: (detail: TripDetail) => turnNowOf(detail, null, Date.parse(at)) }),
      });
      if (!admission.ok) throw new Error(admission.refusal.reason);
      // Schedule holds no place search (M57 part 4): what a switch to Discover
      // would hold is part of what the turn can be offered, and is checked too.
      const { tools, escalation, switches } = admission.grant;
      return [...tools, ...(escalation?.tools ?? []), ...Object.values(switches).flatMap((entry) => [...entry.tools, ...(entry.escalation?.tools ?? [])])].map(
        (tool) => tool.name,
      );
    };
    const asQuestion = async () => ({ ...CLASSIFIED_AS_WRITE, intent: "question" as const });

    expect(await offered("2026-06-10T10:30:00Z")).toContain("find_places_near_now");
    expect(await offered("2026-06-10T10:30:00Z", asQuestion)).toContain("find_places_near_now");
    expect(await offered("2026-05-01T10:30:00Z")).not.toContain("find_places_near_now");
    expect(await offered("2026-05-01T10:30:00Z", asQuestion)).not.toContain("find_places_near_now");
    expect(await offered("2026-06-12T10:30:00Z")).not.toContain("find_places_near_now");
    // No clock handed in is no phase known, and the tool stays off.
    expect(await offered(null)).not.toContain("find_places_near_now");
    // `search_places` is offered either way: only *here* is the under-way trip's.
    expect(await offered("2026-05-01T10:30:00Z")).toContain("search_places");
  });

  // `go_to` moves the asker's page through the finish chunk's palette
  // commands, which a chat reply has nowhere to carry: offered there, the
  // thread read "Taking you to Day 3." and nobody's page moved.
  it("offers go_to on an Ask turn, and never on a turn the chat started", async () => {
    const offered = async (origin: "chat" | undefined) => {
      const admission = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports: spyPorts().ports, ...(origin ? { origin } : {}) });
      if (!admission.ok) throw new Error(admission.refusal.reason);
      // Schedule holds no place search (M57 part 4): what a switch to Discover
      // would hold is part of what the turn can be offered, and is checked too.
      const { tools, escalation, switches } = admission.grant;
      return [...tools, ...(escalation?.tools ?? []), ...Object.values(switches).flatMap((entry) => [...entry.tools, ...(entry.escalation?.tools ?? [])])].map(
        (tool) => tool.name,
      );
    };
    expect(await offered(undefined)).toContain("go_to");
    expect(await offered("chat")).not.toContain("go_to");
  });

  // The asker's plan decides what a turn may do: `ai.ask` answers, and only
  // `ai.command` proposes, on the Ask tab as in the chat (Mitchell,
  // 2026-10-23). Escalating lifts the classifier's cap and no other, so a
  // question on that plan must not be offered a way to the change tools either.
  it("holds a turn to answers when the asker's plan has no ai.command, from either door", async () => {
    const answersOnly = (classify?: AdmissionPorts["classify"]) =>
      spyPorts({
        ...(classify ? { classify } : {}),
        selectModel: async () => ({
          outcome: "live",
          models: { cheap: "test/model" as LanguageModel, mid: "test/model" as LanguageModel, strong: "test/model" as LanguageModel },
          classifierModel: "test/classifier" as LanguageModel,
          entitlements: { has: (capability) => capability === "ai.ask", ceilings: NO_CEILINGS, planVersionRef: null },
        }),
      }).ports;
    const chat = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports: answersOnly(), origin: "chat" });
    if (!chat.ok) throw new Error(chat.refusal.reason);
    expect(chat.grant.grants.itinerary).toBe("read");
    expect(chat.grant.tools.map((tool) => tool.name)).not.toContain("AddActivity");

    const asked = answersOnly(async () => ({ ...CLASSIFIED_AS_WRITE, intent: "question" as const }));
    const question = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports: asked, origin: "chat" });
    if (!question.ok) throw new Error(question.refusal.reason);
    expect(question.grant.tools.map((tool) => tool.name)).not.toContain("request_change_tools");
    expect(question.grant.escalation).toBeNull();

    const ask = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports: answersOnly() });
    if (!ask.ok) throw new Error(ask.refusal.reason);
    expect(ask.grant.grants.itinerary).toBe("read");
    expect(ask.grant.tools.map((tool) => tool.name)).not.toContain("AddActivity");
    const askedOnAsk = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports: asked });
    if (!askedOnAsk.ok) throw new Error(askedOnAsk.refusal.reason);
    expect(askedOnAsk.grant.escalation).toBeNull();
  });

  it("refuses a viewer's page turn without reaching a model", async () => {
    const { ports, calls } = spyPorts({
      identifyActor: async () => {
        calls.push("identifyActor");
        return { userId: VIEWER, detail: detailFor("viewer", VIEWER) };
      },
    });
    const admission = await evaluateAiGrant({
      request: askFor({ ...TRIP_TURN, scope: { kind: "page", pageId: PAGE_ID } }),
      tripId: TRIP_ID,
      ports,
    });

    expect(admission.ok).toBe(false);
    if (admission.ok) return;
    expect(admission.refusal.response.status).toBe(403);
    expect(calls).not.toContain("selectModel");
  });

  it("400s a day scope past the end of the trip, before selecting a model", async () => {
    const { ports, calls } = spyPorts();
    const admission = await evaluateAiGrant({
      request: askFor({ ...TRIP_TURN, scope: { kind: "day", dayIndex: 9 } }),
      tripId: TRIP_ID,
      ports,
    });

    expect(admission.ok).toBe(false);
    if (admission.ok) return;
    expect(admission.refusal.stage).toBe("resolveSurface");
    expect(admission.refusal.reason).toBe("this trip has 3 days, so day 10 is out of range");
    expect(calls).toEqual(["identifyActor"]);
  });
});

// ---------------------------------------------------------------------------
// Task class, tier, and the ceilings that make the stage order structural (P5)
// ---------------------------------------------------------------------------

describe("what a turn is for, and which slot answers it", () => {
  // **ADR-058: the surface picks the choices, the classifier picks among
  // them.** A page turn used to be `compose` by construction; it is now
  // classified between the page's two intents, and each gets its own set.
  describe("a page turn's intent", () => {
    const pageTurn = (verdict: "compose" | "question", certainty: "sure" | "unsure" = "sure") => {
      const surfaces: unknown[] = [];
      const spied = spyPorts({
        classify: async (_model, _question, _context, _signal, surface) => {
          surfaces.push(surface);
          return {
            ...CLASSIFIED_AS_WRITE,
            taskClass: verdict,
            intent: verdict === "question" ? ("question" as const) : ("write" as const),
            certainty,
          };
        },
      });
      return { ...spied, surfaces };
    };
    const admit = (ports: AdmissionPorts) =>
      evaluateAiGrant({ request: askFor({ ...TRIP_TURN, scope: { kind: "page", pageId: PAGE_ID } }), tripId: TRIP_ID, ports });

    it("asks the PAGE classifier, and a compose verdict holds the widget tools and no day read", async () => {
      const { ports, records, surfaces } = pageTurn("compose");
      const admission = await admit(ports);

      expect(surfaces).toEqual(["page"]);
      expect(records[0]!.taskClass).toBe("compose");
      expect(records[0]!.tier).toBe("mid");
      if (!admission.ok) throw new Error("refused");
      const names = admission.grant.tools.map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining(["read_trip", "search_widgets", "insert_widget", "switch_intent"]));
      expect(names).not.toContain("read_day");
      expect(names).not.toContain("find_free_time");
      expect(names).not.toContain("search_playbooks");
    });

    it("gives a question verdict the day reads and no insert tool, on the cheap slot", async () => {
      const { ports, records } = pageTurn("question");
      const admission = await admit(ports);

      expect(records[0]!.taskClass).toBe("question");
      expect(records[0]!.tier).toBe("cheap");
      if (!admission.ok) throw new Error("refused");
      const names = admission.grant.tools.map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining(["read_trip", "read_day", "find_free_time", "switch_intent"]));
      expect(names).not.toContain("insert_widget");
      expect(names).not.toContain("insert_text");
      // The page's grant is untouched by the verdict — a question narrows by
      // CLASS, so pivoting back to compose is inside what was admitted.
      expect(admission.grant.grants.pages).toBe("propose");
      expect(admission.grant.intents?.reachable).toEqual(["compose", "question"]);
    });

    it("still narrows on an unsure verdict, because the turn can pivot out of it", async () => {
      const { ports } = pageTurn("compose", "unsure");
      const admission = await admit(ports);
      if (!admission.ok) throw new Error("refused");
      expect(admission.grant.tools.map((tool) => tool.name)).not.toContain("read_day");
    });
  });

  // The classifier's verdict, all the way through to a model id. `plan` answers
  // on the mid slot (M68 decision 11); no class reaches the strong slot any more
  // (decision 15); it is left for a ceiling or an operator's slot map to name.
  it("routes a turn the classifier called plan to the mid slot", async () => {
    const { ports, records } = spyPorts({
      classify: async () => ({ ...CLASSIFIED_AS_WRITE, taskClass: "plan", verdict: '{"result":"plan"}' }),
    });
    await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(records[0]!.taskClass).toBe("plan");
    expect(records[0]!.tier).toBe("mid");
    expect(records[0]!.model).toBe("test/model-mid");
  });

  // The two structural answers, pinned directly, because neither is derivable
  // from the classifier's record — which is null in both cases.
  it("decides the unclassified cases structurally", () => {
    expect(taskClassFor(true, null)).toBe("compose");
    expect(taskClassFor(false, null)).toBe("question");
    // A board verdict on a page is not one of the page's intents: the page's
    // default answers it.
    expect(taskClassFor(true, CLASSIFIED_AS_WRITE)).toBe("compose");
    expect(taskClassFor(false, CLASSIFIED_AS_WRITE)).toBe("edit");
  });

  // #252's review, N3: a page turn never STARTS in an intent its grant cannot
  // reach — it would hold none of that intent's tools.
  it("starts a page turn in the first reachable intent when the verdict is not reachable", () => {
    const composeVerdict = { ...CLASSIFIED_AS_WRITE, taskClass: "compose" as const };
    expect(taskClassFor(true, composeVerdict, ["question"])).toBe("question");
    expect(taskClassFor(true, composeVerdict, ["compose", "question"])).toBe("compose");
  });
});

describe("admission is handed the ceilings selection resolved", () => {
  // **Spec §3b's fourth gap, closed.** `selectModel` has always run before
  // `admitQuota` — a recorded incident forced it — but until P5 `admitQuota`
  // read nothing `selectModel` produced, so the data dependency that makes
  // every other pair's order structural did not exist for this one. It was held
  // by two test assertions and nothing else. This asserts the ARGUMENT, not the
  // order: the order test above cannot tell a coincidence from a dependency.
  it("passes the resolved ceilings into the quota stage", async () => {
    const { ports, admittedCeilings } = spyPorts();
    await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(admittedCeilings).toEqual([NO_CEILINGS]);
  });

  // And the ceilings are the ones the resolver named, not a default the adapter
  // reached for — a settlement metered against different numbers than the
  // admission charge is a silent mis-charge on exactly the accounts M20 bills.
  it("passes whatever the resolver named, unaltered", async () => {
    const ceilings = { perUserRequestsPerDay: 7, perUserStepsPerDay: 70, maxTier: "cheap" as const };
    const { ports, admittedCeilings, records } = spyPorts({
      selectModel: async () => ({
        outcome: "live",
        models: {
          cheap: "test/model-cheap" as LanguageModel,
          mid: "test/model-mid" as LanguageModel,
          strong: "test/model-strong" as LanguageModel,
        },
        classifierModel: "test/classifier" as LanguageModel,
        entitlements: { has: () => true, ceilings, planVersionRef: "plus@v1" },
      }),
    });
    await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: TRIP_ID, ports });

    expect(admittedCeilings).toEqual([ceilings]);
    // And the same resolution caps the tier: `edit` proposes `mid`, the plan
    // permits at most `cheap`, and `cheap` is what the turn gets.
    expect(records[0]!.taskClass).toBe("edit");
    expect(records[0]!.tier).toBe("cheap");
    expect(records[0]!.model).toBe("test/model-cheap");
  });
});

// M45: the account door. The same nine stages decide it — one admission path —
// with no trip for the guard to read: the session answers who is asking, and
// the scope must be the account's own.
describe("an account turn", () => {
  const ACCOUNT_TURN = {
    messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "which city have I been to most?" }] }],
    scope: { kind: "account" },
  };

  function accountPorts() {
    const classifiedOn: (string | undefined)[] = [];
    const spied = spyPorts({
      identifyActor: async (tripId) => {
        spied.calls.push(`identifyActor:${tripId}`);
        return { userId: EDITOR, detail: null };
      },
      classify: async (_model, _question, _context, _signal, surface) => {
        classifiedOn.push(surface);
        return { ...CLASSIFIED_AS_WRITE, taskClass: "question", intent: "question" };
      },
    });
    return { ...spied, classifiedOn };
  }

  it("is granted the four aggregate tools, open_trip and the two widgets, and nothing else, on the session alone", async () => {
    const { ports, calls, records, classifiedOn } = accountPorts();
    const admission = await evaluateAiGrant({ request: askFor(ACCOUNT_TURN), tripId: null, ports });

    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    expect(admission.grant.tools.map((tool) => tool.name)).toEqual([
      "spend_by_category",
      "places_visited",
      "visit_counts",
      "suggest_next_country",
      "open_trip",
      "ask_user",
      "hand_off",
    ]);
    expect(admission.grant).toMatchObject({ surface: "account", posture: "read-only", taskClass: "question", tripId: null });
    // No page to load; the classifier still runs, as the off-topic gate.
    expect(calls).toEqual(["identifyActor:null", "selectModel", "admitQuota"]);
    expect(classifiedOn).toEqual(["account"]);
    expect(records).toMatchObject([{ outcome: "granted", tripId: null, surface: "account" }]);
  });

  it("refuses a trip's scope at the account door, and the account's at a trip's, before a model is chosen", async () => {
    const atAccount = accountPorts();
    const wrongScope = await evaluateAiGrant({ request: askFor(TRIP_TURN), tripId: null, ports: atAccount.ports });
    expect(wrongScope.ok).toBe(false);
    if (wrongScope.ok) return;
    expect(wrongScope.refusal).toMatchObject({ stage: "resolveSurface" });
    expect(wrongScope.refusal.response.status).toBe(400);
    expect(atAccount.calls).toEqual(["identifyActor:null"]);

    const atTrip = spyPorts();
    const accountAtTrip = await evaluateAiGrant({ request: askFor(ACCOUNT_TURN), tripId: TRIP_ID, ports: atTrip.ports });
    expect(accountAtTrip.ok).toBe(false);
    if (accountAtTrip.ok) return;
    expect(accountAtTrip.refusal).toMatchObject({ stage: "resolveSurface" });
    expect(atTrip.calls).toEqual(["identifyActor"]);
  });
});

// PR 427 review round 2, m7: Discover's screen and URL take any number of
// cities and countries, so a scope capped below that turned every question
// on a long search into a 400 while the list was on screen.
describe("a Discover scope", () => {
  it("takes as many cities and countries as the screen can hold", () => {
    const cities = Array.from({ length: 30 }, (_, i) => `City ${i}`);
    const countries = Array.from({ length: 26 * 26 }, (_, i) => String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26)));
    const parsed = AskRequest.safeParse({
      messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "which is the cheapest?" }] }],
      scope: { kind: "playbook", page: { kind: "discover", search: { cities, countries } } },
    });
    expect(parsed.error?.issues[0]?.message).toBeUndefined();
  });

  // The screen sends the sort it shows, and that is `top` until a reader
  // picks another; refusing it refused every question on a default page.
  it("takes the sort the screen shows, top included", () => {
    const parsed = AskRequest.safeParse({
      messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "which is the cheapest?" }] }],
      scope: { kind: "playbook", page: { kind: "discover", search: { sort: "top" } } },
    });
    expect(parsed.error?.issues[0]?.message).toBeUndefined();
  });

  // The schema promises a field the screen leaves out is the route's own
  // default; a client that omits `sort` must read the list the page shows.
  it("defaults the sort to Discover's own, so an omitted sort reads the list on screen", () => {
    const parsed = AskRequest.safeParse({
      messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "which is the cheapest?" }] }],
      scope: { kind: "playbook", page: { kind: "discover", search: {} } },
    });
    const scope = parsed.data?.scope;
    expect(scope?.kind === "playbook" && scope.page.kind === "discover" ? scope.page.search.sort : undefined).toBe(
      DISCOVER_URL_DEFAULTS.sort,
    );
  });
});
