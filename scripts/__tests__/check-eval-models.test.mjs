import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CHECK = join(dirname(fileURLToPath(import.meta.url)), "..", "check-eval-models.mjs");

const TIERS = {
  cheap: "deepseek/deepseek-v4-flash-0731",
  mid: "google/gemini-3.7-flash",
  strong: "anthropic/claude-sonnet-5.5",
  classifier: "anthropic/claude-haiku-5.5",
};

/** Writes a models.json + snapshot pair from tier maps; returns their paths. */
function writePair(evalTiers, prodTiers) {
  const dir = mkdtempSync(join(tmpdir(), "tc-eval-models-"));
  const modelsPath = join(dir, "models.json");
  const snapshotPath = join(dir, "prod-tiers.snapshot.json");
  writeFileSync(
    modelsPath,
    JSON.stringify({ tiers: Object.fromEntries(Object.entries(evalTiers).map(([tier, model]) => [tier, { model }])) }),
  );
  writeFileSync(
    snapshotPath,
    JSON.stringify({ about: "test", verified: "2026-12-27", source: "test", tiers: prodTiers }),
  );
  return { modelsPath, snapshotPath };
}

function runCheck(evalTiers, prodTiers) {
  const { modelsPath, snapshotPath } = writePair(evalTiers, prodTiers);
  const result = spawnSync(process.execPath, [CHECK, modelsPath, snapshotPath], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, snapshotPath };
}

test("passes when models.json names the snapshot's tiers", () => {
  const { status, stdout } = runCheck(TIERS, TIERS);
  assert.equal(status, 0);
  assert.match(stdout, /matches production's tiers \(snapshot verified 2026-12-27\)/);
});

// THE CASE THE GUARD EXISTS FOR: a tier changed in Coolify, the snapshot
// was refreshed, and models.json still names the old model — the eval
// would measure a model users no longer get, silently.
test("fails on drift, naming the tier and both ids", () => {
  const { status, stderr } = runCheck({ ...TIERS, mid: "anthropic/claude-sonnet-5.5" }, TIERS);
  assert.equal(status, 1);
  assert.match(stderr, /mid: eval anthropic\/claude-sonnet-5\.5 != production google\/gemini-3\.7-flash/);
  assert.match(stderr, /--refresh/);
});

test("fails when a tier is missing from models.json", () => {
  const { classifier: _dropped, ...withoutClassifier } = TIERS;
  const { status, stderr } = runCheck(withoutClassifier, TIERS);
  assert.equal(status, 1);
  assert.match(stderr, /classifier: eval \(none\)/);
});

test("--refresh rewrites the snapshot from the endpoint, then compares", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ live: true, tiers: { ...TIERS, cheap: "qwen/qwen3.7-flash" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/health/ai-mode`;
    const { modelsPath, snapshotPath } = writePair(TIERS, TIERS);
    // Async spawn: the endpoint is this process's server, so spawnSync
    // would block the event loop the fetch is waiting on.
    const { status, stderr } = await new Promise((resolve) => {
      const child = spawn(process.execPath, [CHECK, modelsPath, snapshotPath, url, "--refresh"]);
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("close", (status) => resolve({ status, stderr }));
    });
    // The refresh landed (cheap moved) and the comparison then failed
    // until models.json follows — the refresh PR shows both files moving.
    assert.equal(status, 1);
    assert.match(stderr, /cheap: eval deepseek\/deepseek-v4-flash-0731 != production qwen\/qwen3\.7-flash/);
    const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
    assert.equal(snapshot.tiers.cheap, "qwen/qwen3.7-flash");
    assert.equal(snapshot.source, url);
    assert.match(snapshot.verified, /^\d{4}-\d{2}-\d{2}$/);
  } finally {
    server.close();
  }
});
