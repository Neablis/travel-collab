import { afterEach, describe, expect, it, vi } from "vitest";
import { codeSetProgress, COMPLETE_URL, saveCodeSet } from "./codeSet";

// A half-saved set, or one with a sign-in page saved in the shell's place, would open with no
// signal as a broken app. So a set is marked complete only when every file is the file.

const path = (input: unknown) => new URL(String(input), "http://x").pathname;

/** `CacheStorage` over maps: `put` and `match` by path, caches kept in creation order. */
function storage() {
  const sets = new Map<string, Map<string, string>>();
  const cache = (name: string) => {
    const entries = sets.get(name) ?? sets.set(name, new Map()).get(name)!;
    return {
      match: async (address: string) => (entries.has(path(address)) ? new Response(entries.get(path(address))) : undefined),
      put: async (address: string, response: Response) => void entries.set(path(address), await response.text()),
      delete: async (address: string) => entries.delete(path(address)),
    };
  };
  const store = {
    open: async (name: string) => cache(name),
    keys: async () => [...sets.keys()],
    delete: async (name: string) => sets.delete(name),
    match: async (address: string) => {
      for (const name of sets.keys()) {
        const found = await cache(name).match(address);
        if (found) return found;
      }
      return undefined;
    },
  };
  return { sets, store: store as unknown as CacheStorage };
}

/** A server holding `build`, answering `override[path]` where given. */
function server(build: string, files: string[], override: Record<string, () => Response> = {}) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: unknown) => {
    const at = path(input);
    asked.push(at);
    if (override[at]) return override[at]();
    if (at === "/offline-files.json") return new Response(JSON.stringify({ build, files }));
    return new Response(`${build} ${at}`);
  });
  return asked;
}

const FILES = ["/offline-shell", "/_next/static/chunks/a.js"];

afterEach(() => void vi.unstubAllGlobals());

describe("saveCodeSet", () => {
  it("saves every file, marks the set complete, and drops the one before", async () => {
    const { sets, store } = storage();
    server("b1", FILES);
    expect(await saveCodeSet(store)).toBe("saved");
    const asked = server("b2", [...FILES, "/_next/static/chunks/b.js"]);
    expect(await saveCodeSet(store)).toBe("saved");
    expect([...sets.keys()]).toEqual(["caesura-code-b2"]);
    expect(sets.get("caesura-code-b2")!.has(COMPLETE_URL)).toBe(true);
    expect(sets.get("caesura-code-b2")!.get("/offline-shell")).toBe("b2 /offline-shell");
    // The chunk both builds have was copied, not fetched again.
    expect(asked).not.toContain("/_next/static/chunks/a.js");
  });

  it("asks for no file again once the set is complete", async () => {
    const { store } = storage();
    server("b1", FILES);
    await saveCodeSet(store);
    const asked = server("b1", FILES);
    expect(await saveCodeSet(store)).toBe("current");
    expect(asked).toEqual(["/offline-files.json"]);
  });

  it.each([
    ["a file is gone", () => new Response("gone", { status: 404 })],
    [
      "the shell was redirected to sign-in",
      () => Object.defineProperty(new Response("<sign in>"), "redirected", { value: true }),
    ],
  ])("keeps the set before when %s", async (_why, answer) => {
    const { sets, store } = storage();
    server("b1", FILES);
    await saveCodeSet(store);
    server("b2", FILES, { "/offline-shell": answer });
    expect(await saveCodeSet(store)).toBe("failed");
    expect(sets.get("caesura-code-b1")!.has(COMPLETE_URL)).toBe(true);
    expect(sets.get("caesura-code-b2")!.has(COMPLETE_URL)).toBe(false);
    expect(sets.get("caesura-code-b2")!.has("/offline-shell")).toBe(false);
  });

  it("drops another build's half-saved set before saving, and keeps the whole one", async () => {
    const { sets, store } = storage();
    server("b1", FILES);
    await saveCodeSet(store);
    server("b2", FILES, { "/offline-shell": () => new Response("", { status: 500 }) });
    await saveCodeSet(store);
    server("b3", FILES, { "/offline-shell": () => new Response("", { status: 500 }) });
    await saveCodeSet(store);
    expect([...sets.keys()]).toEqual(["caesura-code-b1", "caesura-code-b3"]);
  });

  // A rolling deploy: the new list from one container, the old page from the other.
  it("does not keep a shell that names another build", async () => {
    const { sets, store } = storage();
    server("b2", FILES, { "/offline-shell": () => new Response("<html>b1</html>") });
    expect(await saveCodeSet(store)).toBe("failed");
    expect(sets.get("caesura-code-b2")!.has(COMPLETE_URL)).toBe(false);
    expect(sets.get("caesura-code-b2")!.has("/offline-shell")).toBe(false);
  });

  it("says how far the save has got, and when it is whole", async () => {
    const { store } = storage();
    server("b1", FILES, { "/_next/static/chunks/a.js": () => new Response("", { status: 500 }) });
    await saveCodeSet(store);
    expect(await codeSetProgress(store)).toEqual({ saved: 1, total: 2, complete: false, build: "b1" });
    server("b1", FILES);
    await saveCodeSet(store);
    expect(await codeSetProgress(store)).toEqual({ saved: 2, total: 2, complete: true, build: "b1" });
    server("b1", FILES, { "/offline-files.json": () => new Response("", { status: 500 }) });
    expect(await codeSetProgress(store)).toMatchObject({ complete: true });
  });

  it("does not mark complete a set a deploy landed in the middle of", async () => {
    const { sets, store } = storage();
    let lists = 0;
    server("b1", FILES, { "/offline-files.json": () => new Response(JSON.stringify({ build: ++lists === 1 ? "b1" : "b2", files: FILES })) });
    expect(await saveCodeSet(store)).toBe("failed");
    expect(sets.get("caesura-code-b1")!.has(COMPLETE_URL)).toBe(false);
  });
});
