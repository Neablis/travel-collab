// **Stop keeps a card** (M68 decision 2), at the hook.
//
// What only this file can cover is the hook's half of the handshake: Stop names
// the turn to the server and KEEPS READING, because a hung-up connection has
// nowhere to carry the proposal the server builds from the change calls so far;
// and it falls back to hanging up when the server says it cannot stop that turn.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ApiError, AskEvent } from "@/lib/apiClient";
import { useAskThread } from "./useAskThread";

// Who is signed in, so a `persistAs` name resolves to a stored conversation.
vi.mock("@/components/account/useSessionUser", async (orig) => ({
  ...(await orig<typeof import("@/components/account/useSessionUser")>()),
  useKnownSessionUser: () => ({ id: "user-a" }),
}));

const TRIP = "11111111-2222-4333-8444-555566667777";
const TURN = "0b9f1c2e-6d3a-4e1f-8a57-3c2d9e4f5a60";

/** An ask endpoint whose stream the test writes to and closes, and a stop endpoint with a set answer. */
function harness(stopStatus: number) {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const signals: AbortSignal[] = [];
  const stopBodies: unknown[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/ask/stop")) {
      stopBodies.push(JSON.parse(String(init?.body)));
      return new Response("{}", { status: stopStatus });
    }
    signals.push(init!.signal as AbortSignal);
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
    init!.signal!.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    signals,
    stopBodies,
    send: (frame: object) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`)),
    end: () => controller.close(),
  };
}

function mount(events: AskEvent[]) {
  return renderHook(() =>
    useAskThread({
      tripId: TRIP,
      scope: { kind: "trip" },
      errorMessage: (error: ApiError) => error.message,
      onEvent: (event) => void events.push(event),
    }),
  );
}

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useAskThread stop", () => {
  it("names the turn to the server and keeps reading, so the partial proposal arrives", async () => {
    const server = harness(200);
    const events: AskEvent[] = [];
    const { result } = mount(events);
    void act(() => void result.current.runAsk("plan days 1 to 5"));
    await waitFor(() => expect(server.signals).toHaveLength(1));
    await act(async () => server.send({ type: "start", messageMetadata: { turnId: TURN } }));

    await act(async () => result.current.stop());
    await waitFor(() => expect(server.stopBodies).toEqual([{ turnId: TURN }]));
    // Not hung up: the connection is what the proposal comes back on.
    expect(server.signals[0]!.aborted).toBe(false);
    expect(result.current.asking).toBe(true);

    const proposal = { proposalId: "p1", commands: [{ type: "AddDay", tripId: TRIP, dayId: TURN }], changes: [{ type: "AddDay", text: "Add a day" }], inserts: [] };
    await act(async () => {
      server.send({ type: "message-metadata", messageMetadata: { proposal, turnId: TURN } });
      server.send({ type: "abort" });
      server.end();
    });
    await waitFor(() => expect(result.current.asking).toBe(false));
    expect(events.map((event) => event.type)).toContain("proposal");
  });

  it("keeps the partial card when Stop is pressed twice", async () => {
    // The server answers a repeat Stop 404 once the first has taken the turn; the
    // hook must not send the second at all, or its 404 hangs up on the card.
    const server = harness(200);
    const events: AskEvent[] = [];
    const { result } = mount(events);
    void act(() => void result.current.runAsk("plan days 1 to 5"));
    await waitFor(() => expect(server.signals).toHaveLength(1));
    await act(async () => server.send({ type: "start", messageMetadata: { turnId: TURN } }));

    await act(async () => {
      result.current.stop();
      result.current.stop();
    });
    await waitFor(() => expect(server.stopBodies).toHaveLength(1));
    expect(server.signals[0]!.aborted).toBe(false);
  });

  it("hangs up when the server could not stop that turn", async () => {
    const server = harness(404);
    const { result } = mount([]);
    void act(() => void result.current.runAsk("plan days 1 to 5"));
    await waitFor(() => expect(server.signals).toHaveLength(1));
    await act(async () => server.send({ type: "start", messageMetadata: { turnId: TURN } }));

    await act(async () => result.current.stop());
    await waitFor(() => expect(server.signals[0]!.aborted).toBe(true));
    await waitFor(() => expect(result.current.asking).toBe(false));
  });

  it("hangs up at once when it never learned the turn's id", async () => {
    const server = harness(200);
    const { result } = mount([]);
    void act(() => void result.current.runAsk("plan days 1 to 5"));
    await waitFor(() => expect(server.signals).toHaveLength(1));

    await act(async () => result.current.stop());
    expect(server.signals[0]!.aborted).toBe(true);
    expect(server.stopBodies).toEqual([]);
  });

  // The held message was typed into one trip's conversation; switching trips
  // aborts the turn, and the rail would then send it into the other trip's.
  it("drops a held message when the conversation is switched", async () => {
    const OTHER = "trip:99999999-2222-4333-8444-555566667777";
    const server = harness(200);
    const view = renderHook(
      ({ name }: { name: string }) =>
        useAskThread({ tripId: TRIP, scope: { kind: "trip" }, errorMessage: (error: ApiError) => error.message, persistAs: name }),
      { initialProps: { name: `trip:${TRIP}` } },
    );
    void act(() => void view.result.current.runAsk("plan days 1 to 5"));
    await waitFor(() => expect(server.signals).toHaveLength(1));
    // The first conversation is saved under its key once a turn has been kept.
    await act(async () => server.send({ type: "text-delta", delta: "Sure" }));
    await waitFor(() => expect(view.result.current.thread.length).toBeGreaterThan(0));
    act(() => view.result.current.heldMessage.hold("and add a museum"));
    expect(view.result.current.heldMessage.value).toEqual({ text: "and add a museum" });

    view.rerender({ name: OTHER });
    await waitFor(() => expect(view.result.current.asking).toBe(false));
    expect(view.result.current.heldMessage.value).toBeNull();
  });
});
