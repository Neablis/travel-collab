// **The eval: the live set, a real model, the real `/ask` pipeline** (M33).
//
//   pnpm --filter web eval                         prints the plan and cost cap, sends NOTHING
//   EVAL_CONFIRM=1 pnpm --filter web eval          every prompt, once (paid; capped at $0.10)
//   EVAL_CONFIRM=1 EVAL_ONLY=q-most-free,q-busiest pnpm --filter web eval
//   EVAL_CONFIRM=1 EVAL_REPEAT=3 EVAL_MAX_USD=0.25 pnpm --filter web eval
// The two whole-trip plan cases are last in the set, so the default $0.10 cap
// skips them. Run them alone, with a cap sized to two plan turns per repeat:
//   EVAL_CONFIRM=1 EVAL_ONLY=w-tokyo-two-weeks,w-tokyo-four-days EVAL_MAX_USD=<n> pnpm --filter web eval
//
// The bake-off (M68 decisions 13 to 18): each tier's candidates from `models.json`
// run over the same cases as the tier's current model, and graded on quality,
// tool-call validity and cost per turn. Never run by a builder; Mitchell approves it.
//   EVAL_BAKEOFF=1 EVAL_CONFIRM=1 EVAL_ONLY=<ids> EVAL_MAX_USD=<n> pnpm --filter web eval
// A free preflight (`preflight.ts`, four OpenRouter GETs) runs first and drops a
// candidate OpenRouter cannot serve; it cannot see routing, only a billed turn can.
// The run is refused ("Nothing was sent.") when a tier that had candidates loses
// all of them in the preflight: its baseline turns would be paid for and its table
// would have nothing to rank. `EVAL_ALLOW_EMPTY_TIER=1` runs the other tiers
// anyway; that tier then gets no table and no winner (it is logged and left out
// of the report). The baseline still plays every case once, since which tier a
// case reaches is only known after it ran.
// `EVAL_TIERS=cheap` (a comma list of cheap, mid; unset runs both, blank is refused) runs one tier's
// bake-off alone: only its candidates are preflighted, planned, run, billed and
// reported, and the plan line names the tiers. A name it does not know refuses the
// run before the preflight ("Nothing was sent."). It cannot spare the baseline:
// the classifier picks a case's tier as the turn runs, so a case named in EVAL_ONLY
// that lands only on mid is still paid for once and is listed as in no table. Name
// cheap-routed cases in EVAL_ONLY to keep that small. A cheap-routed turn that
// escalated keeps its mid steps: they are the same turn, and the cheap table
// counts them as steps above the tier.
//   EVAL_BAKEOFF=1 EVAL_TIERS=cheap EVAL_CONFIRM=1 EVAL_ONLY=<ids> EVAL_MAX_USD=<n> pnpm --filter web eval
// `EVAL_ONLY` is required, so the number of paid turns is always named. The tier's
// current model runs the cases first; a candidate then runs only the cases that
// reached its tier, and the table per tier names the cheapest passing model.
//
// How to compare main and part 4 (M57): the same prompts on both builds.
//   1. git worktree add ../tc-main main, then copy this directory over it:
//      cp -r apps/web/src/server/ai/eval/. ../tc-main/apps/web/src/server/ai/eval/
//      (main has no personas in its ledger, so the persona checks say nothing there).
//   2. In each worktree: EVAL_CONFIRM=1 EVAL_REPEAT=3 EVAL_MAX_USD=0.50 \
//      EVAL_ONLY=<the same ids> pnpm --filter web eval
//   3. jq ".summary" on each run's apps/web/eval-results/*.json, and per prompt:
//      jq '[.rows[] | {id, run, in: .inputTokens, out: .outputTokens, usd: .microUsd, steps}]'
//   Tokens and cost both include the classifier call, and `summary.counts` is
//   the n behind each mean; compare only means over similar n.
//
// What is real: admission, the intent classifier, tier selection on
// production's models (`models.json`, see `vitest.eval.config.ts`), every tool,
// the proposal builder and a migrated Postgres holding the seeded Japan trip.
// What is not: place search, which answers from a fixed stub at its port, so a
// turn that searches gets a place without a LocationIQ key or a paid lookup;
// and auth, mocked as the integration lane mocks it; and the clock. Every turn
// starts at the same instant, 12:30 in Tokyo on the run's date
// (`evalInstant`), so a day-of prompt meets the same hour of its trip whenever
// the run is started. Only `Date`'s origin is moved (`evalClock.ts`): it runs
// at real speed from there, so timers, fetch, deadlines and every duration and
// latency are real milliseconds; only the instants it reads are shifted.
//
// No model is injected into `handleAskRequest`. That is the point of this
// lane, and the difference from `replay.int.test.ts`, which replays a
// recording to test the code around a model. This tests the model on our code.
//
// A prompt with `"surface": "account"` (M45) is asked at the account door,
// `handleBeyondTripAskRequest`, by a fresh account holding `ACCOUNT_TRIPS` — its
// own, so the Japan trips every other prompt seeds are not counted among them.
// One with `"surface": "playbook"` (M45 D9) is asked at the same door on a
// playbook day's page: the Japan trip's first day, published by the eval
// actor, asked about by a fresh account whose own copy of the trip is "Kyoto".
// One with `"surface": "chat"` (M52) is an `@assistant` in the seeded trip's
// chat: its `chat` messages and then its own are posted there, and the turn
// runs as the chat route runs it, offered `read_chat`.
//
// It writes a JSON report to `eval-results/` (git-ignored) and prints one line
// per check. A failed check fails the run, so a regression is a red exit code.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { japanTripCommands } from "@tc/fixtures";
import { AskStreamMetadata, BatchableCommand, type TripDetail } from "@tc/contracts";
import { tripNow } from "@tc/pages";
import { executeTripCommand, executeTripCommandBatch } from "@/server/planning/commands";
import { serverConfig } from "@/server/platform/config";
import { db } from "@/server/db/client";
import { rateLimitCounters } from "@/server/db/schema";
import { writeTravelling } from "@/server/access/members";
import type { AskAnalyticsRecord } from "@/server/assistant/askAnalytics";
import type { TurnLedger } from "@/server/assistant/ledger";
import { accountExpectationFor, expectationFor, playbookExpectationFor, type SeededAccountTrip } from "./cases";
import { saveDay, setSavedDayVisibility } from "@/server/library/savedDays";
import { postMessage } from "@/server/chat/messages";
import { listSuggestionChanges } from "@/server/suggestions/list";
import type { TurnOrigin } from "@/server/assistant/defineTool";
import { endedIn, grade, invalidCallsOf, type EvalPersonaStep, navigatedTo, retractedText, reviewedChanges, textBeforeToolCall, toolCallValidity, visibleText, type EvalCheck, type EvalTurn } from "./grade";
import { bakeOffErrorsOf, bakeOffReport, bakeOffResult, bakeOffTable, bakeOffTurnFailed, bakeOffTurnOf, canStartTurn, classifierSpendOf, capMicroUsdFrom, turnReserveMicroUsd, dollars, summariseRows, turnSpend, turnTokens, unpricedModels, type BakeOffTurn, type TurnSpend } from "./spend";
import { ACCOUNT_TRIPS, TOKYO_EMPTY_DAYS, accountTripCommands, kyotoTripCommands, evalInstant, japanTodayStart, longTripCommands, phaseFor, planningStart, tokyoEmptyCommands, type EvalTripName } from "./trips";
import { pinClock, type EvalClock } from "./evalClock";
import { withCandidateModels } from "./candidateConfig";
import { preflightCandidates, type PreflightReport } from "./preflight";
import { bakeOffTiersFrom, type BakeOffTier } from "./bakeOffTiers";
import { evalRouting, routingKey } from "./pinnedRouting";

const ACTOR_ID = "eval-actor";

// Who the session says is asking: the eval actor, or an account prompt's own.
const session = vi.hoisted(() => ({ userId: "eval-actor" }));
vi.mock("@/server/identity/auth", () => ({ auth: async () => ({ user: { id: session.userId } }) }));

// Place search answers from a stub at its port (`placeStub.ts`, which says
// what it must and must not do to stay out of the grade).
vi.mock("@/server/ai/assistantPorts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/ai/assistantPorts")>();
  const { stubPlaceSearch } = await import("./placeStub");
  return { ...actual, placeSearchPort: { search: async (input: Parameters<typeof stubPlaceSearch>[0]) => stubPlaceSearch(input) } };
});

// The intent classifier, through the one set of pins the bake-off sets (`pinnedRouting.ts`): a
// candidate's turn replays the baseline's classification of the same case and run. Unset (the
// live set, and every baseline turn) it calls production's classifier exactly as admission would.
vi.mock("@/server/ai/admissionPorts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/ai/admissionPorts")>();
  const { evalRouting: pins } = await import("./pinnedRouting");
  const classify: typeof actual.admissionPorts.classify = (...args) => pins.classify(() => actual.admissionPorts.classify(...args));
  return { ...actual, admissionPorts: { ...actual.admissionPorts, classify } };
});

const { handleBeyondTripAskRequest, handleAskRequest } = await import("@/server/ai/handleAskRequest");
const { upsertUser } = await import("@/server/identity/users");
const { issueGrant } = await import("@/server/entitlements/grants");
const { addNonTraveller } = await import("./seedMembers");

interface LivePrompt {
  id: string;
  intent: "change" | "question" | "off-topic";
  text: string;
  /** The trip it runs on (`trips.ts`); absent, the seeded Japan trip. */
  trip?: EvalTripName;
  /** `account`: asked at the account door, across `ACCOUNT_TRIPS` (M45); `playbook`: on a published day's page (D9); `chat`: an `@assistant` in the trip chat (M52). */
  surface?: "account" | "playbook" | "chat";
  /** On a `chat` prompt, what was said before it, oldest first. */
  chat?: string[];
  /** Asked from a day's page, `day` 1-based (the Kyoto retro); absent, from the trip's Ask tab. */
  scope?: { kind: "day"; day: number };
}

const liveSet = JSON.parse(readFileSync(join(import.meta.dirname, "live-set.json"), "utf8")) as {
  prompts: LivePrompt[];
};
const only = (process.env.EVAL_ONLY ?? "").split(",").map((id) => id.trim()).filter(Boolean);
const repeat = Math.max(1, Number(process.env.EVAL_REPEAT ?? "1") || 1);
const prompts = liveSet.prompts.filter((prompt) => only.length === 0 || only.includes(prompt.id));

// **A run spends money, so it says so before it starts and stops at a cap**
// (Mitchell, 2026-10-05: "we spent .25$ testing, we should be really clear
// when we are running eval loops"). Without EVAL_CONFIRM=1 nothing is sent: the
// run prints its plan and fails. EVAL_MAX_USD caps it (default $0.10): once the
// turns so far have spent that, the rest are skipped, not run. A configured
// model with no rate is refused, because a run cannot cap what it cannot price.
const confirmed = process.env.EVAL_CONFIRM === "1";
// Null when EVAL_MAX_USD is not a number: refused in beforeAll, never read as "no cap".
const capMicroUsd = capMicroUsdFrom(process.env.EVAL_MAX_USD);
// The bake-off (M68): `EVAL_BAKEOFF=1`. The tiers' current models and their candidates, from `models.json`.
const bakeOff = process.env.EVAL_BAKEOFF === "1";
// `EVAL_TIERS` narrows it to some tiers (`bakeOffTiers.ts`); a bad list is refused in beforeAll, and reads as no tier until then.
const tierSelection = bakeOffTiersFrom(process.env.EVAL_TIERS);
const tiersNamed = process.env.EVAL_TIERS !== undefined;
const bakeOffTiers: readonly BakeOffTier[] = tierSelection.ok ? tierSelection.tiers : [];
const modelsFile = JSON.parse(readFileSync(join(import.meta.dirname, "models.json"), "utf8")) as {
  tiers: Record<string, { model: string | null }>;
  candidates: Record<string, string[]>;
};
// The candidates the preflight let through; unset until it has run, and then it is the only list a tier's candidates are read from.
let preflightReport: PreflightReport | undefined;
const candidatesOf = (tier: BakeOffTier): string[] => preflightReport?.survivors[tier] ?? modelsFile.candidates[tier] ?? [];
const configuredModels = [
  process.env.AI_MODEL_CHEAP,
  process.env.AI_MODEL_MID,
  process.env.AI_MODEL_STRONG,
  process.env.AI_CLASSIFIER_MODEL,
  ...(bakeOff ? bakeOffTiers.flatMap(candidatesOf) : []),
].filter((model): model is string => typeof model === "string" && model.length > 0);
const unpriced = unpricedModels(configuredModels, new Date());
const plan =
  `eval plan: ${prompts.length} prompt(s) x ${repeat} = ${prompts.length * repeat} paid turn(s)${bakeOff ? ` on each tier's current model, then each candidate of ${tierSelection.ok ? `tier(s) ${bakeOffTiers.join(", ")}${tiersNamed ? " (EVAL_TIERS)" : ""}` : `no tier (EVAL_TIERS=${process.env.EVAL_TIERS} is invalid)`} again on the turns that reached its tier (${bakeOffTiers.map((tier) => `${tier}: ${candidatesOf(tier).length}`).join(", ")})` : ""}, ` +
  `cap ${capMicroUsd === null ? `invalid (EVAL_MAX_USD=${process.env.EVAL_MAX_USD})` : dollars(capMicroUsd)}, models ${[...new Set(configuredModels)].join(", ")}`;
// An estimated turn (a part reported no usage) is in `spentMicroUsd` at its
// estimate, so the cap counts it (KI-2026-10-13-c); `estimatedTurns` says how
// many such guesses the total holds.
let spentMicroUsd = 0;
let unpricedTurns = 0;
let estimatedTurns = 0;
// Bake-off turns that threw (each charged a reserve against the cap), and the baseline's, which no table holds.
let failedTurns = 0;
/** What the intent classifier cost over the bake-off's baseline turns, on production's model; a candidate's turn replays the baseline's classification and calls it not at all (`pinnedRouting.ts`). Charged to no candidate (`classifierSpendOf`). */
let bakeOffClassifierMicroUsd: number | null = 0;
const failedBaselineTurns: string[] = [];

// Read from the real clock as the run loads, before `Date` is pinned. The
// report carries both, since the pinned instant says nothing of when it ran.
const startedAt = Date.now();
const pinnedAt = evalInstant(startedAt);
let clock: EvalClock | undefined;

/**
 * A fresh copy of the trip `prompt` runs on, through the real command path:
 * the Japan demo trip as db:seed builds it, or a named one from `trips.ts`.
 */
async function seedTripFor(prompt: LivePrompt): Promise<{ tripId: string; detail: TripDetail }> {
  const tripId = randomUUID();
  const tokyoDays = prompt.trip !== undefined && prompt.trip in TOKYO_EMPTY_DAYS ? TOKYO_EMPTY_DAYS[prompt.trip as keyof typeof TOKYO_EMPTY_DAYS] : undefined;
  const kyoto = prompt.trip === "kyoto-14-started" || prompt.trip === "kyoto-14-planned" ? prompt.trip : undefined;
  const name =
    prompt.trip === "long-100" ? "100 days in Japan (eval)" : tokyoDays !== undefined ? "Tokyo with kids (eval)" : kyoto !== undefined ? "Slow family Kyoto (eval)" : "Japan (eval)";
  const created = await executeTripCommand({ type: "CreateTrip", tripId, name }, ACTOR_ID);
  if (!created.ok) throw new Error(`seed: ${created.error.message}`);
  // `Date` is pinned to the turn's start here, so both dates follow the run.
  const commands =
    tokyoDays !== undefined
      ? tokyoEmptyCommands(tripId, planningStart(Date.now()), tokyoDays)
      : kyoto !== undefined
      ? kyotoTripCommands(tripId, kyoto, planningStart(Date.now()))
      : prompt.trip === "long-100"
      ? longTripCommands(tripId, planningStart(Date.now()))
      : japanTripCommands(tripId, { startDate: prompt.trip === "today" ? japanTodayStart(Date.now()) : planningStart(Date.now()) });
  const seeded = await executeTripCommandBatch(commands, ACTOR_ID);
  if (!seeded.ok) throw new Error(`seed: ${seeded.error.message}`);
  // Every stop is in Japan, so Tokyo's clock is each day's own.
  const phase = tripNow(seeded.detail, null, { at: Date.now(), deviceZone: "Asia/Tokyo" }).phase;
  if (phase !== phaseFor(prompt.trip)) {
    throw new Error(`seed: ${prompt.id}'s trip is ${phase} as its turn starts; its case is written for one ${phaseFor(prompt.trip)}`);
  }
  // A member who is not travelling, as the demo has Kenji, so a split over the
  // travellers and one over the members differ (KI-2026-10-05-j). Every trip
  // prompt's baseline moved with this on 2026-10-24: say so in the next run's record.
  return { tripId, detail: await addNonTraveller(tripId, ACTOR_ID, seeded.detail) };
}

/** The eval actor's grant, so every account is on the same plan and tiers. */
async function enrol(userId: string): Promise<void> {
  await upsertUser({ id: userId, email: null, name: null, image: null });
  await issueGrant({ userId, planId: "premium", planVersion: 1, source: "admin", grantedBy: "eval", expiresAt: null });
}

/**
 * A fresh account holding the account trips, through the real command path,
 * with the one it is not travelling on marked so as the app marks it.
 */
async function seedAccount(): Promise<{ userId: string; seeded: SeededAccountTrip[] }> {
  const userId = `eval-account-${randomUUID()}`;
  await enrol(userId);
  const seeded: SeededAccountTrip[] = [];
  for (const trip of ACCOUNT_TRIPS) {
    const tripId = randomUUID();
    const created = await executeTripCommand({ type: "CreateTrip", tripId, name: trip.name }, userId);
    if (!created.ok) throw new Error(`seed: ${created.error.message}`);
    const built = await executeTripCommandBatch(accountTripCommands(tripId, trip, planningStart(Date.now())), userId);
    if (!built.ok) throw new Error(`seed: ${built.error.message}`);
    if (!trip.travelling) {
      await writeTravelling(db, { tripId, userId, travelling: false, updatedBy: userId, now: new Date().toISOString() });
    }
    seeded.push({ detail: built.detail, travelling: trip.travelling });
  }
  return { userId, seeded };
}

/**
 * A published playbook day and an account to ask about it (M45 D9): the
 * Japan trip's first day, kept and published by the eval actor, so the asker
 * reads a stranger's day; and the asker's own copy of the trip, named "Kyoto",
 * for the add-to-trip prompt to name.
 */
async function seedPlaybook(): Promise<{ userId: string; savedDayId: string; stopTitles: string[] }> {
  const { detail } = await seedTripFor({ id: "playbook-source", intent: "question", text: "" });
  const kept = await saveDay({ name: "A day in Kyoto", dayIds: [detail.days[0]!.dayId], dateAnchors: "strip" }, detail, ACTOR_ID);
  if (!kept.ok) throw new Error(`seed: ${kept.error.message}`);
  const published = await setSavedDayVisibility(kept.value.savedDayId, ACTOR_ID, "public");
  if (published === null) throw new Error("seed: the playbook day did not publish");
  const userId = `eval-playbook-${randomUUID()}`;
  await enrol(userId);
  const tripId = randomUUID();
  const created = await executeTripCommand({ type: "CreateTrip", tripId, name: "Kyoto" }, userId);
  if (!created.ok) throw new Error(`seed: ${created.error.message}`);
  const built = await executeTripCommandBatch(japanTripCommands(tripId, { startDate: planningStart(Date.now()) }), userId);
  if (!built.ok) throw new Error(`seed: ${built.error.message}`);
  return { userId, savedDayId: kept.value.savedDayId, stopTitles: kept.value.stops.map((stop) => stop.title) };
}

/**
 * The persona each step ran as, read from the ledger; undefined where the build
 * records none (main), so the persona checks say nothing there instead of
 * failing for a field that does not exist.
 */
function personaPathOf(ledger: TurnLedger | undefined): EvalPersonaStep[] | undefined {
  const steps = ledger?.stepSpend as readonly { persona?: EvalPersonaStep["persona"]; fromPersona?: EvalPersonaStep["fromPersona"]; edgeKind?: string | null }[] | undefined;
  if (steps === undefined) return undefined;
  // `entryPersona` is on every personas-build ledger and absent on main: with it, no steps is a turn that never reached the agent.
  if (steps.length === 0) return (ledger?.cost as { entryPersona?: unknown } | undefined)?.entryPersona === undefined ? undefined : [];
  if (steps.some((step) => step.persona === undefined)) return undefined;
  return steps.map((step) => ({ persona: step.persona!, fromPersona: step.fromPersona ?? null, edgeKind: step.edgeKind ?? null }));
}

/**
 * Every command a turn put up for review, wherever it went: the card's, or the
 * stored suggestion's (ADR-067, the shape a plan turn of many changes takes).
 * Empty when it proposed nothing.
 */
async function proposedCommands(chunks: readonly Record<string, unknown>[], tripId: string): Promise<BatchableCommand[]> {
  for (const chunk of chunks) {
    const parsed = AskStreamMetadata.safeParse(chunk.messageMetadata);
    if (!parsed.success) continue;
    if ("proposal" in parsed.data) return parsed.data.proposal.commands;
    if ("suggested" in parsed.data) {
      const { suggestionId } = parsed.data.suggested;
      const listed = await listSuggestionChanges(tripId, ACTOR_ID);
      if (!listed.ok) throw new Error(`reading the stored suggestion back: ${listed.error.message}`);
      return listed.value.changes.filter((change) => change.suggestionId === suggestionId).flatMap((change) => BatchableCommand.array().parse(change.commands));
    }
  }
  return [];
}

function chunksOf(body: string): Record<string, unknown>[] {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .flatMap((line) => {
      try {
        return [JSON.parse(line.slice("data: ".length)) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

async function runTurn(
  prompt: LivePrompt,
  /** The trip it is asked on, or null at the door about no one trip. */
  tripId: string | null,
  /** At that door, the scope: the account's unless a playbook page is named. */
  beyondTrip: { kind: "account" } | { kind: "playbook"; page: { kind: "day"; savedDayId: string } } = { kind: "account" },
  /** On a trip, where the turn was asked: the Ask tab, or the trip chat. */
  origin: TurnOrigin = "ask",
  /** The trip as seeded, for a plan case, whose commands are graded on it (`EvalTurn.plan`). */
  before?: TripDetail,
): Promise<EvalTurn & { stepDurationsMs: (number | null)[]; providers: (string | null)[]; generationIds: (string | null)[]; spend: TurnSpend; toolCallOutcomes: TurnLedger["toolCalls"]; tiersUsed: string[]; tokens: ReturnType<typeof turnTokens>; ledger: TurnLedger | undefined }> {
  // Keyed by actor, and every turn here is the same actor (see replay.int.test.ts).
  await db.delete(rateLimitCounters);
  const records: AskAnalyticsRecord[] = [];
  // The ledger rides beside the record: where a slow turn's time went is its
  // per-step durations (M32), which the record does not carry.
  const ledgers: TurnLedger[] = [];
  const request = new Request(tripId === null ? "http://eval/api/ask" : `http://eval/api/trips/${tripId}/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: prompt.text }] }],
      scope: tripId === null ? beyondTrip : prompt.scope !== undefined ? { kind: "day", dayIndex: prompt.scope.day - 1 } : { kind: "trip" },
    }),
  });
  const sink = (record: AskAnalyticsRecord, ledger?: TurnLedger) => {
    records.push(record);
    if (ledger) ledgers.push(ledger);
  };
  const response =
    tripId === null
      ? await handleBeyondTripAskRequest(request, undefined, sink)
      : await handleAskRequest(request, tripId, undefined, sink, undefined, undefined, origin);
  const body = await response.text();
  const record = records[0];
  if (record === undefined) {
    throw new Error(`no ai.ask record: HTTP ${response.status} ${body.slice(0, 300)}`);
  }
  const chunks = chunksOf(body);
  return {
    record,
    text: visibleText(chunks),
    // A card's commands or a stored suggestion's changes (ADR-067).
    proposalCommands: reviewedChanges(chunks),
    textBeforeToolCall: textBeforeToolCall(chunks),
    retracted: retractedText(chunks),
    navigations: navigatedTo(chunks),
    widget: endedIn(chunks),
    personaPath: personaPathOf(ledgers[0]),
    ...(before !== undefined && tripId !== null ? { plan: { before, commands: await proposedCommands(chunks, tripId) } } : {}),
    stepDurationsMs: ledgers[0]?.stepSpend.map((step) => step.durationMs) ?? [],
    providers: ledgers[0]?.stepSpend.map((step) => step.provider) ?? [],
    generationIds: ledgers[0]?.stepSpend.map((step) => step.gatewayGenerationId) ?? [],
    toolCallOutcomes: ledgers[0]?.toolCalls ?? [],
    tiersUsed: [...new Set(ledgers[0]?.stepSpend.flatMap((step) => (step.tier === null ? [] : [step.tier])) ?? [])],
    tokens: turnTokens(record.usage, ledgers[0]),
    ledger: ledgers[0],
    spend: ledgers[0] ? turnSpend(ledgers[0], new Date()) : { microUsd: null, estimated: ["no ledger was written for the turn"] },
  };
}

interface RunRow {
  id: string;
  run: number;
  model: string;
  steps: number;
  toolCalls: string[];
  latencyMs: number;
  /** Each agent step's wall time (M32): the model's, plus that step's tool calls. */
  stepDurationsMs: (number | null)[];
  /** Which Gateway provider served each step, and its generation id (the billed cost is looked up by it). */
  providers: (string | null)[];
  generationIds: (string | null)[];
  inputTokens: number | null;
  outputTokens: number | null;
  answer: string;
  /** What the cap counted for the turn; null where a model had no rate. */
  microUsd: number | null;
  /** Each part that reported no usage and was charged an estimate (KI-2026-10-13-c). Empty when all were measured. */
  costEstimated: string[];
  /** Text that streamed and was taken back (KI-2026-10-12-h). Reported, never failed. */
  retracted: { parts: number; chars: number };
  /** The persona each step ran as; null on a build with no personas (main). */
  personaPath: readonly EvalPersonaStep[] | null;
  /** Persona changes the turn made (steps that crossed to another persona); null where no path was read. */
  switches: number | null;
  checks: EvalCheck[];
}

const rows: RunRow[] = [];
/** Each tier's bake-off table, once the run has built it. */
const bakeOffTables: ReturnType<typeof bakeOffTable>[] = [];

beforeAll(async () => {
  console.log(plan);
  if (capMicroUsd === null) {
    throw new Error(`EVAL_MAX_USD must be a non-negative number of dollars, got "${process.env.EVAL_MAX_USD}". Nothing was sent.`);
  }
  if (!tierSelection.ok) throw new Error(tierSelection.error);
  if (tiersNamed && !bakeOff) {
    throw new Error("EVAL_TIERS chooses the bake-off's tiers, and this is not a bake-off (EVAL_BAKEOFF=1): the live set runs on production's models, whatever tier a case reaches. Nothing was sent.");
  }
  if (bakeOff) {
    // The default cap ($0.10) is under one turn's reserve, so without this the run starts no turn and skips silently.
    // Mid stays in it under EVAL_TIERS=cheap: a baseline turn can still be routed to mid, and it is paid for.
    const reserve = turnReserveMicroUsd([serverConfig.aiModelTiers.cheap, serverConfig.aiModelTiers.mid, serverConfig.aiClassifierModel], new Date());
    if (capMicroUsd < reserve) {
      throw new Error(`EVAL_MAX_USD ${dollars(capMicroUsd)} is below one turn's reserve of ${dollars(reserve)} (a candidate's own rate may raise it), so no turn would start. Set EVAL_MAX_USD to at least ${dollars(reserve)}, in practice several times that. Nothing was sent.`);
    }
  }
  if (bakeOff && only.length === 0) {
    throw new Error("EVAL_BAKEOFF=1 needs EVAL_ONLY=<case ids>: a bake-off runs every case once per candidate, so name the cases. Nothing was sent.");
  }
  if (bakeOff && serverConfig.openrouterApiKey === "") {
    throw new Error("EVAL_BAKEOFF=1 needs OPENROUTER_EVAL_KEY: the candidates are served by OpenRouter. Nothing was sent.");
  }
  if (bakeOff) {
    // Free GETs only, before the confirm gate, so it can be read before anything is paid for: a candidate
    // OpenRouter cannot serve is dropped here, and a key with less left than the cap refuses the run (preflight.ts).
    preflightReport = await preflightCandidates({
      fetch: (url, init) => fetch(url, init),
      apiKey: serverConfig.openrouterApiKey,
      candidates: Object.fromEntries(bakeOffTiers.map((tier) => [tier, modelsFile.candidates[tier] ?? []])),
      allowEmptyTier: process.env.EVAL_ALLOW_EMPTY_TIER === "1",
      budgetUsd: capMicroUsd / 1_000_000,
    });
    console.log(preflightReport.lines.join("\n"));
    // The plan line above was built before the preflight, so it counts candidates that were just dropped.
    console.log(`eval plan, after the preflight: ${bakeOffTiers.map((tier) => `${tier}: ${candidatesOf(tier).length}`).join(", ")} candidate(s) will run`);
  }
  if (!confirmed) {
    throw new Error(`${plan}\nNothing was sent. Set EVAL_CONFIRM=1 to spend it (and EVAL_MAX_USD to change the cap).`);
  }
  if (unpriced.length > 0 && process.env.EVAL_ALLOW_UNPRICED !== "1") {
    throw new Error(`No rate in modelRates.ts for ${unpriced.join(", ")}, so this run's spend cannot be capped. Add the rate, or set EVAL_ALLOW_UNPRICED=1.`);
  }
  clock = pinClock();
  clock.startTurnAt(pinnedAt);
  await enrol(ACTOR_ID);
});

/** The plan cases' per-turn means (M68 part 8), by the same summary as the whole run's; no line when none ran. */
function planTurnLine(): string[] {
  const plans = rows.filter((row) => row.id.startsWith("w-"));
  if (plans.length === 0) return [];
  const mean = summariseRows(plans);
  return [
    `plan cases per turn (n = ${plans.length}): ${mean.meanSteps ?? "?"} steps, ${mean.meanInputTokens ?? "?"} in, ${mean.meanOutputTokens ?? "?"} out, ${mean.meanMicroUsd === null ? "?" : dollars(mean.meanMicroUsd)}`,
  ];
}

afterAll(() => {
  // Vitest runs afterAll even when beforeAll threw, so a refused run (unconfirmed, a bad cap, the preflight) wrote
  // an empty report and printed "spent $0" under "Nothing was sent." (PR 868 review). The clock is pinned only once
  // every gate has passed.
  if (!confirmed || clock === undefined) return;
  // The report is named for when the run really happened.
  clock.restore();
  const finishedAt = Date.now();
  const dir = join(import.meta.dirname, "../../../../eval-results");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${new Date(finishedAt).toISOString().replace(/[:.]/g, "-")}.json`);
  const models = {
    cheap: process.env.AI_MODEL_CHEAP,
    mid: process.env.AI_MODEL_MID,
    strong: process.env.AI_MODEL_STRONG,
    classifier: process.env.AI_CLASSIFIER_MODEL,
  };
  const clockReport = {
    pinnedAt: new Date(pinnedAt).toISOString(),
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
  };
  // Per-turn means over the whole run: two runs (main, then a branch) over the
  // same prompts compare on this block, and per prompt on `rows`.
  const summary = summariseRows(rows);
  const personas = rows.some((row) => row.personaPath !== null);
  const preflight = preflightReport === undefined ? undefined : { limit: preflightReport.limit, remaining: preflightReport.remaining, survivors: preflightReport.survivors, dropped: preflightReport.dropped };
  writeFileSync(file, `${JSON.stringify({ models, repeat, personas, summary, preflight, bakeOffTiers: bakeOff ? bakeOffTiers : undefined, bakeOffTables, routingReplayed: bakeOff ? evalRouting.replayed : undefined, spentMicroUsd, bakeOffClassifierMicroUsd, estimatedTurns, unpricedTurns, failedTurns, failedBaselineTurns, rows, ...clockReport }, null, 2)}\n`);
  const failed = rows.flatMap((row) => row.checks.filter((check) => !check.pass).map((check) => `${row.id}#${row.run}: ${check.name}`));
  console.log(
    [
      "",
      `eval: ${rows.length} turns, ${rows.reduce((n, row) => n + row.checks.length, 0)} checks, ${failed.length} failed`,
      `models: ${JSON.stringify(models)}`,
      `clock: every turn started at ${clockReport.pinnedAt} (12:30 JST); the run really ran ${clockReport.startedAt} to ${clockReport.finishedAt}`,
      `retracted: ${rows.reduce((n, row) => n + row.retracted.parts, 0)} text parts, ${rows.reduce((n, row) => n + row.retracted.chars, 0)} chars, across ${rows.filter((row) => row.retracted.parts > 0).length} turns (KI-2026-10-12-h; not a failure)`,
      `per turn (tokens and cost both include the classifier call; n = turns behind each mean): ${summary.meanInputTokens ?? "?"} in (n=${summary.counts.inputTokens}), ${summary.meanOutputTokens ?? "?"} out (n=${summary.counts.outputTokens}), ${summary.meanSteps ?? "?"} steps (n=${summary.counts.steps}), ${summary.meanMicroUsd === null ? "?" : dollars(summary.meanMicroUsd)} (n=${summary.counts.microUsd}); persona path ${personas ? `read, ${rows.reduce((n, row) => n + (row.switches ?? 0), 0)} switch(es)` : "not read (no personas in this build), persona checks skipped"}`,
      ...planTurnLine(),
      ...(preflightReport?.dropped ?? []).map((entry) => `  preflight dropped ${entry.model} (${entry.tier}): ${entry.reason}`),
      ...bakeOffTables.flatMap(bakeOffReport),
      ...(bakeOffTables.length > 0
        ? [
            `  classifier, called on production's model for the baseline's turns only and charged to no candidate: ${bakeOffClassifierMicroUsd === null ? "unpriced" : dollars(bakeOffClassifierMicroUsd)}`,
            `  routing pinned: ${evalRouting.replayed} candidate turn(s) replayed the baseline's classification of the same case and run, with no classifier call`,
          ]
        : []),
      `spent: ${dollars(spentMicroUsd)} of a ${capMicroUsd === null ? "invalid" : dollars(capMicroUsd)} cap${estimatedTurns > 0 ? `, ${estimatedTurns} turn(s) of it estimated` : ""}${unpricedTurns > 0 ? ` (+ ${unpricedTurns} unpriced turn(s))` : ""}${failedTurns > 0 ? `; ${failedTurns} turn(s) threw, each charged a reserve` : ""}`,
      ...failedBaselineTurns.map((turn) => `  baseline turn failed, in no table: ${turn}`),
      ...rows.map(
        (row) =>
          `  ${row.checks.every((check) => check.pass) ? "PASS" : "FAIL"} ${row.id}#${row.run}  ${row.model}  ${row.steps} steps  ` +
          `${row.toolCalls.length} calls  ${(row.latencyMs / 1000).toFixed(1)}s ` +
          `[${row.stepDurationsMs.map((ms) => (ms === null ? "?" : (ms / 1000).toFixed(1))).join(" + ")}]  ${row.inputTokens ?? "?"} in  via ${[...new Set(row.providers)].join(",") || "?"}` +
          `  retracted ${row.retracted.parts}/${row.retracted.chars}ch`,
      ),
      `report: ${file}`,
    ].join("\n"),
  );
});

/** One prompt, seeded and asked as its surface asks it, with the expectation it is graded on. */
async function playCase(prompt: LivePrompt): Promise<{ turn: Awaited<ReturnType<typeof runTurn>>; expected: ReturnType<typeof expectationFor> }> {
  // Back to the pinned instant: a turn late in a long run would otherwise meet a later hour of the day.
  clock!.startTurnAt(pinnedAt);
  let turn: Awaited<ReturnType<typeof runTurn>>;
  let expected;
  if (prompt.surface === "account") {
    const { userId, seeded } = await seedAccount();
    session.userId = userId;
    try {
      turn = await runTurn(prompt, null);
    } finally {
      session.userId = ACTOR_ID;
    }
    expected = accountExpectationFor(prompt.id, seeded, userId);
  } else if (prompt.surface === "playbook") {
    const { userId, savedDayId, stopTitles } = await seedPlaybook();
    session.userId = userId;
    try {
      turn = await runTurn(prompt, null, { kind: "playbook", page: { kind: "day", savedDayId } });
    } finally {
      session.userId = ACTOR_ID;
    }
    expected = playbookExpectationFor(prompt.id, stopTitles);
  } else if (prompt.surface === "chat") {
    const { tripId, detail } = await seedTripFor(prompt);
    for (const body of [...(prompt.chat ?? []), prompt.text]) await postMessage(tripId, ACTOR_ID, { body });
    turn = await runTurn(prompt, tripId, undefined, "chat");
    expected = expectationFor(prompt.id, detail);
  } else {
    const { tripId, detail } = await seedTripFor(prompt);
    // Only a case graded on the trip it leaves reads its proposal back: a plan
    // (`w-`), or an edit graded that way (`e-`, the Kyoto retro). Every other
    // trip prompt would parse a stored suggestion it never graded, and print a
    // plan line.
    turn = await runTurn(prompt, tripId, undefined, "ask", /^[we]-/.test(prompt.id) ? detail : undefined);
    expected = expectationFor(prompt.id, detail);
  }
  return { turn, expected };
}

// Vitest skips a file's `beforeAll` when every test in it is skipped, so without
// this one free test an unconfirmed run printed nothing and passed: no plan, no
// preflight, no "Nothing was sent." (PR 868 review). It sends nothing itself.
describe.runIf(!confirmed)("the plan, before anything is paid for", () => {
  it("is printed, with the bake-off's free preflight, and the run refused in beforeAll", () => {});
});

describe.skipIf(!confirmed || bakeOff)("the live set, on production's models", () => {
  for (const prompt of prompts) {
    for (let run = 1; run <= repeat; run += 1) {
      it(`${prompt.id}#${run}: ${prompt.text}`, async (context) => {
        if (capMicroUsd === null || spentMicroUsd >= capMicroUsd) {
          console.log(`    skipped: the run has spent ${dollars(spentMicroUsd)}, its cap is ${capMicroUsd === null ? "invalid" : dollars(capMicroUsd)}`);
          context.skip();
          return;
        }
        const { turn, expected } = await playCase(prompt);
        const { microUsd, estimated } = turn.spend;
        if (microUsd === null) unpricedTurns += 1;
        else spentMicroUsd += microUsd;
        if (microUsd !== null && estimated.length > 0) estimatedTurns += 1;
        console.log(
          `    cost: ${microUsd === null ? "unpriced" : `${estimated.length > 0 ? "~" : ""}${dollars(microUsd)}`} (run so far ${dollars(spentMicroUsd)})`,
        );
        for (const line of estimated) console.log(`    estimated: ${line}`);
        // The plan cases' cost per turn (M68 decision 10), beside the steps and tokens they are graded on.
        if (turn.plan !== undefined) {
          console.log(
            `    plan turn: ${turn.record.steps} steps, ${turn.tokens.inputTokens ?? "?"} in / ${turn.tokens.outputTokens ?? "?"} out tokens (classifier included), ${turn.plan.commands.length} commands, ${microUsd === null ? "unpriced" : dollars(microUsd)}`,
          );
        }
        const checks = grade(turn, expected!);
        rows.push({
          id: prompt.id,
          run,
          model: turn.record.model,
          steps: turn.record.steps,
          toolCalls: turn.record.toolCalls.map((call) => call.name),
          latencyMs: turn.record.latencyMs,
          stepDurationsMs: turn.stepDurationsMs,
          providers: turn.providers,
          generationIds: turn.generationIds,
          ...turn.tokens,
          answer: turn.text,
          microUsd,
          costEstimated: estimated,
          retracted: turn.retracted,
          personaPath: turn.personaPath ?? null,
          switches: turn.personaPath?.filter((step) => step.fromPersona != null && step.fromPersona !== step.persona).length ?? null,
          checks,
        });
        for (const check of checks) console.log(`    ${check.pass ? "✓" : "✗"} ${check.name}: ${check.detail}`);
        expect(checks.filter((check) => !check.pass).map((check) => `${check.name}: ${check.detail}`)).toEqual([]);
      });
    }
  }
});

// **The bake-off** (M68 decisions 13 to 18). Per tier: the tier's current model runs
// the cases, then each candidate runs the cases that reached that tier, by
// swapping every model slot in `serverConfig` (read on every request) for the
// candidate (`withCandidateModels`): all three tiers and all three fallback lists
// (empty), so an erroring candidate fails its turn instead of being answered by
// Sonnet through an escalation, a pivot, a persona switch or a mid-routed plan
// turn. **Routing is pinned** (`pinnedRouting.ts`, through a `vi.mock` of
// `admissionPorts.classify`; production's port is untouched). The baseline's
// turn on each case and run calls production's classifier (Haiku) live, and
// what it answered is kept under that case and run. A candidate's turn on the
// same case and run is handed exactly that classification (class, certainty,
// source, fail-open flag) and the classifier is not called at all, so with
// EVAL_REPEAT>1 each run replays its own run's classification. Before this the
// classifier ran live again on every candidate turn, and one case classed
// differently (so landing on another tier) decided a pass and flipped the
// winner between runs. What still decides the tier after admission is the
// candidate's own doing: an escalation, a pivot, a persona switch. So a
// route-differed turn (below) is now the candidate's choice, rarely if ever the
// classifier's, and each row still prints how many it had. The classifier's
// cost is the baseline's turns' alone, reported apart
// (`bakeOffClassifierMicroUsd`) and charged to no candidate; the report says how
// many turns were replayed. A classifier that failed open on the baseline's turn
// is replayed failed open too: it is reported with each turn's errors
// (`bakeOffErrorsOf`) but fails no candidate (`bakeOffTurnFailed`). Each turn's
// invalid tool calls are printed under it, by name and the ledger's reason
// (`invalidCallsOf`), and the table lists the scored slice's under each row
// (`BakeOffResult.invalidCalls`, also in the JSON report). A turn keeps the error
// that failed it (`errors`) and every model that served a step (`servedBy`). A
// model is graded on the steps it served itself on the tier under test
// (`bakeOffTurnOf`), baseline and candidate alike, so both rows are the same slice of a turn: a cheap-tier candidate's mid-routed
// steps run on it and count toward its checks, but not toward its calls or its
// slice cost; they are counted as steps above the tier, which may be no more
// steps than the baseline escalated on the same cases, and priced in the
// whole-turn figure printed beside the slice. A turn the model answered only on
// another tier is a route that differed: if it went right it is left out of the
// score, calls and price (at most a tenth of the table's turns may be, and a row
// with none compared fails), and if it failed of its own (a provider error or a
// failed check) it stays in as a failed turn, since a mid call that throws looks
// the same (`bakeOffResult`). The classifier and a fallback's steps are not its
// calls or its cost either.
// The cap counts the whole turn, and a turn that throws is charged a conservative
// reserve (`turnReserveMicroUsd`), which also has to fit before any turn starts. A
// candidate the cap stopped part-way is left out of its table rather than ranked on
// fewer turns, and a tier with no surviving candidate gets no table at all.
describe.skipIf(!confirmed || !bakeOff)("the bake-off, per tier", () => {
  it(
    "runs each tier's candidates over the same cases",
    async (context) => {
      // The dearest model in play, so one reserve covers whichever tier a case lands on (mid too under EVAL_TIERS=cheap: the baseline still reaches it).
      const reserve = () => turnReserveMicroUsd([serverConfig.aiModelTiers.cheap, serverConfig.aiModelTiers.mid, serverConfig.aiClassifierModel], new Date());
      type Played = { checks: { passed: number; total: number }; ledger: TurnLedger | undefined; tiers: string[]; errors: string[]; turnFailed: boolean };
      /** A turn played, or a reason it failed; null when the cap stops the run before it. */
      const graded = async (prompt: LivePrompt, run: number): Promise<Played | { failed: string } | null> => {
        if (!canStartTurn(capMicroUsd, spentMicroUsd, reserve())) return null;
        try {
          const { turn, expected } = await playCase(prompt);
          const checks = grade(turn, expected!);
          const { microUsd } = turn.spend;
          if (microUsd === null) unpricedTurns += 1;
          else spentMicroUsd += microUsd;
          const calls = toolCallValidity(turn.toolCallOutcomes);
          console.log(`    ${prompt.id}#${run} on ${turn.record.model}: ${checks.filter((check) => check.pass).length}/${checks.length} checks, ${calls.valid}/${calls.total} valid calls, ${microUsd === null ? "unpriced" : dollars(microUsd)}`);
          // Which calls were invalid and why, the whole turn's; the table's line is the scored slice's (`bakeOffTurnOf`).
          for (const line of invalidCallsOf(turn.toolCallOutcomes)) console.log(`      invalid call: ${line}`);
          // What went wrong, verbatim: the turn's own failure (the provider's words), then each failed check.
          const { cause } = turn.record;
          const failedChecks = checks.filter((check) => !check.pass);
          const errors = bakeOffErrorsOf({ cause, classification: turn.record.classification, failedChecks, promptId: prompt.id });
          // The classifier's fail-open line is reported, not charged: only the turn's own failure fails it.
          const turnFailed = bakeOffTurnFailed({ cause, failedChecks });
          const classifierMicroUsd = classifierSpendOf(turn.ledger, new Date());
          bakeOffClassifierMicroUsd = bakeOffClassifierMicroUsd === null || classifierMicroUsd === null ? null : bakeOffClassifierMicroUsd + classifierMicroUsd;
          return { checks: { passed: checks.filter((check) => check.pass).length, total: checks.length }, ledger: turn.ledger, tiers: turn.tiersUsed, errors, turnFailed };
        } catch (error) {
          // The turn may have paid for steps before it threw, and there is no ledger
          // to say how many: it is charged the reserve, and it fails the model.
          spentMicroUsd += reserve();
          failedTurns += 1;
          const reason = error instanceof Error ? error.message : String(error);
          console.log(`    ${prompt.id}#${run}: the turn failed (charged ${dollars(reserve())} against the cap): ${reason}`);
          return { failed: reason };
        }
      };
      const bakeFor = (played: Played | { failed: string }, model: string, tier: string, label: string) =>
        "failed" in played
          ? bakeOffTurnOf(undefined, { passed: 0, total: 1 }, model, new Date(), [played.failed], tier, true, label)
          : bakeOffTurnOf(played.ledger, played.checks, model, new Date(), played.errors, tier, played.turnFailed, label);

      const baseline = new Map<string, { prompt: LivePrompt; run: number; played: Played }[]>();
      for (const prompt of prompts) {
        for (let run = 1; run <= repeat; run += 1) {
          // The baseline's turn is classified live, and the classification kept for the candidates' turns on this case and run.
          evalRouting.record(routingKey(prompt.id, run));
          let result: Awaited<ReturnType<typeof graded>>;
          try {
            result = await graded(prompt, run);
          } finally {
            evalRouting.live();
          }
          if (result === null) continue;
          // A failed baseline turn reaches no tier, so it would vanish from every
          // table: it is listed in the report instead.
          if ("failed" in result) {
            failedBaselineTurns.push(`${prompt.id} run ${run}: ${result.failed}`);
            continue;
          }
          for (const tier of result.tiers) baseline.set(tier, [...(baseline.get(tier) ?? []), { prompt, run, played: result }]);
          // Paid for and ranked nowhere: a case that reached only a tier the bake-off does not rank (strong, no tier, or one EVAL_TIERS left out).
          if (!result.tiers.some((tier) => (bakeOffTiers as readonly string[]).includes(tier))) {
            console.log(`    ${prompt.id} run ${run} reached ${result.tiers.join(", ") || "no tier"}, not ${bakeOffTiers.join(", ")}: its baseline turn is in no table`);
          }
        }
      }
      for (const tier of bakeOffTiers) {
        const current = serverConfig.aiModelTiers[tier];
        const reached = baseline.get(tier) ?? [];
        if (reached.length === 0) {
          console.log(`    no case reached the ${tier} tier; its candidates were not run`);
          continue;
        }
        if (candidatesOf(tier).length === 0) {
          // No table: `bakeOffTable` always names a winner, and with nothing to beat it would name the baseline.
          const listed = (modelsFile.candidates[tier] ?? []).length > 0;
          console.log(`    ${listed ? `no ${tier} candidate survived the preflight (EVAL_ALLOW_EMPTY_TIER=1)` : `models.json lists no ${tier} candidate`}; no ${tier} table or winner`);
          continue;
        }
        const results = [];
        for (const candidate of candidatesOf(tier)) {
          const turns: BakeOffTurn[] = [];
          await withCandidateModels(serverConfig, candidate, async () => {
            for (const { prompt, run } of reached) {
              // Routed as the baseline's turn on this case and run was: no live classifier call (`pinnedRouting.ts`).
              evalRouting.replay(routingKey(prompt.id, run));
              let result: Awaited<ReturnType<typeof graded>>;
              try {
                result = await graded(prompt, run);
              } finally {
                evalRouting.live();
              }
              if (result !== null) turns.push(bakeFor(result, candidate, tier, routingKey(prompt.id, run)));
            }
          });
          if (turns.length === reached.length) results.push(bakeOffResult(candidate, turns));
          else console.log(`    ${candidate} was stopped by the cap after ${turns.length} of ${reached.length} turns; left out of the ${tier} table`);
        }
        bakeOffTables.push(bakeOffTable(tier, bakeOffResult(current, reached.map((entry) => bakeFor(entry.played, current, tier, routingKey(entry.prompt.id, entry.run)))), results));
      }
      if (failedBaselineTurns.length > 0) console.log(`    failed baseline turns, in no table: ${failedBaselineTurns.join("; ")}`);
      if (bakeOffTables.length === 0) context.skip();
    },
    // Sequential paid turns: every case, on every candidate, at the plan case's allowance.
    300_000 * Math.max(1, prompts.length * repeat) * (1 + bakeOffTiers.reduce((n, tier) => n + candidatesOf(tier).length, 0)),
  );
});
