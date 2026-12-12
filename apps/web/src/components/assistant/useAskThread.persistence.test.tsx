// **The conversation survives a reload** — M9's third remainder, at the hook.
//
// `askThreadStore.test.ts` covers what is written and what comes back.
// What only this file can cover is what the HOOK owns: that a stored
// conversation comes back on the next mount, that the ids it restores do not
// collide with the ones this session is about to mint, and that a new
// conversation forgets rather than merely empties.
//
// **This header used to claim a third invariant — "a restored thread must not
// overwrite a live one" — and that claim was stale** (CodeRabbit, PR #184).
// The restore effect replaces UNCONDITIONALLY, deliberately: `persistAs` IS the
// conversation's identity, so a surface that switches conversations should get
// the new one rather than keep the old, and making that one rule instead of two
// is why the guard went. An invariant stated in a comment with no test
// enforcing it is a documented recurring defect class in this repo (KI-1,
// KI-14) — so it is corrected here rather than left to read as coverage.
//
// A reload is simulated by unmounting and mounting again under the same name,
// which is what a reload is to a component.
import { ASK_RETRACT_CHUNK } from "@tc/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ApiError } from "@/lib/apiClient";
import { useAskThread } from "./useAskThread";
import { beyondTripThreadName, loadAskThread, saveAskThread } from "@/components/assistant/askThreadStore";
import { ownedAskName } from "@/lib/askOwnership";
import type { AssistantTurn } from "./Transcript";
import type { ProposalStatus } from "./ProposalCard";
import { registerPaletteCommands } from "@/components/palette/paletteRegistry";

// Who is signed in: every stored name is theirs (`ownedAskName`), so a
// conversation is mounted under its own name and found in storage under
// `NAME`, the owned one.
const session = vi.hoisted(() => ({ user: { id: "user-a" } as { id: string } | null | undefined }));
vi.mock("@/components/account/useSessionUser", async (orig) => ({
  ...(await orig<typeof import("@/components/account/useSessionUser")>()),
  useKnownSessionUser: () => session.user,
}));
const USER = "user-a";

const TRIP = "11111111-2222-4333-8444-555566667777";
const CONVERSATION = `trip:${TRIP}`;
const NAME = ownedAskName(USER, CONVERSATION);

function mount(persistAs: string | undefined) {
  return renderHook(() =>
    useAskThread({
      tripId: TRIP,
      scope: { kind: "trip" },
      errorMessage: (error: ApiError) => error.message,
      ...(persistAs === undefined ? {} : { persistAs }),
    }),
  );
}

/** A fetch that answers the ask endpoint with one SSE text delta. */
function answeringFetch(text: string) {
  return vi.fn(
    async () =>
      new Response(`data: ${JSON.stringify({ type: "text-delta", delta: text })}\n\ndata: [DONE]\n\n`, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
  );
}

/** A fetch that answers the ask endpoint with these UI-message-stream frames. */
function framesFetch(frames: object[]) {
  const body = `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`;
  return vi.fn(async () => new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }));
}

const stored: AssistantTurn[] = [
  { id: "u1", role: "user", text: "how does this trip look?" },
  { id: "a2", role: "assistant", text: "Kyoto 2027 runs to 3 days.", tools: [], pending: false },
];

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  session.user = { id: USER };
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("useAskThread — durability", () => {
  // M45 D7: Home's rail is no trip's. Its turn goes to the account door, and
  // its conversation is kept under the scope's own name, apart from any trip's.
  it("posts an account conversation to the account door, and keeps it under its own name", async () => {
    const fetch = answeringFetch("Kyoto, on 2 trips.");
    vi.stubGlobal("fetch", fetch);
    const name = beyondTripThreadName({ kind: "account" });
    const { result } = renderHook(() =>
      useAskThread({ scope: { kind: "account" }, errorMessage: (error: ApiError) => error.message, persistAs: name }),
    );
    await act(async () => {
      await result.current.runAsk("which city have I been to most?");
    });

    const [url] = fetch.mock.calls[0] as unknown as [string];
    expect(new URL(url, "http://localhost").pathname).toBe("/api/ask");
    expect(loadAskThread(ownedAskName(USER, name)).map((turn) => turn.text)).toEqual(["which city have I been to most?", "Kyoto, on 2 trips."]);
    expect(loadAskThread(NAME)).toEqual([]);
  });

  // PR 426 review, finding 1: two accounts on one browser. Home's account
  // conversation is wholly personal, and every account used to land on the
  // same stored one: B saw A's spend and places, and posted them as history.
  it("gives another account on this browser none of this one's conversation", async () => {
    const account = beyondTripThreadName({ kind: "account" });
    const mountAccount = () =>
      renderHook(() =>
        useAskThread({ scope: { kind: "account" }, errorMessage: (error: ApiError) => error.message, persistAs: account }),
      );
    vi.stubGlobal("fetch", answeringFetch("You spent most in Kyoto."));
    const a = mountAccount();
    await act(async () => {
      await a.result.current.runAsk("what was my most expensive meal?");
    });
    a.unmount();

    session.user = { id: "user-b" };
    const fetch = answeringFetch("Lisbon, once.");
    vi.stubGlobal("fetch", fetch);
    const b = mountAccount();
    await act(async () => {
      await b.result.current.runAsk("where have I been?");
    });
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect((JSON.parse(String(init.body)) as { messages: unknown[] }).messages).toHaveLength(1);
    expect(b.result.current.thread.map((turn) => turn.text)).toEqual(["where have I been?", "Lisbon, once."]);
    b.unmount();

    session.user = { id: USER };
    const again = mountAccount();
    await waitFor(() => expect(again.result.current.thread).toHaveLength(2));
    expect(again.result.current.thread[0]!.text).toBe("what was my most expensive meal?");
  });

  // The owned name exists only once the session read answers, and a question
  // can be asked before it does (the e2e lane types at once). Learning who is
  // signed in must not abort that turn or wipe it with the stored thread.
  it("keeps a turn asked before the session answered, after the stored conversation", async () => {
    saveAskThread(NAME, stored);
    session.user = undefined;
    let answer: (response: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))));
    const view = mount(CONVERSATION);
    let turn: Promise<void> = Promise.resolve();
    act(() => {
      turn = view.result.current.runAsk("and the free time?");
    });

    session.user = { id: USER };
    view.rerender();
    await act(async () => {
      answer(await answeringFetch("Two free afternoons.")());
      await turn;
    });
    expect(view.result.current.thread.map((t) => t.text)).toEqual([
      "how does this trip look?",
      "Kyoto 2027 runs to 3 days.",
      "and the free time?",
      "Two free afternoons.",
    ]);
    const ids = view.result.current.thread.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("brings the conversation back on the next mount", async () => {
    saveAskThread(NAME, stored);
    const { result } = mount(CONVERSATION);
    await waitFor(() => expect(result.current.thread).toHaveLength(2));
    expect(result.current.thread.map((turn) => turn.text)).toEqual([
      "how does this trip look?",
      "Kyoto 2027 runs to 3 days.",
    ]);
  });

  // **Opt-in.** A surface that has not thought about what a restored transcript
  // means on it gets the behaviour it has today, and the stored thread of
  // another surface is not its business either.
  it("restores nothing when the caller did not name a conversation", async () => {
    saveAskThread(NAME, stored);
    const { result } = mount(undefined);
    // A restore would land in an effect, so let effects flush before deciding
    // that none did. `waitFor` polls, which is what makes the negative real
    // rather than a snapshot taken too early.
    await waitFor(() => expect(result.current.asking).toBe(false));
    expect(result.current.thread).toEqual([]);
  });

  // **The ids have to stay unique against the ones this session mints.**
  // `nextTurnId` counts from zero, so a restored `u1` and a new `u1` would
  // collide — and `patchAnswer` patches BY ID, so the new answer's deltas would
  // land on the restored turn.
  it("mints ids past anything it restored", async () => {
    saveAskThread(NAME, stored);
    const { result } = mount(CONVERSATION);
    await waitFor(() => expect(result.current.thread).toHaveLength(2));

    // A turn that fails immediately still mints both ids before it posts.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    await act(async () => {
      await result.current.runAsk("and the free time?");
    });

    const ids = result.current.thread.map((turn) => turn.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("u1");
    expect(ids).not.toContain("u3");
  });

  // "New conversation" forgets rather than just empties, so a user who asks for
  // one and then closes the tab does not come back to the old thread.
  // `clearAskThread` is the only thing that forgets — the save effect never
  // removes, deliberately (see the hook's own note).
  // **Switching trips used to move one trip's conversation onto another**
  // (CodeRabbit, PR #188). Effects run in declaration order, so on the render
  // where `persistAs` changes the restore has only SCHEDULED its `setThread`
  // and the save still sees the OLD thread — which it then wrote under the NEW
  // name. `saveAskThread` returns early on an empty thread rather than
  // removing, so the empty restore that followed could not undo it: opening
  // the second trip showed the first trip's conversation, and it persisted.
  it("does not carry one trip's conversation into another when the surface re-keys", async () => {
    const OTHER = "trip:99999999-2222-4333-8444-555566667777";
    saveAskThread(NAME, stored);

    const view = renderHook(
      ({ name }: { name: string }) =>
        useAskThread({
          tripId: TRIP,
          scope: { kind: "trip" },
          errorMessage: (error: ApiError) => error.message,
          persistAs: name,
        }),
      { initialProps: { name: CONVERSATION } },
    );
    await waitFor(() => expect(view.result.current.thread).toHaveLength(2));

    view.rerender({ name: OTHER });
    await waitFor(() => expect(view.result.current.thread).toHaveLength(0));

    // The trip with no conversation still has none — in storage, not just on
    // screen, which is the half that outlived the switch.
    expect(loadAskThread(ownedAskName(USER, OTHER))).toEqual([]);
    // And the trip that owns it kept it.
    expect(loadAskThread(NAME)).toHaveLength(2);
  });

  // **An error belongs to the conversation that produced it** (CodeRabbit, PR
  // #188). Re-keying aborted the request but left everything the request had
  // already put on screen: switching trips carried the previous trip's error
  // banner into a conversation that never failed — and a `status` still reading
  // "loading" would have left the composer disabled for a cancelled request.
  it("does not carry one trip's error into the next conversation", async () => {
    const OTHER = "trip:99999999-2222-4333-8444-555566667777";
    // A real 500, spelled out here because this file has no `jsonResponse`
    // helper — and a mock that merely THROWS would set an error too, which
    // would make this test pass for a reason it does not name.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "the assistant is unavailable" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );

    const view = renderHook(
      ({ name }: { name: string }) =>
        useAskThread({
          tripId: TRIP,
          scope: { kind: "trip" },
          errorMessage: (error: ApiError) => error.message,
          persistAs: name,
        }),
      { initialProps: { name: CONVERSATION } },
    );

    await act(async () => {
      await view.result.current.runAsk("how does this trip look?");
    });
    expect(view.result.current.askError).not.toBeNull();

    view.rerender({ name: OTHER });
    await waitFor(() => expect(view.result.current.askError).toBeNull());
    expect(view.result.current.asking).toBe(false);
  });

  it("forgets the stored conversation when a new one is started", async () => {
    saveAskThread(NAME, stored);
    const first = mount(CONVERSATION);
    await waitFor(() => expect(first.result.current.thread).toHaveLength(2));
    act(() => first.result.current.startNewConversation());
    await waitFor(() => expect(first.result.current.thread).toHaveLength(0));
    // Asserted on STORAGE rather than on the next mount: the thread being empty
    // on screen is what `startNewConversation` obviously does, and what this
    // test is about is whether the stored copy went with it.
    expect(window.localStorage.getItem(`ask_thread_v1:${NAME}`)).toBeNull();
  });

  // **The whole point, end to end: ask, reload, still there** — and it goes
  // through the hook's OWN save rather than through the store, which is the
  // only way this asserts the thing the gate box is about.
  it("persists a turn this session produced, and restores it on the next mount", async () => {
    vi.stubGlobal("fetch", answeringFetch("Kyoto 2027 runs to 3 days."));
    const first = mount(CONVERSATION);
    await act(async () => {
      await first.result.current.runAsk("how does this trip look?");
    });
    expect(first.result.current.thread.map((turn) => turn.text)).toEqual([
      "how does this trip look?",
      "Kyoto 2027 runs to 3 days.",
    ]);
    cleanup();

    const second = mount(CONVERSATION);
    await waitFor(() => expect(second.result.current.thread).toHaveLength(2));
    expect(second.result.current.thread.map((turn) => turn.text)).toEqual([
      "how does this trip look?",
      "Kyoto 2027 runs to 3 days.",
    ]);
  });

  // KI-2026-10-12-e: the server takes back a note written beside a tool call. A
  // reload must not bring it back. Real frames, so the ids the server names go
  // through `askAssistant`, unique per run as AI SDK 7 sends them.
  it("restores none of the text the server took back", async () => {
    const frames = [
      { type: "text-start", id: "0" },
      { type: "text-delta", id: "0", delta: "Checking day 1 first." },
      { type: "text-end", id: "0" },
      { type: ASK_RETRACT_CHUNK, data: { ids: ["0"] }, transient: true },
      { type: "tool-input-available", toolCallId: "c1", toolName: "read_day", input: { days: 1 } },
      { type: "text-start", id: "aitxt-1" },
      { type: "text-delta", id: "aitxt-1", delta: "Now the evening." },
      { type: "text-end", id: "aitxt-1" },
      { type: ASK_RETRACT_CHUNK, data: { ids: ["aitxt-1"] }, transient: true },
      { type: "tool-input-available", toolCallId: "c2", toolName: "read_day", input: { days: 1 } },
      { type: "text-start", id: "aitxt-2" },
      { type: "text-delta", id: "aitxt-2", delta: "Day 1 is free." },
      { type: "text-end", id: "aitxt-2" },
    ];
    vi.stubGlobal("fetch", framesFetch(frames));
    const first = mount(NAME);
    await act(async () => {
      await first.result.current.runAsk("when is day 1 free?");
    });
    cleanup();

    const second = mount(NAME);
    await waitFor(() => expect(second.result.current.thread).toHaveLength(2));
    expect(second.result.current.thread.map((turn) => turn.text)).toEqual(["when is day 1 free?", "Day 1 is free."]);
  });

  // A turn whose only words were a blank group the server then took back said
  // nothing, and must end the way a silent turn does. The answer bubble shows
  // the deltas either way; what decides the ending is the hook's own `streamed`,
  // so a retraction that updated only the bubble would leave an empty answer
  // where the stopped line belongs.
  const blankThenTakenBack = [
    { type: "text-start", id: "a" },
    { type: "text-delta", id: "a", delta: "\n\n" },
    { type: "text-end", id: "a" },
    { type: ASK_RETRACT_CHUNK, data: { ids: ["a"] }, transient: true },
  ];

  it("says a turn was stopped when the only text it wrote was taken back", async () => {
    vi.stubGlobal("fetch", framesFetch([...blankThenTakenBack, { type: "abort" }]));
    const { result } = mount(NAME);
    await act(async () => {
      await result.current.runAsk("plan every day in detail");
    });
    expect(result.current.thread.map((turn) => turn.text)).toEqual([
      "plan every day in detail",
      expect.stringContaining("took too long and was stopped"),
    ]);
  });

  it("rolls back a failed turn when the only text it wrote was taken back", async () => {
    vi.stubGlobal("fetch", framesFetch([...blankThenTakenBack, { type: "error", errorText: "the model failed" }]));
    const { result } = mount(NAME);
    await act(async () => {
      await result.current.runAsk("plan every day in detail");
    });
    expect(result.current.thread).toEqual([]);
    expect(result.current.restoredDraft).toBe("plan every day in detail");
  });

  // A turn that produced no text at all is rolled back by design — the
  // question goes back in the composer — so there is nothing to persist. Pinned
  // rather than worked around: a stored orphan question is worse than none.
  it("stores nothing for a turn that failed before it said anything", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    const { result } = mount(CONVERSATION);
    await act(async () => {
      await result.current.runAsk("a question that fails");
    });
    expect(result.current.thread).toEqual([]);
    expect(window.localStorage.getItem(`ask_thread_v1:${NAME}`)).toBeNull();
  });

  // **The save effect must not run before the restore effect has read.**
  //
  // Effects run in declaration order after a commit, so on first mount the
  // restore SCHEDULES its state update and the save then runs against the
  // render's thread, which is still empty — and an empty thread is stored as a
  // REMOVAL. Without the latch, mounting the board deleted the stored
  // conversation and rewrote it a paint later, and a tab closed inside that
  // window lost the thread it was about to show.
  it("never removes the stored conversation on the way to restoring it", async () => {
    saveAskThread(NAME, stored);
    const real = window.localStorage;
    const removals: string[] = [];
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => real.getItem(key),
      setItem: (key: string, value: string) => real.setItem(key, value),
      removeItem: (key: string) => {
        removals.push(key);
        real.removeItem(key);
      },
      clear: () => real.clear(),
    });

    const { result } = mount(CONVERSATION);
    await waitFor(() => expect(result.current.thread).toHaveLength(2));
    expect(removals).toEqual([]);
  });

  // **A streamed answer is stored as the settled turn it becomes**, not as one
  // that is still streaming. `storable` forces `pending: false` on the way in,
  // which is the same treatment `runAsk` gives a turn that failed part way
  // through: the words are real, the streaming is over.
  //
  // (There is deliberately no assertion here about HOW MANY times the effect
  // writes during a stream. `act` batches, so this lane cannot tell one write
  // from four — see the hook's own note on why the guard that would have needed
  // such an assertion was deleted rather than left unfalsifiable.)
  it("stores a streamed answer as a settled turn", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                const encoder = new TextEncoder();
                for (const i of [0, 1, 2, 3]) {
                  controller.enqueue(
                    encoder.encode(`data: ${JSON.stringify({ type: "text-delta", delta: `part ${i} ` })}\n\n`),
                  );
                  await new Promise((resolve) => setTimeout(resolve, 0));
                }
                controller.close();
              },
            }),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          ),
      ),
    );

    const { result } = mount(CONVERSATION);
    await waitFor(() => expect(result.current.asking).toBe(false));
    await act(async () => {
      await result.current.runAsk("how does this trip look?");
    });
    cleanup();

    const second = mount(CONVERSATION);
    await waitFor(() => expect(second.result.current.thread).toHaveLength(2));
    // The text, which is the round trip. That a turn stored WHILE pending comes
    // back settled is `askThreadStore.test.ts`'s — by the time `runAsk`
    // resolves this one is already settled, so asserting it here would assert
    // nothing.
    expect(second.result.current.thread[1]!.text).toBe("part 0 part 1 part 2 part 3 ");
  });

  // The conversation on screen is unaffected by a browser that refuses
  // storage; only its durability is.
  //
  // **It has to have a turn to be unaffected about** (CodeRabbit, PR #188).
  // This asserted an empty thread on an empty mount, and `saveAskThread`
  // returns before touching `setItem` when the thread is empty — so the
  // throwing stub below was never called and the test passed without ever
  // exercising a refused write. It runs a real ask now.
  it("still works when the browser refuses storage", async () => {
    vi.stubGlobal("fetch", answeringFetch("Still available."));
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    });
    const { result } = mount(CONVERSATION);
    await act(async () => {
      await result.current.runAsk("Does this still work?");
    });
    expect(result.current.thread.map((turn) => turn.text)).toEqual([
      "Does this still work?",
      "Still available.",
    ]);
    expect(() => act(() => result.current.startNewConversation())).not.toThrow();
  });
});

// ADR-067: a planning turn can store suggestions, and the board re-reads them
// when the turn ends — however it ends, since a stopped or failed turn may
// have stored them before the announcement was lost.
describe("useAskThread — onTurnEnd", () => {
  function mountWith(onTurnEnd: () => void) {
    return renderHook(() =>
      useAskThread({ tripId: TRIP, scope: { kind: "trip" }, errorMessage: (error: ApiError) => error.message, onTurnEnd }),
    );
  }

  it("is called once when a turn is answered", async () => {
    vi.stubGlobal("fetch", answeringFetch("Done."));
    const onTurnEnd = vi.fn();
    const { result } = mountWith(onTurnEnd);
    await act(() => result.current.runAsk("add a day in Kyoto"));
    expect(onTurnEnd).toHaveBeenCalledTimes(1);
  });

  it("is called when a turn fails, and when one is cancelled", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "boom" }), { status: 500 })));
    const onTurnEnd = vi.fn();
    const { result } = mountWith(onTurnEnd);
    await act(() => result.current.runAsk("add a day"));
    expect(onTurnEnd).toHaveBeenCalledTimes(1);

    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) =>
            init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
          ),
      ),
    );
    let asked: Promise<void> = Promise.resolve();
    act(() => {
      asked = result.current.runAsk("add another day");
    });
    act(() => result.current.cancel());
    await act(() => asked);
    await waitFor(() => expect(onTurnEnd).toHaveBeenCalledTimes(2));
  });
});

// ADR-072: a reply's palette commands reach the page's runner from here, so no
// surface has to wire them. Navigation runs on arrival; a change waits on a card.
describe("useAskThread — where a reply takes you", () => {
  const DAY = "22222222-2222-4222-8222-222222222222";
  const taken: Array<() => void> = [];
  afterEach(() => taken.splice(0).forEach((takeBack) => takeBack()));

  const NOTEBOOK = "33333333-3333-4333-8333-333333333333";
  const PROPOSAL = {
    proposalId: "p1",
    changes: [{ type: "AddActivity", text: "Add “Coffee” to day 2" }],
    commands: [{ type: "AddActivity", tripId: TRIP, activityId: DAY, dayId: DAY, title: "Coffee" }],
    inserts: [],
    skipped: [],
  };

  function replying(paletteCommands: unknown[], outcome: Record<string, unknown> = {}) {
    const frames = [
      { type: "text-delta", delta: "Taking you there." },
      { type: "finish", finishReason: "stop", messageMetadata: { ...outcome, ...(paletteCommands.length > 0 && { paletteCommands }) } },
    ];
    return vi.fn(
      async () =>
        new Response(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    );
  }

  // The board's own handler: a proposal is attached to its answer, pending.
  function mountBoard(holdsLeaving?: () => string | null) {
    return renderHook(() =>
      useAskThread({
        tripId: TRIP,
        scope: { kind: "trip" },
        errorMessage: (error: ApiError) => error.message,
        ...(holdsLeaving !== undefined && { holdsLeaving }),
        onEvent: (event, patchAnswer) => {
          if (event.type === "proposal") patchAnswer((turn) => ({ ...turn, proposal: { proposal: event.proposal, status: "pending", note: null } }));
        },
      }),
    );
  }

  function offerNotebookAndMap() {
    const setView = vi.fn();
    const openNotebook = vi.fn();
    taken.push(
      registerPaletteCommands("test", [
        { id: "view:Map", action: "Go to", type: "View", target: { label: "Map" }, run: setView },
        { id: `go:notebook:${NOTEBOOK}`, action: "Go to", type: "Notebook", target: { label: "Bookings" }, run: openNotebook },
      ]),
    );
    return { setView, openNotebook };
  }

  it("runs the page's command, says what it could not do, and holds a change for Approve", async () => {
    const setView = vi.fn();
    const toggle = vi.fn();
    taken.push(
      registerPaletteCommands("test", [
        { id: "view:Map", action: "Go to", type: "View", target: { label: "Map" }, run: setView },
        { id: "notebook-editing", action: "Edit", type: "Notebook", target: { label: "Turn editing on" }, run: toggle },
      ]),
    );
    vi.stubGlobal(
      "fetch",
      replying([
        { id: "view:Map", needsApproval: false },
        { id: `go:day:${DAY}`, needsApproval: false },
        { id: "notebook-editing", needsApproval: true, on: true },
      ]),
    );
    const { result } = mountBoard();
    await act(() => result.current.runAsk("show day 2 on the map and turn on editing"));

    expect(setView).toHaveBeenCalledTimes(1);
    expect(toggle).not.toHaveBeenCalled();
    const answer = result.current.thread.at(-1) as Extract<AssistantTurn, { role: "assistant" }>;
    expect(answer.text).toBe("Taking you there.\n\nI couldn't go to that day from this page.");
    // The direction travels with the offer: without `on` the card cannot tell
    // the page is already there, and Approve would turn editing off.
    expect(answer.offers).toEqual([{ id: "notebook-editing", key: expect.any(String), on: true }]);
  });

  // KI-2026-09-24-w: the answer streamed, then building the proposal threw.
  // The turn keeps its answer and says the change was never prepared for
  // approval — text, not a card, because there is nothing to approve.
  it("says the change was never prepared when the proposal could not be built, as text rather than a card", async () => {
    const message = "The assistant couldn't prepare that change for approval, and it has been logged.";
    vi.stubGlobal("fetch", replying([], { proposalFailed: { message } }));
    const { result } = mount(undefined);
    await act(() => result.current.runAsk("add coffee on day 2"));

    const answer = result.current.thread.at(-1) as Extract<AssistantTurn, { role: "assistant" }>;
    expect(answer.text).toBe(`Taking you there.\n\n${message}`);
    expect(answer.proposal).toBeUndefined();
  });

  // ADR-072 §4: a proposal is not kept across leaving the board
  // (`askThreadStore` drops it), so a reply that both proposes and opens a
  // notebook would lose the card before anyone could approve it. Moving on
  // the board still runs; leaving it waits, and the reply says why.
  it("leaves the board for nothing while this turn's change waits for Approve, and says so", async () => {
    const { setView, openNotebook } = offerNotebookAndMap();
    vi.stubGlobal(
      "fetch",
      replying(
        [
          { id: "view:Map", needsApproval: false },
          { id: `go:notebook:${NOTEBOOK}`, needsApproval: false },
        ],
        { proposal: PROPOSAL },
      ),
    );
    const { result } = mountBoard();
    await act(() => result.current.runAsk("add coffee on day 2 and open my bookings notebook"));

    expect(setView).toHaveBeenCalledTimes(1);
    expect(openNotebook).not.toHaveBeenCalled();
    expect(result.current.thread.at(-1)?.text).toContain(
      "I didn't open that notebook, because the change above is waiting for you to approve or turn it down.",
    );
  });

  // A card mid-apply, or one whose apply failed, still has an Approve to press.
  it.each<ProposalStatus>(["pending", "applying", "failed"])("holds while an earlier turn's change is %s, and goes once it is decided", async (status) => {
    const { openNotebook } = offerNotebookAndMap();
    const { result } = mountBoard();
    vi.stubGlobal("fetch", replying([], { proposal: PROPOSAL }));
    await act(() => result.current.runAsk("add coffee on day 2"));
    const card = result.current.thread.find((turn) => turn.role === "assistant" && turn.proposal != null)!;
    act(() =>
      result.current.patchTurn(card.id, (turn) =>
        turn.role === "assistant" && turn.proposal != null ? { ...turn, proposal: { ...turn.proposal, status } } : turn,
      ),
    );

    vi.stubGlobal("fetch", replying([{ id: `go:notebook:${NOTEBOOK}`, needsApproval: false }]));
    await act(() => result.current.runAsk("open my bookings notebook"));
    expect(openNotebook).not.toHaveBeenCalled();

    const proposed = result.current.thread.find((turn) => turn.role === "assistant" && turn.proposal != null)!;
    act(() =>
      result.current.patchTurn(proposed.id, (turn) =>
        turn.role === "assistant" && turn.proposal != null ? { ...turn, proposal: { ...turn.proposal, status: "rejected" } } : turn,
      ),
    );
    await act(() => result.current.runAsk("open my bookings notebook"));
    expect(openNotebook).toHaveBeenCalledTimes(1);
  });

  // M68 decision 3 (ADR-095): a card nobody has decided is the next turn's
  // draft. It rides in the request, and the new card replaces it.
  describe("a waiting card", () => {
    const bodies = () => (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.map((call) => JSON.parse((call as unknown as [string, RequestInit])[1].body as string));
    const NEXT = { ...PROPOSAL, proposalId: "p2", changes: [...PROPOSAL.changes, { type: "AddActivity", text: "Add “Ramen” to day 3" }] };
    const statusOfFirst = (result: ReturnType<typeof mountBoard>["result"]) =>
      (result.current.thread.find((turn) => turn.role === "assistant" && turn.proposal != null) as Extract<AssistantTurn, { role: "assistant" }>).proposal!.status;

    it("is sent as the draft of the next turn, and the first turn sent none", async () => {
      const { result } = mountBoard();
      vi.stubGlobal("fetch", replying([], { proposal: PROPOSAL }));
      await act(() => result.current.runAsk("add coffee on day 2"));
      await act(() => result.current.runAsk("and make it earlier"));

      const [first, second] = bodies();
      expect(first.draft).toBeUndefined();
      expect(second.draft).toEqual({ commands: PROPOSAL.commands, inserts: [] });
    });

    it("sends nothing once the card is decided", async () => {
      const { result } = mountBoard();
      vi.stubGlobal("fetch", replying([], { proposal: PROPOSAL }));
      await act(() => result.current.runAsk("add coffee on day 2"));
      const card = result.current.thread.find((turn) => turn.role === "assistant" && turn.proposal != null)!;
      act(() =>
        result.current.patchTurn(card.id, (turn) =>
          turn.role === "assistant" && turn.proposal != null ? { ...turn, proposal: { ...turn.proposal, status: "rejected" } } : turn,
        ),
      );
      await act(() => result.current.runAsk("and a walk"));
      expect(bodies()[1].draft).toBeUndefined();
    });

    it("reads Replaced once the follow-up's own proposal lands", async () => {
      const { result } = mountBoard();
      vi.stubGlobal("fetch", replying([], { proposal: PROPOSAL }));
      await act(() => result.current.runAsk("add coffee on day 2"));
      vi.stubGlobal("fetch", replying([], { proposal: NEXT }));
      await act(() => result.current.runAsk("and ramen on day 3"));

      expect(statusOfFirst(result)).toBe("replaced");
      const last = result.current.thread.at(-1) as Extract<AssistantTurn, { role: "assistant" }>;
      expect(last.proposal?.status).toBe("pending");
    });

    // The common case: two or more commands are stored as a suggestion, so the
    // outcome is `suggested`, not `proposal`.
    const SUGGESTED = { suggestionId: "7d3f8a54-3a0b-4c55-8f0e-0a2b6a4f1c11", changeCount: 3, snapshotId: null, snapshotName: null, skipped: [] };

    it("reads Replaced once the follow-up is stored as a suggestion", async () => {
      const { result } = mountBoard();
      vi.stubGlobal("fetch", replying([], { proposal: PROPOSAL }));
      await act(() => result.current.runAsk("add coffee on day 2"));
      vi.stubGlobal("fetch", replying([], { suggested: SUGGESTED }));
      await act(() => result.current.runAsk("and ramen on day 3"));

      expect(statusOfFirst(result)).toBe("replaced");
    });

    it("keeps the old card pending when the server dropped the draft", async () => {
      const { result } = mountBoard();
      vi.stubGlobal("fetch", replying([], { proposal: PROPOSAL }));
      await act(() => result.current.runAsk("add coffee on day 2"));
      vi.stubGlobal("fetch", replying([], { proposal: NEXT, draftDropped: true }));
      await act(() => result.current.runAsk("and ramen on day 3"));
      expect(statusOfFirst(result)).toBe("pending");

      // The same when the follow-up is stored as a suggestion.
      vi.stubGlobal("fetch", replying([], { suggested: SUGGESTED, draftDropped: true }));
      await act(() => result.current.runAsk("and a walk"));
      expect(statusOfFirst(result)).toBe("pending");
    });

    // M68 decision 6: the days a plan turn left are the turn's own, so the
    // card's *Continue with days…* can name them.
    it("keeps the days a plan turn left on its answer", async () => {
      const { result } = mountBoard();
      vi.stubGlobal("fetch", replying([], { suggested: SUGGESTED, missingDays: [12, 13, 14] }));
      await act(() => result.current.runAsk("plan all fourteen days"));
      const last = result.current.thread.at(-1) as Extract<AssistantTurn, { role: "assistant" }>;
      expect(last.missingDays).toEqual([12, 13, 14]);
    });

    it("leaves a card that is mid-apply out of the draft", async () => {
      const { result } = mountBoard();
      vi.stubGlobal("fetch", replying([], { proposal: PROPOSAL }));
      await act(() => result.current.runAsk("add coffee on day 2"));
      const card = result.current.thread.find((turn) => turn.role === "assistant" && turn.proposal != null)!;
      act(() =>
        result.current.patchTurn(card.id, (turn) =>
          turn.role === "assistant" && turn.proposal != null ? { ...turn, proposal: { ...turn.proposal, status: "applying" } } : turn,
        ),
      );
      await act(() => result.current.runAsk("and a walk"));
      expect(bodies()[1].draft).toBeUndefined();
    });

    it("sends no draft to the door that is about no one trip", async () => {
      const { result } = renderHook(() =>
        useAskThread({
          scope: { kind: "account" },
          errorMessage: (error: ApiError) => error.message,
          onEvent: (event, patchAnswer) => {
            if (event.type === "proposal") patchAnswer((turn) => ({ ...turn, proposal: { proposal: event.proposal, status: "pending", note: null } }));
          },
        }),
      );
      vi.stubGlobal("fetch", replying([], { proposal: PROPOSAL }));
      await act(() => result.current.runAsk("add coffee on day 2"));
      await act(() => result.current.runAsk("and a walk"));
      expect(bodies()[1].draft).toBeUndefined();
    });

    it("stays waiting when the follow-up proposed nothing", async () => {
      const { result } = mountBoard();
      vi.stubGlobal("fetch", replying([], { proposal: PROPOSAL }));
      await act(() => result.current.runAsk("add coffee on day 2"));
      vi.stubGlobal("fetch", replying([]));
      await act(() => result.current.runAsk("what time is it there?"));

      expect(statusOfFirst(result)).toBe("pending");
    });
  });

  // ADR-072 §4: an open stop editor is unmounted by leaving the board, and its
  // typed fields with it. The caller says so; moving on the board still runs.
  it("leaves the page for nothing while the caller holds it, says why, and still moves on it", async () => {
    const { setView, openNotebook } = offerNotebookAndMap();
    const { result } = mountBoard(() => "you have a stop open for editing");
    vi.stubGlobal(
      "fetch",
      replying([
        { id: "view:Map", needsApproval: false },
        { id: `go:notebook:${NOTEBOOK}`, needsApproval: false },
      ]),
    );
    await act(() => result.current.runAsk("show the map and open my bookings notebook"));

    expect(setView).toHaveBeenCalledTimes(1);
    expect(openNotebook).not.toHaveBeenCalled();
    expect(result.current.thread.at(-1)?.text).toContain("I didn't open that notebook, because you have a stop open for editing.");
  });
});
