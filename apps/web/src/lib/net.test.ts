import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  apiUrl,
  clearSendFailures,
  getPendingSends,
  getSendFailures,
  networkError,
  OPT_OUT_REASON,
  refusal,
  retryFailedSends,
  send,
} from "@/lib/net";
import { fetchTripDetail, setTripCover, setTripCoverFromUrl } from "@/lib/apiClient";
import { cachedRead, clearQueryCache, peekCached, primeCached, writesOpen } from "@/lib/queryCache";
import { coverKeys, tripKeys } from "@/lib/queryKeys";

const TRIP = "11111111-1111-4111-8111-111111111111";
const WRITE = { family: "trip", optimistic: false, reason: OPT_OUT_REASON.NOT_YET_CONVERTED } as const;

let fetchMock: Mock<typeof fetch>;
beforeEach(() => {
  fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}", { status: 200 })));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  clearQueryCache();
  clearSendFailures();
});

describe("send", () => {
  it("resolves the path against the page origin and makes the one-argument call a bare read always made", async () => {
    await send({ path: "/api/trips" });
    expect(fetchMock.mock.calls).toEqual([[apiUrl("/api/trips")]]);
    expect(new URL(apiUrl("/api/trips")).pathname).toBe("/api/trips");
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
    expect(getSendFailures().map((failure) => failure.message)).toEqual(["", "offline"].map((m, i) => (i === 0 ? expect.any(String) : m)));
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
    expect(fetchMock.mock.calls[0]).toEqual([apiUrl("/api/a")]);
  });
});

describe("networkError", () => {
  // PR 898 review: a 200 of the wrong shape read as "no network", and old device data stood in for it.
  it("marks an answer that did not parse apart from a request that got none", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ trip: {} }), { status: 200 }));
    expect(await fetchTripDetail(TRIP)).toMatchObject({ ok: false, error: { status: 0, code: "unreadable" } });
  });

  it("is status 0 with the error's message, or a stock one for a non-error", () => {
    expect(networkError(new Error("offline"))).toEqual({ ok: false, error: { status: 0, message: "offline" } });
    expect(networkError("x")).toEqual({ ok: false, error: { status: 0, message: "Network error" } });
  });
});
