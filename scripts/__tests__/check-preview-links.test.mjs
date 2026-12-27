// Tests for scripts/check-preview-links.mjs.
//
// The failure that matters is a preview whose landing links are dead while the
// check reports green: a 404 or a dropped connection read as a pass, or a
// failure reported without saying which href it was.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { checkLinks, previewHrefs } from "../check-preview-links.mjs";
import { GATED_REASON } from "../preview-auth.mjs";

/** A stub preview: `routes` maps a path to a status, "drop" to close the socket unanswered, or a list of those, one per hit. A 3xx points at `/ok`. */
async function stubPreview(routes) {
  // Maps, and no function to call, keyed by `req.url`: CodeQL reads either as
  // remote property injection or a dynamic call, even in a test.
  const table = new Map(Object.entries(routes));
  const hits = new Map();
  const server = createServer((req, res) => {
    const hit = (hits.get(req.url) ?? 0) + 1;
    hits.set(req.url, hit);
    const route = table.get(req.url);
    const answer = Array.isArray(route) ? route[hit - 1] : route;
    if (answer === "drop") return req.socket.destroy();
    const status = answer ?? 404;
    res.writeHead(status, status >= 300 && status < 400 ? { location: "/ok" } : {}).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}`, hits, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("names each href that 404s or never answers, and passes the rest", async (t) => {
  const preview = await stubPreview({ "/ok": 200, "/missing": 404, "/silent": "drop" });
  t.after(preview.close);
  const failures = await checkLinks({ baseUrl: preview.baseUrl, hrefs: ["/ok", "/missing", "/silent"] });
  assert.deepEqual(
    failures.map((failure) => failure.href),
    ["/missing", "/silent"],
  );
  assert.match(failures[0].reason, /404/);
  assert.match(failures[1].reason, /no response/);
});

test("retries once when a request gets no response, and only then", async (t) => {
  const preview = await stubPreview({ "/flaky": ["drop", 200], "/missing": 404 });
  t.after(preview.close);
  const failures = await checkLinks({ baseUrl: preview.baseUrl, hrefs: ["/flaky", "/missing"] });
  assert.deepEqual(failures.map((failure) => failure.href), ["/missing"]);
  assert.deepEqual(Object.fromEntries(preview.hits), { "/flaky": 2, "/missing": 1 });
});

test("asks again when the box is still swapping the app in (502, 503, 504), and only then", async (t) => {
  const preview = await stubPreview({ "/swap": [502, 503, 200], "/down": 503, "/broken": 500 });
  t.after(preview.close);
  const failures = await checkLinks({ baseUrl: preview.baseUrl, hrefs: ["/swap", "/down", "/broken"], swapWaitsMs: [1, 1] });
  assert.deepEqual(failures, [
    { href: "/down", reason: "HTTP 503" },
    { href: "/broken", reason: "HTTP 500" },
  ]);
  assert.deepEqual(Object.fromEntries(preview.hits), { "/swap": 3, "/down": 3, "/broken": 1 });
});

test("stops asking again once its time for that is spent, so a slow swap still names every href", async (t) => {
  const preview = await stubPreview({ "/swap": [503, 200] });
  t.after(preview.close);
  const failures = await checkLinks({ baseUrl: preview.baseUrl, hrefs: ["/swap"], swapWaitsMs: [1], retryForMs: 0 });
  assert.deepEqual(failures, [{ href: "/swap", reason: "HTTP 503" }]);
});

test("counts a redirect as a failure, even one that ends on a 200", async (t) => {
  // A redirect to a sign-in page is a 302, so a followed one could read as a pass.
  const preview = await stubPreview({ "/ok": 200, "/moved": 302 });
  t.after(preview.close);
  const failures = await checkLinks({ baseUrl: preview.baseUrl, hrefs: ["/moved"] });
  assert.deepEqual(failures, [{ href: "/moved", reason: "HTTP 302" }]);
});

test("refuses an absolute href, and never requests another host", async (t) => {
  const preview = await stubPreview({ "/ok": 200 });
  const elsewhere = await stubPreview({ "/ok": 200 });
  t.after(preview.close);
  t.after(elsewhere.close);
  const hrefs = [`${preview.baseUrl}/ok`, `${elsewhere.baseUrl}/ok`, `//${new URL(elsewhere.baseUrl).host}/ok`, "/ok"];
  const failures = await checkLinks({ baseUrl: preview.baseUrl, hrefs });
  assert.deepEqual(failures.map((failure) => failure.href), hrefs.slice(0, 3));
  assert.equal(elsewhere.hits.size, 0);
});

test("a 401 is reported as the gate, never as a pass or a bare HTTP status", async (t) => {
  const preview = await stubPreview({ "/ok": 200, "/gated": 401 });
  t.after(preview.close);
  const failures = await checkLinks({ baseUrl: preview.baseUrl, hrefs: ["/ok", "/gated"] });
  assert.deepEqual(failures, [{ href: "/gated", reason: GATED_REASON }]);
});

test("sends the credential to the preview, and only when one is given", async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(req.headers.authorization === "Basic dTpw" ? 200 : 401).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await checkLinks({ baseUrl, hrefs: ["/a"], headers: { authorization: "Basic dTpw" } }), []);
  assert.equal((await checkLinks({ baseUrl, hrefs: ["/a"] })).length, 1);
  assert.deepEqual(seen, ["Basic dTpw", undefined]);
});

test("asks a preview for no live cell, which only production holds", () => {
  const cells = [{ href: "/playbooks/day/a" }, { href: "/playbooks/day/b", live: "Portugal" }];
  assert.deepEqual(previewHrefs({ cells }), ["/playbooks/day/a"]);
});
