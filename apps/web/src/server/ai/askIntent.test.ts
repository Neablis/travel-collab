// The pre-turn classifier (askIntent.ts).
//
// Everything here is about the ASYMMETRY the module is built on: a question
// wrongly given write tools costs ~3,400 tokens, a change request wrongly
// denied them cannot act at all. So the interesting cases are not "does it
// classify correctly" — they are "what does it do when it can't", and the
// answer has to be `write` every time.
import { describe, expect, it } from "vitest";
import type { LanguageModel } from "ai";
import { tierFor } from "@/server/assistant/taskClass";
import {
  ACCOUNT_INTENT_INSTRUCTION,
  ASK_INTENT_INSTRUCTION,
  PAGE_INTENT_INSTRUCTION,
  askIntentVerdictText,
  classifyAskIntent,
  isAskIntentCall,
  isBareAgreement,
  type AskCertainty,
  type AskTaskClass,
  OFF_TOPIC,
} from "@/server/ai/askIntent";

// The slice of a call the assertions below read. Structural for the same
// reason `simulatedModel` is: LanguageModelV4CallOptions lives in a package
// apps/web does not depend on.
interface SeenCall {
  tools?: unknown;
  prompt?: readonly { role?: string; content?: unknown }[];
  maxOutputTokens?: number;
  abortSignal?: AbortSignal;
  responseFormat?: { type?: string; schema?: unknown };
  reasoning?: string;
}

/**
 * A model that emits `text` verbatim, and records what it was asked with.
 *
 * `text` is what the provider puts on the wire, NOT a verdict: since the
 * verdict became a schema (KI-88) the interesting inputs are the ones that are
 * not valid JSON for it, and those have to be spelled out literally.
 */
function modelSaying(text: string, finishReason = "stop") {
  const seen: SeenCall[] = [];
  const model = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test/classifier",
    supportedUrls: {},
    doGenerate: async (options: SeenCall) => {
      seen.push(options);
      // What a real provider does: the signal reaches `fetch`, and an aborted
      // one throws before a byte goes out. Without this the abort test below
      // would assert our own call site rather than the behaviour.
      options.abortSignal?.throwIfAborted();
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: finishReason, raw: undefined },
        usage: {
          inputTokens: { total: 151, noCache: 151, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 1, text: undefined, reasoning: undefined },
        },
        warnings: [],
      };
    },
  } as unknown as LanguageModel;
  return { model, seen };
}

/**
 * A model that fills in the structured verdict properly.
 *
 * Built through `askIntentVerdictText` on purpose: that is the same function
 * `simulatedModel` emits through, so every green assertion below is also a
 * round-trip of the wire shape the flag-off path — the only path any deployed
 * environment runs — produces. If an SDK upgrade moved the output helper off
 * the shape this file expects, it goes red rather than the deployment going
 * quiet. (It already paid for itself once: `certainty` moved the verdict from
 * `Output.choice`'s `{ result }` to an object, and the only edits needed here
 * were the two literals below.)
 */
function modelReturning(taskClass: AskTaskClass | typeof OFF_TOPIC | "compose", certainty: AskCertainty = "sure") {
  return modelSaying(askIntentVerdictText(taskClass, certainty));
}

function modelThatThrows(err: unknown) {
  return {
    specificationVersion: "v4",
    provider: "test",
    modelId: "test/classifier",
    supportedUrls: {},
    doGenerate: async () => {
      throw err;
    },
  } as unknown as LanguageModel;
}

describe("classifyAskIntent", () => {
  it("narrows to read-only on an unambiguous question", async () => {
    const { model } = modelReturning("question");
    const result = await classifyAskIntent(model, "How is the trip looking?");
    expect(result).toMatchObject({ intent: "question", failedOpen: false });
    // The RAW structured verdict, not the parsed enum — `intent` already
    // carries that, and this field's job is to stay useful when they disagree.
    expect(result.verdict).toBe('{"intent":"question","certainty":"sure"}');
    expect(result.certainty).toBe("sure");
  });

  it("keeps the write half on an unambiguous change request", async () => {
    const { model } = modelReturning("plan");
    const result = await classifyAskIntent(model, "Add a coffee stop to day 2");
    expect(result).toMatchObject({ intent: "write", failedOpen: false });
  });

  // Which model gave the verdict, so a deployment that has pointed
  // AI_CLASSIFIER_MODEL somewhere else can be judged on its own records rather
  // than on the answer model's name.
  it("records the model that classified", async () => {
    const result = await classifyAskIntent(modelReturning("question").model, "How is the trip looking?");
    expect(result.model).toBe("test/classifier");
    // The rule short-circuits before any model exists to name.
    expect((await classifyAskIntent(modelReturning("question").model, "yes")).model).toBeNull();
  });

  // The load-bearing rule, in the three shapes it can arrive in.
  describe("fails open to the full tool set", () => {
    // **KI-88, the observed one.** 2026-08-29, live preview, `ai-live` on,
    // `deepseek/deepseek-v4-flash-0731`: "What day risks being too draining or
    // complicated?" classified `write` with `verdict: ""` because the model
    // spent its whole 8-token budget reasoning and emitted no text. Step 1
    // then cost 4,906 tokens — the full 15-tool payload, the entire saving
    // gone. Structured output does not make this impossible (a budget can
    // still run out), it makes it a MISS rather than a misread: the field is
    // never populated, so the turn fails open loudly instead of the SDK
    // handing us an empty string to guess at.
    it("when the output budget ran out before the model filled the field in", async () => {
      const { model } = modelSaying("", "length");
      const result = await classifyAskIntent(model, "What day risks being too draining or complicated?");
      expect(result).toMatchObject({ intent: "write", failedOpen: true });
      // And it must not report the call as free. KI-88 read as costless for
      // hours precisely because the fail-open branch threw the usage away.
      expect(result.usage.inputTokens).toBe(151);
    });

    it("when the model answers in prose instead of the schema", async () => {
      const result = await classifyAskIntent(modelSaying("It depends on what you mean.").model, "hmm");
      expect(result.intent).toBe("write");
      expect(result.failedOpen).toBe(true);
      // The text itself survives the throw — it is the whole diagnosis of a
      // model whose output style this classifier cannot use.
      expect(result.verdict).toContain("It depends on what you mean.");
    });

    // Valid JSON, wrong value. The schema is what rejects it now; nothing
    // downstream normalises or guesses.
    it("when the model returns a value the schema does not allow", async () => {
      const result = await classifyAskIntent(modelSaying('{"intent":"maybe","certainty":"sure"}').model, "hmm");
      expect(result).toMatchObject({ intent: "write", failedOpen: true });
      expect(result.verdict).toContain("maybe");
    });

    // **The second field fails open exactly like the first.** A model that
    // answers the class and skips `certainty` is the shape `Output.object`
    // rejects, so it lands in the same branch as a missing `intent` — which is
    // what keeps `FAIL_OPEN_CERTAINTY` a statement about parsing rather than a
    // default somebody has to remember to apply.
    it("when the model gives a class but no certainty", async () => {
      const result = await classifyAskIntent(modelSaying('{"intent":"question"}').model, "hmm");
      expect(result).toMatchObject({ intent: "write", taskClass: "plan", certainty: "unsure", failedOpen: true });
    });

    it("when the model answers with nothing at all", async () => {
      const result = await classifyAskIntent(modelSaying("").model, "hmm");
      expect(result).toMatchObject({ intent: "write", failedOpen: true });
    });

    it("when the call throws, without propagating the throw", async () => {
      const promise = classifyAskIntent(modelThatThrows(new Error("gateway exploded")), "Add a stop");
      await expect(promise).resolves.toMatchObject({ intent: "write", failedOpen: true });
      expect((await promise).verdict).toContain("gateway exploded");
    });

    // A cost optimisation must not be able to break a turn — including on a
    // rejection that cannot even be turned into a string.
    it("when the thrown value has no usable string form", async () => {
      const hostile = Object.create(null) as object;
      await expect(classifyAskIntent(modelThatThrows(hostile), "Add a stop")).resolves.toMatchObject({
        intent: "write",
        failedOpen: true,
      });
    });

    it("when the request was already aborted", async () => {
      const controller = new AbortController();
      controller.abort();
      await expect(
        classifyAskIntent(modelReturning("question").model, "How is the trip looking?", [], controller.signal),
      ).resolves.toMatchObject({ intent: "write", failedOpen: true });
    });
  });

  // The whole point of the call: ~85% of a step's fixed input cost is tool
  // schemas, so a classification that carried them would buy nothing. Asserted
  // on what the model was actually handed, not on the call site.
  it("sends no tools and one short instruction", async () => {
    const { model, seen } = modelReturning("question");
    await classifyAskIntent(model, "How is the trip looking?");

    expect(seen).toHaveLength(1);
    const call = seen[0]!;
    expect(call.tools ?? []).toEqual([]);
    const system = (call.prompt ?? []).filter((m) => m.role === "system").map((m) => String(m.content));
    // The instruction is re-sent on every turn; a ceiling on it is a ceiling
    // on the saving. 600 characters (~150 tokens) until 2026-10-10, raised to
    // 800 (~200) for the off-topic line: still a twentieth of the ~4,200 tokens
    // of tool schemas the call exists to keep off a question turn.
    expect(system.join("\n").length).toBeLessThan(800);
  });

  // The Fix that closed KI-88, asserted on what the PROVIDER is handed rather
  // than on our call site: the two words are a constraint the model is given,
  // not a string we hope it echoes.
  it("constrains the answer to the two verdicts with a response schema", async () => {
    const { model, seen } = modelReturning("question");
    await classifyAskIntent(model, "How is the trip looking?");

    const format = seen[0]!.responseFormat;
    expect(format?.type).toBe("json");
    expect(JSON.stringify(format?.schema)).toContain('"enum":["off_topic","question","edit","plan"]');
  });

  // KI-88 again, from the other side: a model left at its provider's default
  // thinking spends the verdict budget before it answers. Haiku 5.5, the
  // classifier from 2026-10-10, thinks by default.
  it("asks the provider for low reasoning, not its default", async () => {
    const { model, seen } = modelReturning("question");
    await classifyAskIntent(model, "How is the trip looking?");

    expect(seen[0]!.reasoning).toBe("low");
  });

  // The budget has to hold a reasoning preamble AND the answer — an 8-token
  // ceiling is what KI-88 actually was. It is still a ceiling, because an
  // unbounded output on an operator-configured model is a cost hole.
  it("budgets enough output for a model that reasons before it answers", async () => {
    const { model, seen } = modelReturning("question");
    await classifyAskIntent(model, "How is the trip looking?");
    expect(seen[0]!.maxOutputTokens).toBeGreaterThan(64);
    expect(seen[0]!.maxOutputTokens).toBeLessThanOrEqual(1024);
  });

  it("records the classification's own cost and latency", async () => {
    const { model } = modelReturning("question");
    const result = await classifyAskIntent(model, "How is the trip looking?", [], undefined, stepClock());
    expect(result.usage).toEqual({ inputTokens: 151, outputTokens: 1, totalTokens: 152 });
    expect(result.latencyMs).toBe(10);
  });

  // ---------------------------------------------------------------------
  // The turn that writes is often the one that says least
  // ---------------------------------------------------------------------

  // Mitchell's live thread, 2026-08-29, verbatim. The first message read the
  // trip and proposed nothing; "Yes go ahead" made ten write calls. Classified
  // in isolation it is a question — reasonably — and the assistant would have
  // had no tool to act with on the one turn that mattered.
  const MITCHELL_REQUEST =
    "Lets fit the day trip into that day, feel free to remove any conflicting events, we can leave in the morning, hit up the temple and eat lunch in nara after seeing the deer park, and be back in kyoto that night";
  const MITCHELL_ASSISTANT =
    "I've drafted 8 changes for day 3 — removing the two afternoon stops that clash and adding the Nara temple, the deer park and lunch. Nothing is applied yet.";

  describe("a bare agreement", () => {
    it("keeps the write tools for “Yes go ahead”, without calling a model at all", async () => {
      const { model, seen } = modelReturning("question");
      const result = await classifyAskIntent(model, "Yes go ahead", [
        { role: "user", text: MITCHELL_REQUEST },
        { role: "assistant", text: MITCHELL_ASSISTANT },
      ]);

      expect(result).toMatchObject({ intent: "write", source: "affirmation", failedOpen: false });
      // The rule is the point: a model that confidently answered "question"
      // to three bare words would have been believed.
      expect(seen).toHaveLength(0);
    });

    it("recognises the short agreements people actually type", () => {
      for (const agreement of ["yes", "Yes.", "yep", "ok", "Okay!", "sure", "do it", "go ahead", "yes please", "sounds good", "perfect, go ahead", "Yes, apply them"]) {
        expect(isBareAgreement(agreement)).toBe(true);
      }
    });

    // The rule has to stop where a real instruction starts, or it stops being
    // a rule about agreement and becomes a second classifier.
    it("leaves anything longer than an agreement to the model", () => {
      for (const message of [
        "yes, but move the temple to day 4 first",
        "which day has the most free time?",
        MITCHELL_REQUEST,
        "",
      ]) {
        expect(isBareAgreement(message)).toBe(false);
      }
    });
  });

  // M68 decision 6: the card's *Continue with days 12–14* is a plan turn by
  // construction. A model asked about those words is free to call them a
  // question or an edit, and the turn would then have eight steps and no plan
  // instruction for the days it was sent to finish.
  describe("a plan continuation", () => {
    it("is a plan, decided by the rule without calling a model", async () => {
      const { model, seen } = modelReturning("question");
      const result = await classifyAskIntent(model, "Continue with days 12–14", [
        { role: "assistant", text: MITCHELL_ASSISTANT },
      ]);
      // Its own source, not `affirmation`: admission narrows a determined
      // class to the plan tools, and the ledger's tally of agreements stays one.
      expect(result).toMatchObject({ taskClass: "plan", certainty: "sure", failedOpen: false, source: "continuation" });
      expect(seen).toHaveLength(0);
    });

    it("is only that sentence: anything more is the model's to read", async () => {
      const { model, seen } = modelReturning("edit");
      const result = await classifyAskIntent(model, "Continue with days 12–14 but skip the museums");
      expect(result.taskClass).toBe("edit");
      expect(seen).toHaveLength(1);
    });
  });

  describe("conversational context", () => {
    it("shows the classifier the two messages before this one", async () => {
      const { model, seen } = modelReturning("plan");
      await classifyAskIntent(model, "and the same for day 4?", [
        { role: "user", text: MITCHELL_REQUEST },
        { role: "assistant", text: MITCHELL_ASSISTANT },
      ]);

      const user = (seen[0]!.prompt ?? []).filter((m) => m.role === "user");
      const text = JSON.stringify(user);
      expect(text).toContain("Lets fit the day trip into that day");
      expect(text).toContain("I've drafted 8 changes for day 3");
      expect(text).toContain("and the same for day 4?");
      // Still no tools. That is where the ~3,400 tokens live, and context is
      // prose — the whole reason this stayed affordable.
      expect(seen[0]!.tools ?? []).toEqual([]);
    });

    it("truncates a long prior message rather than re-spending the saving", async () => {
      const { model, seen } = modelReturning("plan");
      await classifyAskIntent(model, "and day 4?", [{ role: "assistant", text: "x".repeat(5000) }]);
      const prompt = JSON.stringify(seen[0]!.prompt);
      expect(prompt).toContain("…");
      // 300 characters a message, so a paragraph-long answer cannot cost more
      // than about 75 tokens of the ~150-token call.
      const longestRun = Math.max(...prompt.match(/x+/g)!.map((run) => run.length));
      expect(longestRun).toBe(300);
    });

    it("records the input it classified, so a bad verdict is separable from a bad input", async () => {
      const withContext = await classifyAskIntent(modelReturning("plan").model, "and day 4?", [
        { role: "assistant", text: MITCHELL_ASSISTANT },
      ]);
      expect(withContext.context).toContain("I've drafted 8 changes");
      expect(withContext.source).toBe("model");

      const opening = await classifyAskIntent(modelReturning("question").model, "how does this look?");
      expect(opening.context).toBeNull();
    });
  });

  // The marker is how the flag-off path recognises a classification call
  // (simulatedModel.ts). Round-tripped here so it cannot be reworded on one
  // side only — the same protection `askScopeLine`/`parseAskScope` has.
  it("marks its own instruction recognisably", () => {
    expect(isAskIntentCall(ASK_INTENT_INSTRUCTION)).toBe(true);
    expect(isAskIntentCall("You are the travel-collab trip assistant.")).toBe(false);
  });
});

/** 10ms per read, so a latency assertion is a fact rather than a range. */
function stepClock(): () => number {
  let t = 0;
  return () => (t += 10);
}

// **`certainty` — the widened band** (M9 design §1a).
//
// Two things were the same value before it existed: "confidently a question"
// and "unsure, defaulting to plan". The old instruction forced the second into
// `plan`, which took the strongest model and the full tool set for a turn the
// classifier had merely hesitated over — and threw away what it actually
// thought, so the guess rate was structurally unobservable.
// The off-topic gate (2026-10-10). "What's better, a Phillips or a flat head
// screwdriver?" was answered in full in production because the classifier had
// no other place to put it. Only a SURE verdict refuses — a wrongly refused trip
// question is the worse mistake — and either way the turn is a question, so the
// verdict can never widen what a turn holds.
describe("off-topic", () => {
  it("refuses a message the classifier is sure has nothing to do with the trip", async () => {
    const result = await classifyAskIntent(modelReturning(OFF_TOPIC, "sure").model, "Phillips or flat head?");
    expect(result).toMatchObject({ offTopic: true, taskClass: "question", intent: "question", certainty: "sure" });
  });

  it("lets an unsure off-topic verdict through as a question", async () => {
    const result = await classifyAskIntent(modelReturning(OFF_TOPIC, "unsure").model, "Is a multitool worth packing?");
    expect(result).toMatchObject({ offTopic: false, taskClass: "question", certainty: "unsure" });
  });

  it("gates a notebook page the same way", async () => {
    const page = await classifyAskIntent(modelReturning(OFF_TOPIC, "sure").model, "Write me a poem about cats", [], undefined, Date.now, "page");
    expect(page).toMatchObject({ offTopic: true, taskClass: "question" });
  });

  it("tells both classifiers what off-topic means, travel help included", async () => {
    for (const surface of ["board", "page"] as const) {
      const { model, seen } = modelReturning("question");
      await classifyAskIntent(model, "How is the trip looking?", [], undefined, Date.now, surface);
      const system = (seen[0]!.prompt ?? []).filter((m) => m.role === "system").map((m) => String(m.content)).join("\n");
      expect(system).toContain('"off_topic"');
      expect(system).toContain("visas");
    }
  });
});

describe("certainty", () => {
  it("keeps the class the classifier chose, and still hands over the write tools", async () => {
    const { model } = modelReturning("question", "unsure");
    const result = await classifyAskIntent(model, "what about day three");
    // The class is what it said — not rounded up to `plan` to buy the tools.
    expect(result.taskClass).toBe("question");
    expect(result.certainty).toBe("unsure");
    // ...and the effect axis resolves upward anyway, which is rule 1 said on
    // the axis it is about: a change request wrongly denied write tools cannot
    // act at all, and "probably a question" is not a good enough reason to risk
    // that.
    expect(result.intent).toBe("write");
    expect(result.failedOpen).toBe(false);
  });

  it("withholds only on a question the classifier was sure about", async () => {
    const sure = await classifyAskIntent(modelReturning("question", "sure").model, "how is the trip looking?");
    expect(sure.intent).toBe("question");
  });

  // The rule's own comment says it is deliberately not a parser: "Yes go ahead"
  // can be agreeing to a single stop or to a six-day itinerary. That admission
  // used to be expressible only as `plan` with nothing flagged.
  it("calls a bare agreement unsure, because the rule says it cannot tell", async () => {
    const result = await classifyAskIntent(modelReturning("question").model, "yes go ahead");
    expect(result).toMatchObject({ source: "affirmation", taskClass: "edit", certainty: "unsure", intent: "write" });
  });

  // What an agreement agrees to is already spelled out, so it runs on `mid`
  // (edit + unsure), not the strong tier `plan` sends it to: "go ahead with
  // those" for six listed writes cost ~14x the request it agreed to
  // (2026-10-10). The page surface keeps its own class.
  it("runs a bare agreement on the mid tier, and recognises 'go ahead with those'", async () => {
    const result = await classifyAskIntent(modelReturning("question").model, "Go ahead with those");
    expect(result.source).toBe("affirmation");
    expect(tierFor(result.taskClass, result.certainty)).toBe("mid");
    const page = await classifyAskIntent(modelReturning("question").model, "yes go ahead", [], undefined, Date.now, "page");
    expect(page.taskClass).toBe("compose");
  });

  // The instruction is re-sent on every turn, so the band had to replace the
  // old tie-break line rather than sit beside it — keeping both would count the
  // bias twice AND spend the budget the whole call exists to protect.
  it("replaced the old tie-break line rather than adding to it", () => {
    expect(ASK_INTENT_INSTRUCTION).not.toContain('If you are unsure, use "plan"');
    expect(ASK_INTENT_INSTRUCTION).toContain("unsure");
  });
});

// ---------------------------------------------------------------------------
// ADR-058: the page surface's classifier
// ---------------------------------------------------------------------------

describe("the page classifier", () => {
  it("asks the page's question, and reads a compose or question verdict", async () => {
    const compose = modelSaying(askIntentVerdictText("compose"));
    const result = await classifyAskIntent(compose.model, "make a notebook about meals", [], undefined, undefined, "page");
    expect(result).toMatchObject({ taskClass: "compose", intent: "write", failedOpen: false });
    const system = compose.seen[0]!.prompt?.find((message) => message.role === "system")?.content;
    expect(system).toBe(PAGE_INTENT_INSTRUCTION);

    const question = modelSaying(askIntentVerdictText("question"));
    expect(
      await classifyAskIntent(question.model, "how much am I spending on food?", [], undefined, undefined, "page"),
    ).toMatchObject({ taskClass: "question", intent: "question" });
  });

  // The page's intents are its own: a board verdict is not one of them, and
  // the SDK's schema check turns it into the fail-open branch.
  it("fails open to compose, the page's default, never to the board's plan", async () => {
    const result = await classifyAskIntent(
      modelSaying(askIntentVerdictText("plan")).model,
      "hmm",
      [],
      undefined,
      undefined,
      "page",
    );
    expect(result).toMatchObject({ taskClass: "compose", failedOpen: true, certainty: "unsure" });
  });
});

// M45: the account surface answers questions across trips and writes nothing,
// so its classifier has one job — the off-topic gate — and every doubt is a
// question, never the board's `plan` (which would buy the strong tier for a
// turn that cannot plan anything).
describe("the account classifier", () => {
  it("asks its own question, and refuses what it is sure is off-topic", async () => {
    const offTopic = modelReturning(OFF_TOPIC, "sure");
    const result = await classifyAskIntent(offTopic.model, "write me a poem", [], undefined, undefined, "account");
    expect(result).toMatchObject({ offTopic: true, taskClass: "question" });
    const system = offTopic.seen[0]!.prompt?.find((message) => message.role === "system")?.content;
    expect(system).toBe(ACCOUNT_INTENT_INSTRUCTION);
    expect(isAskIntentCall(system as string)).toBe(true);
  });

  it("fails open to a question, never to plan", async () => {
    const result = await classifyAskIntent(modelSaying("not json").model, "hmm", [], undefined, undefined, "account");
    expect(result).toMatchObject({ taskClass: "question", failedOpen: true });
    const agreed = await classifyAskIntent(modelReturning("question").model, "yes go ahead", [], undefined, undefined, "account");
    expect(agreed.taskClass).toBe("question");
  });
});
