import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proxyToUmami } from "./proxy";

const SENT_HEADERS: Record<string, string> = {
  cookie: "authjs.session-token=secret; tc_signed_in=1",
  authorization: "Bearer secret",
  "user-agent": "Mozilla/5.0 (iPhone)",
  "accept-language": "fr-FR",
  "content-type": "application/json",
  referer: "https://caesura.today/",
  "cf-connecting-ip": "203.0.113.7",
  "x-forwarded-for": "198.51.100.99",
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
  it("never forwards cookies or Authorization, and sends the Cloudflare client IP", async () => {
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
      ["accept-language", "content-type", "referer", "user-agent", "x-forwarded-for", "x-real-ip"].sort(),
    );
  });

  it("does not trust a browser-supplied X-Forwarded-For when Cloudflare sent none", async () => {
    const withoutCf = { ...SENT_HEADERS };
    delete withoutCf["cf-connecting-ip"];
    await proxyToUmami(collect(withoutCf), "/m/e");
    expect(upstreamCall().headers.get("x-forwarded-for")).toBeNull();
    expect(upstreamCall().headers.get("x-real-ip")).toBeNull();
  });

  it("drops a CF-Connecting-IP that is not an address", async () => {
    await proxyToUmami(collect({ ...SENT_HEADERS, "cf-connecting-ip": "1.2.3.4, evil" }), "/m/e");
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
    expect((await proxyToUmami(collect(), "/m/e")).status).toBe(204);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 502 })));
    expect((await proxyToUmami(collect(), "/m/e")).status).toBe(204);
    const huge = new Request("https://caesura.today/m/e", { method: "POST", body: "x".repeat(70 * 1024) });
    expect((await proxyToUmami(huge, "/m/e")).status).toBe(204);
  });

  it("is a 404 when UMAMI_INTERNAL_URL is unset", async () => {
    vi.stubEnv("UMAMI_INTERNAL_URL", "");
    expect((await proxyToUmami(collect(), "/m/e")).status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });
});
