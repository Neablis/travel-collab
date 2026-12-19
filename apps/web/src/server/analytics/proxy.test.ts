import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROXY_TIMEOUT_MS, proxyToUmami } from "./proxy";

const SENT_HEADERS: Record<string, string> = {
  cookie: "authjs.session-token=secret; tc_signed_in=1",
  authorization: "Bearer secret",
  "user-agent": "Mozilla/5.0 (iPhone)",
  "accept-language": "fr-FR",
  "content-type": "application/json",
  referer: "https://caesura.today/",
  "cf-connecting-ip": "203.0.113.7",
  // What Traefik saw connect: a Cloudflare edge address, so the CF header is believed.
  "x-forwarded-for": "172.70.1.1",
  "x-real-ip": "198.51.100.99",
};

function collect(headers: Record<string, string> = SENT_HEADERS) {
  return new Request("https://caesura.today/m/e", { method: "POST", headers, body: '{"type":"event"}' });
}

function upstreamCall() {
  const call = vi.mocked(fetch).mock.calls[0];
  if (!call) throw new Error("nothing was proxied");
  const init = call[1] ?? {};
  return { url: String(call[0]), init, headers: init.headers as Headers };
}

beforeEach(() => {
  vi.stubEnv("UMAMI_INTERNAL_URL", "http://umami:3000");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { headers: { "content-type": "application/json", "set-cookie": "u=1" } })),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("proxyToUmami", () => {
  it("never forwards cookies or Authorization, and sends the Cloudflare client IP behind Cloudflare", async () => {
    await proxyToUmami(collect(), "/m/e");
    const { url, headers } = upstreamCall();
    expect(url).toBe("http://umami:3000/m/e");
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("x-forwarded-for")).toBe("203.0.113.7");
    expect(headers.get("x-real-ip")).toBe("203.0.113.7");
  });

  it("forwards the allow-listed headers and nothing else", async () => {
    await proxyToUmami(collect(), "/m/e");
    expect([...upstreamCall().headers.keys()].sort()).toEqual(
      ["accept-language", "content-type", "user-agent", "x-forwarded-for", "x-real-ip"].sort(),
    );
  });

  // The trusted hop is the RIGHT-most X-Forwarded-For entry: the address Traefik
  // saw connect, which it appends itself. Every entry to its left is whatever
  // the browser wrote.
  it("uses the entry Traefik appended, not a spoofed leading one", async () => {
    const off: Record<string, string> = { ...SENT_HEADERS, "x-forwarded-for": "6.6.6.6, 203.0.113.50" };
    delete off["cf-connecting-ip"];
    await proxyToUmami(collect(off), "/m/e");
    expect(upstreamCall().headers.get("x-forwarded-for")).toBe("203.0.113.50");
    expect(upstreamCall().headers.get("x-real-ip")).toBe("203.0.113.50");
  });

  it("takes a lone entry from Traefik as the visitor when the request is not behind Cloudflare", async () => {
    await proxyToUmami(collect({ ...SENT_HEADERS, "x-forwarded-for": "203.0.113.50", "cf-connecting-ip": "9.9.9.9" }), "/m/e");
    // A forged CF-Connecting-IP from a client that did not come through Cloudflare is ignored.
    expect(upstreamCall().headers.get("x-forwarded-for")).toBe("203.0.113.50");
  });

  it("drops a trusted hop that is not an address, and does not fall back to an earlier one", async () => {
    await proxyToUmami(collect({ ...SENT_HEADERS, "x-forwarded-for": "6.6.6.6, evil" }), "/m/e");
    expect(upstreamCall().headers.get("x-forwarded-for")).toBeNull();
  });

  it("drops a CF-Connecting-IP that is not an address behind Cloudflare, keeping the edge address", async () => {
    await proxyToUmami(collect({ ...SENT_HEADERS, "cf-connecting-ip": "1.2.3.4, evil" }), "/m/e");
    expect(upstreamCall().headers.get("x-forwarded-for")).toBe("172.70.1.1");
  });

  it("never reads X-Real-IP, which Traefik passes through from the browser", async () => {
    const noForwarded = { ...SENT_HEADERS };
    delete noForwarded["x-forwarded-for"];
    delete noForwarded["cf-connecting-ip"];
    await proxyToUmami(collect(noForwarded), "/m/e");
    expect(upstreamCall().headers.get("x-forwarded-for")).toBeNull();
  });

  it("answers with the content type, not Umami's Set-Cookie", async () => {
    const response = await proxyToUmami(collect(), "/m/e");
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("fetches the script with GET and no body", async () => {
    await proxyToUmami(new Request("https://caesura.today/m/s.js", { headers: SENT_HEADERS }), "/m/s.js");
    const { init, url } = upstreamCall();
    expect(url).toBe("http://umami:3000/m/s.js");
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
  });

  it("fails soft: 204 when Umami is down, errors, or the body is huge", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connect ECONNREFUSED");
      }),
    );
    const refused = await proxyToUmami(collect(), "/m/e");
    expect(refused.status).toBe(204);
    expect(refused.headers.get("cache-control")).toBe("no-store");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 502 })));
    const badUpstream = await proxyToUmami(collect(), "/m/e");
    expect(badUpstream.status).toBe(204);
    expect(badUpstream.headers.get("cache-control")).toBe("no-store");
    const huge = new Request("https://caesura.today/m/e", { method: "POST", body: "x".repeat(70 * 1024) });
    const tooLarge = await proxyToUmami(huge, "/m/e");
    expect(tooLarge.status).toBe(204);
    expect(tooLarge.headers.get("cache-control")).toBe("no-store");
  });

  it("stops reading a body that passes the cap, without draining it", async () => {
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 5000) controller.close();
        else controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const chunked = new Request("https://caesura.today/m/e", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect((await proxyToUmami(chunked, "/m/e")).status).toBe(204);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(200);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses on a Content-Length over the cap before reading anything", async () => {
    const claimed = new Request("https://caesura.today/m/e", {
      method: "POST",
      headers: { "content-length": String(10 * 1024 * 1024) },
      body: "{}",
    });
    const response = await proxyToUmami(claimed, "/m/e");
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("gives up on an Umami that hangs, after the timeout", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (_url: unknown, init?: RequestInit) =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            }),
        ),
      );
      const pending = proxyToUmami(collect(), "/m/e");
      await vi.advanceTimersByTimeAsync(PROXY_TIMEOUT_MS);
      const response = await pending;
      expect(response.status).toBe(204);
      expect(response.headers.get("cache-control")).toBe("no-store");
    } finally {
      vi.useRealTimers();
    }
  });

  it("is a 404 when UMAMI_INTERNAL_URL is unset", async () => {
    vi.stubEnv("UMAMI_INTERNAL_URL", "");
    const response = await proxyToUmami(collect(), "/m/e");
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(fetch).not.toHaveBeenCalled();
  });
});
