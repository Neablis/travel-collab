// Lists the files the saved trip's page needs, after `next build` (M70, ADR-100
// decision 4), into `public/offline-files.json` with the build's name.
// `lib/offline/codeSet.ts` saves what is listed.
//
// The list is what the prerendered pages name and what their stylesheets name,
// and nothing else. That is all they need only while they `import()` nothing of
// their own: a lazy chunk is named by no page.
import { existsSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The saved trip first (`codeSet.ts` checks its build), and `/offline-status`, which says how the save went. */
const PAGES = ["/offline-trip", "/offline-status"];
/** Every file is one more that must arrive before anything opens. Measured at about 50. */
export const MOST_FILES = 80;

// Ends at what closes a name in a tag, a stylesheet, or the payload's escaped strings.
const BUILT = /static\/(?:chunks|media)\/[^"'\\\s()<>?#]+\.[a-z0-9]+/g;
const CSS_URL = /url\(\s*["']?([^"')]+)["']?\s*\)/g;

/** The static files a page's text names. */
export function filesNamed(text) {
  return [...text.matchAll(BUILT)].map((match) => match[0]);
}

/** A stylesheet's `url()`s, as paths under `.next/`; what is inline or somewhere else is no file of ours. */
function styledFiles(sheet, css) {
  return [...css.matchAll(CSS_URL)].flatMap(([, address]) => {
    const [path] = address.split(/[?#]/);
    if (path.startsWith("/_next/static/")) return [path.slice("/_next/".length)];
    return /^(?:[a-z]+:|\/)/i.test(path) ? [] : [posix.join(posix.dirname(sheet), path)];
  });
}

/**
 * The list the app saves. `pages` are the prerendered HTML of `PAGES`; `read`
 * gives the text of a stylesheet named by its path under `.next/`.
 *
 * @param {{ pages: string[], read: (file: string) => string }} input
 */
export function offlineFiles({ pages, read }) {
  const named = new Set(pages.flatMap(filesNamed));
  for (const file of [...named]) {
    if (file.endsWith(".css")) for (const inner of styledFiles(file, read(file))) named.add(inner);
  }
  const files = [...PAGES, ...[...named].sort().map((file) => `/_next/${file}`)];
  if (files.length > MOST_FILES) {
    throw new Error(`[offline] the saved trip needs ${files.length} files, more than ${MOST_FILES}: something heavy is imported by it`);
  }
  return files;
}

async function main() {
  const app = join(dirname(fileURLToPath(import.meta.url)), "..");
  const next = join(app, ".next");
  const pages = await Promise.all(PAGES.map((page) => readFile(join(next, "server", "app", `${page}.html`), "utf8")));
  const sheets = new Map();
  for (const file of pages.flatMap(filesNamed).filter((f) => f.endsWith(".css"))) {
    sheets.set(file, await readFile(join(next, file), "utf8"));
  }
  const files = offlineFiles({ pages, read: (file) => sheets.get(file) ?? "" });
  const build = (await readFile(join(next, "BUILD_ID"), "utf8")).trim();
  await writeFile(join(app, "public", "offline-files.json"), JSON.stringify({ build, files }));
  let bytes = 0;
  for (const file of files) {
    const path = file.startsWith("/_next/") ? join(next, file.slice("/_next/".length)) : join(next, "server", "app", `${file}.html`);
    if (existsSync(path)) bytes += (await stat(path)).size;
  }
  console.log(`[offline] ${files.length} files, ${(bytes / 1024 / 1024).toFixed(1)} MB, build ${build}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
