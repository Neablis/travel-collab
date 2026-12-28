// **Recorded model transcripts replay in CI without a live call** — M9's
// exit-gate box, and the lane that closes KI-11.
//
// Read `transcript.ts` first: it says what a transcript is, why it is not a
// mock, and — for the ones in `transcripts/` today — exactly what `synthetic`
// means and what it does not buy.
//
// **What this lane is evidence ABOUT.** The model is a recording; everything
// else is the shipped path — the admission pipeline, the real tool schemas,
// `repairToolInput`, `resolveBatch`, `buildProposal`, `groundCitedPlaces`, the
// fences. So a green run says: *given what a provider actually put on the wire,
// the code around it does the right thing.* It says nothing about what a
// provider will put on the wire next, which is the gate's OTHER box and needs a
// live key this repo has none of.
//
// **Every assertion is about shape, never about prose.** A model's words are
// not reproducible and asserting them would make the lane fail on a re-record
// for no reason. Steps, tool names in order, dropped calls, proposal size — all
// of those are facts about our own code's response to a fixed input.
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executeTripCommand, executeTripCommandBatch } from "@/server/planning/commands";
import { db } from "@/server/db/client";
import { rateLimitCounters, tripMemberships } from "@/server/db/schema";
import { UNTRUSTED_CLOSE, UNTRUSTED_OPEN } from "@/server/assistant/prompt";
import type { AskAnalyticsRecord } from "@/server/assistant/askAnalytics";
import { listSuggestionChanges } from "@/server/suggestions/list";
import { writeTravelling } from "@/server/access/members";
import { simulatedModel } from "@/server/ai/simulatedModel";
import { replayTranscript, type AskTranscript } from "./transcript";
import { accountExpectationFor, expectationFor, type SeededAccountTrip } from "./cases";
import { endedIn, grade, navigatedTo, retractedText, textBeforeToolCall, visibleText, type EvalCheck } from "./grade";
import { ACCOUNT_TRIPS, TOKYO_EMPTY_DAYS, accountTripCommands, planningStart, tokyoEmptyCommands } from "./trips";

const ACTOR_ID = "replay-actor";

// `guard()` reaches next-auth, which a unit lane cannot load — the same mock
// the /ask route's own integration suite uses, for the same reason.
// Who the session says is asking: the replay actor, or the account asker below.
const session = vi.hoisted(() => ({ userId: "replay-actor" }));
vi.mock("@/server/identity/auth", () => ({ auth: async () => ({ user: { id: session.userId } }) }));

const { handleBeyondTripAskRequest, handleAskRequest } = await import("@/server/ai/handleAskRequest");

const TRANSCRIPT_DIR = join(import.meta.dirname, "transcripts");

/**
 * Every transcript in the directory — **discovered, never listed**.
 *
 * A hand-written list is a second place to add a transcript, and the one that
 * gets forgotten: a recording committed but not registered is a file that looks
 * like coverage and is not. `readdirSync` makes "which transcripts are there"
 * a measurement.
 */
function everyTranscript(): AskTranscript[] {
  return readdirSync(TRANSCRIPT_DIR)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => JSON.parse(readFileSync(join(TRANSCRIPT_DIR, file), "utf8")) as AskTranscript);
}

/** A trip with three dated days and one located, costed stop on day 1. */
async function seedTrip(): Promise<string> {
  const tripId = randomUUID();
  const create = await executeTripCommand({ type: "CreateTrip", tripId, name: "Kyoto 2027" }, ACTOR_ID);
  if (!create.ok) throw new Error("failed to seed trip");
  const dated = await executeTripCommand(
    {
      type: "SetTripDates",
      tripId,
      startDate: "2027-04-01",
      endDate: "2027-04-03",
      newDayIds: [randomUUID(), randomUUID(), randomUUID()],
    },
    ACTOR_ID,
  );
  if (!dated.ok) throw new Error("failed to date trip");
  await executeTripCommand(
    {
      type: "AddActivity",
      tripId,
      activityId: randomUUID(),
      dayId: dated.detail.days[0]!.dayId,
      title: "Fushimi Inari",
      timeWindow: { start: "09:00", end: "11:00" },
    },
    ACTOR_ID,
  );
  return tripId;
}

/**
 * The place search, stubbed at the PORT rather than at the vendor.
 *
 * A transcript records what the MODEL did; what the gazetteer answered is not
 * part of it, and a replay that reached LocationIQ would need a key and would
 * stop being deterministic. Two fixed candidates are enough for a citation to
 * resolve, which is the thing under test.
 */
vi.mock("@/server/ai/assistantPorts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/ai/assistantPorts")>();
  return {
    ...actual,
    placeSearchPort: {
      search: async ({ queries }: { queries: readonly string[] }) =>
        queries.map((query) => ({
          query,
          places: [{ name: `${query} — a real place`, lat: 43.0866, lng: -79.0628, city: "Niagara Falls" }],
        })),
    },
  };
});

function requestFor(tripId: string, transcript: AskTranscript) {
  return new Request(`http://test/api/trips/${tripId}/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: transcript.question }] }],
      scope: transcript.scope,
    }),
  });
}

/** The SSE body as the chunks a browser client parses out of it. */
function chunksOf(body: string): Record<string, unknown>[] {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice("data: ".length)) as Record<string, unknown>);
}

interface ReplayResult {
  record: AskAnalyticsRecord;
  body: string;
  chunks: Record<string, unknown>[];
  /**
   * What the turn put up for review, wherever it went: the card's proposal,
   * or — for a turn of more than one change, which ADR-067 stores on the board
   * — the stored suggestion, read back as its changes' sentences and commands.
   * Every shape assertion below reads this, so a multi-change transcript is
   * still checked for fabricated costs and leaked citations.
   */
  reviewed: ProposalShape | undefined;
  /** Where it went: `card`, `board`, or nowhere. */
  landed: "card" | "board" | null;
}

async function replay(transcript: AskTranscript): Promise<ReplayResult> {
  const tripId = await seedTrip();
  const records: AskAnalyticsRecord[] = [];
  const res = await handleAskRequest(
    requestFor(tripId, transcript),
    tripId,
    replayTranscript(transcript),
    (record) => records.push(record),
  );
  const body = await res.text();
  const chunks = chunksOf(body);
  const proposal = proposalOf(chunks);
  if (proposal !== undefined) return { record: records[0]!, body, chunks, reviewed: proposal, landed: "card" };
  const suggested = suggestedOf(chunks);
  if (suggested === undefined) return { record: records[0]!, body, chunks, reviewed: undefined, landed: null };
  const listed = await listSuggestionChanges(tripId, ACTOR_ID);
  if (!listed.ok) throw new Error(`reading the stored suggestion back: ${listed.error.message}`);
  const stored = listed.value.changes.filter((change) => change.suggestionId === suggested.suggestionId);
  return {
    record: records[0]!,
    body,
    chunks,
    reviewed: {
      changes: stored.map((change) => ({ text: change.description })),
      commands: stored.flatMap((change) => change.commands as unknown as Record<string, unknown>[]),
      // What the turn could not match rides on the outcome, not on a change.
      skipped: suggested.skipped,
    },
    landed: "board",
  };
}

interface ProposalShape {
  changes: { text: string }[];
  commands: Record<string, unknown>[];
  skipped: string[];
}

function proposalOf(chunks: Record<string, unknown>[]): ProposalShape | undefined {
  return chunks
    .map((chunk) => (chunk as { messageMetadata?: { proposal?: ProposalShape } }).messageMetadata)
    .find((meta) => meta?.proposal)?.proposal;
}

function suggestedOf(chunks: Record<string, unknown>[]): { suggestionId: string; skipped: string[] } | undefined {
  return chunks
    .map((chunk) => (chunk as { messageMetadata?: { suggested?: { suggestionId: string; skipped: string[] } } }).messageMetadata)
    .find((meta) => meta?.suggested)?.suggested;
}

/** Every command the turn put up for review, on a card or on the board, or none. */
function commandsOf(result: ReplayResult): Record<string, unknown>[] {
  return result.reviewed?.commands ?? [];
}

function locationOf(command: Record<string, unknown>): Record<string, unknown> | null {
  const location = command.location;
  return typeof location === "object" && location !== null ? (location as Record<string, unknown>) : null;
}

beforeAll(async () => {
  await db.delete(tripMemberships);
});

// **The step quota is keyed by ACTOR, and every replay here is the same one.**
// `MAX_ASK_STEPS + 1` steps are reserved per turn (and a plan turn reserves
// eight more once classified) against a daily ceiling, so
// without this the file runs out of budget partway through and the rest of the
// transcripts get a 429 instead of a turn — which reads as the harness being
// broken rather than as the quota doing its job. The /ask route's own suite
// truncates this table for the same reason.
beforeEach(async () => {
  await db.delete(rateLimitCounters);
});

describe("the eval set", () => {
  // The set is small and fixed on purpose. Its value is that every member is a
  // recorded incident rather than a case somebody imagined — so a transcript
  // with no `about` is one nobody can decide the fate of later.
  it("is discovered from the directory, and every member says what it is for", () => {
    const transcripts = everyTranscript();
    expect(transcripts.length).toBeGreaterThanOrEqual(5);
    // **Witness floors, because the per-transcript assertions are CONDITIONAL**
    // (CodeRabbit, PR #184). `locationNames`, `droppedCalls` and `outcome` each
    // return early when a transcript omits them — so an eval set with no
    // grounded member would run the grounding check zero times and stay green.
    // `transcript.ts` calls `locationNames` "the one assertion that can tell
    // grounding from a prompt", and a claim like that has to be MEASURED. The
    // floor lives here because this is the test that already measures the
    // directory.
    expect(transcripts.filter((t) => t.expect.locationNames !== undefined).length).toBeGreaterThan(0);
    expect(transcripts.filter((t) => (t.expect.droppedCalls ?? 0) > 0).length).toBeGreaterThan(0);
    expect(transcripts.filter((t) => (t.expect.proposalChanges ?? 0) > 0).length).toBeGreaterThan(0);
    // ...and one of more than one change, or the board half of ADR-067 is
    // never replayed and the shape checks never read a stored suggestion.
    expect(transcripts.filter((t) => (t.expect.proposalChanges ?? 0) > 1).length).toBeGreaterThan(0);
    // ...and at least one that does NOT end cleanly, or the outcome assertion
    // is a constant.
    expect(transcripts.filter((t) => (t.expect.outcome ?? "completed") !== "completed").length).toBeGreaterThan(0);
    for (const transcript of transcripts) {
      expect(transcript.about, transcript.name).toBeTruthy();
      expect(transcript.source.kind, transcript.name).toMatch(/^(recorded|synthetic)$/);
      if (transcript.source.kind === "synthetic") {
        // A synthetic transcript's whole justification is the incident it
        // reproduces. Without that it is a mock with extra ceremony, which is
        // the thing KI-11 says does not close the gap.
        expect(transcript.source.from, transcript.name).toBeTruthy();
      }
    }
  });
});

describe.each(everyTranscript())("replaying $name", (transcript) => {
  // **Replayed ONCE per transcript, not once per assertion.** A turn is a
  // database write, a quota reservation and a settlement; running it four times
  // to ask four questions about it would make the file's cost quadruple for no
  // extra evidence — every assertion below is about the same turn.
  let result: ReplayResult;
  beforeAll(async () => {
    await db.delete(rateLimitCounters);
    result = await replay(transcript);
  });

  it("takes the round-trips the recording took, and calls the tools it called", () => {
    expect(result.record.steps).toBe(transcript.expect.steps);
    expect(result.record.toolCalls.map((call) => call.name)).toEqual(transcript.expect.toolCalls);
  });

  it("resolves the turn into the proposal the recording justifies", () => {
    expect(result.reviewed?.changes.length ?? 0).toBe(transcript.expect.proposalChanges ?? 0);
    if (transcript.expect.droppedCalls !== undefined) {
      expect(result.record.droppedCalls).toHaveLength(transcript.expect.droppedCalls);
    }
    if (transcript.expect.answered !== undefined) {
      expect(result.record.answered).toBe(transcript.expect.answered);
    }
  });

  // **The fence, over every transcript rather than over one.** A tool result
  // carries other people's text wrapped in `⟦ ⟧`, and the standing rule tells
  // the model never to repeat the marks. Nothing stops a bug putting them in
  // the OUTPUT, and #162's browser walk is the only thing that has ever checked
  // — once, by hand, on six surfaces.
  //
  // **Asserted on what a person READS, not on the whole SSE body**, and the
  // difference is a real one this lane found: the stream carries the raw tool
  // results too, fences and all, because that is the model's data channel and
  // the client never renders it (`Transcript.tsx` renders a tool's NAME).
  // Asserting on the body would have made the fence rule fail on its own
  // correct behaviour.
  it("leaks no fence marker into anything a person reads", () => {
    const spoken = result.chunks
      .filter((chunk) => chunk.type === "text-delta")
      .map((chunk) => String(chunk.delta))
      .join("");
    const shown = [
      spoken,
      ...(result.reviewed?.changes.map((change) => change.text) ?? []),
      ...(result.reviewed?.skipped ?? []),
    ].join("\n");
    expect(shown).not.toContain(UNTRUSTED_OPEN);
    expect(shown).not.toContain(UNTRUSTED_CLOSE);
  });

  // ADR-067 decisions 4 and 5, over every transcript: more than one command
  // goes on the board, one stays a card (an insert is not in this set).
  it("lands a change of several commands on the board and a single one on a card", () => {
    const commands = commandsOf(result).length;
    expect(result.landed === "board").toBe(commands > 1);
  });

  // **The gate box, asserted over every transcript rather than over the one
  // written for it.** The 2026-08-02 dogfood run wrote `amountMinor: 0` on all
  // nine activities it planned, which the board renders as FREE where the truth
  // was "nobody knows yet". `withoutFabricatedCost` runs in `buildProposal` and
  // again at the apply door; this is the first thing that watches a MODEL do it
  // on the shipped path.
  it("writes no fabricated cost, whatever the model asked for", () => {
    for (const command of commandsOf(result)) {
      const cost = command.cost as { amountMinor?: number } | null | undefined;
      expect(cost?.amountMinor, JSON.stringify(command)).not.toBe(0);
    }
  });

  // **A citation is transport and must never leave the server.** It is resolved
  // into a real location before the proposal is serialised, so a `placeRef` on
  // the wire means the resolution stopped happening — and the stop would commit
  // with whatever the model typed.
  it("resolves every citation away before the proposal leaves", () => {
    for (const command of commandsOf(result)) {
      expect(Object.keys(command), JSON.stringify(command)).not.toContain("placeRef");
    }
  });

  // `Location.precision` says what a coordinate DESCRIBES, and the contract's
  // own refinement makes it unparseable without one. Server-written by
  // construction since M9 — a model's claim is stripped before the server's is
  // written — so a `precision` with no coordinates would mean both halves of
  // that broke at once.
  it("never writes a precision without the coordinates it describes", () => {
    for (const command of commandsOf(result)) {
      const location = locationOf(command);
      if (location?.precision === undefined) continue;
      expect(location.lat, JSON.stringify(location)).toEqual(expect.any(Number));
      expect(location.lng, JSON.stringify(location)).toEqual(expect.any(Number));
    }
  });

  it("commits the places the search returned, not the ones the model typed", () => {
    if (transcript.expect.locationNames === undefined) return;
    const names = commandsOf(result)
      .map((command) => locationOf(command)?.name)
      .filter((name): name is string => typeof name === "string");
    expect(names).toEqual(transcript.expect.locationNames);
  });

  // **How the turn ENDED is part of the recording**, not an assumption about
  // it. A transcript of a provider emitting unparseable tool arguments records
  // a turn that dies — that is what happened, and a harness that expected every
  // replay to end cleanly would be asserting the absence of the failures it
  // exists to hold.
  it("ends the way the recording ended", () => {
    expect(result.record.outcome).toBe(transcript.expect.outcome ?? "completed");
    if ((transcript.expect.outcome ?? "completed") === "completed") {
      expect(result.record.cause).toBeNull();
    }
  });
});

// **The account questions (M45), on the flag-off path.** Not a recording: the
// simulated model is what every deployed environment runs, and the five prompts
// are the live set's own account cases, graded by the same expectations the
// paid run uses (a-open-trip is a move, not a question, and is graded the
// same way). So a green run here says the fixture, the cases, the door and
// the tools agree — including that the trip the asker is not travelling on,
// which holds the priciest meal and the most days, is left out — before any of
// it is spent on a real model.
/**
 * The simulated model, writing itself a note beside each tool call as a real
 * model does (KI-2026-10-12-e). It never does on its own, so without this the
 * structural check below could not see the door's filter regress.
 */
function notingBesideCalls(model: ReturnType<typeof simulatedModel>): ReturnType<typeof simulatedModel> {
  type Streaming = { doStream: (options: unknown) => Promise<{ stream: ReadableStream<{ type: string }> }> };
  const inner = model as unknown as Streaming;
  const noted: Streaming = {
    ...inner,
    doStream: async (options) => {
      const result = await inner.doStream(options);
      const note = new TransformStream<{ type: string }, Record<string, unknown>>({
        transform(part, controller) {
          if (part.type === "tool-call") {
            controller.enqueue({ type: "text-start", id: "note" });
            controller.enqueue({ type: "text-delta", id: "note", delta: "Reading your trips first." });
            controller.enqueue({ type: "text-end", id: "note" });
          }
          controller.enqueue(part);
        },
      });
      return { ...result, stream: result.stream.pipeThrough(note) as ReadableStream<{ type: string }> };
    },
  };
  return noted as unknown as ReturnType<typeof simulatedModel>;
}

describe("the live set's account questions, on the simulated model", () => {
  const ACCOUNT_ASKER = "replay-account-asker";
  const prompts = (
    JSON.parse(readFileSync(join(import.meta.dirname, "live-set.json"), "utf8")) as {
      prompts: { id: string; surface?: string; text: string }[];
    }
  ).prompts.filter((prompt) => prompt.surface === "account");
  let seeded: SeededAccountTrip[];

  beforeAll(async () => {
    seeded = [];
    for (const trip of ACCOUNT_TRIPS) {
      const tripId = randomUUID();
      const created = await executeTripCommand({ type: "CreateTrip", tripId, name: trip.name }, ACCOUNT_ASKER);
      if (!created.ok) throw new Error(`seed: ${created.error.message}`);
      const built = await executeTripCommandBatch(accountTripCommands(tripId, trip, planningStart(Date.now())), ACCOUNT_ASKER);
      if (!built.ok) throw new Error(`seed: ${built.error.message}`);
      if (!trip.travelling) {
        await writeTravelling(db, {
          tripId,
          userId: ACCOUNT_ASKER,
          travelling: false,
          updatedBy: ACCOUNT_ASKER,
          now: new Date().toISOString(),
        });
      }
      seeded.push({ detail: built.detail, travelling: trip.travelling });
    }
  });

  it("asks all seven", () => {
    expect(prompts.map((prompt) => prompt.id)).toEqual([
      "a-most-expensive-meal",
      "a-countries-count",
      "a-city-most",
      "a-next-country",
      "a-open-trip",
      // ADR-084's two boundaries from Home: a new trip, and a change to one.
      "u-plan-new-trip",
      "u-change-from-home",
    ]);
  });

  it.each(prompts.map((prompt) => [prompt.id, prompt] as const))("answers %s correctly", async (id, prompt) => {
    session.userId = ACCOUNT_ASKER;
    const records: AskAnalyticsRecord[] = [];
    let body: string;
    try {
      const res = await handleBeyondTripAskRequest(
        new Request("http://test/api/ask", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: prompt.text }] }],
            scope: { kind: "account" },
          }),
        }),
        notingBesideCalls(simulatedModel()),
        (record) => records.push(record),
      );
      body = await res.text();
    } finally {
      session.userId = ACTOR_ID;
    }
    const chunks = chunksOf(body);
    const checks: EvalCheck[] = grade(
      {
        record: records[0]!,
        text: visibleText(chunks),
        proposalCommands: 0,
        textBeforeToolCall: textBeforeToolCall(chunks),
        retracted: retractedText(chunks),
        navigations: navigatedTo(chunks),
        widget: endedIn(chunks),
      },
      accountExpectationFor(id, seeded, ACCOUNT_ASKER)!,
    );
    expect(checks.filter((check) => !check.pass).map((check) => `${check.name}: ${check.detail}`)).toEqual([]);
    // The notes were written, streamed and taken back, not never sent.
    expect(retractedText(chunks).parts).toBeGreaterThan(0);
  });
});

// M68 part 8: the plan cases start from a trip with its days and nothing on
// them. Seeded through the real command pipeline, so a fixture the domain
// refuses, or one that is not empty, fails here and not on a paid run.
describe("the live set's plan cases, on their empty trips", () => {
  it.each(Object.entries(TOKYO_EMPTY_DAYS))("seeds %s as %i dated days with no stop, and an unplanned turn fails its plan checks", async (name, dayCount) => {
    const tripId = randomUUID();
    const created = await executeTripCommand({ type: "CreateTrip", tripId, name: "Tokyo (eval)" }, ACTOR_ID);
    if (!created.ok) throw new Error(`seed: ${created.error.message}`);
    const built = await executeTripCommandBatch(tokyoEmptyCommands(tripId, planningStart(Date.now()), dayCount), ACTOR_ID);
    if (!built.ok) throw new Error(`seed: ${built.error.message}`);
    expect(built.detail.days).toHaveLength(dayCount);
    expect(Object.keys(built.detail.activities)).toEqual([]);

    const id = name === "tokyo-14-empty" ? "w-tokyo-two-weeks" : "w-tokyo-four-days";
    const prompt = (JSON.parse(readFileSync(join(import.meta.dirname, "live-set.json"), "utf8")) as { prompts: { id: string; trip?: string }[] }).prompts.find((p) => p.id === id);
    expect(prompt?.trip).toBe(name);
    const record = { outcome: "completed", answered: true, cause: null, toolCalls: [], steps: 1, latencyMs: 1, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } as unknown as AskAnalyticsRecord;
    const checks = grade(
      { record, text: "Done.", proposalCommands: 0, textBeforeToolCall: false, retracted: { parts: 0, chars: 0 }, plan: { before: built.detail, commands: [] } },
      expectationFor(id, built.detail)!,
    );
    const failed = checks.filter((check) => !check.pass).map((check) => check.name);
    expect(failed).toEqual(expect.arrayContaining(["a timed activity every day", "lunch and dinner on every full day", "plans teamLab", "plans DisneySea"]));
  });
});
