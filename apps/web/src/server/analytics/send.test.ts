import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:net";
import { isbot } from "isbot";
import { captureAnalytics } from "@/test-support/analytics";
import { SEND_TIMEOUT_MS, SEND_USER_AGENT, sendEvent } from "./send";

// `after()` hands its task to the framework to run once the response is sent.
// Held here so a test runs it and awaits it: what it must never do is reject.
const queued = vi.hoisted(() => ({ tasks: [] as (() => Promise<unknown>)[], throws: false }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => Promise<unknown>) => {
    if (queued.throws) throw new Error("`after` was called outside a request scope");
    queued.tasks.push(task);
  },
}));

const signup = { name: "signup", data: { ref: "friend" } } as const;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  queued.tasks.length = 0;
  queued.throws = false;
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function queuedTask() {
  const task = queued.tasks[0];
  if (!task) throw new Error("sendEvent queued nothing with after()");
  return task;
}

async function runQueued() {
  expect(queued.tasks).toHaveLength(1);
  await expect(queuedTask()()).resolves.toBeUndefined();
}

function firstFetchCall() {
  const call = vi.mocked(fetch).mock.calls[0];
  if (!call) throw new Error("fetch was not called");
  return call;
}

function firstWarning() {
  const call = warn.mock.calls[0];
  if (!call) throw new Error("nothing was logged");
  return String(call[0]);
}

describe("sendEvent", () => {
  it("posts the event to Umami's internal URL with the distinct id", async () => {
    const analytics = captureAnalytics();
    sendEvent(signup, { distinctId: "abc123" });
    await runQueued();
    expect(analytics.events).toEqual([{ name: "signup", data: { ref: "friend" }, distinctId: "abc123" }]);
    const [url, init] = firstFetchCall();
    expect(url).toBe("http://umami.test/api/send");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      type: "event",
      payload: { website: "test-website", url: "/", name: "signup" },
    });
    analytics.restore();
  });

  it("sends at once when after() is unavailable, as in a script", async () => {
    const analytics = captureAnalytics();
    queued.throws = true;
    expect(() => sendEvent({ name: "invite-accepted" })).not.toThrow();
    await analytics.flush();
    expect(analytics.events).toEqual([{ name: "invite-accepted", data: undefined, distinctId: undefined }]);
    analytics.restore();
  });

  it("gives up after two seconds and swallows the abort", async () => {
    vi.stubEnv("UMAMI_INTERNAL_URL", "http://umami.test");
    vi.stubEnv("UMAMI_WEBSITE_ID", "test-website");
    const clock = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(clock.signal);
    // Never answers; ends only when its signal aborts, as a hung Umami would.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("The operation timed out")));
          }),
      ),
    );
    sendEvent(signup);
    const task = queuedTask()();
    expect(timeout).toHaveBeenCalledWith(SEND_TIMEOUT_MS);
    expect(SEND_TIMEOUT_MS).toBe(2000);
    clock.abort();
    await expect(task).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(firstWarning()).toContain("not sent");
  });

  it("swallows a refused connection", async () => {
    // A real connect to a local port nothing listens on, which the network
    // guard allows. Found by binding and releasing one: fetch refuses a fixed
    // low port such as 1 as a "bad port" before it connects.
    const closedPort = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => resolve(port));
      });
    });
    vi.stubEnv("UMAMI_INTERNAL_URL", `http://127.0.0.1:${closedPort}`);
    vi.stubEnv("UMAMI_WEBSITE_ID", "test-website");
    sendEvent(signup);
    await runQueued();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(firstWarning()).toContain("signup not sent");
  });

  it("swallows a 500 and logs it once", async () => {
    vi.stubEnv("UMAMI_INTERNAL_URL", "http://umami.test");
    vi.stubEnv("UMAMI_WEBSITE_ID", "test-website");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));
    sendEvent(signup);
    await runQueued();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(firstWarning()).toContain("500");
  });

  it("does nothing when UMAMI_INTERNAL_URL is unset", () => {
    vi.stubEnv("UMAMI_INTERNAL_URL", "");
    vi.stubEnv("UMAMI_WEBSITE_ID", "test-website");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    sendEvent(signup);
    expect(queued.tasks).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // Umami drops a server send whose User-Agent isbot matches, with no error.
  it("sends a User-Agent that isbot does not match", async () => {
    const analytics = captureAnalytics();
    sendEvent(signup);
    await runQueued();
    const init = firstFetchCall()[1];
    const sent = (init?.headers as Record<string, string>)["User-Agent"];
    expect(sent).toBe(SEND_USER_AGENT);
    expect(isbot(sent)).toBe(false);
    analytics.restore();
  });
});
