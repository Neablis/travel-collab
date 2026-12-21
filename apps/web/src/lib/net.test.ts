import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { apiUrl, networkError, OPT_OUT_REASON, refusal, send } from "@/lib/net";
import { cachedRead, clearQueryCache, writesOpen } from "@/lib/queryCache";
import { tripKeys } from "@/lib/queryKeys";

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
      headers: { "Content-Type": "application/json" },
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

describe("networkError", () => {
  it("is status 0 with the error's message, or a stock one for a non-error", () => {
    expect(networkError(new Error("offline"))).toEqual({ ok: false, error: { status: 0, message: "offline" } });
    expect(networkError("x")).toEqual({ ok: false, error: { status: 0, message: "Network error" } });
  });
});
