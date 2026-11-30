import { afterEach, describe, expect, it, vi } from "vitest";
import { seoReleaseMarkers } from "./annotations";

afterEach(() => vi.unstubAllEnvs());

function configured() {
  vi.stubEnv("UMAMI_INTERNAL_URL", "http://umami:3000");
  vi.stubEnv("UMAMI_WEBSITE_ID", "site-1");
  vi.stubEnv("UMAMI_API_KEY", "k");
}

const answering = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe("seoReleaseMarkers", () => {
  it("reads the website's annotations with the key and returns them oldest first", async () => {
    configured();
    const doFetch = answering([
      { date: "2026-11-20T10:00:00Z", note: "later" },
      { timestamp: "2026-11-02T00:00:00Z", text: "earlier" },
      { nonsense: true },
    ]);
    await expect(seoReleaseMarkers(doFetch)).resolves.toEqual([
      { date: "2026-11-02", note: "earlier" },
      { date: "2026-11-20", note: "later" },
    ]);
    const [url, init] = vi.mocked(doFetch).mock.calls[0]!;
    expect(url).toBe("http://umami:3000/api/websites/site-1/annotations");
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer k");
  });

  it("is empty without the key, and calls nothing", async () => {
    configured();
    vi.stubEnv("UMAMI_API_KEY", "");
    const doFetch = answering([]);
    await expect(seoReleaseMarkers(doFetch)).resolves.toEqual([]);
    expect(doFetch).not.toHaveBeenCalled();
  });

  // `null` and not `[]`, so the report can tell "no releases" from "could not ask"
  // and avoid caching the second for six hours.
  it("is null when Umami errors, throws or answers in no known shape, never a rejection", async () => {
    configured();
    await expect(seoReleaseMarkers(answering({}, 500))).resolves.toBeNull();
    await expect(seoReleaseMarkers(answering({ nothing: 1 }))).resolves.toBeNull();
    const boom = vi.fn(async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    await expect(seoReleaseMarkers(boom)).resolves.toBeNull();
  });
});
