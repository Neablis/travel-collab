import { describe, expect, it } from "vitest";
import { preflightCandidates, type PreflightFetch } from "./preflight";

// The bake-off cost real money to learn that calls could not be made
// (2026-12-13). The preflight asks OpenRouter four FREE questions per run, and
// these tests give it canned answers in the shapes OpenRouter really returned
// that day; no test here reaches the network.
const KEY = "sk-or-test-key";
const OK_AUTH = { data: { label: "eval", limit: 20, limit_remaining: 17.5, usage: 2.5 } };
const model = (id: string, supported = ["tools", "tool_choice", "temperature"]) => ({ id, canonical_slug: `${id}-20260727`, supported_parameters: supported, pricing: { prompt: "0.0000001", completion: "0.000001" } });
const endpoints = (id: string, list: { provider_name: string; status: number; supported_parameters: string[] }[]) => ({ data: { id, endpoints: list.map((e) => ({ ...e, tag: e.provider_name.toLowerCase(), uptime_last_30m: 99.9 })) } });
const GOOD_ENDPOINT = [{ provider_name: "Alibaba", status: 0, supported_parameters: ["tools", "tool_choice"] }];

interface Canned { status?: number; body?: unknown }
/** A fetch that answers from a table keyed by path and records every call it was asked. */
function canned(routes: Record<string, Canned>) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetch: PreflightFetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const path = new URL(url).pathname;
    const route = routes[path];
    if (route === undefined) return { ok: false, status: 404, json: async () => ({ error: { message: `no canned answer for ${path}` } }) };
    const status = route.status ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => route.body };
  };
  return { fetch, calls };
}

function happy(overrides: Record<string, Canned> = {}, ids = ["qwen/qwen3.7-flash"]) {
  const routes: Record<string, Canned> = {
    "/api/v1/auth/key": { body: OK_AUTH },
    "/api/v1/models": { body: { data: ids.map((id) => model(id)) } },
    "/api/v1/models/user": { body: { data: ids.map((id) => ({ id })) } },
    ...Object.fromEntries(ids.map((id) => [`/api/v1/models/${id}/endpoints`, { body: endpoints(id, GOOD_ENDPOINT) }])),
    ...overrides,
  };
  return canned(routes);
}

const run = (fetch: PreflightFetch, candidates: Record<string, string[]> = { cheap: ["qwen/qwen3.7-flash"] }) => preflightCandidates({ fetch, apiKey: KEY, candidates });

describe("preflightCandidates", () => {
  it("passes a candidate that exists, is visible, supports tools and has a live endpoint, and reports the key's limit and remaining", async () => {
    const { fetch } = happy();
    const report = await run(fetch);
    expect(report.survivors).toEqual({ cheap: ["qwen/qwen3.7-flash"] });
    expect(report.dropped).toEqual([]);
    expect(report.limit).toBe(20);
    expect(report.remaining).toBe(17.5);
    expect(report.lines.join("\n")).toContain("remaining");
  });

  it("asks only the four free GETs, with the key as a bearer token and never in a URL", async () => {
    const { fetch, calls } = happy();
    await run(fetch);
    expect(calls.map((call) => new URL(call.url).pathname).sort()).toEqual(
      ["/api/v1/auth/key", "/api/v1/models", "/api/v1/models/qwen/qwen3.7-flash/endpoints", "/api/v1/models/user"].sort(),
    );
    for (const call of calls) {
      expect(call.headers.Authorization).toBe(`Bearer ${KEY}`);
      expect(call.url).not.toContain(KEY);
    }
  });

  it("drops a candidate that is not in /models, with the reason, and never asks about its endpoints", async () => {
    const { fetch, calls } = happy({ "/api/v1/models": { body: { data: [model("some/other")] } } }, ["qwen/qwen3.7-flash", "some/other"]);
    const report = await run(fetch, { cheap: ["qwen/qwen3.7-flash", "some/other"] });
    expect(report.survivors).toEqual({ cheap: ["some/other"] });
    expect(report.dropped).toEqual([{ tier: "cheap", model: "qwen/qwen3.7-flash", reason: "not in OpenRouter's /models list" }]);
    expect(calls.some((call) => call.url.includes("qwen3.7-flash/endpoints"))).toBe(false);
  });

  it("drops a candidate whose supported_parameters lack tool_choice, naming what is missing", async () => {
    const { fetch } = happy({ "/api/v1/models": { body: { data: [model("qwen/qwen3.7-flash", ["tools"]), model("z-ai/glm-5.3-flash")] } } }, ["qwen/qwen3.7-flash", "z-ai/glm-5.3-flash"]);
    const report = await run(fetch, { cheap: ["qwen/qwen3.7-flash", "z-ai/glm-5.3-flash"] });
    expect(report.dropped).toContainEqual({ tier: "cheap", model: "qwen/qwen3.7-flash", reason: "/models says it does not support: tool_choice" });
  });

  it("drops a candidate that is in /models but not in /models/user (not visible to this account)", async () => {
    const { fetch } = happy({ "/api/v1/models/user": { body: { data: [{ id: "z-ai/glm-5.3-flash" }] } } }, ["qwen/qwen3.7-flash", "z-ai/glm-5.3-flash"]);
    const report = await run(fetch, { cheap: ["qwen/qwen3.7-flash", "z-ai/glm-5.3-flash"] });
    expect(report.survivors).toEqual({ cheap: ["z-ai/glm-5.3-flash"] });
    expect(report.dropped).toEqual([{ tier: "cheap", model: "qwen/qwen3.7-flash", reason: "not visible to this account (absent from /models/user)" }]);
  });

  it("drops a candidate with an empty endpoint list", async () => {
    const { fetch } = happy({ "/api/v1/models/qwen/qwen3.7-flash/endpoints": { body: endpoints("qwen/qwen3.7-flash", []) } }, ["qwen/qwen3.7-flash", "z-ai/glm-5.3-flash"]);
    const report = await run(fetch, { cheap: ["qwen/qwen3.7-flash", "z-ai/glm-5.3-flash"] });
    expect(report.dropped).toEqual([{ tier: "cheap", model: "qwen/qwen3.7-flash", reason: "no endpoints listed" }]);
  });

  it("drops a candidate whose only healthy endpoint does not support tools", async () => {
    const list = [{ provider_name: "Minimax", status: 0, supported_parameters: ["temperature"] }, { provider_name: "Other", status: -2, supported_parameters: ["tools"] }];
    const { fetch } = happy({ "/api/v1/models/qwen/qwen3.7-flash/endpoints": { body: endpoints("qwen/qwen3.7-flash", list) } }, ["qwen/qwen3.7-flash", "z-ai/glm-5.3-flash"]);
    const report = await run(fetch, { cheap: ["qwen/qwen3.7-flash", "z-ai/glm-5.3-flash"] });
    expect(report.dropped).toEqual([{ tier: "cheap", model: "qwen/qwen3.7-flash", reason: "no endpoint with status 0 supports tools (1 of 2 are status 0)" }]);
  });

  it("throws before any model question when the key is refused, whatever the candidates", async () => {
    const { fetch, calls } = happy({ "/api/v1/auth/key": { status: 401, body: { error: { message: "No auth credentials found" } } } });
    await expect(run(fetch)).rejects.toThrow(/401.*Nothing was sent/s);
    expect(calls).toHaveLength(1);
  });

  it("treats 403 on the key check as a refused key too", async () => {
    const { fetch } = happy({ "/api/v1/auth/key": { status: 403, body: {} } });
    await expect(run(fetch)).rejects.toThrow(/403.*Nothing was sent/s);
  });

  it("throws, listing every reason, when no candidate survives", async () => {
    const { fetch } = happy({ "/api/v1/models/user": { body: { data: [] } } });
    await expect(run(fetch)).rejects.toThrow(/No candidate passed.*qwen\/qwen3\.7-flash: not visible.*Nothing was sent/s);
  });

  it("keeps the other tier's candidates when one tier loses all of its own", async () => {
    const { fetch } = happy({ "/api/v1/models/user": { body: { data: [{ id: "z-ai/glm-5.2" }] } } }, ["qwen/qwen3.7-flash", "z-ai/glm-5.2"]);
    const report = await run(fetch, { cheap: ["qwen/qwen3.7-flash"], mid: ["z-ai/glm-5.2"] });
    expect(report.survivors).toEqual({ cheap: [], mid: ["z-ai/glm-5.2"] });
  });

  it("says in its output that routing is only proven by a billed call", async () => {
    const { fetch } = happy();
    expect((await run(fetch)).lines.join("\n")).toContain("only a billed call proves routing");
  });
});
