import { markdownToPageNodes } from "@/server/assistant/markdownToPageNodes";
import { describe, expect, it } from "vitest";
import { simulatedModel, SIMULATED_MODEL_ID } from "@/server/ai/simulatedModel";
import { PLAN_NOTE_PREFIX } from "@/server/ai/planCoverage";
import { askScopeLine, type AskScope } from "@/server/assistant/context";
import { ASK_INTENT_INSTRUCTION, askIntentVerdictText, classifyAskIntent } from "@/server/ai/askIntent";

// `simulatedModel` returns `LanguageModel`, which is `string | LanguageModelV4`
// — so `.doGenerate` is not reachable on the union — and LanguageModelV4 itself
// is not importable, because @ai-sdk/provider is not a direct dependency of
// apps/web. Narrow through one local structural type instead of fighting the
// union at every call site. `doGenerate` reads none of its options, so `{}`
// tests exactly as much as reconstructing LanguageModelV4CallOptions would.
type Call = { type: string; toolName: string; input: string; toolCallId: string };
type Generated = { content: Call[]; finishReason: { unified: string; raw: undefined } };
type Probe = {
  specificationVersion: string;
  modelId: string;
  doGenerate: (options: unknown) => Promise<Generated>;
  doStream: (options: unknown) => Promise<unknown>;
};

const probe = () => simulatedModel() as unknown as Probe;
const callsOf = (result: Generated) => result.content.filter((c) => c.type === "tool-call");
const textOf = (result: Generated) =>
  result.content
    .filter((c) => c.type === "text")
    .map((c) => (c as unknown as { text: string }).text)
    .join("");

// A prompt as the SDK hands one to the model: the instruction carrying the
// scope line, the question, and (on the second step) the tool results.
function askPrompt(
  scope: AskScope,
  results: { toolName: string; value: unknown }[] = [],
  { question = "how does this look?", writeTools = false }: { question?: string; writeTools?: boolean } = {},
) {
  return {
    // The tool set the harness hands the model. `canPropose` reads it and
    // nothing else, so a viewer's turn (read tools only) cannot propose.
    tools: [
      { name: "read_trip" },
      { name: "read_day" },
      { name: "find_free_time" },
      ...(writeTools ? [{ name: "AddDay" }, { name: "AddActivity" }] : []),
    ],
    prompt: [
      { role: "system", content: ["You are a test.", askScopeLine(scope)].join("\n") },
      { role: "user", content: [{ type: "text", text: question }] },
      ...(results.length === 0
        ? []
        : [
            {
              role: "tool",
              content: results.map((r, i) => ({
                type: "tool-result",
                toolCallId: `c${i}`,
                toolName: r.toolName,
                output: { type: "json", value: r.value },
              })),
            },
          ]),
    ],
  };
}

const TRIP_READOUT = {
  name: "Japan",
  currency: "USD",
  startDate: "2026-09-08",
  pace: null,
  tags: [],
  dayCount: 3,
  members: 2,
  travellers: 2,
  tripCostTotal: 1000,
  days: [
    { day: 1, date: "2026-09-08", cities: [], stopCount: 2, stops: [], toBook: 0, costSubtotal: 500 },
    { day: 2, date: "2026-09-09", cities: [], stopCount: 1, stops: [], toBook: 0, costSubtotal: 500 },
    { day: 3, date: "2026-09-10", cities: [], stopCount: 0, stops: [], toBook: 0, costSubtotal: 0 },
  ],
  conflicts: [{ ref: 1, kind: "time-overlap", description: "\"A\" and \"B\" overlap on day 2." }],
};

const DAY_READOUT = {
  day: 3,
  date: "2026-09-10",
  costSubtotal: 0,
  stops: [{ title: "Museum", timeWindow: { start: "10:00", end: "12:00" }, location: null, notes: null, kind: "planned", tags: [], cost: null }],
  conflicts: [],
};

const FREE_READOUT = {
  searched: "day 3",
  window: { after: "08:00", before: "22:00" },
  // The day's ranking row (M32), consistent with the two gaps below.
  days: [
    {
      day: 3,
      date: "2026-09-10",
      freeMinutes: 720,
      morningMinutes: 120,
      afternoonMinutes: 300,
      eveningMinutes: 300,
      longestGap: { start: "12:00", end: "22:00", durationMinutes: 600 },
      untimedStops: 0,
    },
  ],
  gaps: [
    { day: 3, date: "2026-09-10", start: "08:00", end: "10:00", durationMinutes: 120 },
    { day: 3, date: "2026-09-10", start: "12:00", end: "22:00", durationMinutes: 600 },
  ],
};

describe("simulatedModel", () => {
  it("identifies itself so the simulated verdict is honest", () => {
    expect(probe()).toMatchObject({ specificationVersion: "v4", modelId: SIMULATED_MODEL_ID });
    expect(SIMULATED_MODEL_ID).toBe("simulated/no-op");
  });

  // Reusing a toolCallId across the calls in one message is invalid, and the
  // opening step of a question is the multi-call message that can get it wrong
  // — a page turn composes with a single call, so it cannot witness this.
  it("gives each tool call in a message a distinct id", async () => {
    const ids = callsOf(await probe().doGenerate(askPrompt({ kind: "trip" }))).map((c) => c.toolCallId);
    expect(ids.length).toBeGreaterThan(1);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

// -----------------------------------------------------------------------------
// The page turn (ADR-033 Decision 4)
// -----------------------------------------------------------------------------
//
// This is the branch with the least slack in the file. `ai-live` is off in every
// deployed environment, so a deployed app that cannot reach it cannot author a
// Notebook page at all — and it used to be reached through `generateText` on an
// endpoint that no longer exists, so "it still works" is a claim about the
// STREAMING path specifically.
describe("simulatedModel — the page turn", () => {
  const PAGE_SCOPE: AskScope = { kind: "page", pageId: "6e9a2c9e-3f7a-4b6e-9d3f-2b1a5c8d7e6f" };

  // `handleAskRequest` offers a page turn read tools + compose_page and no
  // planning write tool, so this mirrors the set it would really be handed.
  const pagePrompt = (results: { toolName: string; value: unknown }[] = []) => ({
    tools: [{ name: "read_trip" }, { name: "read_day" }, { name: "find_free_time" }, { name: "insert_text" }, { name: "insert_widget" }],
    prompt: [
      { role: "system", content: ["You are a test.", askScopeLine(PAGE_SCOPE)].join("\n") },
      { role: "user", content: [{ type: "text", text: "draft this page" }] },
      ...(results.length === 0
        ? []
        : [
            {
              role: "tool",
              content: results.map((r, i) => ({
                type: "tool-result",
                toolCallId: `c${i}`,
                toolName: r.toolName,
                output: { type: "json", value: r.value },
              })),
            },
          ]),
    ],
  });

  const INSERTED = { toolName: "insert_text", value: { inserted: 2 } };

  it("opens with exactly one insert_text call", async () => {
    const result = await probe().doGenerate(pagePrompt());
    const calls = callsOf(result);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.toolName).toBe("insert_text");
    const input = JSON.parse(calls[0]!.input) as { markdown: string };
    expect(input.markdown).toBeTruthy();
    expect(result.finishReason).toEqual({ unified: "tool-calls", raw: undefined });
  });

  // The inserted nodes have to validate unconditionally, which is why
  // `pageCalls` inserts prose and never calls `insert_widget`: a widget whose
  // params drift from its registry schema would make every switched-off
  // deployment's insert fail validation and reach the client as a refusal.
  it("inserts prose only, never a widget", async () => {
    const calls = callsOf(await probe().doGenerate(pagePrompt()));
    expect(calls.map((c) => c.toolName)).not.toContain("insert_widget");
  });

  // The markdown it sends must survive the reader the live path uses, or the
  // simulated deployment exercises a straighter path than the real one.
  it("sends markdown the reader turns into real nodes", async () => {
    const calls = callsOf(await probe().doGenerate(pagePrompt()));
    const { markdown } = JSON.parse(calls[0]!.input) as { markdown: string };
    const nodes = markdownToPageNodes(markdown);
    expect(nodes.map((n) => n.type)).toEqual(["heading", "paragraph"]);
  });

  // The second step, and the one that ends the loop. Without it the SDK keeps
  // calling until `stopWhen` fires and every one of those round-trips is settled
  // against the actor's step quota (KI-67).
  it("says what it added once the insert has come back, and stops", async () => {
    const result = await probe().doGenerate(pagePrompt([INSERTED]));
    expect(callsOf(result)).toHaveLength(0);
    expect(result.finishReason).toEqual({ unified: "stop", raw: undefined });
    expect(textOf(result)).toContain("drafted this page");
    // Never "I saved it": the draft lands in the editor and the Notebook's
    // autosave persists it, which is a thing the user can still undo by typing.
    expect(textOf(result)).not.toMatch(/saved|published/i);
  });

  // A question is not a page turn even when the words look like one. The scope
  // decides, because the scope is the thing the server verified.
  it("does not insert for a trip-scoped turn", async () => {
    const calls = callsOf(await probe().doGenerate(askPrompt({ kind: "trip" }, [], { question: "draft this page" })));
    expect(calls.map((c) => c.toolName)).not.toContain("insert_text");
  });

  // The whole point of the move: `doStream` used to THROW for a page, because
  // the command path never streamed. If this regresses, no deployed environment
  // can author a page — and it would regress silently, since every other test
  // here goes through `doGenerate`.
  it("streams the insert rather than throwing", async () => {
    const result = (await probe().doStream(pagePrompt())) as { stream: ReadableStream<Record<string, unknown>> };
    const parts: Record<string, unknown>[] = [];
    const reader = result.stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
    expect(parts.filter((p) => p.type === "tool-call").map((p) => p.toolName)).toEqual(["insert_text"]);
    expect(parts[0]).toMatchObject({ type: "stream-start" });
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } });
  });

  it("streams the closing sentence as text deltas", async () => {
    const result = (await probe().doStream(pagePrompt([INSERTED]))) as {
      stream: ReadableStream<Record<string, unknown>>;
    };
    const parts: Record<string, unknown>[] = [];
    const reader = result.stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
    const streamed = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta as string)
      .join("");
    expect(streamed).toContain("drafted this page");
    expect(streamed).toContain("AI is switched off on this deployment");
  });
});

// The ask surface is the one the deployed sidebar runs on: every deployed
// environment has `ai-live` off, so if this branch cannot answer, the assistant
// is broken in production. It is not a canned sentence — it calls the real read
// tools and writes its prose from what they returned.
describe("simulatedModel — the ask surface", () => {
  it("asks read_trip and find_free_time first for a trip-scoped turn", async () => {
    const calls = callsOf(await probe().doGenerate(askPrompt({ kind: "trip" })));
    expect(calls.map((c) => c.toolName)).toEqual(["read_trip", "find_free_time"]);
    // Waking hours, not 00:00-24:00: the largest gap on any real day is
    // otherwise the one you sleep through.
    expect(JSON.parse(calls[1]!.input)).toEqual({ after: "08:00", before: "22:00" });
  });

  it("adds read_day when, and only when, the turn is scoped to a day", async () => {
    const calls = callsOf(await probe().doGenerate(askPrompt({ kind: "day", dayIndex: 2 })));
    expect(calls.map((c) => c.toolName)).toEqual(["read_trip", "read_day", "find_free_time"]);
    expect(JSON.parse(calls[1]!.input)).toEqual({ days: 3 });
  });

  it("answers in prose from what the tools returned, not from a canned string", async () => {
    const answer = textOf(
      await probe().doGenerate(
        askPrompt({ kind: "trip" }, [
          { toolName: "read_trip", value: TRIP_READOUT },
          { toolName: "find_free_time", value: FREE_READOUT },
        ]),
      ),
    );
    expect(answer).toContain("Japan runs to 3 days, starting 2026-09-08.");
    expect(answer).toContain("There are 3 stops scheduled across it.");
    expect(answer).toContain("The biggest open stretch between 08:00 and 22:00 is on day 3, 12:00 to 22:00 — 600 minutes.");
    expect(answer).toContain("1 conflict is still open:");
    expect(answer).toContain("AI is switched off on this deployment");
  });

  // The ranking's first day has the most free minutes; the longest single gap
  // can sit on another day, and "which day is most free?" must name the first.
  it("names the ranked most-free day, not just the day with the longest gap", async () => {
    const dayTwo = {
      ...FREE_READOUT.days[0]!,
      day: 2,
      date: "2026-09-09",
      freeMinutes: 780,
      longestGap: { start: "08:00", end: "14:00", durationMinutes: 360 },
    };
    const ranked = { ...FREE_READOUT, searched: "the whole trip", days: [dayTwo, FREE_READOUT.days[0]!] };
    const answer = textOf(
      await probe().doGenerate(
        askPrompt({ kind: "trip" }, [
          { toolName: "read_trip", value: TRIP_READOUT },
          { toolName: "find_free_time", value: ranked },
        ]),
      ),
    );
    expect(answer).toContain("Day 2 has the most free time between 08:00 and 22:00: 780 minutes.");
    expect(answer).toContain("The biggest open stretch between 08:00 and 22:00 is on day 3");
  });

  // KI-2026-09-11-b: `resultFor` used to CAST a tool result to its readout
  // type rather than parse it, so a result the message history carried but
  // that did not actually match the tool's `output` schema surfaced as a
  // runtime throw deep inside `askAnswer` (`trip.conflicts.length` on an
  // undefined `conflicts`) rather than degrading like every other
  // missing-result path. `resultFor` now `safeParse`s against the schema
  // `ASSISTANT_TOOLS` registers for `read_trip`, and a value that fails to
  // parse is treated as "no result yet" — the same fallback a turn with no
  // tool results at all already gets. Restoring the old
  // `found?.output as T | undefined` cast turns this red with exactly the
  // TypeError above; see the resolved KI entry for that failure text.
  it("degrades to the honest fallback instead of throwing when a tool result does not match its own schema", async () => {
    const malformedTripReadout = {
      name: "Japan",
      currency: "USD",
      startDate: "2026-09-08",
      dayCount: 1,
      tripCostTotal: 0,
      days: [{ day: 1, date: "2026-09-08", cities: [], stopCount: 0, stops: [], toBook: 0, costSubtotal: 0 }],
      // `conflicts` is required by `TripReadoutSchema` and omitted here on
      // purpose — a shape a real `read_trip` call can never produce, but one
      // a cast (rather than a parse) would have let straight through.
    };
    const answer = textOf(
      await probe().doGenerate(askPrompt({ kind: "trip" }, [{ toolName: "read_trip", value: malformedTripReadout }])),
    );
    expect(answer).toContain("I couldn't read anything about this trip.");
    expect(answer).toContain("AI is switched off on this deployment");
  });

  // M16's gate: a day-scoped answer must not wander onto other days. The trip's
  // conflict list spans the whole trip, so it is the one thing that could.
  it("names no day but its own when the turn is day-scoped", async () => {
    const answer = textOf(
      await probe().doGenerate(
        askPrompt({ kind: "day", dayIndex: 2 }, [
          { toolName: "read_trip", value: TRIP_READOUT },
          { toolName: "read_day", value: DAY_READOUT },
          { toolName: "find_free_time", value: FREE_READOUT },
        ]),
      ),
    );
    expect(answer).toContain("Day 3 (2026-09-10) of Japan has 1 stop.");
    expect(answer).toContain("Museum at 10:00");
    expect(answer).not.toMatch(/day 1|day 2|overlap/i);
  });

  // The four chips the final branch review found were dead ends on the only
  // path anyone deploys (ai-live is off in every deployed environment). Each one
  // is asserted here as prose; `askChipCoverage.test.ts` is what stops the
  // chip and the answer drifting apart again.
  it("answers what a day still needs booked, from the stops' own kinds and tags", async () => {
    const answer = textOf(
      await probe().doGenerate(
        askPrompt({ kind: "day", dayIndex: 2 }, [
          { toolName: "read_trip", value: TRIP_READOUT },
          {
            toolName: "read_day",
            value: {
              ...DAY_READOUT,
              stops: [
                // Since M28 only `pending` counts: the ticketed `planned`
                // Ryokan does not (the exception M28 removed, ADR-054).
                { ...DAY_READOUT.stops[0]!, title: "Museum", kind: "pending", tags: ["ticketed"] },
                { ...DAY_READOUT.stops[0]!, title: "Ryokan", kind: "planned", tags: ["ticketed"] },
                { ...DAY_READOUT.stops[0]!, title: "Shinkansen", kind: "transit" },
                { ...DAY_READOUT.stops[0]!, title: "Dinner", kind: "pending" },
              ],
            },
          },
          { toolName: "find_free_time", value: FREE_READOUT },
        ]),
      ),
    );
    expect(answer).toContain("Still to book: Museum, Dinner.");
  });

  it("says so when a day has nothing left to book, rather than staying silent", async () => {
    const answer = textOf(
      await probe().doGenerate(
        askPrompt({ kind: "day", dayIndex: 2 }, [
          { toolName: "read_trip", value: TRIP_READOUT },
          { toolName: "read_day", value: { ...DAY_READOUT, stops: [{ ...DAY_READOUT.stops[0]!, kind: "planned" }] } },
          { toolName: "find_free_time", value: FREE_READOUT },
        ]),
      ),
    );
    expect(answer).toContain("Nothing on it is still pending.");
  });

  // Was the fourth dead end: the trip-wide conflict list carries no day, so a
  // day-scoped answer had nothing to say about "the 1 conflict on day 3".
  it("reports the conflicts on the day it was asked about", async () => {
    const answer = textOf(
      await probe().doGenerate(
        askPrompt({ kind: "day", dayIndex: 2 }, [
          { toolName: "read_trip", value: TRIP_READOUT },
          {
            toolName: "read_day",
            value: {
              ...DAY_READOUT,
              conflicts: [{ ref: 2, kind: "time-overlap", description: '"Museum" and "Lunch" overlap in time on the same day.' }],
            },
          },
          { toolName: "find_free_time", value: FREE_READOUT },
        ]),
      ),
    );
    expect(answer).toContain('1 conflict on this day: "Museum" and "Lunch" overlap in time on the same day.');
    // M16's gate still holds: the trip's OWN conflict list (day 2's, in this
    // fixture) is not what was read.
    expect(answer).not.toMatch(/day 1|day 2/i);
  });

  it("names the days that still have stops to book on a trip-scoped turn", async () => {
    const answer = textOf(
      await probe().doGenerate(
        askPrompt({ kind: "trip" }, [
          {
            toolName: "read_trip",
            value: {
              ...TRIP_READOUT,
              days: [
                { day: 1, date: "2026-09-08", cities: [], stopCount: 2, stops: [], toBook: 2, costSubtotal: 500 },
                { day: 2, date: "2026-09-09", cities: [], stopCount: 1, stops: [], toBook: 0, costSubtotal: 500 },
                { day: 3, date: "2026-09-10", cities: [], stopCount: 1, stops: [], toBook: 1, costSubtotal: 0 },
              ],
            },
          },
          { toolName: "find_free_time", value: FREE_READOUT },
        ]),
      ),
    );
    expect(answer).toContain("3 stops still need booking: day 1 (2), day 3 (1).");
  });

  // The singular, pinned on its own: only the plural was asserted, and the
  // sentence read "1 stop still need booking" for a fortnight of this branch.
  // It is prose a user reads in the assistant's own answer, on the only path a
  // deployment runs (re-review, 2026-08-29).
  it("agrees with itself when exactly one stop is left to book", async () => {
    const answer = textOf(
      await probe().doGenerate(
        askPrompt({ kind: "trip" }, [
          {
            toolName: "read_trip",
            value: {
              ...TRIP_READOUT,
              days: [
                { day: 1, date: "2026-09-08", cities: [], stopCount: 2, stops: [], toBook: 0, costSubtotal: 500 },
                { day: 2, date: "2026-09-09", cities: [], stopCount: 1, stops: [], toBook: 1, costSubtotal: 500 },
              ],
            },
          },
          { toolName: "find_free_time", value: FREE_READOUT },
        ]),
      ),
    );
    expect(answer).toContain("1 stop still needs booking: day 2 (1).");
    expect(answer).not.toContain("1 stop still need booking");
  });

  it("stays quiet about booking when nothing is outstanding", async () => {
    const answer = textOf(
      await probe().doGenerate(
        askPrompt({ kind: "trip" }, [
          { toolName: "read_trip", value: TRIP_READOUT },
          { toolName: "find_free_time", value: FREE_READOUT },
        ]),
      ),
    );
    expect(answer).not.toMatch(/need booking/);
  });

  it("says so rather than inventing one when the trip has no open time", async () => {
    const answer = textOf(
      await probe().doGenerate(
        askPrompt({ kind: "trip" }, [
          { toolName: "read_trip", value: { ...TRIP_READOUT, conflicts: [] } },
          {
            toolName: "find_free_time",
            value: {
              ...FREE_READOUT,
              searched: "the whole trip",
              days: [{ ...FREE_READOUT.days[0]!, freeMinutes: 0, morningMinutes: 0, afternoonMinutes: 0, eveningMinutes: 0, longestGap: null }],
              gaps: [],
            },
          },
        ]),
      ),
    );
    expect(answer).toContain("I found no open time on the whole trip between 08:00 and 22:00.");
  });

  it("streams the answer sentence by sentence as one text part", async () => {
    const result = (await probe().doStream(
      askPrompt({ kind: "trip" }, [
        { toolName: "read_trip", value: TRIP_READOUT },
        { toolName: "find_free_time", value: FREE_READOUT },
      ]),
    )) as { stream: ReadableStream<{ type: string; id?: string; delta?: string }> };
    const parts: { type: string; id?: string; delta?: string }[] = [];
    for await (const part of result.stream as unknown as AsyncIterable<{ type: string; id?: string; delta?: string }>) {
      parts.push(part);
    }
    expect(parts[0]!.type).toBe("stream-start");
    expect(parts.at(-1)!.type).toBe("finish");
    expect(parts.filter((p) => p.type === "text-start")).toHaveLength(1);
    expect(parts.filter((p) => p.type === "text-end")).toHaveLength(1);
    const deltas = parts.filter((p) => p.type === "text-delta");
    expect(deltas.length).toBeGreaterThan(1);
    // Every delta belongs to the one text part, and concatenating them
    // reproduces the answer with its spacing intact.
    expect(new Set(deltas.map((d) => d.id)).size).toBe(1);
    expect(deltas.map((d) => d.delta).join("")).toContain("Japan runs to 3 days, starting 2026-09-08. There are");
  });

  it("streams the tool calls whole on the first step", async () => {
    const result = (await probe().doStream(askPrompt({ kind: "trip" }))) as {
      stream: ReadableStream<{ type: string; toolName?: string }>;
    };
    const parts: { type: string; toolName?: string }[] = [];
    for await (const part of result.stream as unknown as AsyncIterable<{ type: string; toolName?: string }>) {
      parts.push(part);
    }
    expect(parts.filter((p) => p.type === "tool-call").map((p) => p.toolName)).toEqual([
      "read_trip",
      "find_free_time",
    ]);
  });

  // The window, not just the reading. Turn 2 of a client-held thread carries
  // turn 1's tool results; counting those as "already asked" made every turn
  // after the first answer from stale readouts without calling a tool.
  it("ignores a previous turn's tool results and asks again", async () => {
    const stale = { toolName: "read_trip", value: { ...TRIP_READOUT, name: "STALE" } };
    const priorTurn = askPrompt({ kind: "trip" }, [stale]).prompt;
    const secondTurn = {
      tools: askPrompt({ kind: "trip" }).tools,
      prompt: [...priorTurn, { role: "user", content: [{ type: "text", text: "and now?" }] }],
    };

    const calls = callsOf(await probe().doGenerate(secondTurn));
    expect(calls.map((c) => c.toolName)).toEqual(["read_trip", "find_free_time"]);
  });

  // ADR-058 decision 9: a viewer's turn is handed `read_trip` and `read_day`
  // alone, and calling a tool the turn was not offered would end it.
  it("reads without find_free_time on a turn that was not handed it", async () => {
    const viewerTurn = { ...askPrompt({ kind: "trip" }), tools: [{ name: "read_trip" }, { name: "read_day" }] };
    const calls = callsOf(await probe().doGenerate(viewerTurn));
    expect(calls.map((c) => c.toolName)).toEqual(["read_trip"]);
  });

  // M52 decision 13: "near here" on an under-way trip is the near-now search,
  // and the answer names where it looked. Offered only then, so a planning
  // turn asked the same thing does not reach for it.
  it("searches near now when it was handed the tool and asked about nearby, and names the anchor", async () => {
    const question = "find coffee near here";
    const underway = { ...askPrompt({ kind: "trip" }, [], { question }), tools: [...askPrompt({ kind: "trip" }).tools, { name: "find_places_near_now" }] };
    const calls = callsOf(await probe().doGenerate(underway));
    expect(calls.map((c) => c.toolName)).toEqual(["read_trip", "find_free_time", "find_places_near_now"]);
    expect(JSON.parse(calls[2]!.input)).toEqual({ queries: ["coffee"] });
    expect(callsOf(await probe().doGenerate(askPrompt({ kind: "trip" }, [], { question }))).map((c) => c.toolName)).not.toContain(
      "find_places_near_now",
    );

    const near = { results: [{ query: "coffee", candidates: [{ ref: 1, name: "⟦Sant'Eustachio⟧" }] }], near: { name: "⟦Roman Forum⟧", is: "the stop under way" } };
    const answer = textOf(
      await probe().doGenerate(
        askPrompt({ kind: "trip" }, [{ toolName: "read_trip", value: TRIP_READOUT }, { toolName: "find_places_near_now", value: near }], { question }),
      ),
    );
    expect(answer).toContain("I searched near Roman Forum: Sant'Eustachio.");
  });

  // KI-2026-11-01-w: a trip turn enters Schedule (M57 part 4), which holds no
  // place search, so "near here" switches to Discover in the step that reads
  // and searches in the next, the path a real model takes. Searching from
  // Schedule fails the eval's `switchesBefore`; never switching never searches.
  it("switches to Discover before the near-now search when it entered as Schedule", async () => {
    const question = "find coffee near here";
    const schedule = { ...askPrompt({ kind: "trip" }, [], { question }), tools: [...askPrompt({ kind: "trip" }).tools, { name: "switch_persona" }] };
    const first = callsOf(await probe().doGenerate(schedule));
    expect(first.map((c) => c.toolName)).toEqual(["read_trip", "switch_persona", "find_free_time"]);
    expect(JSON.parse(first[1]!.input)).toMatchObject({ to: "discover" });

    const switched = { toolName: "switch_persona", value: { switched: true, note: "From your next step you are discover." } };
    const discover = {
      ...askPrompt({ kind: "trip" }, [{ toolName: "read_trip", value: TRIP_READOUT }, switched], { question }),
      tools: [...askPrompt({ kind: "trip" }).tools, { name: "find_places_near_now" }],
    };
    const second = callsOf(await probe().doGenerate(discover));
    expect(second.map((c) => c.toolName)).toEqual(["find_places_near_now"]);
    expect(JSON.parse(second[0]!.input)).toEqual({ queries: ["coffee"] });

    // Not a playbook ask and not a nearby one: no switch at all.
    const plain = { ...askPrompt({ kind: "trip" }), tools: [...askPrompt({ kind: "trip" }).tools, { name: "switch_persona" }] };
    expect(callsOf(await probe().doGenerate(plain)).map((c) => c.toolName)).not.toContain("switch_persona");
  });

  it("answers turn 2 from turn 2's results, never the ones before its question", async () => {
    const priorTurn = askPrompt({ kind: "trip" }, [
      { toolName: "read_trip", value: { ...TRIP_READOUT, name: "STALE" } },
    ]).prompt;
    const answer = textOf(
      await probe().doGenerate({
        prompt: [
          ...priorTurn,
          { role: "user", content: [{ type: "text", text: "and now?" }] },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "fresh",
                toolName: "read_trip",
                output: { type: "json", value: { ...TRIP_READOUT, name: "FRESH" } },
              },
            ],
          },
        ],
      }),
    );
    expect(answer).toContain("FRESH runs to 3 days");
    expect(answer).not.toContain("STALE");
  });

  // Reading the CONVERSATION rather than a counter is what makes this correct
  // across retries: a re-issued first step must ask again, not answer with
  // nothing to answer from.
  it("asks again on a repeated first step instead of latching", async () => {
    const model = probe();
    await model.doGenerate(askPrompt({ kind: "trip" }));
    const second = await model.doGenerate(askPrompt({ kind: "trip" }));
    expect(callsOf(second)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// The write half of an ask turn (M9)
// ---------------------------------------------------------------------------

const READ_RESULTS = [
  { toolName: "read_trip", value: TRIP_READOUT },
  { toolName: "read_day", value: DAY_READOUT },
  { toolName: "find_free_time", value: FREE_READOUT },
];

const QUEUED = { toolName: "AddActivity", value: { queued: true, type: "AddActivity" } };

describe("simulatedModel — proposing a change", () => {
  it("proposes after reading, when the question asks for a change and write tools are offered", async () => {
    const result = await probe().doGenerate(
      askPrompt({ kind: "day", dayIndex: 2 }, READ_RESULTS, { question: "add a coffee stop", writeTools: true }),
    );
    // One change for an ordinary request, so the card path stays reachable
    // on the switched-off deployment (ADR-067 decision 5).
    // 1-based on the wire, matching the scope's 0-based dayIndex 2.
    expect(callsOf(result).map((c) => [c.toolName, JSON.parse(c.input)])).toEqual([
      ["AddActivity", { title: "Sample: coffee stop", dayRef: "day 3" }],
    ]);
    expect(result.finishReason.unified).toBe("tool-calls");
  });

  // A plan turn steers a coverage note in as the newest user message
  // (handleAskRequest `planStep`); the simulated model must keep reading the
  // person's own question, or the switched-off deployment answers a
  // draft-the-trip chip with a read.
  it("still proposes when the server's coverage note is the newest user message", async () => {
    const options = askPrompt({ kind: "trip" }, READ_RESULTS, { question: "how should I start planning this trip?", writeTools: true });
    options.prompt.splice(2, 0, { role: "user", content: `${PLAN_NOTE_PREFIX} no timed activity yet on day 1.` } as never);
    const result = await probe().doGenerate(options);
    expect(callsOf(result).map((c) => c.toolName)).toContain("AddActivity");
  });

  // ...and more than one for a request to plan, which the server stores as
  // suggestions (ADR-067 decision 4).
  it("proposes two stops for a request to plan the day", async () => {
    const result = await probe().doGenerate(
      askPrompt({ kind: "day", dayIndex: 2 }, READ_RESULTS, {
        question: "Day 3 is empty — what could I do with it?",
        writeTools: true,
      }),
    );
    expect(callsOf(result).map((c) => JSON.parse(c.input))).toEqual([
      { title: "Sample: coffee stop", dayRef: "day 3" },
      { title: "Sample: evening stroll", dayRef: "day 3" },
    ]);
  });

  it.each(["add a day in Kyoto", "plan another day", "add a full day at the end"])(
    "adds a day after the last and fills it, for %s",
    async (question) => {
      const result = await probe().doGenerate(askPrompt({ kind: "trip" }, READ_RESULTS, { question, writeTools: true }));
      expect(callsOf(result).map((c) => [c.toolName, JSON.parse(c.input)])).toEqual([
        ["AddDay", {}],
        // Timed, so the suggested day draws them (m40-big-change.spec.ts).
        ["AddActivity", { title: "Sample: coffee stop", dayRef: "day 4", timeWindow: { start: "09:00", end: "09:30" } }],
        ["AddActivity", { title: "Sample: evening stroll", dayRef: "day 4", timeWindow: { start: "18:00", end: "19:00" } }],
      ]);
    },
  );

  // M9's honest unknowns, at the source: the model that plans on the
  // switched-off deployment must not write a price it does not have.
  it("proposes NO cost and NO location", async () => {
    const result = await probe().doGenerate(
      askPrompt({ kind: "trip" }, READ_RESULTS, { question: "add a coffee stop", writeTools: true }),
    );
    // Witness: without this, a trip-scoped turn that stopped emitting tool
    // calls would make the loop below run zero times and report this test
    // green while covering nothing.
    expect(callsOf(result).length).toBeGreaterThan(0);
    for (const call of callsOf(result)) {
      const input = JSON.parse(call.input) as Record<string, unknown>;
      expect(input).not.toHaveProperty("cost");
      // No location means `enrichCommandLocations` no-ops, so the simulated
      // path still cannot reach LocationIQ. Since ADR-033 retired the command
      // endpoint's canned plan, this is the only place that guarantee is kept.
      expect(input).not.toHaveProperty("location");
      expect(JSON.stringify(input)).not.toContain("amountMinor");
    }
  });

  it("adds the day it needs, in the same batch, on an empty trip", async () => {
    const result = await probe().doGenerate(
      askPrompt({ kind: "trip" }, [{ toolName: "read_trip", value: { ...TRIP_READOUT, dayCount: 0, days: [] } }], {
        question: "add a coffee stop",
        writeTools: true,
      }),
    );
    expect(callsOf(result).map((c) => c.toolName)).toEqual(["AddDay", "AddActivity", "AddActivity"]);
  });

  it("never proposes when write tools are not offered, however imperative the question", async () => {
    const result = await probe().doGenerate(
      askPrompt({ kind: "trip" }, READ_RESULTS, { question: "add a coffee stop", writeTools: false }),
    );
    expect(callsOf(result)).toEqual([]);
    expect(textOf(result)).toContain("Japan runs to 3 days");
  });

  // The suggestion chips ask "What's the plan for day 2?" verbatim
  // (suggestedQuestions.ts), and "What still needs booking?" is another. A
  // question must not draft a change.
  it.each([
    "how does this look?",
    "What's the plan for day 2?",
    "Where's the most free time on day 2?",
    "What on day 2 still needs booking?",
    "There are 2 conflicts still open — what should I do about them?",
  ])("answers %s without proposing anything", async (question) => {
    const result = await probe().doGenerate(
      askPrompt({ kind: "trip" }, READ_RESULTS, { question, writeTools: true }),
    );
    expect(callsOf(result)).toEqual([]);
  });

  // The two chips that ask for IDEAS rather than for a fact. Neither carries a
  // change VERB, so both used to fall through to "the trip runs to 0 days… no
  // open time" — the empty-trip one being literally the first step of "plan a
  // trip from start to finish" (final branch review, finding 1).
  it.each([
    "There are no days yet — how should I start planning this trip?",
    "Day 3 is empty — what could I do with it?",
  ])("drafts a proposal for %s", async (question) => {
    const result = await probe().doGenerate(
      askPrompt({ kind: "trip" }, READ_RESULTS, { question, writeTools: true }),
    );
    expect(callsOf(result).map((c) => c.toolName)).toContain("AddActivity");
  });

  // The near miss the object anchor in PLANNING_PROMPTS exists for: "…do with"
  // is the empty-day chip, "…do about" is the conflict chip, and the second is
  // a question the assistant answers rather than a change it drafts.
  it.each([
    "There's 1 conflict still open — what should I do about it?",
    "There's 1 conflict on day 3 — how should I fix it?",
    "What on day 3 still needs booking?",
  ])("answers %s without drafting anything", async (question) => {
    const result = await probe().doGenerate(
      askPrompt({ kind: "trip" }, READ_RESULTS, { question, writeTools: true }),
    );
    expect(callsOf(result)).toEqual([]);
  });

  it("points a single queued change at its card", async () => {
    const result = await probe().doGenerate(
      askPrompt({ kind: "day", dayIndex: 2 }, [...READ_RESULTS, QUEUED], { question: "add a coffee stop", writeTools: true }),
    );
    expect(textOf(result)).toContain("I've drafted 1 change for day 3. Nothing is applied yet.");
    expect(textOf(result)).toContain("approve to put them on the board, or reject to leave the trip exactly as it is");
  });

  it("speaks once the proposal is queued, and never claims it applied", async () => {
    const result = await probe().doGenerate(
      askPrompt({ kind: "day", dayIndex: 2 }, [...READ_RESULTS, QUEUED, QUEUED], {
        question: "add a coffee stop",
        writeTools: true,
      }),
    );
    expect(callsOf(result)).toEqual([]);
    const text = textOf(result);
    expect(text).toContain("I've drafted 2 changes for day 3. Nothing is applied yet.");
    expect(text).toContain("They usually go on the board as suggestions, or below when they cannot");
    expect(text).toContain("AI is switched off on this deployment");
    // The words that would be a lie.
    expect(text).not.toMatch(/\bI (added|moved|removed|applied)\b/);
    expect(result.finishReason.unified).toBe("stop");
  });

  // The other half of the same gate: the phrasings above must reach the LIBRARY
  // branch, not the invented-sample-stops one. `search_playbooks` first,
  // because the savedDayId has to come from the library.
  it.each([
    "find me a ready-made day for Kyoto",
    "show me a saved day for Kyoto",
    "insert a playbook day",
  ])("reaches for the library on %s, rather than inventing stops", async (question) => {
    const result = await probe().doGenerate(
      askPrompt({ kind: "trip" }, READ_RESULTS, { question, writeTools: true }),
    );
    expect(callsOf(result).map((c) => c.toolName)).toEqual(["search_playbooks"]);
  });

  // KI-2026-09-08-d: the picker used to take `found.days[0]` with no
  // exclusions, so a searcher whose own day sorted first would be handed a
  // proposal to add their own day back — which `addCounts` (savedDayAdds.ts)
  // then never credits, because it excludes an author adding their own day.
  // The first non-`mine` result is the one this turn can propose honestly.
  it("skips the searcher's own day and picks the first day that is not theirs", async () => {
    const searchResult = {
      toolName: "search_playbooks",
      value: {
        searched: "Kyoto",
        days: [
          { savedDayId: "mine-1", name: "My day", cities: ["Kyoto"], stopCount: 2, totalCost: null, adds: 0, mine: true },
          {
            savedDayId: "theirs-1",
            name: "Their day",
            cities: ["Kyoto"],
            stopCount: 3,
            totalCost: null,
            adds: 2,
            mine: false,
          },
        ],
      },
    };
    const result = await probe().doGenerate(
      askPrompt({ kind: "trip" }, [...READ_RESULTS, searchResult], {
        question: "find me a ready-made day",
        writeTools: true,
      }),
    );
    const calls = callsOf(result);
    expect(calls.map((c) => c.toolName)).toEqual(["insert_playbook_day"]);
    expect(JSON.parse(calls[0]!.input)).toEqual({ savedDayId: "theirs-1" });
  });

  // When every result is the searcher's own, there is nothing this turn can
  // honestly propose — it must say so, the same as an empty library.
  it("proposes nothing when every result found is the searcher's own day", async () => {
    const searchResult = {
      toolName: "search_playbooks",
      value: {
        searched: "Kyoto",
        days: [
          { savedDayId: "mine-1", name: "My day", cities: ["Kyoto"], stopCount: 2, totalCost: null, adds: 0, mine: true },
        ],
      },
    };
    const result = await probe().doGenerate(
      askPrompt({ kind: "trip" }, [...READ_RESULTS, searchResult], {
        question: "find me a ready-made day",
        writeTools: true,
      }),
    );
    expect(callsOf(result)).toEqual([]);
  });

  // KI-2026-09-08-c: "find me a day in Kyoto and add it" names no library
  // concept, so it used to fall through to the sample-stops branch and draft
  // "Sample: coffee stop", which the card drew exactly like a real library
  // day. Asking to FIND a day is the library's own phrase ("Find a day worth
  // borrowing" on the landing), so it searches; nothing found is said plainly.
  describe("a request to find a day (KI-2026-09-08-c)", () => {
    const LIBRARY_TOOLS = ["search_playbooks", "insert_playbook_day", "switch_persona"];
    const withLibrary = (prompt: ReturnType<typeof askPrompt>) => ({
      ...prompt,
      tools: [...prompt.tools, ...LIBRARY_TOOLS.map((name) => ({ name }))],
    });

    it.each(["find me a day in Kyoto and add it", "find me a day in Kyoto", "look for a good day in Osaka and add it", "get us another day for Kyoto"])(
      "switches to Discover and searches the library on %s, never inventing a stop",
      async (question) => {
        const reading = callsOf(await probe().doGenerate(withLibrary(askPrompt({ kind: "trip" }, [], { question, writeTools: true }))));
        expect(reading.map((c) => c.toolName)).toEqual(["read_trip", "switch_persona", "find_free_time"]);
        const searching = callsOf(
          await probe().doGenerate(withLibrary(askPrompt({ kind: "trip" }, READ_RESULTS, { question, writeTools: true }))),
        );
        expect(searching.map((c) => c.toolName)).toEqual(["search_playbooks"]);
      },
    );

    it("declines in words when the library has no day, and drafts nothing", async () => {
      const empty = { toolName: "search_playbooks", value: { searched: "Kyoto", days: [] } };
      const result = await probe().doGenerate(
        withLibrary(askPrompt({ kind: "trip" }, [...READ_RESULTS, empty], { question: "find me a day in Kyoto and add it", writeTools: true })),
      );
      expect(callsOf(result)).toEqual([]);
      expect(textOf(result)).toContain("I couldn't find a day in the playbook library to suggest for this trip.");
      expect(textOf(result)).toContain("Discover");
      expect(textOf(result)).not.toContain("Sample:");
    });

    it("classifies a request to find a day as a write, so the turn is handed the tools to search and insert", async () => {
      const result = await probe().doGenerate({
        prompt: [
          { role: "system", content: ASK_INTENT_INSTRUCTION },
          { role: "user", content: [{ type: "text", text: "find me a day in Kyoto" }] },
        ],
      });
      expect(textOf(result)).toBe(askIntentVerdictText("edit"));
    });

    // The other direction: ordinary planning words still propose as before.
    // Each is a near miss of the rule — a day to ADD rather than find, a time
    // slot rather than a day, a free day in the trip itself.
    it.each([
      ["add a coffee stop", ["AddActivity"]],
      ["find time for lunch and add it", ["AddActivity"]],
      ["find a free day and add a coffee stop", ["AddActivity"]],
      ["find an open day and add a coffee stop", ["AddActivity"]],
      ["add a day in Kyoto", ["AddDay", "AddActivity", "AddActivity"]],
      ["Day 3 is empty — what could I do with it?", ["AddActivity", "AddActivity"]],
    ])("still proposes on %s", async (question, expected) => {
      const result = await probe().doGenerate(withLibrary(askPrompt({ kind: "trip" }, READ_RESULTS, { question, writeTools: true })));
      expect(callsOf(result).map((c) => c.toolName)).toEqual(expected);
    });
  });

  it("does not propose twice in one turn", async () => {
    const result = await probe().doGenerate(
      askPrompt({ kind: "trip" }, [...READ_RESULTS, QUEUED], { question: "add a coffee stop", writeTools: true }),
    );
    expect(callsOf(result)).toEqual([]);
  });
});

// The pre-turn classification call (askIntent.ts). Every deployed environment
// runs with `ai-live` off, so if this branch did not exist the classifier
// would fail open on every deployed turn and the whole optimisation would buy
// nothing there.
describe("simulatedModel — the intent classification call", () => {
  /** A classification call: the marker instruction, no scope line, no tools. */
  function classifyPrompt(question: string) {
    return {
      prompt: [
        { role: "system", content: ASK_INTENT_INSTRUCTION },
        { role: "user", content: [{ type: "text", text: question }] },
      ],
    };
  }

  it("answers a question with a structured verdict and no tool call", async () => {
    const result = await probe().doGenerate(classifyPrompt("Which day has the most free time?"));
    expect(callsOf(result)).toEqual([]);
    expect(textOf(result)).toBe(askIntentVerdictText("question"));
  });

  // **`edit`, not `plan` — KI-2026-09-12-a, closed.** This model had two
  // verdicts where the real one has four, so every "write turn" in the
  // integration suite was really a `plan` turn and `edit` was unreachable end
  // to end. The entry says the split is a product judgement about the real
  // classifier's prompt; M9's design makes it, and it is the same one the live
  // instruction already states — `plan` is a whole itinerary or several days,
  // and one imperative about one stop is not that.
  it("answers a bounded change with the edit verdict", async () => {
    const result = await probe().doGenerate(classifyPrompt("Add a coffee stop to day 2"));
    expect(textOf(result)).toBe(askIntentVerdictText("edit"));
  });

  it("answers a whole-itinerary request with the plan verdict", async () => {
    for (const question of ["plan me a six day trip to Kyoto", "there are no days yet — how should I start planning this trip?"]) {
      const result = await probe().doGenerate(classifyPrompt(question));
      expect(textOf(result), question).toBe(askIntentVerdictText("plan"));
    }
  });

  // **`sure`, always, and it is honest rather than convenient.** This is a
  // deterministic predicate over a regex; it is not hesitating. Reporting
  // `unsure` would route every simulated write turn to a stronger tier for a
  // doubt nothing has, and would make the suite's tier assertions measure a
  // fiction.
  it("is always sure, because it is a predicate rather than a model", async () => {
    for (const question of ["Which day has the most free time?", "Add a coffee stop to day 2", "plan me a six day trip"]) {
      const result = await probe().doGenerate(classifyPrompt(question));
      expect(JSON.parse(textOf(result)).certainty, question).toBe("sure");
    }
  });

  // **The assertion that actually protects the deployed path.** The three
  // above check this model's own output; this one drives it through the real
  // `classifyAskIntent`, so the SDK's schema parsing is in the loop. Before
  // the KI-88 fix the simulated model emitted a bare `write`, which is not
  // JSON for the response schema `Output.choice` now sends — every turn on
  // every deployed environment (where `ai-live` is off, always) would have
  // failed open and the optimisation would have bought nothing, silently, on
  // the only path anyone experiences.
  it("produces a verdict the real classifier parses, on both answers", async () => {
    const question = await classifyAskIntent(simulatedModel(), "Which day has the most free time?");
    expect(question).toMatchObject({ intent: "question", source: "model", failedOpen: false });

    const write = await classifyAskIntent(simulatedModel(), "Add a coffee stop to day 2");
    expect(write).toMatchObject({ intent: "write", source: "model", failedOpen: false });
  });

  // The same `asksForAChange` judgement that decides whether this model
  // proposes, so the verdict and the behaviour cannot disagree — a chip
  // classified `question` that this model then wants to propose on would leave
  // `askChipCoverage.test.ts` asserting against a tool set the turn no longer has.
  it("classifies a planning prompt as a write, exactly as it would propose on one", async () => {
    const result = await probe().doGenerate(
      classifyPrompt("There are no days yet — how should I start planning this trip?"),
    );
    expect(textOf(result)).toBe(askIntentVerdictText("plan"));
  });

  // **The gate that made most of `PLAYBOOK_PROMPTS` dead code.** The classifier
  // consulted `asksForAChange` alone, but `askTurn` reaches the library branch
  // on `asksForAPlaybookDay` — so a request that names the library without a
  // change verb was called a question, was offered no write tools, and could
  // never reach the branch written for it. Both phrasings below were measured
  // broken on the deployed preview, 2026-09-08; `ai-live` is off there, so the
  // simulated path is the only path anyone can click.
  it.each([
    "find me a ready-made day for Kyoto",
    "show me a saved day for Kyoto",
    "insert a playbook day",
    "browse the library for a day in Kyoto",
  ])("classifies %s as a write, because it is one this model would propose on", async (question) => {
    // `edit`: inserting one ready-made day is a bounded change, not an
    // itinerary. What this assertion is about is the EFFECT axis — that it is
    // not classified `question` — and both write classes keep the write tools.
    const result = await probe().doGenerate(classifyPrompt(question));
    expect(textOf(result)).toBe(askIntentVerdictText("edit"));
  });

  // Without this the classification call would be read as an opening turn:
  // no tool results yet means "ask the read tools", which answers a
  // classifier with `read_trip` and fails open every time.
  it("is recognised by its instruction, not by the absence of tools", async () => {
    const withTools = await probe().doGenerate({
      ...classifyPrompt("Add a coffee stop to day 2"),
      tools: [{ name: "read_trip" }, { name: "AddActivity" }],
    });
    expect(callsOf(withTools)).toEqual([]);
    expect(textOf(withTools)).toBe(askIntentVerdictText("edit"));
  });
});

// **The deployed symptom, not the architectural gap** (M9 design §1).
//
// `ai-live` is off in every deployed environment, so this model IS the
// classifier everywhere anybody can click. `CHANGE_VERBS` deliberately excludes
// the word "plan" — sound, because *"What's the plan for day 2"* is a question
// — and the cost of that exclusion was that M9's headline flow, and KI-12's
// gate box, classified as a question and were handed no write tools at all.
describe("simulatedModel — a request for a whole itinerary", () => {
  function verdictFor(question: string) {
    return probe()
      .doGenerate({
        prompt: [
          { role: "system", content: ASK_INTENT_INSTRUCTION },
          { role: "user", content: [{ type: "text", text: question }] },
        ],
      })
      .then((result) => JSON.parse(textOf(result)) as { intent: string; certainty: string });
  }

  it.each([
    "plan me a six day trip to Kyoto",
    "Plan a 3 day trip to Rochester ny",
    "Create a 7 day itinerary for Rochester NY",
    "there are no days yet — how should I start planning this trip?",
  ])("classifies %s as a plan", async (question) => {
    expect((await verdictFor(question)).intent).toBe("plan");
  });

  // The phrasing the exclusion existed to protect, and the reason the fix is a
  // lookbehind rather than dropping the guard: `plan` after an article or a
  // possessive is a NOUN, and the noun is what a question uses.
  it.each([
    "What's the plan for day 2?",
    "does my plan look balanced",
    "is that plan too packed",
  ])("still classifies %s as a question", async (question) => {
    expect((await verdictFor(question)).intent).toBe("question");
  });

  // One stop is an `edit`, a whole itinerary is a `plan`, and one empty day is
  // an `edit` — filling a day is bounded however open-ended the wording.
  it.each([
    ["Add a coffee stop to day 2", "edit"],
    ["move the temple to day 4", "edit"],
    ["Day 3 is empty — what could I do with it?", "edit"],
    ["find me a ready-made day for Kyoto", "edit"],
  ])("classifies %s as %s", async (question, expected) => {
    expect((await verdictFor(question)).intent).toBe(expected);
  });
});


// **The classifier and the turn shape must not disagree** — `asksToWrite` is
// one predicate for exactly that reason, and its own comment says so.
//
// The first spelling of `asksForAnItinerary` joined `asksToWrite` and left
// `askTurn`'s proposal branch checking `asksForAChange` alone, so "plan me a
// six day trip" was classified a write, handed the write tools, did its reads
// and then answered in prose without drafting anything. That is the same
// failure the 2026-09-08 browser walk measured for `asksForAPlaybookDay`.
// Caught by CodeRabbit on PR #184.
describe("simulatedModel — a write turn proposes on every phrasing it classifies as one", () => {
  /** The tools this model calls on the step AFTER it has read the trip. */
  async function secondStepCalls(question: string) {
    const result = await probe().doGenerate(
      askPrompt({ kind: "trip" }, [{ toolName: "read_trip", value: TRIP_READOUT }], {
        question,
        writeTools: true,
      }),
    );
    return callsOf(result).map((call) => call.toolName);
  }

  it.each([
    "add a coffee stop to day 1",
    "plan me a six day trip to Kyoto",
    "Create a 7 day itinerary for Rochester NY",
    "there are no days yet — how should I start planning this trip?",
  ])("drafts changes for %s", async (question) => {
    const names = await secondStepCalls(question);
    expect(names.length, `${question} proposed nothing`).toBeGreaterThan(0);
    expect(names.every((name) => name === "AddActivity" || name === "AddDay"), names.join(",")).toBe(true);
  });

  // The other half, so the rule is "agree", not "always propose": a question
  // still reads and answers.
  it("still proposes nothing for a question", async () => {
    expect(await secondStepCalls("which day has the most free time?")).toEqual([]);
  });
});

// ADR-058's topic notebook, on its second step: the topic is read from what
// follows "about", so a verb before it ("show me…") cannot become the topic.
describe("simulatedModel — a notebook about a topic", () => {
  const SEARCHED = {
    toolName: "search_widgets",
    value: { matches: [{ insert: { name: "spend_breakdown", params: {} }, selects: { entity: "activity", filters: ["tag"] } }] },
  };
  const notebookStep = async (question: string) => {
    const result = await probe().doGenerate({
      tools: [{ name: "search_widgets" }, { name: "insert_text" }, { name: "insert_widget" }],
      prompt: [
        { role: "system", content: ["You are a test.", askScopeLine({ kind: "page", pageId: "6e9a2c9e-3f7a-4b6e-9d3f-2b1a5c8d7e6f" })].join("\n") },
        { role: "user", content: [{ type: "text", text: question }] },
        {
          role: "tool",
          content: [{ type: "tool-result", toolCallId: "c0", toolName: SEARCHED.toolName, output: { type: "json", value: SEARCHED.value } }],
        },
      ],
    });
    const calls = callsOf(result);
    const widget = calls.find((c) => c.toolName === "insert_widget");
    const text = calls.find((c) => c.toolName === "insert_text");
    return {
      tag: (JSON.parse(widget!.input) as { params: { tag: string } }).params.tag,
      heading: (JSON.parse(text!.input) as { markdown: string }).markdown.split("\n")[0],
    };
  };

  it.each([
    ["show me a notebook about hiking", "outdoors"],
    ["make a notebook about museums", "museum"],
    ["make a notebook about bars", "drinks"],
    ["make a notebook about meals", "meal"],
  ])("files %j under the %s tag", async (question, tag) => {
    expect((await notebookStep(question)).tag).toBe(tag);
  });

  // The heading is what the reader sees, so it says the tag's label ("Food"),
  // never its key ("Meal").
  it("heads the section with the tag's label, not its key", async () => {
    expect((await notebookStep("make a notebook about meals")).heading).toBe("## Food");
  });
});

// ADR-058: the page surface is classified too, and the switched-off
// deployment has to give the same two answers a live classifier is asked for.
describe("simulatedModel — the page classification call", () => {
  it("classifies a notebook request as compose and a question as a question, through the real classifier", async () => {
    const compose = await classifyAskIntent(simulatedModel(), "make a notebook about meals", [], undefined, undefined, "page");
    expect(compose).toMatchObject({ taskClass: "compose", failedOpen: false });

    const question = await classifyAskIntent(
      simulatedModel(),
      "how much am I spending on food?",
      [],
      undefined,
      undefined,
      "page",
    );
    expect(question).toMatchObject({ taskClass: "question", failedOpen: false });
  });
});

// M45: the account surface. Its four tools are the whole of what it holds —
// calling `read_trip` there ends the turn with `NoSuchToolError` — so the
// flag-off path has to reach for the aggregate a question needs, by phrase,
// and answer from what came back.
describe("simulatedModel — the account surface", () => {
  const ACCOUNT_TOOLS = ["spend_by_category", "places_visited", "visit_counts", "suggest_next_country", "open_trip"];

  function accountPrompt(question: string, results: { toolName: string; value: unknown }[] = []) {
    const base = askPrompt({ kind: "account" }, results, { question });
    return { ...base, tools: ACCOUNT_TOOLS.map((name) => ({ name })) };
  }

  it.each([
    ["what was my most expensive meal?", "spend_by_category", { category: "meal" }],
    ["how many countries have I been to?", "places_visited", {}],
    ["which city have I been to most?", "visit_counts", { by: "city" }],
    ["which country should I visit next?", "suggest_next_country", {}],
  ])("asks %j with %s, and never read_trip", async (question, tool, input) => {
    const calls = callsOf(await probe().doGenerate(accountPrompt(question)));
    expect(calls.map((c) => [c.toolName, JSON.parse(c.input)])).toEqual([[tool, input]]);
  });

  // Minor units in two currencies are two scales: 12,000 is not more than
  // 4,000 when one is dollars and the other euros, so each currency gets its own.
  it("names the priciest meal in each currency, never comparing across them", async () => {
    const spend = {
      tripsCounted: 3,
      categories: [
        {
          category: "meal",
          currency: "EUR",
          totalMinor: 4_500,
          stops: 2,
          mostExpensive: { title: "Seafood dinner", tripName: "Lisbon", perPersonMinor: 4_000, totalMinor: 4_000 },
        },
        {
          category: "meal",
          currency: "USD",
          totalMinor: 27_000,
          stops: 2,
          mostExpensive: { title: "Kaiseki dinner", tripName: "Kyoto", perPersonMinor: 12_000, totalMinor: 24_000 },
        },
      ],
    };
    const text = textOf(
      await probe().doGenerate(accountPrompt("what was my most expensive meal?", [{ toolName: "spend_by_category", value: spend }])),
    );
    expect(text).toContain("Kaiseki dinner");
    expect(text).toContain("$120.00");
    expect(text).toContain("Seafood dinner");
    expect(text).toContain("€40.00");
  });

  it("counts the countries, names the most-visited city and suggests only an unvisited country", async () => {
    const places = {
      tripsCounted: 3,
      countries: [{ code: "JP", name: "Japan" }, { code: "PT", name: "Portugal" }],
      cities: [{ city: "Kyoto", countryCode: "JP" }],
      unknownStops: 0,
    };
    const counts = { tripsCounted: 3, by: "city", places: [{ place: "Kyoto", countryCode: "JP", trips: 2, days: 3, stops: 4 }], unknownStops: 0 };
    const next = {
      tripsCounted: 3,
      visited: [{ code: "JP", name: "Japan", region: "East Asia" }],
      unvisited: [{ region: "East Asia", countries: ["South Korea", "Taiwan"] }],
    };
    const say = async (question: string, toolName: string, value: unknown) =>
      textOf(await probe().doGenerate(accountPrompt(question, [{ toolName, value }])));

    expect(await say("how many countries have I been to?", "places_visited", places)).toContain("2 countries");
    expect(await say("which city have I been to most?", "visit_counts", counts)).toContain("Kyoto");
    expect(await say("which country should I visit next?", "suggest_next_country", next)).toContain("South Korea");
  });

  // D6's walk from Home: the trip is named, never chosen by the stand-in.
  it.each([
    ["open my Kyoto trip on the map", { trip: "Kyoto", view: "Map" }],
    ["take me to my Lisbon trip", { trip: "Lisbon" }],
  ])("asks open_trip for %j, and says what came of it", async (question, input) => {
    const calls = callsOf(await probe().doGenerate(accountPrompt(question)));
    expect(calls.map((c) => [c.toolName, JSON.parse(c.input)])).toEqual([["open_trip", input]]);
    const said = async (value: unknown) => textOf(await probe().doGenerate(accountPrompt(question, [{ toolName: "open_trip", value }])));
    expect(await said({ queued: true, note: "queued" })).toContain("Taking you there now.");
    expect(await said({ queued: false, refused: "You are not travelling on a trip called “Kyoto”." })).toContain("not travelling on");
  });

  it("classifies an account question as a question", async () => {
    const verdict = await classifyAskIntent(simulatedModel(), "which city have I been to most?", [], undefined, undefined, "account");
    expect(verdict).toMatchObject({ taskClass: "question", offTopic: false, failedOpen: false });
  });
});

// M45 D9: a playbook page. The flag-off path reads the page, drafts one of a
// shared day's two writes with the trip and day as the person named them, and
// asks which when they named neither — never a trip it chose.
describe("simulatedModel — the playbook pages", () => {
  const SHARED_DAY = ["read_playbook", "add_playbook_to_trip", "start_trip_with_playbook"];
  const onDay = { kind: "playbook", page: { kind: "day", savedDayId: "6f9619ff-8b86-4011-b42d-00c04fc964ff" } } as const;

  function playbookPrompt(question: string, results: { toolName: string; value: unknown }[] = [], tools = SHARED_DAY) {
    return { ...askPrompt(onDay, results, { question }), tools: tools.map((name) => ({ name })) };
  }

  it("reads the playbook, then names its stops", async () => {
    const question = "what does this day cover?";
    expect(callsOf(await probe().doGenerate(playbookPrompt(question))).map((c) => c.toolName)).toEqual(["read_playbook"]);
    const day = {
      name: "Kyoto, on foot",
      summary: null,
      cities: ["Kyoto"],
      dayCount: 1,
      days: [{ day: 1, stops: [{ title: "Nishiki Market", start: "10:00", end: null, place: null, city: "Kyoto", costPerPerson: null, notes: null }] }],
    };
    expect(textOf(await probe().doGenerate(playbookPrompt(question, [{ toolName: "read_playbook", value: day }])))).toContain(
      "Nishiki Market",
    );
  });

  it("drafts adding it to the trip and day as named, and asks which when either is missing", async () => {
    const calls = callsOf(await probe().doGenerate(playbookPrompt("add this to my Kyoto trip on day 3")));
    expect(calls.map((c) => [c.toolName, JSON.parse(c.input)])).toEqual([["add_playbook_to_trip", { trip: "Kyoto", day: 3 }]]);
    for (const question of ["add this to a trip", "add this to my Kyoto trip"]) {
      const step = await probe().doGenerate(playbookPrompt(question));
      expect(callsOf(step), question).toEqual([]);
      expect(textOf(step), question).toContain("Which of your trips");
    }
  });

  it("drafts a new trip, and says why when a write was refused", async () => {
    const question = "start a trip with this day";
    expect(callsOf(await probe().doGenerate(playbookPrompt(question))).map((c) => c.toolName)).toEqual(["start_trip_with_playbook"]);
    const refused = { queued: false, refused: "They can open Rome but not edit it." };
    const said = textOf(
      await probe().doGenerate(playbookPrompt("add this to my Rome trip on day 1", [{ toolName: "add_playbook_to_trip", value: refused }])),
    );
    expect(said).toContain("not edit it");
  });

  it("reads a list page's own list, the only tool it holds", async () => {
    const calls = callsOf(await probe().doGenerate(playbookPrompt("which of these is cheapest?", [], ["search_this_page"])));
    expect(calls.map((c) => c.toolName)).toEqual(["search_this_page"]);
  });
});

// ADR-072: the switched-off deployment can take you places too, or e2e could
// not reach a reply that does. One call, then a sentence.
describe("simulatedModel — taking you somewhere", () => {
  function goPrompt(scope: AskScope, question: string, results: { toolName: string; value: unknown }[] = [], extra: string[] = []) {
    const base = askPrompt(scope, results, { question });
    return { ...base, tools: [...base.tools, { name: "go_to" }, ...extra.map((name) => ({ name }))] };
  }

  it.each([
    ["show this on the map", { view: "Map" }],
    ["show me day 2 on the map", { view: "Map", day: 2 }],
    ["open the packing notebook", { notebook: "packing" }],
    ["switch to the calendar", { view: "Calendar" }],
  ])("asks go_to for %j, before reading anything", async (question, input) => {
    const calls = callsOf(await probe().doGenerate(goPrompt({ kind: "trip" }, question)));
    expect(calls.map((c) => [c.toolName, JSON.parse(c.input)])).toEqual([["go_to", input]]);
  });

  it("answers as before when the request goes nowhere, or go_to was not handed over", async () => {
    const reads = (result: Generated) => callsOf(result).map((c) => c.toolName);
    expect(reads(await probe().doGenerate(goPrompt({ kind: "trip" }, "What's the plan for day 2?")))).toContain("read_trip");
    expect(reads(await probe().doGenerate(goPrompt({ kind: "trip" }, "is there an open stretch on day 3?")))).toContain("read_trip");
    expect(reads(await probe().doGenerate(askPrompt({ kind: "trip" }, [], { question: "show this on the map" })))).toContain("read_trip");
  });

  it("says it is going, or why not, from what go_to answered", async () => {
    const said = async (value: unknown) =>
      textOf(await probe().doGenerate(goPrompt({ kind: "trip" }, "show this on the map", [{ toolName: "go_to", value }])));
    expect(await said({ queued: true, note: "queued" })).toContain("Taking you there now.");
    expect(await said({ queued: false, refused: "There is no day 9: this trip has 2." })).toContain("There is no day 9");
  });

  it("asks to turn a notebook's editing on, and says the card is waiting", async () => {
    const page = { kind: "page" as const, pageId: "p1" };
    const calls = callsOf(await probe().doGenerate(goPrompt(page, "turn on editing", [], ["insert_text", "propose_notebook_editing"])));
    expect(calls.map((c) => [c.toolName, JSON.parse(c.input)])).toEqual([["propose_notebook_editing", { on: true }]]);
    const off = callsOf(await probe().doGenerate(goPrompt(page, "turn editing off", [], ["insert_text", "propose_notebook_editing"])));
    expect(off.map((c) => [c.toolName, JSON.parse(c.input)])).toEqual([["propose_notebook_editing", { on: false }]]);
    const text = textOf(
      await probe().doGenerate(
        goPrompt(page, "turn on editing", [{ toolName: "propose_notebook_editing", value: { queued: true, note: "card" } }], [
          "insert_text",
          "propose_notebook_editing",
        ]),
      ),
    );
    expect(text).toContain("Approve the card");
  });
});
