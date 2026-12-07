// Tests for scripts/check-live-indexable.mjs.
//
// The failure that matters is production serving the preview build (2026-12-07:
// `x-robots-tag: noindex` and a preview canonical on caesura.today) while the
// deploy run stays green because /api/health only reports the commit.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";

import { checkIndexable } from "../check-live-indexable.mjs";

const SCRIPT = new URL("../check-live-indexable.mjs", import.meta.url).pathname;

/** A stub site: `answers` is one `{ headers, canonical, meta }` per hit; the last repeats. */
async function stubSite(answers) {
  let hits = 0;
  let origin = "";
  const server = createServer((req, res) => {
    const answer = answers[Math.min(hits, answers.length - 1)];
    hits += 1;
    const canonical = answer.canonical === undefined ? origin : answer.canonical;
    const head = [
      canonical ? `<link rel="canonical" href="${canonical}/">` : "",
      answer.meta ? `<meta name="robots" content="${answer.meta}">` : "",
    ].join("");
    res.writeHead(200, { "content-type": "text/html", ...answer.headers });
    res.end(`<html><head>${head}</head><body></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, hits: () => hits, close: () => new Promise((resolve) => server.close(resolve)) };
}

const FAST = { attempts: 3, delayMs: 1 };

test("passes a page with no noindex and its own canonical", async (t) => {
  const site = await stubSite([{}]);
  t.after(site.close);
  assert.deepEqual(await checkIndexable({ origin: site.origin, ...FAST }), []);
});

test("fails on an x-robots-tag noindex header", async (t) => {
  const site = await stubSite([{ headers: { "x-robots-tag": "noindex, nofollow" } }]);
  t.after(site.close);
  const failures = await checkIndexable({ origin: site.origin, ...FAST });
  assert.match(failures.join("\n"), /x-robots-tag.*noindex/i);
});

test("fails on a robots meta noindex", async (t) => {
  const site = await stubSite([{ meta: "noindex, nofollow" }]);
  t.after(site.close);
  const failures = await checkIndexable({ origin: site.origin, ...FAST });
  assert.match(failures.join("\n"), /meta robots.*noindex/i);
});

test("fails on a canonical that is another origin, naming both", async (t) => {
  const site = await stubSite([{ canonical: "https://preview.caesura.today" }]);
  t.after(site.close);
  const failures = await checkIndexable({ origin: site.origin, ...FAST });
  assert.match(failures.join("\n"), /canonical.*preview\.caesura\.today.*expected/i);
});

test("retries while the old container still answers, and passes once the new one does", async (t) => {
  const site = await stubSite([{ headers: { "x-robots-tag": "noindex" } }, {}]);
  t.after(site.close);
  assert.deepEqual(await checkIndexable({ origin: site.origin, ...FAST }), []);
  assert.equal(site.hits(), 2);
});

test("the CLI exits non-zero on noindex and zero on a clean page", async (t) => {
  const bad = await stubSite([{ headers: { "x-robots-tag": "noindex, nofollow" } }]);
  const good = await stubSite([{}]);
  t.after(bad.close);
  t.after(good.close);
  const env = { ...process.env, CHECK_ATTEMPTS: "2", CHECK_DELAY_MS: "1" };
  // Async spawn: the stubs live in this process, and a blocking spawn would starve them.
  const exitCode = (origin) =>
    new Promise((resolve) => spawn(process.execPath, [SCRIPT, origin], { env, stdio: "ignore" }).on("exit", resolve));
  assert.notEqual(await exitCode(bad.origin), 0);
  assert.equal(await exitCode(good.origin), 0);
});
