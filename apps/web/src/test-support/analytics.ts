import { onTestFinished, vi } from "vitest";

export interface CapturedEvent {
  name: string;
  data?: Record<string, string | number>;
  distinctId?: string;
}

/**
 * Record what `sendEvent` would post to Umami, for a test of a call site.
 * Points the send at a fake internal URL and replaces `fetch`, so nothing
 * leaves the process (the network guard would refuse it). `flush()` lets a
 * send already started finish; `restore()` puts back only what this call
 * changed (the two env names and `fetch`), so a test's own stubs survive it.
 * `restore()` is also registered to run when the test ends, pass or fail: a
 * call on a test's last line is skipped by a failing assertion, and the stubs
 * would leak into the next test. Calling it again is harmless.
 *
 * Outside a request `after()` throws and the sender posts at once, so no
 * `next/server` mock is needed; a test that mocks `after` runs its queued task
 * before `flush()`.
 */
export function captureAnalytics() {
  const names = ["UMAMI_INTERNAL_URL", "UMAMI_WEBSITE_ID"] as const;
  const before = names.map((name) => process.env[name]);
  const realFetch = globalThis.fetch;
  process.env.UMAMI_INTERNAL_URL = "http://umami.test";
  process.env.UMAMI_WEBSITE_ID = "test-website";
  const events: CapturedEvent[] = [];
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    // Only Umami's send URL is faked: any other fetch is a call site this
    // helper does not know, and a silent empty 200 would hide it.
    if (url !== "http://umami.test/api/send") throw new Error(`captureAnalytics: unexpected fetch ${url}`);
    const { payload } = JSON.parse(init?.body as string);
    events.push({ name: payload.name, data: payload.data, distinctId: payload.id });
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  const restore = () => {
    names.forEach((name, i) => {
      const prior = before[i];
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    });
    globalThis.fetch = realFetch;
  };
  onTestFinished(restore);
  return {
    events,
    flush: async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    restore,
  };
}
