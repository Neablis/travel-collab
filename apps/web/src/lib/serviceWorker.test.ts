import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

// Run against `public/sw.js` itself — the bytes the browser installs — in a
// sandbox with a stand-in `self`, so there is no second copy to drift from the
// one that ships.

const ORIGIN = "https://app.test";

type Routes = { condition: { urlPattern: string }; source: string }[];
type Event = {
  request?: { url: string; method: string; mode: string };
  addRoutes?: (rules: Routes) => Promise<void>;
  respondWith?: (answer: Promise<unknown>) => void;
  waitUntil?: (work: Promise<unknown>) => void;
};

/** Named caches in creation order, as `CacheStorage` keeps them. */
function cacheStorage(sets: Record<string, Record<string, string>>) {
  const deleted: string[] = [];
  return {
    deleted,
    keys: async () => Object.keys(sets),
    delete: async (name: string) => deleted.push(name),
    open: async (name: string) => ({
      match: async (address: string) => sets[name]?.[new URL(address, ORIGIN).pathname],
    }),
  };
}

/** Evaluates the worker script and hands back the listeners it registered. */
function loadWorker(sets: Record<string, Record<string, string>> = {}, fetch: (request: unknown) => Promise<unknown> = vi.fn()) {
  const listeners = new Map<string, (event: Event) => void>();
  const skipWaiting = vi.fn();
  const claim = vi.fn(async () => undefined);
  const self = {
    addEventListener: (type: string, listener: (event: Event) => void) => listeners.set(type, listener),
    skipWaiting,
    clients: { claim },
    location: new URL(`${ORIGIN}/sw.js`),
  };
  const caches = cacheStorage(sets);
  const sandbox = vm.createContext({ self, URL, caches, fetch, setTimeout, clearTimeout });
  vm.runInContext(readFileSync(join(process.cwd(), "public/sw.js"), "utf8"), sandbox);
  return { listeners, skipWaiting, claim, caches };
}

/** What the worker answers a request with, or `undefined` when it leaves it to the browser. */
function answered(w: ReturnType<typeof loadWorker>, path: string, mode = "cors", method = "GET"): Promise<unknown> | undefined {
  let answer: Promise<unknown> | undefined;
  w.listeners.get("fetch")?.({ request: { url: new URL(path, ORIGIN).toString(), method, mode }, respondWith: (a) => void (answer = a) });
  return answer;
}

/** Runs `type`'s listener and waits for its work. */
async function dispatchLifecycle(w: ReturnType<typeof loadWorker>, type: "install" | "activate", event: Event = {}): Promise<void> {
  const work: Promise<unknown>[] = [];
  w.listeners.get(type)?.({ ...event, waitUntil: (p) => work.push(p) });
  await Promise.all(work);
}

const BUILD_FILE = "/_next/static/chunks/a1.js";
const SAVED = { "caesura-code-b1": { "/offline-shell": "shell b1", "/offline-complete": "b1", [BUILD_FILE]: "a1 saved" } };
const offline = () => Promise.reject(new TypeError("Failed to fetch"));
const online = () => Promise.resolve("from the network");

afterEach(() => void vi.useRealTimers());

describe("what the service worker answers", () => {
  it.each(["/home", "/plans", "/account", "/trips/t1", "/trips/t1?view=Map", "/trips/t1/pages/p1"])(
    "a page load of %s: the saved shell, with no signal",
    async (path) => {
      expect(await answered(loadWorker(SAVED, offline), path, "navigate")).toBe("shell b1");
    },
  );

  it("a page load: the network's answer first, whatever it is, and nothing saved from it", async () => {
    expect(await answered(loadWorker(SAVED, online), "/home", "navigate")).toBe("from the network");
  });

  it("a page load with no answer in 5 seconds: the shell", async () => {
    vi.useFakeTimers();
    const answer = answered(loadWorker(SAVED, () => new Promise(() => undefined)), "/home", "navigate");
    let got: unknown = "nothing yet";
    void answer!.then((a) => (got = a));
    await vi.advanceTimersByTimeAsync(4999);
    expect(got).toBe("nothing yet");
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toBe("shell b1");
  });

  it("a page load with no complete set saved: the browser's own, with no time limit", async () => {
    const half = { "caesura-code-b2": { "/offline-shell": "half saved" } };
    await expect(answered(loadWorker(half, offline), "/home", "navigate")).rejects.toThrow("Failed to fetch");
  });

  it("a set being saved does not stand in for the complete one before it", async () => {
    const sets = { ...SAVED, "caesura-code-b2": { "/offline-shell": "half saved" } };
    expect(await answered(loadWorker(sets, offline), "/trips/t1", "navigate")).toBe("shell b1");
  });

  it("a build file: the saved copy first, and the network for one not saved", async () => {
    const fetch = vi.fn(online);
    const w = loadWorker(SAVED, fetch);
    expect(await answered(w, BUILD_FILE)).toBe("a1 saved");
    expect(fetch).not.toHaveBeenCalled();
    expect(await answered(w, "/_next/static/chunks/new.js")).toBe("from the network");
  });

  it.each(["/maplibre/w.mjs", "/icons/icon-192-v2.png", "/offline-covers/ridge.svg"])("%s is a build file", (path) => {
    expect(answered(loadWorker(SAVED, online), path)).toBeDefined();
  });

  it.each([
    ["/", "navigate"],
    ["/signin?callbackUrl=%2Fhome", "navigate"],
    ["/invite/tok", "navigate"],
    ["/playbooks", "navigate"],
    ["/s/tok", "navigate"],
    ["/admin", "navigate"],
    ["/api/auth/session", "navigate"],
    ["/api/trips/t1", "cors"],
    ["/monitoring", "cors"],
    ["/trips/t1", "cors"],
    ["/offline-files.json", "cors"],
    ["https://images.unsplash.com/_next/static/x.js", "cors"],
  ])("leaves %s (%s) to the browser", (path, mode) => {
    expect(answered(loadWorker(SAVED, online), path, mode)).toBeUndefined();
  });

  it("leaves a write alone, the unload flush included", () => {
    expect(answered(loadWorker(SAVED, online), "/api/trips/t1/commands/batch", "cors", "POST")).toBeUndefined();
    expect(answered(loadWorker(SAVED, online), "/home", "navigate", "POST")).toBeUndefined();
  });
});

describe("the service worker's lifecycle", () => {
  it("keeps the API from the listener where the browser has static routes", async () => {
    const addRoutes = vi.fn(async (_rules: Routes) => undefined);
    await dispatchLifecycle(loadWorker(), "install", { addRoutes });
    expect(addRoutes.mock.calls[0]?.[0].map((r) => [r.condition.urlPattern, r.source])).toEqual([
      ["/api/*", "network"],
      ["/monitoring*", "network"],
    ]);
  });

  it("installs by skipping the wait, even where static routes are refused", async () => {
    const w = loadWorker();
    await dispatchLifecycle(w, "install", { addRoutes: vi.fn().mockRejectedValue(new TypeError("no")) });
    expect(w.skipWaiting).toHaveBeenCalledOnce();
  });

  it("activates by dropping M39's caches and claiming, keeping the saved code", async () => {
    const w = loadWorker({ "caesura-static-v0": {}, "caesura-code-b1": {}, "someone-elses-cache": {} });
    await dispatchLifecycle(w, "activate");
    expect(w.caches.deleted).toEqual(["caesura-static-v0"]);
    expect(w.claim).toHaveBeenCalledOnce();
  });
});
