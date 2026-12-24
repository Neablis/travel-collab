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
  request?: { url: string; method: string; mode: string; cache?: string };
  addRoutes?: (rules: Routes) => Promise<void>;
  respondWith?: (answer: Promise<unknown>) => void;
  waitUntil?: (work: Promise<unknown>) => void;
  origin?: string;
  data?: unknown;
  ports?: { postMessage: (message: unknown) => void }[];
};

/** Named caches in creation order, as `CacheStorage` keeps them. */
function cacheStorage(sets: Record<string, Record<string, string>>) {
  const deleted: string[] = [];
  const noted: Record<string, { address: string; reason: string }> = {};
  return {
    deleted,
    noted,
    keys: async () => Object.keys(sets),
    delete: async (name: string) => deleted.push(name),
    open: async (name: string) => ({
      match: async (address: string) => sets[name]?.[new URL(address, ORIGIN).pathname],
      put: async (address: string, response: Response) => void (noted[address] = (await response.json()) as { address: string; reason: string }),
    }),
  };
}

/** Evaluates the worker script and hands back the listeners it registered. */
function loadWorker(sets: Record<string, Record<string, string>> = {}, fetch: (request: unknown) => Promise<unknown> = vi.fn(), onLine = true) {
  const listeners = new Map<string, (event: Event) => void>();
  const skipWaiting = vi.fn();
  const claim = vi.fn(async () => undefined);
  const self = {
    addEventListener: (type: string, listener: (event: Event) => void) => listeners.set(type, listener),
    skipWaiting,
    clients: { claim },
    location: new URL(`${ORIGIN}/sw.js`),
    navigator: { onLine },
  };
  const caches = cacheStorage(sets);
  const sandbox = vm.createContext({ self, URL, caches, fetch, Response, setTimeout, clearTimeout });
  vm.runInContext(readFileSync(join(process.cwd(), "public/sw.js"), "utf8"), sandbox);
  return { listeners, skipWaiting, claim, caches };
}

/** What the worker answers a request with, or `undefined` when it leaves it to the browser. */
function answered(w: ReturnType<typeof loadWorker>, path: string, mode = "cors", method = "GET", cache = "default"): Promise<unknown> | undefined {
  let answer: Promise<unknown> | undefined;
  w.listeners.get("fetch")?.({ request: { url: new URL(path, ORIGIN).toString(), method, mode, cache }, respondWith: (a) => void (answer = a), waitUntil: () => undefined });
  return answer;
}

/** Runs `type`'s listener and waits for its work. */
async function dispatchLifecycle(w: ReturnType<typeof loadWorker>, type: "install" | "activate", event: Event = {}): Promise<void> {
  const work: Promise<unknown>[] = [];
  w.listeners.get(type)?.({ ...event, waitUntil: (p) => work.push(p) });
  await Promise.all(work);
}

/** A finished install of `build`: the marker is what the worker reads its name from. */
const cacheOfBuild = (build: string): Record<string, Record<string, string>> => ({
  [`caesura-code-${build}`]: { "/offline-complete": new Response(build) as unknown as string },
});

const BUILD_FILE = "/_next/static/chunks/a1.js";
const SAVED = { "caesura-code-b1": { "/offline-trip": "shell b1", "/offline-complete": "b1", [BUILD_FILE]: "a1 saved" } };
const offline = () => Promise.reject(new TypeError("Failed to fetch"));
const online = () => Promise.resolve("from the network");

afterEach(() => void vi.useRealTimers());

describe("what the service worker answers", () => {
  it.each(["/", "/home", "/plans", "/account", "/trips/t1", "/trips/t1?view=Map", "/trips/t1/pages/p1", "/offline-trip"])(
    "a page load of %s: the saved trip's page, with no signal",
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
    const half = { "caesura-code-b2": { "/offline-trip": "half saved" } };
    await expect(answered(loadWorker(half, offline), "/home", "navigate")).rejects.toThrow("Failed to fetch");
  });

  it("a set being saved does not stand in for the complete one before it", async () => {
    const sets = { ...SAVED, "caesura-code-b2": { "/offline-trip": "half saved" } };
    expect(await answered(loadWorker(sets, offline), "/trips/t1", "navigate")).toBe("shell b1");
  });

  it("a build file: the saved copy first, and the network for one not saved", async () => {
    const fetch = vi.fn(online);
    const w = loadWorker(SAVED, fetch);
    expect(await answered(w, BUILD_FILE)).toBe("a1 saved");
    expect(fetch).not.toHaveBeenCalled();
    expect(await answered(w, "/_next/static/chunks/new.js")).toBe("from the network");
  });

  // Its button is pressed with the app open: a weak signal must not make it wait.
  it("a page load of /offline-trip: the saved copy first, and the network only with none saved", async () => {
    const fetch = vi.fn(online);
    expect(await answered(loadWorker(SAVED, fetch), "/offline-trip", "navigate")).toBe("shell b1");
    expect(fetch).not.toHaveBeenCalled();
    expect(await answered(loadWorker({}, fetch), "/offline-trip", "navigate")).toBe("from the network");
  });

  // An older install starts at `/`, on a signal that may neither answer nor fail.
  it.each(["/", "/trips/t1"])("a page load of %s with no answer in 5 seconds: the saved page, in place", async (path) => {
    vi.useFakeTimers();
    let got: unknown = "nothing yet";
    void answered(loadWorker(SAVED, () => new Promise(() => undefined)), path, "navigate")!.then((a) => (got = a));
    await vi.advanceTimersByTimeAsync(4999);
    expect(got).toBe("nothing yet");
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toBe("shell b1");
  });

  // Try again / Open Caesura: the server just answered, so a slow page is waited for, once.
  describe("a page load the person asked for", () => {
    const ask = (w: ReturnType<typeof loadWorker>) =>
      w.listeners.get("message")?.({ origin: ORIGIN, data: "wait-for-page", ports: [], waitUntil: () => undefined });

    it("waits past 5 seconds for the page, and the next load does not", async () => {
      vi.useFakeTimers();
      let answer: (value: unknown) => void = () => undefined;
      const w = loadWorker(SAVED, () => new Promise((resolve) => void (answer = resolve)));
      ask(w);
      let got: unknown = "nothing yet";
      void answered(w, "/trips/t1", "navigate")!.then((a) => (got = a));
      await vi.advanceTimersByTimeAsync(7000);
      expect(got).toBe("nothing yet");
      answer({ status: 200, headers: new Headers() });
      await vi.advanceTimersByTimeAsync(0);
      expect(got).toMatchObject({ status: 200 });

      let next: unknown = "nothing yet";
      void answered(w, "/trips/t1", "navigate")!.then((a) => (next = a));
      await vi.advanceTimersByTimeAsync(5000);
      expect(next).toBe("shell b1");
    });

    it("still gets the saved trip when the load fails", async () => {
      const w = loadWorker(SAVED, offline);
      ask(w);
      expect(await answered(w, "/home", "navigate")).toBe("shell b1");
    });
  });

  // PR 912's phone: its worker is replaced at once, while its set has only that build's page.
  describe("a set saved by the worker before this one", () => {
    const earlier = { "/offline-shell": "the earlier shell", "/offline-complete": "a0", [BUILD_FILE]: "a0 file" };

    it.each(["/home", "/trips/t1", "/offline-trip"])("opens %s with its own page, until a new set is whole", async (path) => {
      const sets = { "caesura-code-a0": earlier, "caesura-code-b2": { "/offline-trip": "half saved" } };
      expect(await answered(loadWorker(sets, offline), path, "navigate")).toBe("the earlier shell");
    });
  });

  it.each(["/maplibre/w.mjs", "/icons/icon-192-v2.png", "/offline-covers/ridge.svg"])("leaves %s, which the saved trip does not draw, to the browser", (path) => {
    expect(answered(loadWorker(SAVED, online), path)).toBeUndefined();
  });

  // Playbooks is public: only a load that failed is answered, never a gateway's or a slow one.
  it.each(["/playbooks", "/playbooks/day/d1"])("a page load of %s the server answers: that answer, whatever it is", async (path) => {
    const gateway = { status: 502, headers: new Headers() };
    expect(await answered(loadWorker(SAVED, () => Promise.resolve(gateway)), path, "navigate")).toBe(gateway);
  });

  it("a page load of /playbooks still unanswered after 5 seconds: still waiting", async () => {
    vi.useFakeTimers();
    let got: unknown = "nothing yet";
    void answered(loadWorker(SAVED, () => new Promise(() => undefined)), "/playbooks", "navigate")!.then((a) => (got = a));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(got).toBe("nothing yet");
  });

  it("a page load of /playbooks with no signal: the shell", async () => {
    expect(await answered(loadWorker(SAVED, offline), "/playbooks", "navigate")).toBe("shell b1");
  });

  it("a page load of /offline-status with no signal: its own saved page", async () => {
    const sets = { "caesura-code-b1": { ...SAVED["caesura-code-b1"], "/offline-status": "status b1" } };
    expect(await answered(loadWorker(sets, offline), "/offline-status", "navigate")).toBe("status b1");
  });

  it.each(["/", "/playbooks", "/offline-status", "/offline-trip"])("a page load of %s with nothing saved: the browser's own", async (path) => {
    await expect(answered(loadWorker({}, offline), path, "navigate")).rejects.toThrow("Failed to fetch");
  });

  it.each([
    ["/signin?callbackUrl=%2Fhome", "navigate"],
    ["/invite/tok", "navigate"],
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

describe("when the worker's storage or the server is broken", () => {
  it("a page load answered by maintenance mode: its notice, not the shell", async () => {
    const notice = { status: 503, headers: new Headers({ "x-caesura-maintenance": "1" }) };
    expect(await answered(loadWorker(SAVED, () => Promise.resolve(notice)), "/home", "navigate")).toBe(notice);
  });

  it.each([502, 503, 504])("a page load answered %s: the shell", async (status) => {
    for (const path of ["/", "/home"]) {
      expect(await answered(loadWorker(SAVED, () => Promise.resolve({ status, headers: new Headers() })), path, "navigate")).toBe("shell b1");
    }
  });

  it.each([
    ["/home", "navigate"],
    [BUILD_FILE, "cors"],
  ])("Cache Storage failing leaves %s to the network", async (path, mode) => {
    const w = loadWorker(SAVED, online);
    w.caches.keys = () => Promise.reject(new DOMException("corrupt", "UnknownError"));
    expect(await answered(w, path, mode)).toBe("from the network");
  });
});

// `/offline-status` shows it: a phone has no console to look in.
describe("what the worker notes of a load that got no answer", () => {
  it.each([
    ["/home", {}, "/home", "no answer (Failed to fetch); nothing was saved to show"],
    [`/invite/${"x".repeat(43)}`, SAVED, "/invite/…", "left to the browser: the app does not open this address with no signal"],
  ])("%s", async (path, sets, address, reason) => {
    const w = loadWorker(sets, offline, false);
    await answered(w, path, "navigate")?.catch(() => undefined);
    await vi.waitFor(() => expect(w.caches.noted["/last-page"]).toMatchObject({ address, reason }));
  });

  it("the address of a load that showed the saved copy, without its query", async () => {
    const w = loadWorker(SAVED, offline, false);
    await answered(w, "/trips/t1?view=Map", "navigate");
    await vi.waitFor(() => expect(w.caches.noted["/last-saved-page"]).toMatchObject({ address: "/trips/t1", reason: "no answer (Failed to fetch); showed the saved copy" }));
  });

  // The slot for a page that showed nothing is what the screenshot is for.
  it("a load that showed the saved copy does not replace one that showed nothing", async () => {
    const w = loadWorker(SAVED, offline, false);
    await answered(w, `/invite/tok`, "navigate");
    await answered(w, "/home", "navigate");
    await vi.waitFor(() => expect(w.caches.noted["/last-saved-page"]).toMatchObject({ address: "/home" }));
    expect(w.caches.noted["/last-page"]).toMatchObject({ address: "/invite/tok" });
  });

  it.each(["/home", "/playbooks"])("nothing of a load of %s the person called off", async (path) => {
    const called = () => Promise.reject(new DOMException("aborted", "AbortError"));
    for (const sets of [SAVED, {}]) {
      const w = loadWorker(sets, called);
      await answered(w, path, "navigate")?.catch(() => undefined);
      await new Promise((resolve) => setImmediate(resolve));
      expect(w.caches.noted).toEqual({});
    }
  });

  // The event is over once the shell is shown, and a note on it then would throw.
  it("the wait that ran out, and not the failure that comes after it", async () => {
    vi.useFakeTimers();
    let fail: (error: Error) => void = () => undefined;
    const w = loadWorker(SAVED, () => new Promise((_resolve, reject) => void (fail = reject)));
    const answer = answered(w, "/home", "navigate");
    await vi.advanceTimersByTimeAsync(5000);
    await answer;
    fail(new TypeError("Failed to fetch"));
    await vi.advanceTimersByTimeAsync(0);
    expect(w.caches.noted["/last-saved-page"]?.reason).toBe("no answer in 5 seconds; showed the saved copy");
  });

  it("nothing of the page that shows the note", async () => {
    const w = loadWorker(SAVED, offline, false);
    await answered(w, "/offline-status", "navigate")?.catch(() => undefined);
    expect(w.caches.noted).toEqual({});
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

  it.each([
    ["its own origin", ORIGIN, [{ build: "b1" }]],
    ["another origin", "https://elsewhere.test", []],
  ])("says which build it holds only to %s", async (_name, origin, answers) => {
    const w = loadWorker(cacheOfBuild("b1"));
    const got: unknown[] = [];
    const work: Promise<unknown>[] = [];
    w.listeners.get("message")?.({ origin, data: "which-build", ports: [{ postMessage: (m: unknown) => got.push(m) }], waitUntil: (p) => work.push(p) });
    await Promise.all(work);
    expect(got).toEqual(answers);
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
