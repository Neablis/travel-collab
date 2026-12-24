import { send } from "@/lib/net";

/**
 * **The code the app opens with when there is no signal** (ADR-100 decision 6):
 * the files `scripts/offline-files.mjs` listed after the build, saved in one
 * cache named for that build. `public/sw.js` reads a set only once it is marked
 * complete, and the earlier one is deleted only then, so a save cut off half way,
 * or a deploy during one, leaves the last whole set to open with.
 *
 * Nothing in it is about a person: the shell is one static page.
 */

/** Shared with `public/sw.js`, which cannot import. */
export const CODE_CACHE_PREFIX = "caesura-code-";
/** The entry written last: a set without it is half saved. */
export const COMPLETE_URL = "/offline-complete";

const LIST_URL = "/offline-files.json";
const SHELL_URL = "/offline-shell";
const AT_ONCE = 4;
const HASHED = "/_next/static/";

export type CodeSetResult = "saved" | "current" | "failed";

/** The answer for `path`, only if it is the file itself: never an error page, never a redirect to sign-in. */
async function fetched(path: string): Promise<Response> {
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

/** Saves this build's code, unless it is saved already. */
export async function saveCodeSet(store: CacheStorage = caches): Promise<CodeSetResult> {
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
    if (await cache.match(COMPLETE_URL)) return "current";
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
    // A deploy while saving would pair one build's shell with another's chunks. The shell names its
    // build, which catches two containers answering during a rolling deploy.
    const shell = await cache.match(SHELL_URL, { ignoreVary: true });
    if (shell && !(await shell.text()).includes(build)) {
      await cache.delete(SHELL_URL);
      return "failed";
    }
    if ((await listed()).build !== build) return "failed";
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

/** `build` is the server's, or `null` when it could not be asked. */
export type CodeSetProgress = { saved: number; total: number; complete: boolean; build: string | null };

/** Every set on this device, half-saved ones included, with how many files each holds. */
export async function codeSets(store: CacheStorage = caches): Promise<{ build: string; files: number; complete: boolean }[]> {
  const names = (await store.keys()).filter((name) => name.startsWith(CODE_CACHE_PREFIX));
  return Promise.all(
    names.map(async (name) => {
      const cache = await store.open(name);
      const complete = (await cache.match(COMPLETE_URL)) !== undefined;
      // The mark is an entry too, and no file.
      return { build: name.slice(CODE_CACHE_PREFIX.length), files: (await cache.keys()).length - (complete ? 1 : 0), complete };
    }),
  );
}

/** How much of this build's code is saved. With no server to ask, whether some earlier set is whole. */
export async function codeSetProgress(store: CacheStorage = caches): Promise<CodeSetProgress> {
  const names = (await store.keys()).filter((name) => name.startsWith(CODE_CACHE_PREFIX));
  let list: Awaited<ReturnType<typeof listed>>;
  try {
    list = await listed();
  } catch {
    for (const name of names) {
      if (await (await store.open(name)).match(COMPLETE_URL)) return { saved: 0, total: 0, complete: true, build: null };
    }
    return { saved: 0, total: 0, complete: false, build: null };
  }
  const { build, files } = list;
  const name = `${CODE_CACHE_PREFIX}${build}`;
  if (!names.includes(name)) return { saved: 0, total: files.length, complete: false, build };
  const cache = await store.open(name);
  if (await cache.match(COMPLETE_URL)) return { saved: files.length, total: files.length, complete: true, build };
  let saved = 0;
  for (const path of files) if (await cache.match(path, { ignoreVary: true })) saved += 1;
  return { saved, total: files.length, complete: false, build };
}
