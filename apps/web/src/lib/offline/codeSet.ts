import { send } from "@/lib/net";
import { readsSettled } from "@/lib/queryCache";

/**
 * **The code the app opens with when there is no signal** (ADR-100 decision 6):
 * the files `scripts/offline-files.mjs` listed after the build, saved in one
 * cache named for that build. `public/sw.js` reads a set only once it is marked
 * complete, and the earlier one is deleted only then, so a save cut off half way,
 * or a deploy during one, leaves the last whole set to open with.
 *
 * Nothing in it is about a person: the saved trip's page is static.
 */

/** Shared with `public/sw.js`, which cannot import. */
export const CODE_CACHE_PREFIX = "caesura-code-";
/** The entry written last: a set without it is half saved. */
export const COMPLETE_URL = "/offline-complete";

const LIST_URL = "/offline-files.json";
const SHELL_URL = "/offline-trip";
/** Four at once in all, and the warm that runs beside this has one read out. */
const AT_ONCE = 3;
const HASHED = "/_next/static/";

export type CodeSetResult = "saved" | "current" | "failed";

/** The answer for `path`, only if it is the file itself: never an error page, never a redirect to sign-in. */
async function fetched(path: string): Promise<Response> {
  // Behind whatever the screen is waiting for.
  await readsSettled();
  // A build file's name changes with its content, so the HTTP cache may answer it; nothing else may.
  const response = await send(path.startsWith(HASHED) ? { path } : { path, cache: "no-store" });
  if (!response.ok || response.redirected) throw new Error(`${path}: ${response.status}`);
  return response;
}

async function listed(): Promise<{ build: string; files: string[] }> {
  const list = (await (await fetched(LIST_URL)).json()) as { build?: unknown; files?: unknown };
  if (typeof list.build !== "string" || !Array.isArray(list.files)) throw new Error("not a file list");
  return { build: list.build, files: list.files as string[] };
}

const saving = new WeakMap<CacheStorage, Promise<CodeSetResult>>();

/**
 * Saves this build's code, unless it is saved already. A caller while it is being saved gets that
 * save: the keeper and the registration both ask at an app's start.
 */
export async function saveCodeSet(store: CacheStorage = caches): Promise<CodeSetResult> {
  let running = saving.get(store);
  if (running === undefined) {
    running = save(store).finally(() => saving.delete(store));
    saving.set(store, running);
  }
  return running;
}

async function save(store: CacheStorage): Promise<CodeSetResult> {
  try {
    const { build, files } = await listed();
    const name = `${CODE_CACHE_PREFIX}${build}`;
    // Half-saved sets of other builds only take room, which a full disk has none of.
    for (const other of await store.keys()) {
      if (other.startsWith(CODE_CACHE_PREFIX) && other !== name && !(await (await store.open(other)).match(COMPLETE_URL))) {
        await store.delete(other);
      }
    }
    const cache = await store.open(name);
    // Kept in the set, so what it should hold can be checked with no server to ask (`missingCodeFiles`).
    const keepList = () => cache.put(LIST_URL, new Response(JSON.stringify({ build, files })));
    const whole = (await cache.match(COMPLETE_URL)) !== undefined;
    if (whole) {
      await keepList();
      if ((await missingFrom(cache, files)) === 0) return "current";
    }
    // A whole set that has lost a file is mended in place, and stays readable meanwhile.
    const queue = [...files];
    let broken = false;
    const work = async () => {
      for (let path = queue.shift(); path !== undefined && !broken; path = queue.shift()) {
        // Left by a save that was cut off.
        if (await cache.match(path, { ignoreVary: true })) continue;
        // A file the last build had too keeps its name, so it is copied rather than fetched.
        const earlier = path.startsWith(HASHED) ? await store.match(path, { ignoreVary: true }) : undefined;
        await cache.put(path, earlier ?? (await fetched(path)));
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, () => work().catch((error: unknown) => {
      broken = true;
      throw error;
    })));
    // A deploy while saving would pair one build's page with another's chunks. The page names its
    // build, which catches two containers answering during a rolling deploy.
    const shell = await cache.match(SHELL_URL, { ignoreVary: true });
    if (shell && !(await shell.text()).includes(build)) {
      await cache.delete(SHELL_URL);
      return "failed";
    }
    if ((await listed()).build !== build) return "failed";
    await keepList();
    await cache.put(COMPLETE_URL, new Response(build));
    for (const other of await store.keys()) {
      if (other.startsWith(CODE_CACHE_PREFIX) && other !== name) await store.delete(other);
    }
    return "saved";
  } catch {
    // No signal, a full disk, a file gone: what was saved stays, and the next start tries again.
    return "failed";
  }
}

async function missingFrom(cache: Cache, files: string[]): Promise<number> {
  let missing = 0;
  for (const path of files) if (!(await cache.match(path, { ignoreVary: true }))) missing += 1;
  return missing;
}

/** Every set on this device, half-saved ones included. */
export async function codeSets(store: CacheStorage = caches): Promise<{ build: string; complete: boolean }[]> {
  const names = (await store.keys()).filter((name) => name.startsWith(CODE_CACHE_PREFIX));
  return Promise.all(
    names.map(async (name) => ({
      build: name.slice(CODE_CACHE_PREFIX.length),
      complete: (await (await store.open(name)).match(COMPLETE_URL)) !== undefined,
    })),
  );
}

/** How many files the whole set on this device has lost, or `"all"` with no whole set. It asks no server. */
export async function missingCodeFiles(store: CacheStorage = caches): Promise<number | "all"> {
  // Newest first, as `sw.js` picks the set it serves.
  for (const name of (await store.keys()).reverse()) {
    if (!name.startsWith(CODE_CACHE_PREFIX)) continue;
    const cache = await store.open(name);
    if (!(await cache.match(COMPLETE_URL))) continue;
    // A set from before the list was kept in it is taken at its mark, until the next save adds it.
    const list = await cache.match(LIST_URL);
    return list ? missingFrom(cache, ((await list.json()) as { files: string[] }).files) : 0;
  }
  return "all";
}
