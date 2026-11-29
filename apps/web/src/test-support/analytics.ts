import { vi } from "vitest";

export interface CapturedEvent {
  name: string;
  data?: Record<string, string | number>;
  distinctId?: string;
}

/**
 * Record what `sendEvent` would post to Umami, for a test of a call site.
 * Points the send at a fake internal URL and replaces `fetch`, so nothing
 * leaves the process (the network guard would refuse it). `flush()` lets a
 * send already started finish; `restore()` undoes the env and the stub.
 *
 * Outside a request `after()` throws and the sender posts at once, so no
 * `next/server` mock is needed; a test that mocks `after` runs its queued task
 * before `flush()`.
 */
export function captureAnalytics() {
  vi.stubEnv("UMAMI_INTERNAL_URL", "http://umami.test");
  vi.stubEnv("UMAMI_WEBSITE_ID", "test-website");
  const events: CapturedEvent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (String(url) === "http://umami.test/api/send") {
        const { payload } = JSON.parse(init.body as string);
        events.push({ name: payload.name, data: payload.data, distinctId: payload.id });
      }
      return new Response(null, { status: 200 });
    }),
  );
  return {
    events,
    flush: async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    restore: () => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    },
  };
}
