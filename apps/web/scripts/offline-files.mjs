// Lists the files the offline shell and every trip screen need, after `next
// build` (M70, ADR-100 decision 6), into `public/offline-files.json` with the
// build's name. `lib/offline/codeSet.ts` saves what is listed.
//
// Turbopack's output does not say which chunks a screen needs: a route's
// manifest names its entry chunks, not what they `import()` later. So every
// built file is listed, less what only the operator console uses and what
// nothing loads. A `lazy()` chunk is in no manifest at all, so one the console
// also imports looks like the console's own: whatever a listed file names stays.
import { existsSync } from "node:fs";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const CHUNK = /static\/(?:chunks|media)\/[^"'\\\s]+?\.(?:js|css)(?=["'\\]|$)/g;

/** The static files a build manifest's text names. */
export function chunksNamed(text) {
  return [...text.matchAll(CHUNK)].map((match) => match[0]);
}

/**
 * The list the app saves: `staticFiles` are paths under `.next/` (`static/…`),
 * `publicFiles` paths under `public/`, `admin` and `others` the chunks named by
 * the console's routes and by every other route, `named` the chunks a built
 * file's own text loads.
 *
 * @param {{ staticFiles: string[], publicFiles: string[], admin: string[], others: string[], named?: (file: string) => string[] }} input
 */
export function offlineFiles({ staticFiles, publicFiles, admin, others, named = () => [] }) {
  const kept = new Set(others);
  const adminOnly = new Set(admin.filter((file) => !kept.has(file)));
  // Grows as it is walked: a chunk brought back is read for what it loads in turn.
  const loading = staticFiles.filter((file) => !adminOnly.has(file));
  for (const file of loading) {
    for (const chunk of named(file)) if (adminOnly.delete(chunk)) loading.push(chunk);
  }
  const built = staticFiles
    .filter((file) => !adminOnly.has(file) && !file.endsWith(".map"))
    // MapLibre's copies beside the chunks are never loaded: the map's worker is `public/maplibre/`.
    .filter((file) => !/^static\/media\/maplibre-gl.*\.mjs$/.test(file))
    .map((file) => `/_next/${file}`);
  // The launch screens are iOS's own, drawn before there is a page.
  const own = publicFiles.filter((file) => /^(?:maplibre|offline-covers)\/|^icons\/icon-/.test(file)).map((file) => `/${file}`);
  return ["/offline-shell", "/offline-status", ...built.sort(), ...own.sort()];
}

async function filesUnder(root) {
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => relative(root, join(e.parentPath, e.name)).split(sep).join("/"));
}

/** A client reference manifest is a script that fills `globalThis.__RSC_MANIFEST`. */
function manifestText(source) {
  const sandbox = vm.createContext({});
  vm.runInContext(source, sandbox);
  return JSON.stringify(sandbox.__RSC_MANIFEST ?? {});
}

async function main() {
  const app = join(dirname(fileURLToPath(import.meta.url)), "..");
  const next = join(app, ".next");
  const admin = [];
  const others = chunksNamed(await readFile(join(next, "build-manifest.json"), "utf8"));
  const routes = join(next, "server", "app");
  for (const file of await filesUnder(routes)) {
    if (!file.endsWith("client-reference-manifest.js")) continue;
    const into = file.startsWith("admin/") ? admin : others;
    into.push(...chunksNamed(manifestText(await readFile(join(routes, file), "utf8"))));
  }
  const publicRoot = join(app, "public");
  const staticFiles = (await filesUnder(join(next, "static"))).map((file) => `static/${file}`);
  const loads = new Map();
  for (const file of staticFiles.filter((f) => f.endsWith(".js") || f.endsWith(".css"))) {
    loads.set(file, chunksNamed(await readFile(join(next, file), "utf8")));
  }
  const files = offlineFiles({
    staticFiles,
    publicFiles: await filesUnder(publicRoot),
    admin,
    others,
    named: (file) => loads.get(file) ?? [],
  });
  const build = (await readFile(join(next, "BUILD_ID"), "utf8")).trim();
  await writeFile(join(publicRoot, "offline-files.json"), JSON.stringify({ build, files }));
  let bytes = 0;
  for (const file of files) {
    const path = file.startsWith("/_next/") ? join(next, file.slice("/_next/".length)) : join(publicRoot, file);
    if (existsSync(path)) bytes += (await stat(path)).size;
  }
  console.log(`[offline] ${files.length} files, ${(bytes / 1024 / 1024).toFixed(1)} MB, build ${build}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
