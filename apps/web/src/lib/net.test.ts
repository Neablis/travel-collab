// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  apiUrl,
  clearSendFailures,
  getPendingSends,
  OFFLINE_REFUSED_CODE,
  QUEUED_CODE,
  replayOutbox,
  WriteNotSent,
  getSendFailures,
  networkError,
  OPT_OUT_REASON,
  refusal,
  retryFailedSends,
  send,
  unitsAhead,
} from "@/lib/net";
import { pageFixture } from "@tc/factories";
import { fetchTripDetail, setTripCover, setTripCoverFromUrl } from "@/lib/apiClient";
import { attachDeviceStore, cachedRead, clearQueryCache, peekCached, primeCached, writesOpen } from "@/lib/queryCache";
import { coverKeys, tripKeys } from "@/lib/queryKeys";
import { attachAccount, detachAccount, deviceStore } from "@/lib/offline/device";
import { conflicts } from "@/lib/offline/conflicts";
import { outbox } from "@/lib/offline/outbox";
import { deletePage, updatePage } from "@/lib/pagesClient";
import { createGuest, createTripInvite, removeGuest, removeMember, revokeTripInvite, setTravelling, setTripCoverPosition } from "@/lib/apiClient";
import { memoryAdapter, openDeviceStore, SCHEMA_VERSION } from "@/lib/offline/store";

const TRIP = "11111111-1111-4111-8111-111111111111";
const WRITE = { family: "trip", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED } as const;

let fetchMock: Mock<typeof fetch>;
beforeEach(() => {
  fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}", { status: 200 })));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  clearQueryCache();
  clearSendFailures();
});

describe("send", () => {
  it("resolves the path against the page origin, giving a bare read a signal and nothing else", async () => {
    await send({ path: "/api/trips" });
    expect(fetchMock.mock.calls).toEqual([[apiUrl("/api/trips"), { signal: expect.any(AbortSignal) }]]);
    expect(new URL(apiUrl("/api/trips")).pathname).toBe("/api/trips");
  });

  it("ends a read that is never answered with a stated error", async () => {
    const late = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(late.signal);
    fetchMock.mockImplementation(
      (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(late.signal.reason as Error))),
    );
    let outcome = "still waiting";
    void send({ path: "/api/trips" }).catch((err: unknown) => (outcome = networkError(err).error.message));
    // Named as the browser's is; jsdom's own `DOMException` is no `Error`, which a browser's is.
    late.abort(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(outcome).toBe("No connection. Try again once you are back online.");
    expect(timeout).toHaveBeenCalledWith(30_000);
    timeout.mockRestore();
  });

  // KI-2026-12-22-a: one save that hung held every later one to the same cover, for as long as the tab lived.
  it("gives up on a write that never answers, and sends what waited behind it", async () => {
    const limits: { ms: number; ends: AbortController }[] = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const ends = new AbortController();
      limits.push({ ms, ends });
      return ends.signal;
    });
    const key = coverKeys.trip("hung");
    const write = (position: number, part: string) =>
      send({ path: "/api/c", method: "PATCH", body: JSON.stringify({ position }) }, { family: "cover", affects: [{ key, part }] });
    const answers = () => fetchMock.mock.calls.map(([, init]) => init as RequestInit);
    fetchMock.mockImplementationOnce(
      (_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason as Error))),
    );
    fetchMock.mockImplementation(async () => new Response("{}"));
    const hung = write(30, "a").catch((err: unknown) => networkError(err).error.status);
    const behind = write(70, "a");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(answers()).toHaveLength(1);
    // The one behind has not started its own count.
    expect(limits.map(({ ms }) => ms)).toEqual([60_000]);
    limits[0]!.ends.abort(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
    expect(await hung).toBe(0);
    expect(getSendFailures()).toHaveLength(1);
    expect((await behind).ok).toBe(true);
    // The newer value landed, so the older one is not offered again over it.
    expect(answers()).toHaveLength(2);
    expect(getSendFailures()).toEqual([]);
    timeout.mockRestore();
  });

  // A pasted cover link is not optimistic, and takes a place in the queue all the same.
  it("gives up on a write that only supersedes a cached read", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockImplementation(async () => new Response("{}"));
    await send(
      { path: "/api/c", method: "PUT" },
      { family: "cover", optimistic: false, reason: OPT_OUT_REASON.COVER_LINK, supersedes: [{ key: coverKeys.trip("hung") }] },
    );
    expect(timeout.mock.calls).toEqual([[60_000]]);
    timeout.mockRestore();
  });

  it("bounds a board unit and leaves an unload flush and an unkeyed write alone", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockImplementation(async () => new Response("{}"));
    const own = { optimistic: false, reason: OPT_OUT_REASON.OWN_QUEUE } as const;
    await send({ path: "/api/a", method: "POST" }, { family: "units", ...own });
    expect(timeout.mock.calls).toEqual([[60_000]]);
    await send({ path: "/api/a", method: "POST" }, { family: "units", ...own, keepalive: true });
    await send({ path: "/api/a", method: "POST" }, { family: "chat", ...own });
    expect(timeout).toHaveBeenCalledTimes(1);
    timeout.mockRestore();
  });

  it("makes a unit wait when the browser's copy cannot say what is ahead of it", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("indexedDB", {
      open: () => {
        throw new DOMException("unreadable", "SecurityError");
      },
    });
    const ahead = unitsAhead(TRIP, "unit-1");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await ahead).toBe(true);
    vi.useRealTimers();
  });

  it("passes the rest of the request through to fetch untouched", async () => {
    await send({ path: "/api/trips", method: "POST", body: "{}", headers: { "Content-Type": "application/json" } }, WRITE);
    expect(fetchMock).toHaveBeenCalledWith(apiUrl("/api/trips"), {
      method: "POST",
      body: "{}",
      headers: { "Content-Type": "application/json", "Idempotency-Key": expect.any(String) },
    });
  });

  it("hands back a refused response as a response, not as a rejection", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "nope", code: "x" }), { status: 409 }));
    const res = await send({ path: "/api/trips" });
    expect(res.status).toBe(409);
    expect(await refusal(res)).toEqual({ ok: false, error: { status: 409, message: "nope", code: "x" } });
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])("rejects a %s that names no opt-out, before any request leaves", async (method) => {
    await expect(send({ path: "/api/trips", method })).rejects.toThrow(/optimistic: false/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a write that names neither affects nor an opt-out, before any request leaves", async () => {
    await expect(send({ path: "/api/trips", method: "POST" }, { family: "trip" })).rejects.toThrow(/affects/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an opt-out with no reason", async () => {
    await expect(send({ path: "/api/trips", method: "POST" }, { family: "trip", optimistic: false })).rejects.toThrow(
      /reason/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a write that names no family, before any request leaves", async () => {
    await expect(
      send({ path: "/api/trips", method: "POST" }, { optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED }),
    ).rejects.toThrow(/family/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sets keepalive only when asked, and lets an explicit false through", async () => {
    await send({ path: "/api/a", method: "POST" }, { ...WRITE, keepalive: true });
    await send({ path: "/api/b", method: "POST" }, { ...WRITE, keepalive: false });
    await send({ path: "/api/c", method: "POST" }, WRITE);
    expect(fetchMock.mock.calls.map(([, init]) => (init as RequestInit).keepalive)).toEqual([true, false, undefined]);
  });

  describe("a write scope", () => {
    const scope = tripKeys.all(TRIP);

    it("is open while the request is in flight and closed after it answers", async () => {
      let during: boolean | null = null;
      fetchMock.mockImplementationOnce(() => {
        during = writesOpen(scope);
        return Promise.resolve(new Response("{}", { status: 200 }));
      });
      await send({ path: "/api/x", method: "POST" }, { ...WRITE, scope });
      expect(during).toBe(true);
      expect(writesOpen(scope)).toBe(false);
    });

    // Not "after the body is read": the scope closes when the response HEADERS arrive and the
    // caller reads the body afterwards. The server has committed before it sends headers, so a
    // read begun in that gap sees post-write data; the `invalidate` stamped here stops one begun
    // earlier from caching. A body that never finishes must not hold the scope open.
    it("is closed when the response headers arrive, before the body is read", async () => {
      fetchMock.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }));
      await send({ path: "/api/x", method: "POST" }, { ...WRITE, scope });
      expect(writesOpen(scope)).toBe(false);
    });

    it("is closed after a request that never produced a response", async () => {
      fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      await expect(send({ path: "/api/x", method: "POST" }, { ...WRITE, scope })).rejects.toThrow("Failed to fetch");
      expect(writesOpen(scope)).toBe(false);
    });

    it("clears what was cached under it, so the next read asks the server again", async () => {
      const key = tripKeys.detail(TRIP);
      const read = vi.fn(async () => ({ ok: true as const, value: 1 }));
      await cachedRead(key, read);
      await send({ path: "/api/x", method: "POST" }, { ...WRITE, scope });
      await cachedRead(key, read);
      expect(read).toHaveBeenCalledTimes(2);
    });
  });
});

const COVER = { source: "url", url: "https://x.test/a.jpg", alt: null, credit: null, position: 50 };
const key = coverKeys.trip(TRIP);

/** A response that stays unanswered until the test lets it through, or fails it. */
function held() {
  let answer!: (res: Response) => void;
  let fail!: (err: Error) => void;
  const promise = new Promise<Response>((resolve, reject) => {
    answer = resolve;
    fail = reject;
  });
  return { promise, answer, fail };
}
const ok = () => new Response("{}", { status: 200 });
const refused = (status = 500, body: object = { error: "no" }) => new Response(JSON.stringify(body), { status });
const PATCH = (position: number) => ({
  path: "/api/trips/x/cover",
  method: "PATCH",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ position }),
});
const AFFECTS_COVER = { family: "cover", affects: [{ key }] } as const;

describe("an optimistic write", () => {
  it("shows its sent fields on the cached read at once, before the server has answered", async () => {
    primeCached(key, COVER);
    const pending = held();
    fetchMock.mockReturnValueOnce(pending.promise);
    const sending = send(PATCH(80), AFFECTS_COVER);
    expect(peekCached(key)).toEqual({ ...COVER, position: 80 });
    pending.answer(ok());
    await sending;
    expect(peekCached(key)).toEqual({ ...COVER, position: 80 });
  });

  it("uses the write's own apply in place of the merge", async () => {
    primeCached(key, COVER);
    fetchMock.mockReturnValueOnce(held().promise);
    void send(PATCH(80), { family: "cover", affects: [{ key, apply: () => null }] });
    expect(peekCached(key)).toBeNull();
  });

  it("takes a refusal back off the read", async () => {
    primeCached(key, COVER);
    fetchMock.mockResolvedValueOnce(refused(403));
    const res = await send(PATCH(80), AFFECTS_COVER);
    expect(res.status).toBe(403);
    expect(peekCached(key)).toEqual(COVER);
  });

  it("takes a lost connection back off the read, and still rejects as it always did", async () => {
    primeCached(key, COVER);
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(send(PATCH(80), AFFECTS_COVER)).rejects.toThrow("Failed to fetch");
    expect(peekCached(key)).toEqual(COVER);
  });

  // The rule ADR-099 gives the rollback: replay what is left, never restore a snapshot.
  // Restoring the value from before the first write would also drop the second, which
  // the person made and the server has not refused.
  it("replays the writes that survive: the first fails, the second stays on the read", async () => {
    primeCached(key, COVER);
    const first = held();
    const second = held();
    fetchMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const a = send(PATCH(10), { family: "cover", affects: [{ key, apply: (c) => ({ ...(c as object), alt: "first" }) }] });
    const b = send(PATCH(20), { family: "cover", affects: [{ key, apply: (c) => ({ ...(c as object), position: 20 }) }] });
    expect(peekCached(key)).toEqual({ ...COVER, alt: "first", position: 20 });

    first.answer(refused());
    await a;
    expect(peekCached(key)).toEqual({ ...COVER, position: 20 });

    second.answer(ok());
    await b;
    expect(peekCached(key)).toEqual({ ...COVER, position: 20 });
  });

  it("keeps the first write when the second is the one refused", async () => {
    primeCached(key, COVER);
    const first = held();
    const second = held();
    fetchMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const a = send(PATCH(10), AFFECTS_COVER);
    const b = send(PATCH(20), AFFECTS_COVER);
    first.answer(ok());
    await a;
    second.answer(refused());
    await b;
    expect(peekCached(key)).toEqual({ ...COVER, position: 10 });
  });

  // A double toggle: sent together, the server could apply them in either order.
  it("sends a second write to the same part of a key only once the first has its answer", async () => {
    const access = tripKeys.access(TRIP);
    const first = held();
    fetchMock.mockReturnValueOnce(first.promise).mockResolvedValue(ok());
    const toggle = (part: string, travelling: boolean) =>
      send(
        { path: "/api/x", method: "PATCH", body: JSON.stringify({ travelling }) },
        { family: "trip", affects: [{ key: access, part }] },
      );
    const sent = [toggle("member:u1:travelling", false), toggle("member:u1:travelling", true), toggle("member:u2:travelling", false)];

    await Promise.resolve();
    // The first and the other person's; the second toggle is still waiting.
    expect(fetchMock.mock.calls.map(([, init]) => init?.body)).toEqual(['{"travelling":false}', '{"travelling":false}']);
    first.answer(ok());
    await Promise.all(sent);
    expect(fetchMock.mock.calls[2]![1]?.body).toBe('{"travelling":true}');
  });

  // PR 897 review: cover writes name no part, and two sent together could be applied in either order.
  it("sends a second write to a key with no part only once the first has its answer", async () => {
    primeCached(key, COVER);
    const first = held();
    fetchMock.mockReturnValueOnce(first.promise);
    const sent = [send(PATCH(30), AFFECTS_COVER), send(PATCH(70), AFFECTS_COVER)];
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    first.answer(ok());
    await Promise.all(sent);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("counts itself as pending until its answer", async () => {
    primeCached(key, COVER);
    const pending = held();
    fetchMock.mockReturnValueOnce(pending.promise);
    const sending = send(PATCH(80), AFFECTS_COVER);
    expect(getPendingSends()).toBe(1);
    pending.answer(ok());
    await sending;
    expect(getPendingSends()).toBe(0);
  });

  it("keeps an entry its write scope would clear until the write settles, and clears it then", async () => {
    const access = tripKeys.access(TRIP);
    primeCached(access, { members: ["a"] });
    const pending = held();
    fetchMock.mockReturnValueOnce(pending.promise);
    const sending = send(
      { path: "/api/x", method: "PATCH", body: JSON.stringify({ members: ["a", "b"] }) },
      { family: "trip", affects: [{ key: access }], scope: tripKeys.all(TRIP) },
    );
    expect(peekCached(access)).toEqual({ members: ["a", "b"] });
    pending.answer(ok());
    await sending;
    // The scope's invalidation was only deferred: the next read asks the server.
    expect(peekCached(access)).toBeUndefined();
  });

  // The later answer arriving first must not make the older value win (PR 897 review): the
  // layers fold in the order the writes were made, so they must also settle in that order.
  it("keeps the later value when its answer arrives first, and when the earlier one lands after", async () => {
    primeCached(key, COVER);
    const first = held();
    const second = held();
    fetchMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    // Different parts of one key, so both are on the wire at once.
    const a = send(PATCH(30), { family: "cover", affects: [{ key, part: "a" }] });
    const b = send(PATCH(70), { family: "cover", affects: [{ key, part: "b" }] });
    expect(peekCached(key)).toEqual({ ...COVER, position: 70 });

    second.answer(ok());
    await b;
    expect(peekCached(key)).toEqual({ ...COVER, position: 70 });

    first.answer(ok());
    await a;
    expect(peekCached(key)).toEqual({ ...COVER, position: 70 });
  });

  it("never applies on an unload flush, which has no page left to show it on", async () => {
    primeCached(key, COVER);
    fetchMock.mockReturnValueOnce(held().promise);
    void send(PATCH(80), { ...AFFECTS_COVER, keepalive: true });
    expect(peekCached(key)).toEqual(COVER);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ keepalive: true });
  });

  it("never applies for a write that opted out", async () => {
    primeCached(key, COVER);
    fetchMock.mockReturnValueOnce(held().promise);
    void send(PATCH(80), WRITE);
    expect(peekCached(key)).toEqual(COVER);
  });
});

describe("a failed optimistic write", () => {
  it("is held for the save light, once per failure", async () => {
    primeCached(key, COVER);
    fetchMock.mockResolvedValueOnce(refused(500));
    await send(PATCH(80), AFFECTS_COVER);
    expect(getSendFailures()).toHaveLength(1);
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    await send(PATCH(70), AFFECTS_COVER).catch(() => {});
    expect(getSendFailures().map((failure) => failure.message)).toEqual([expect.any(String), "No connection. Try again once you are back online."]);
  });

  // PR 897 review: the 30 failed, the 70 landed, and Retry put the 30 back over it.
  it("is dropped once a later write to the same key has landed, so Retry cannot put the older value back", async () => {
    primeCached(key, COVER);
    fetchMock.mockResolvedValueOnce(refused(500));
    await send(PATCH(30), AFFECTS_COVER);
    expect(getSendFailures()).toHaveLength(1);
    fetchMock.mockResolvedValueOnce(ok());
    await send(PATCH(70), AFFECTS_COVER);
    expect(getSendFailures()).toEqual([]);

    retryFailedSends();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stays listed when the write that landed touched a different key", async () => {
    primeCached(key, COVER);
    fetchMock.mockResolvedValueOnce(refused(500));
    await send(PATCH(30), AFFECTS_COVER);
    fetchMock.mockResolvedValueOnce(ok());
    await send(PATCH(70), { family: "cover", affects: [{ key: coverKeys.trip("other") }] });
    expect(getSendFailures()).toHaveLength(1);
  });

  it("stays listed when the write that landed was sent BEFORE it failed", async () => {
    primeCached(key, COVER);
    const early = held();
    const late = held();
    fetchMock.mockReturnValueOnce(early.promise).mockReturnValueOnce(late.promise);
    // Parts that overlap but differ, so neither waits for the other.
    const a = send(PATCH(70), { family: "cover", affects: [{ key, part: "p" }] });
    const b = send(PATCH(30), { family: "cover", affects: [{ key, part: "p:sub" }] });
    late.answer(refused(500));
    await b;
    early.answer(ok());
    await a;
    expect(getSendFailures()).toHaveLength(1);
  });

  // Members, invites and notebooks share one key each, so a write says which part of it it
  // changes: one person's landed write must not drop another's failure (M69 part 6).
  it.each([
    ["another item's", "member:bob:role", "member:carol:role", 1],
    ["another field's", "member:bob:role", "member:bob:travelling", 1],
    ["the same field's", "member:bob:role", "member:bob:role", 0],
    ["the whole item's (a removal)", "member:bob:role", "member:bob:", 0],
  ])("after a failure, a later write landing on %s part of the key (%s, then %s)", async (_name, failing, landing, left) => {
    primeCached(key, COVER);
    fetchMock.mockResolvedValueOnce(refused(500));
    await send(PATCH(30), { family: "cover", affects: [{ key, part: failing }] });
    fetchMock.mockResolvedValueOnce(ok());
    await send(PATCH(70), { family: "cover", affects: [{ key, part: landing }] });
    expect(getSendFailures()).toHaveLength(left);
  });

  // PR 897 re-review: the other order. The 30 was sent first and answers last, with a 503, after
  // the 70 has already landed: listing it would let Retry put the 30 over the 70.
  it.each([
    ["a 503", () => refused(503)],
    ["a lost connection", () => new TypeError("offline")],
  ])("is not listed when it fails after a later write has already landed: %s", async (_name, failure) => {
    primeCached(key, COVER);
    const first = held();
    const second = held();
    fetchMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    // Parts that overlap but differ, so the later one does not wait for the earlier.
    const a = send(PATCH(30), { family: "cover", affects: [{ key, part: "p:sub" }] }).catch(() => {});
    const b = send(PATCH(70), { family: "cover", affects: [{ key, part: "p" }] });
    second.answer(ok());
    await b;
    const outcome = failure();
    if (outcome instanceof Error) first.fail(outcome);
    else first.answer(outcome);
    await a;
    expect(getSendFailures()).toEqual([]);
  });

  // A refusal is the server's answer: asking again gets the same one, so Retry would only keep the
  // light red for the session and take the logo's way home with it.
  it.each([400, 403, 404, 409, 422])("does not list a %i refusal, which Retry could not fix", async (status) => {
    primeCached(key, COVER);
    fetchMock.mockResolvedValueOnce(refused(status));
    await send(PATCH(80), AFFECTS_COVER);
    expect(peekCached(key)).toEqual(COVER);
    expect(getSendFailures()).toEqual([]);
  });

  // KI-2026-12-27-c: the first send of the same key is still running, and may yet fail.
  it("keeps offering Retry on a 409 that names a wait", async () => {
    primeCached(key, COVER);
    fetchMock.mockResolvedValueOnce(refused(500));
    await send(PATCH(80), AFFECTS_COVER);
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 409, headers: { "Retry-After": "1" } }));
    retryFailedSends();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(getSendFailures()).toHaveLength(1));
    expect(getSendFailures()[0]!.refused).toBeUndefined();
  });

  it.each([500, 502, 408, 429])("lists a %i, which a second try can get past", async (status) => {
    primeCached(key, COVER);
    fetchMock.mockResolvedValueOnce(refused(status));
    await send(PATCH(80), AFFECTS_COVER);
    expect(getSendFailures()).toHaveLength(1);
  });

  it("is sent again by Retry with the same key and the same body, and leaves the list once it lands", async () => {
    primeCached(key, COVER);
    fetchMock.mockResolvedValueOnce(refused(500));
    await send(PATCH(80), AFFECTS_COVER);
    const first = fetchMock.mock.calls[0]![1] as RequestInit;

    retryFailedSends();
    expect(getSendFailures()).toEqual([]);
    // The retry shows the change again while it is in flight.
    expect(peekCached(key)).toEqual({ ...COVER, position: 80 });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const again = fetchMock.mock.calls[1]![1] as RequestInit;
    expect(again.body).toBe(first.body);
    expect((again.headers as Record<string, string>)["Idempotency-Key"]).toBe(
      (first.headers as Record<string, string>)["Idempotency-Key"],
    );
    await vi.waitFor(() => expect(peekCached(key)).toEqual({ ...COVER, position: 80 }));
    expect(getSendFailures()).toEqual([]);
  });

  // M69 re-review: two failures on one key, resent at once, can be applied in either order.
  it("resends two failures on one key one at a time, in the order they were first sent", async () => {
    primeCached(key, COVER);
    fetchMock.mockResolvedValueOnce(refused(500)).mockResolvedValueOnce(refused(500));
    await send(PATCH(30), AFFECTS_COVER);
    await send(PATCH(70), AFFECTS_COVER);
    const older = held();
    fetchMock.mockReturnValueOnce(older.promise);
    retryFailedSends();
    const bodies = () => fetchMock.mock.calls.slice(2).map((call) => (call[1] as RequestInit).body);
    // Both changes show at once; only the older is on the wire.
    expect(peekCached(key)).toEqual({ ...COVER, position: 70 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bodies()).toEqual([JSON.stringify({ position: 30 })]);
    older.answer(ok());
    await vi.waitFor(() => expect(bodies()).toEqual([JSON.stringify({ position: 30 }), JSON.stringify({ position: 70 })]));
  });

  // M69 re-review 2: a write made while a retry still waited its turn overtook it.
  it("holds a new write to a key behind the retries still queued on it", async () => {
    primeCached(key, COVER);
    fetchMock.mockResolvedValueOnce(refused(500)).mockResolvedValueOnce(refused(500));
    await send(PATCH(30), AFFECTS_COVER);
    await send(PATCH(70), AFFECTS_COVER);
    const older = held();
    const newer = held();
    fetchMock.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    retryFailedSends();
    const made = send(PATCH(90), AFFECTS_COVER);
    const bodies = () => fetchMock.mock.calls.slice(2).map((call) => (call[1] as RequestInit).body);
    const sent = (...positions: number[]) => positions.map((position) => JSON.stringify({ position }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(bodies()).toEqual(sent(30));
    older.answer(ok());
    await vi.waitFor(() => expect(bodies()).toEqual(sent(30, 70)));
    newer.answer(ok());
    await made;
    expect(bodies()).toEqual(sent(30, 70, 90));
  });

  // PR 897 review: the link is not optimistic, and its success left the failed pick to be retried over it.
  it("is dropped once a later cover link lands, which shows nothing early", async () => {
    const candidate = {
      id: "p1",
      urls: { raw: "https://images.unsplash.com/a", regular: "https://images.unsplash.com/a", small: "https://images.unsplash.com/a" },
      alt: "a",
      photographerName: "n",
      photographerUrl: "https://unsplash.com/@n",
      photoPageUrl: "https://unsplash.com/photos/a",
      downloadLocation: "https://api.unsplash.com/photos/a/download",
    };
    fetchMock.mockResolvedValueOnce(refused(500)).mockResolvedValueOnce(refused(400));
    await setTripCover(TRIP, candidate);
    expect(getSendFailures()).toHaveLength(1);
    // A link the server refused supersedes nothing.
    await setTripCoverFromUrl(TRIP, { url: "https://example.com/a.jpg" });
    expect(getSendFailures()).toHaveLength(1);
    await setTripCoverFromUrl(TRIP, { url: "https://example.com/b.jpg" });
    expect(getSendFailures()).toEqual([]);
  });

  // PR 897 review: a retry answered 403 left the list with nobody awaiting it, and the light said "saved".
  it("stays listed, with the server's reason, when Retry is refused; a second press lets it go", async () => {
    primeCached(key, COVER);
    fetchMock.mockResolvedValueOnce(refused(500)).mockResolvedValueOnce(refused(403, { error: "no access" }));
    await send(PATCH(80), AFFECTS_COVER);
    retryFailedSends();
    await vi.waitFor(() => expect(getSendFailures()).toMatchObject([{ refused: true, message: "no access" }]));
    retryFailedSends();
    expect(getSendFailures()).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // The first DELETE committed and its answer was lost: the retry's 404 is the same outcome.
  it("takes a retried DELETE's 404 as done", async () => {
    primeCached(key, COVER);
    fetchMock.mockRejectedValueOnce(new TypeError("offline")).mockResolvedValueOnce(refused(404));
    const remove = { family: "cover", affects: [{ key, apply: () => null }] } as const;
    await send({ path: "/api/trips/x/cover", method: "DELETE" }, remove).catch(() => {});
    retryFailedSends();
    await vi.waitFor(() => expect(getPendingSends()).toBe(0));
    expect(peekCached(key)).toBeNull();
    expect(getSendFailures()).toEqual([]);
  });

  it("is listed again when the retry fails too", async () => {
    primeCached(key, COVER);
    fetchMock.mockResolvedValue(refused(500));
    await send(PATCH(80), AFFECTS_COVER);
    retryFailedSends();
    await vi.waitFor(() => expect(getSendFailures()).toHaveLength(1));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(peekCached(key)).toEqual(COVER);
  });
});

describe("the idempotency key", () => {
  const keyOf = (call: number) =>
    ((fetchMock.mock.calls[call]![1] as RequestInit).headers as Record<string, string>)["Idempotency-Key"];

  it("is minted for each write, and differs between two", async () => {
    await send({ path: "/api/a", method: "POST" }, WRITE);
    await send({ path: "/api/a", method: "POST" }, WRITE);
    expect(keyOf(0)).toMatch(/^[0-9a-f-]{36}$/);
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  it("is sent on an optimistic write, an opted-out one and a keepalive flush alike", async () => {
    await send(PATCH(1), AFFECTS_COVER);
    await send({ path: "/api/a", method: "POST" }, { ...WRITE, keepalive: true });
    expect(keyOf(0)).toBeTruthy();
    expect(keyOf(1)).toBeTruthy();
  });

  it("is still minted where crypto.randomUUID does not exist (a page over plain http), not thrown over", async () => {
    vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    await send({ path: "/api/a", method: "POST" }, WRITE);
    expect(keyOf(0)).toMatch(/^[0-9a-f]{32}$/);
  });

  it("leaves the caller's own key alone, whatever its case", async () => {
    await send({ path: "/api/a", method: "POST", headers: { "idempotency-key": "mine" } }, WRITE);
    expect((fetchMock.mock.calls[0]![1] as RequestInit).headers).toEqual({ "idempotency-key": "mine" });
  });

  it("is not minted for the board's units, which carry the queue's own key or none (ADR-066)", async () => {
    await send({ path: "/api/a", method: "POST" }, { family: "units", optimistic: false, reason: OPT_OUT_REASON.OWN_QUEUE });
    expect((fetchMock.mock.calls[0]![1] as RequestInit).headers).toBeUndefined();
  });

  it("is not sent on a read", async () => {
    await send({ path: "/api/a" });
    expect(fetchMock.mock.calls[0]).toEqual([apiUrl("/api/a"), { signal: expect.any(AbortSignal) }]);
  });
});

describe("networkError", () => {
  // PR 898 review: a 200 of the wrong shape read as "no network", and old device data stood in for it.
  it("marks an answer that did not parse apart from a request that got none", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ trip: {} }), { status: 200 }));
    expect(await fetchTripDetail(TRIP)).toMatchObject({ ok: false, error: { status: 0, code: "unreadable" } });
  });

  it("is status 0 with our own words, never the thrower's", () => {
    expect(networkError(new TypeError("Failed to fetch"))).toEqual({ ok: false, error: { status: 0, message: "No connection. Try again once you are back online." } });
    expect(networkError("x")).toEqual({ ok: false, error: { status: 0, message: "Network error" } });
  });
});

// ADR-098 decisions 2 and 3: with no signal, `send()` asks the policy table.
describe("send with no signal", () => {
  const PAGE = "33333333-3333-4333-8333-333333333333";
  const pageKey = tripKeys.page(TRIP, PAGE);
  const patch = (body: object, extra: Partial<Parameters<typeof send>[1]> = {}) =>
    send(
      { path: `/api/trips/${TRIP}/pages/${PAGE}`, method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
      { family: "page", optimistic: false, reason: OPT_OUT_REASON.NO_CACHED_READ, target: [pageKey, tripKeys.pageView(TRIP, PAGE)], ...extra },
    );
  const setOnline = (on: boolean) => Object.defineProperty(navigator, "onLine", { configurable: true, value: on });
  let adapter = memoryAdapter();
  let signedInAs: string | null = "acct";
  /** Every request but the session check the replay makes first. */
  const writes = () => fetchMock.mock.calls.filter(([url]) => !String(url).includes("/api/auth/session"));
  const answer = (make: () => Response | Promise<Response>) =>
    fetchMock.mockImplementation(async (url: unknown) =>
      String(url).includes("/api/auth/session") ? new Response(JSON.stringify({ user: signedInAs === null ? undefined : { id: signedInAs } })) : make(),
    );
  const page = { id: PAGE, tripId: TRIP, updatedAt: "rev-after" };
  /** A write from one editing session, as the screen sends it. */
  const typed = (body: object) => patch(body, { lineage: "tab-a" });

  beforeEach(async () => {
    adapter = memoryAdapter();
    attachAccount("acct", (key) => openDeviceStore(key, adapter));
    await deviceStore();
    await outbox.hydrate();
    signedInAs = "acct";
    setOnline(false);
  });
  afterEach(async () => {
    setOnline(true);
    detachAccount();
    await outbox.hydrate();
    conflicts.forget();
  });

  async function caught(work: Promise<unknown>): Promise<unknown> {
    return work.then(() => null, (err: unknown) => err);
  }

  it("keeps a queue write in the outbox, sends nothing, and tells the caller it was kept", async () => {
    const err = await caught(patch({ content: "typed", expectedUpdatedAt: "rev-1" }));
    expect(err).toBeInstanceOf(WriteNotSent);
    expect(networkError(err).error).toMatchObject({ status: 0, code: QUEUED_CODE });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(outbox.getSnapshot().pending).toEqual([pageKey]);
    expect(getSendFailures()).toEqual([]);
  });

  it("merges a second write of one session into the first, naming the revision the first was typed against", async () => {
    await caught(typed({ content: "one", expectedUpdatedAt: "rev-1" }));
    await caught(typed({ content: "two", expectedUpdatedAt: "rev-2" }));
    setOnline(true);
    answer(() => new Response(JSON.stringify({ page: {} })));
    await replayOutbox();
    expect(writes()).toHaveLength(1);
    expect(JSON.parse(String((writes()[0]![1] as RequestInit).body))).toEqual({ content: "two", expectedUpdatedAt: "rev-1" });
  });

  it("refuses a board write with a typed refusal, sends nothing, and leaves no failure to retry", async () => {
    const err = await caught(send({ path: "/api/trips/x/units", method: "POST", body: "{}" }, { family: "units", optimistic: false, reason: OPT_OUT_REASON.OWN_QUEUE }));
    expect(networkError(err).error).toMatchObject({ status: 0, code: OFFLINE_REFUSED_CODE, message: "Reconnect to edit" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getSendFailures()).toEqual([]);
  });

  // These name no `target`: without a say from their family they went to the network, failed there, and
  // stayed in the save light's Retry, which would later send a removal the person took as failed.
  it.each([
    ["marking a member not travelling", () => setTravelling(TRIP, "u1", false)],
    ["removing a member", () => removeMember(TRIP, "u1")],
    ["making an invite", () => createTripInvite(TRIP, { email: null, role: "editor" })],
    ["revoking an invite", () => revokeTripInvite(TRIP, "inv_1")],
    ["adding a guest", () => createGuest(TRIP, "Grandma")],
    ["removing a guest", () => removeGuest(TRIP, "guest_1")],
    ["deleting a notebook page", () => deletePage(TRIP, PAGE)],
    ["moving the trip's cover", () => setTripCoverPosition(TRIP, 20)],
  ])("refuses %s with Reconnect to edit, sends nothing, and leaves no failure to retry", async (_name, write) => {
    const result = await write();
    expect(result).toMatchObject({ ok: false, error: { status: 0, code: OFFLINE_REFUSED_CODE, message: "Reconnect to edit" } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getSendFailures()).toEqual([]);
  });

  // A write that failed with a signal is still unsent: Retry pressed without one must not lose it.
  it("keeps a failed write listed when Retry is pressed with no signal", async () => {
    setOnline(true);
    fetchMock.mockResolvedValue(new Response("{}", { status: 500 }));
    await removeMember(TRIP, "u1");
    setOnline(false);
    retryFailedSends();
    await Promise.resolve();
    expect(getSendFailures()).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // ADR-100 decision 1: what a replayed board unit's answer means.
  describe("replaying a board unit", () => {
    const keep = () =>
      outbox.enqueue(
        `unit:${TRIP}:u1`,
        { path: `/api/trips/${TRIP}/commands/batch`, method: "POST", headers: {}, body: "{}" },
        { account: "acct", family: "units", label: "Added Day 2" },
      );

    it("counts a change the server already has as landed, not as a conflict", async () => {
      await keep();
      setOnline(true);
      answer(() => new Response(JSON.stringify({ error: "This change would have no effect.", code: "no-op" }), { status: 400 }));
      await replayOutbox();
      expect(writes()).toHaveLength(1);
      expect(outbox.getSnapshot().pending).toEqual([]);
      expect(getSendFailures()).toEqual([]);
      expect(conflicts.getSnapshot()).toEqual([]);
    });

    it("says what was lost when the server refuses it, and makes no conflict of it", async () => {
      await keep();
      setOnline(true);
      answer(() => new Response(JSON.stringify({ error: "Not a member of this trip.", code: "forbidden" }), { status: 403 }));
      await replayOutbox();
      expect(outbox.getSnapshot().pending).toEqual([]);
      expect(getSendFailures()).toMatchObject([{ refused: true, message: "“Added Day 2” was not saved: Not a member of this trip." }]);
      expect(conflicts.getSnapshot()).toEqual([]);
    });

    // The page that heard it may be gone before anyone read it (a phone discards a background tab).
    it("keeps what was lost on the device until it is dismissed", async () => {
      await keep();
      setOnline(true);
      answer(() => new Response(JSON.stringify({ error: "Not a member of this trip.", code: "forbidden" }), { status: 403 }));
      await replayOutbox();
      clearSendFailures();
      await replayOutbox();
      expect(getSendFailures()).toMatchObject([{ refused: true, message: "“Added Day 2” was not saved: Not a member of this trip." }]);
      retryFailedSends();
      await vi.waitFor(async () => expect(await outbox.losses()).toEqual([]));
      clearSendFailures();
      await replayOutbox();
      expect(getSendFailures()).toEqual([]);
    });
  });

  it("leaves a write the table says nothing of to fail as it always did", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(send({ path: "/api/account", method: "POST", body: "{}" }, { family: "account", optimistic: false, reason: OPT_OUT_REASON.ACCOUNT })).rejects.toThrow("Failed to fetch");
    expect(outbox.getSnapshot().pending).toEqual([]);
  });

  it("keeps the unload flush outside the outbox and the refusal", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(patch({ content: "x" }, { keepalive: true })).rejects.toThrow("Failed to fetch");
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(send({ path: "/api/trips/x/units", method: "POST", body: "{}" }, { family: "units", optimistic: false, reason: OPT_OUT_REASON.OWN_QUEUE, keepalive: true })).rejects.toThrow("Failed to fetch");
    expect(outbox.getSnapshot().pending).toEqual([]);
  });

  // A flush too large for `keepalive` is still an unload flush (ADR-098 decision 7).
  it("keeps an unload flush too large for keepalive out of the outbox too", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(patch({ content: "x" }, { keepalive: false })).rejects.toThrow("Failed to fetch");
    expect(outbox.getSnapshot().pending).toEqual([]);
  });

  it("tries again on its own after a server fault, without waiting for `online`", async () => {
    await caught(patch({ content: "typed" }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let tries = 0;
      answer(() => (++tries === 1 ? new Response("{}", { status: 503 }) : new Response(JSON.stringify({ page: {} }))));
      setOnline(true);
      await replayOutbox();
      expect(outbox.getSnapshot().pending).toEqual([pageKey]);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(outbox.getSnapshot().pending).toEqual([]));
      expect(writes()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // Every edit on a held board asks for a replay; those must not push the next automatic try away.
  it("waits no longer for its next try because it was asked to replay in between", async () => {
    await caught(patch({ content: "typed" }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      answer(() => new Response("{}", { status: 503 }));
      setOnline(true);
      for (let i = 0; i < 6; i++) await replayOutbox();
      const asked = writes().length;
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(writes()).toHaveLength(asked + 1));
    } finally {
      vi.useRealTimers();
    }
  });

  // The account changed under a refusal in flight: these words are not for the new one to read.
  it("keeps a refusal away from an account that attached while it was in flight", async () => {
    await caught(patch({ content: "mine" }));
    const other = memoryAdapter();
    answer(async () => {
      attachAccount("other", (key) => openDeviceStore(key, other));
      await deviceStore();
      return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
    });
    setOnline(true);
    await replayOutbox();
    expect(conflicts.getSnapshot()).toEqual([]);
    expect((await other.keys()).filter((key) => key.startsWith("conflict:"))).toEqual([]);
  });

  it("replays on `online`, with the key the write first carried", async () => {
    await caught(patch({ content: "typed" }));
    const queuedKey = ((await adapter.get(`outbox:${pageKey}#1`))!.value as { request: { headers: Record<string, string> } }).request.headers["idempotency-key"];
    expect(queuedKey).toEqual(expect.any(String));

    answer(() => new Response(JSON.stringify({ page: {} })));
    setOnline(true);
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(outbox.getSnapshot().pending).toEqual([]));
    expect(writes()).toHaveLength(1);
    expect(new Headers((writes()[0]![1] as RequestInit).headers).get("Idempotency-Key")).toBe(queuedKey);
  });

  it("replays at start: a copy that attaches holding a queued write sends it", async () => {
    await caught(patch({ content: "typed" }));
    detachAccount();
    await outbox.hydrate();
    setOnline(true);
    answer(() => new Response(JSON.stringify({ page: {} })));
    attachAccount("acct", (key) => openDeviceStore(key, adapter));
    await vi.waitFor(() => expect(writes()).toHaveLength(1));
    await vi.waitFor(() => expect(outbox.getSnapshot().pending).toEqual([]));
  });

  it("holds the write when the signal is still down at replay", async () => {
    await caught(patch({ content: "typed" }));
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    setOnline(true);
    await replayOutbox();
    expect(outbox.getSnapshot().pending).toEqual([pageKey]);
  });

  // A dead or captive Wi-Fi says it is online, so only the failed request tells (KI-2026-12-22-c).
  describe("with a network that does not reach the server", () => {
    const dead = () => fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const bodyOf = (call: unknown[]) => JSON.parse(String((call[1] as RequestInit).body)) as object;
    const keyOf = (call: unknown[]) => new Headers((call[1] as RequestInit).headers).get("Idempotency-Key");
    beforeEach(() => setOnline(true));

    it("keeps the write on the device, and sends it again under its first key", async () => {
      dead();
      const err = await caught(patch({ title: "Renamed" }));
      expect(networkError(err).error.code).toBe(QUEUED_CODE);
      expect(outbox.getSnapshot().pending).toEqual([pageKey]);
      const first = keyOf(writes()[0]!);

      answer(() => new Response(JSON.stringify({ page })));
      await replayOutbox();
      expect(outbox.getSnapshot().pending).toEqual([]);
      expect(keyOf(writes().at(-1)!)).toBe(first);
    });

    it("keeps a write whose signal went while it was on its way", async () => {
      fetchMock.mockImplementation(async () => {
        setOnline(false);
        throw new TypeError("Failed to fetch");
      });
      expect(networkError(await caught(patch({ title: "Renamed" }))).error.code).toBe(QUEUED_CODE);
      expect(outbox.getSnapshot().pending).toEqual([pageKey]);
    });

    it("takes words that had landed as its own, not as somebody else's change", async () => {
      dead();
      await caught(patch({ content: "mine", expectedUpdatedAt: "rev-1" }, { lineage: "tab-a", was: "old" }));
      expect(outbox.getSnapshot().pending).toEqual([pageKey]);
      fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
        if (String(url).includes("/api/auth/session")) return new Response(JSON.stringify({ user: { id: "acct" } }));
        if (init?.method !== "PATCH") return new Response(JSON.stringify({ page: { ...page, content: "mine", updatedAt: "rev-2" } }));
        const { expectedUpdatedAt } = JSON.parse(String(init.body)) as { expectedUpdatedAt: string };
        return expectedUpdatedAt === "rev-2"
          ? new Response(JSON.stringify({ page }))
          : new Response(JSON.stringify({ error: "This page changed", code: "page-changed" }), { status: 409 });
      });
      await replayOutbox();
      expect(conflicts.getSnapshot()).toEqual([]);
      expect(outbox.getSnapshot().pending).toEqual([]);
    });

    it("does not queue an older write whose newer one was already sent", async () => {
      let failOlder!: (err: Error) => void;
      fetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => (failOlder = reject)));
      const older = caught(patch({ title: "Older" }));
      await vi.waitFor(() => expect(writes()).toHaveLength(1));
      answer(() => new Response(JSON.stringify({ page })));
      await patch({ title: "Newer" });
      failOlder(new TypeError("Failed to fetch"));
      expect(networkError(await older).error.code).toBeUndefined();
      expect(outbox.getSnapshot().pending).toEqual([]);
      expect(writes().map(bodyOf)).toEqual([{ title: "Older" }, { title: "Newer" }]);
    });

    it("does not keep one account's write in the queue of another that attached while it was in flight", async () => {
      let fail!: (err: Error) => void;
      fetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
      const mine = caught(patch({ title: "Mine" }));
      await vi.waitFor(() => expect(writes()).toHaveLength(1));
      const other = memoryAdapter();
      attachAccount("other", (key) => openDeviceStore(key, other));
      fail(new TypeError("Failed to fetch"));
      expect(networkError(await mine).error.code).toBeUndefined();
      expect(outbox.getSnapshot().pending).toEqual([]);
    });

    it("does not put an older rename over a newer one that is waiting on the device", async () => {
      let failOlder!: (err: Error) => void;
      fetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => (failOlder = reject)));
      const older = caught(patch({ title: "Older" }));
      await vi.waitFor(() => expect(writes()).toHaveLength(1));
      setOnline(false);
      await caught(patch({ title: "Newer" }));
      failOlder(new TypeError("Failed to fetch"));
      await older;

      answer(() => new Response(JSON.stringify({ page })));
      setOnline(true);
      await replayOutbox();
      expect(writes().slice(1).map(bodyOf)).toEqual([{ title: "Newer" }]);
    });

    it("keeps a rename though words were sent after it: they say nothing of the title", async () => {
      let failRename!: (err: Error) => void;
      fetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => (failRename = reject)));
      const rename = caught(patch({ title: "Renamed" }));
      await vi.waitFor(() => expect(writes()).toHaveLength(1));
      dead();
      await caught(typed({ content: "typed", expectedUpdatedAt: "rev-1" }));
      failRename(new TypeError("Failed to fetch"));
      expect(networkError(await rename).error.code).toBe(QUEUED_CODE);

      answer(() => new Response(JSON.stringify({ page })));
      await replayOutbox();
      expect(bodyOf(writes().at(-1)!)).toEqual({ title: "Renamed", content: "typed", expectedUpdatedAt: "rev-1" });
    });

    it("fails as before when the device cannot keep it", async () => {
      detachAccount();
      dead();
      expect(networkError(await caught(patch({ title: "Renamed" }))).error.code).toBeUndefined();
    });
  });

  it("names the account whose words it sends, so the server can refuse them to another", async () => {
    await caught(patch({ content: "typed" }));
    answer(() => new Response(JSON.stringify({ page })));
    setOnline(true);
    await replayOutbox();
    expect(new Headers((writes()[0]![1] as RequestInit).headers).get("X-Expected-Account")).toBe("acct");
  });

  it("turns a 409 page-changed on replay into one conflict record holding what was typed", async () => {
    await caught(patch({ content: "mine", expectedUpdatedAt: "rev-1" }));
    answer(() => new Response(JSON.stringify({ error: "This page changed", code: "page-changed" }), { status: 409 }));
    setOnline(true);
    await replayOutbox();
    expect(outbox.getSnapshot().pending).toEqual([]);
    expect(conflicts.getSnapshot()).toEqual([
      expect.objectContaining({ key: pageKey, kind: "changed", base: "rev-1", mine: { content: "mine", expectedUpdatedAt: "rev-1" }, adopted: false }),
    ]);
  });

  it("turns any other permanent refusal on replay into a record too, never a silent drop", async () => {
    await caught(patch({ content: "mine" }));
    answer(() => new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }));
    setOnline(true);
    await replayOutbox();
    expect(outbox.getSnapshot().pending).toEqual([]);
    expect(conflicts.getSnapshot()).toEqual([expect.objectContaining({ key: pageKey, kind: "refused", message: "forbidden" })]);
  });

  it("keeps the write queued through a server fault, to try again", async () => {
    await caught(patch({ content: "mine" }));
    answer(() => new Response("{}", { status: 503 }));
    setOnline(true);
    await replayOutbox();
    expect(outbox.getSnapshot().pending).toEqual([pageKey]);
    expect(conflicts.getSnapshot()).toEqual([]);
  });

  // The real caller, not a hand-built option set: an autosave names no stale key.
  it("queues the notebook's own autosave and rename", async () => {
    const saved = await updatePage(TRIP, PAGE, { content: { v: 1, type: "doc", content: [] } as never });
    expect(saved).toMatchObject({ ok: false, error: { code: QUEUED_CODE } });
    expect(outbox.getSnapshot().pending).toEqual([pageKey]);
  });

  it("keeps the typed document when a rename of the same page is queued after it", async () => {
    await caught(patch({ content: "typed", expectedUpdatedAt: "rev-1" }));
    await caught(patch({ title: "Renamed" }));
    answer(() => new Response(JSON.stringify({ page: {} })));
    setOnline(true);
    await replayOutbox();
    expect(JSON.parse(String((writes()[0]![1] as RequestInit).body))).toEqual({ content: "typed", title: "Renamed", expectedUpdatedAt: "rev-1" });
  });

  it("moves a write merged while the older one was in flight on to the revision that one made", async () => {
    await caught(typed({ content: "one", expectedUpdatedAt: "rev-1" }));
    let merged = false;
    answer(async () => {
      if (!merged) {
        merged = true;
        setOnline(false);
        await caught(typed({ content: "two", expectedUpdatedAt: "rev-1" }));
        setOnline(true);
      }
      return new Response(JSON.stringify({ page }));
    });
    setOnline(true);
    await replayOutbox();
    expect(JSON.parse(String((writes()[1]![1] as RequestInit).body))).toEqual({ content: "two", expectedUpdatedAt: "rev-after" });
  });

  // Sent straight to the server it would land before the older words, which the replay would then bring back.
  it("joins the queue for a page that still has a write waiting, though the signal is back", async () => {
    await caught(typed({ content: "one", expectedUpdatedAt: "rev-1" }));
    answer(() => new Response(JSON.stringify({ page })));
    setOnline(true);
    const err = await caught(typed({ content: "two", expectedUpdatedAt: "rev-1" }));
    expect(networkError(err).error.code).toBe(QUEUED_CODE);
    await vi.waitFor(() => expect(outbox.getSnapshot().pending).toEqual([]));
    expect(writes()).toHaveLength(1);
    expect(JSON.parse(String((writes()[0]![1] as RequestInit).body))).toMatchObject({ content: "two" });
  });

  it.each([["another account", "someone-else"], ["nobody", null]])("sends nothing while the session is %s", async (_who, id) => {
    await caught(patch({ content: "mine" }));
    signedInAs = id;
    answer(() => new Response(JSON.stringify({ page: {} })));
    setOnline(true);
    await replayOutbox();
    expect(writes()).toEqual([]);
    expect(outbox.getSnapshot().pending).toEqual([pageKey]);
  });

  it("keeps nothing for later once another tab has taken the device copy for another account", async () => {
    await adapter.setAccount("someone-else");
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const err = await caught(patch({ content: "mine" }));
    expect(err).toBeInstanceOf(TypeError);
    expect((await adapter.keys()).filter((key) => key.startsWith("outbox:"))).toEqual([]);
  });

  it("writes the server's answer to the device copy once a queued write lands", async () => {
    const device = await openDeviceStore("acct", adapter);
    attachDeviceStore(device);
    const before = pageFixture({ id: PAGE, tripId: TRIP, title: "T", context: { tripId: TRIP } });
    await device.write(pageKey, before);
    const kept = await device.read(pageKey);
    expect(kept).not.toBeNull();
    await caught(patch({ title: "New" }, { scope: tripKeys.all(TRIP) }));
    answer(() => new Response(JSON.stringify({ page: { ...before, title: "New" } })));
    setOnline(true);
    await replayOutbox();
    await vi.waitFor(async () => expect((await device.read(pageKey))?.value).toMatchObject({ title: "New" }));
  });

  const PATCHED = () => writes().filter(([, init]) => (init as RequestInit | undefined)?.method === "PATCH");
  const sentBody = (i: number) => JSON.parse(String((PATCHED()[i]![1] as RequestInit).body)) as Record<string, unknown>;
  const changedPage = () => new Response(JSON.stringify({ error: "This page changed", code: "page-changed" }), { status: 409 });
  /** A server holding one page: a PATCH naming another revision than the current one is refused. */
  function server(content: unknown) {
    const held = { content, updatedAt: "rev-1" };
    let rev = 1;
    const apply = (body: Record<string, unknown>) => {
      if (body.expectedUpdatedAt !== undefined && body.expectedUpdatedAt !== held.updatedAt) return changedPage();
      if (body.content !== undefined) held.content = body.content;
      held.updatedAt = `rev-${++rev}`;
      return new Response(JSON.stringify({ page: { ...page, ...held } }));
    };
    let lose = false;
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      if (String(url).includes("/api/auth/session")) return new Response(JSON.stringify({ user: { id: "acct" } }));
      if (init?.method !== "PATCH") return new Response(JSON.stringify({ page: { ...page, ...held } }));
      const answered = apply(JSON.parse(String(init.body)) as Record<string, unknown>);
      if (!lose) return answered;
      lose = false;
      throw new TypeError("Failed to fetch");
    });
    return { held, apply, loseNextAnswer: () => (lose = true) };
  }

  // Two tabs on one page with no signal: neither document holds the other's words.
  it("keeps both documents when two sessions write the same page, and asks about the second", async () => {
    await caught(patch({ content: "tab A words", expectedUpdatedAt: "rev-1" }, { lineage: "tab-a" }));
    await caught(patch({ content: "tab B words", expectedUpdatedAt: "rev-1" }, { lineage: "tab-b" }));
    const at = server("base");
    setOnline(true);
    await replayOutbox();
    expect(at.held.content).toBe("tab A words");
    expect(conflicts.getSnapshot().map((r) => (r.mine as { content: string }).content)).toEqual(["tab B words"]);
  });

  it("leaves a write queued on a 409 with no code, which asks for another try", async () => {
    await caught(typed({ content: "mine", expectedUpdatedAt: "rev-1" }));
    answer(() => new Response(JSON.stringify({ error: "Someone else changed this trip. Retry." }), { status: 409 }));
    setOnline(true);
    await replayOutbox();
    expect(outbox.getSnapshot().pending).toEqual([pageKey]);
    expect(conflicts.getSnapshot()).toEqual([]);
  });

  it("sends the other pages while one keeps faulting", async () => {
    const other = tripKeys.page(TRIP, "44444444-4444-4444-8444-444444444444");
    await caught(typed({ content: "first" }));
    await caught(patch({ content: "second" }, { lineage: "tab-a", target: [other] }));
    let tries = 0;
    answer(() => (++tries === 1 ? new Response("{}", { status: 503 }) : new Response(JSON.stringify({ page }))));
    setOnline(true);
    await replayOutbox();
    expect(outbox.getSnapshot().pending).toEqual([pageKey]);
  });

  it("does not move a document queued during a rename onto the revision the rename's answer names", async () => {
    await caught(patch({ title: "New" }));
    let merged = false;
    answer(async () => {
      if (!merged) {
        merged = true;
        setOnline(false);
        await caught(typed({ content: "typed", expectedUpdatedAt: "rev-1" }));
        setOnline(true);
      }
      return new Response(JSON.stringify({ page: { ...page, content: "a co-traveller's" } }));
    });
    setOnline(true);
    await replayOutbox();
    expect(sentBody(1).expectedUpdatedAt).toBe("rev-1");
  });

  // The write landed and its answer was lost; the person typed on, offline.
  it("does not raise a conflict against its own words when an answer was lost", async () => {
    await caught(typed({ content: "one", expectedUpdatedAt: "rev-1" }));
    const at = server("base");
    at.loseNextAnswer();
    setOnline(true);
    await replayOutbox();
    setOnline(false);
    await caught(typed({ content: "one two", expectedUpdatedAt: "rev-1" }));
    setOnline(true);
    await replayOutbox();
    expect(conflicts.getSnapshot()).toEqual([]);
    expect(at.held.content).toBe("one two");
  });

  it("sends a queued document again when only the title moved since it was typed", async () => {
    await caught(patch({ content: "typed", expectedUpdatedAt: "rev-1" }, { lineage: "tab-a", was: "base" }));
    const at = server("base");
    at.apply({ title: "Renamed elsewhere" });
    setOnline(true);
    await replayOutbox();
    expect(conflicts.getSnapshot()).toEqual([]);
    expect(at.held.content).toBe("typed");
  });

  // The hidden tab's flush went past an entry waiting on a backoff, and landed first.
  it("drops a queued document an unload flush has overtaken, rather than offering the older words", async () => {
    await caught(typed({ content: "one", expectedUpdatedAt: "rev-1" }));
    const at = server("base");
    setOnline(true);
    await send(
      { path: `/api/trips/${TRIP}/pages/${PAGE}`, method: "PATCH", body: JSON.stringify({ content: "one two", expectedUpdatedAt: "rev-1" }) },
      { family: "page", optimistic: false, reason: OPT_OUT_REASON.UNLOAD_FLUSH, keepalive: true, target: [pageKey], lineage: "tab-a" },
    );
    await replayOutbox();
    expect(at.held.content).toBe("one two");
    expect(conflicts.getSnapshot()).toEqual([]);
    expect(outbox.getSnapshot().pending).toEqual([]);
  });

  // A restored draft saves as the page opens, before the queue has been read from the device.
  it("does not send a write past one queued before the queue was read", async () => {
    detachAccount();
    await outbox.hydrate();
    await adapter.put({
      key: `outbox:${pageKey}#1`,
      value: { key: pageKey, seq: 1, rev: 1, account: "acct", family: "page", request: { path: `/api/trips/${TRIP}/pages/${PAGE}`, method: "PATCH", headers: {}, body: "{}" }, queuedAt: 1 },
      savedAt: 1,
      schemaVersion: SCHEMA_VERSION,
    });
    answer(() => new Response(JSON.stringify({ page })));
    setOnline(true);
    attachAccount("acct", (key) => openDeviceStore(key, adapter));
    const err = await caught(typed({ content: "two" }));
    expect(networkError(err)?.error.code).toBe(QUEUED_CODE);
    await vi.waitFor(() => expect(outbox.getSnapshot().pending).toEqual([]));
  });

  /** A rename left on the device by an earlier page, which this one has not read yet. */
  const keptRename = async () => {
    await adapter.put({
      key: `outbox:${pageKey}#1`,
      value: { key: pageKey, seq: 1, rev: 1, account: "acct", family: "page", request: { path: `/api/trips/${TRIP}/pages/${PAGE}`, method: "PATCH", headers: {}, body: JSON.stringify({ title: "Old" }) }, queuedAt: 1 },
      savedAt: 1,
      schemaVersion: SCHEMA_VERSION,
    });
    outbox.stale();
    setOnline(true);
    answer(() => new Response(JSON.stringify({ page })));
  };
  const unreadable = () => new DOMException("tc-device", "UnknownError");

  it("queues a rename behind a kept one when the queue could not be read", async () => {
    await keptRename();
    vi.spyOn(adapter, "keys").mockRejectedValueOnce(unreadable());
    const err = await caught(patch({ title: "New" }));
    expect(networkError(err).error.code).toBe(QUEUED_CODE);
    await vi.waitFor(() => expect(outbox.getSnapshot().pending).toEqual([]));
    expect(writes().map((_, i) => sentBody(i).title)).toEqual(["New"]);
  });

  it("fails a rename it can neither keep nor put in order, and still sends a document", async () => {
    await keptRename();
    const keys = vi.spyOn(adapter, "keys").mockRejectedValue(unreadable());
    const err = await caught(patch({ title: "New" }));
    expect(networkError(err).error.code).toBe(OFFLINE_REFUSED_CODE);
    expect(writes()).toEqual([]);
    expect(await caught(patch({ content: "typed", expectedUpdatedAt: "rev-1" }))).toBeNull();
    expect(writes()).toHaveLength(1);
    keys.mockRestore();
  });

  it("tries again after a queue it could not read", async () => {
    await keptRename();
    vi.useFakeTimers();
    const keys = vi.spyOn(adapter, "keys").mockRejectedValue(unreadable());
    await replayOutbox();
    keys.mockRestore();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(PATCHED()).toHaveLength(1);
  });

  it("does not answer at once that a unit must wait, when the queue can no longer be read", async () => {
    setOnline(true);
    answer(() => new Response("{}"));
    vi.useFakeTimers();
    const keys = vi.spyOn(adapter, "keys").mockRejectedValue(unreadable());
    let ahead: boolean | null = null;
    void unitsAhead(TRIP, "unit-1").then((answer) => (ahead = answer));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(ahead).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(ahead).toBe(true);
    keys.mockRestore();
  });

  it("drops another account's conflicts from memory when the copy changes hands", async () => {
    await conflicts.record({ key: pageKey, kind: "changed", mine: {}, base: null, message: "m", at: "2026-12-20T10:00:00.000Z", adopted: true });
    detachAccount();
    await vi.waitFor(() => expect(conflicts.getSnapshot()).toEqual([]));
  });
});
