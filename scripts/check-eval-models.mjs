import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// THE EVAL-MODELS SYNC GUARD: the live eval measures production's models
// only while `models.json` names the tiers production actually runs, and
// nothing kept the two in sync — a tier change in Coolify silently
// un-measured production (found 2026-12-27: they matched, by luck and a
// bake-off, with "not yet read back" notes two weeks stale).
//
// HOW, WITHOUT CI TOUCHING THE NETWORK. Production publishes its resolved
// tiers at GET /api/health/ai-mode. That readback is committed as
// `prod-tiers.snapshot.json` beside models.json, with its date; this check
// compares the two files offline and runs in `pnpm lint`, so editing one
// without the other fails. Refreshing the snapshot is a deliberate,
// manual act after a tier change:
//
//   node scripts/check-eval-models.mjs --refresh
//
// which fetches the endpoint, rewrites the snapshot with today's date,
// and then runs the same comparison — failing until models.json is
// updated to match, which is the point: the refresh PR shows both files
// moving together. What this cannot do is notice a Coolify change nobody
// refreshes after; the snapshot's `verified` date is the honest bound on
// the claim, and the eval runbook step is to refresh before a bake-off.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_MODELS = join(ROOT, "apps/web/src/server/ai/eval/models.json");
const DEFAULT_SNAPSHOT = join(ROOT, "apps/web/src/server/ai/eval/prod-tiers.snapshot.json");
const DEFAULT_URL = "https://caesura.today/api/health/ai-mode";
const TIERS = ["cheap", "mid", "strong", "classifier"];

const args = process.argv.slice(2);
const refresh = args.includes("--refresh");
const positional = args.filter((arg) => !arg.startsWith("--"));
const modelsPath = positional[0] ?? DEFAULT_MODELS;
const snapshotPath = positional[1] ?? DEFAULT_SNAPSHOT;
const url = positional[2] ?? DEFAULT_URL;

if (refresh) {
  const response = await fetch(url);
  if (!response.ok) {
    console.error(`check-eval-models: GET ${url} answered ${response.status}; snapshot left as it was.`);
    process.exit(1);
  }
  const body = await response.json();
  const tiers = {};
  for (const tier of TIERS) {
    if (typeof body?.tiers?.[tier] !== "string") {
      console.error(`check-eval-models: ${url} named no ${tier} tier; snapshot left as it was.`);
      process.exit(1);
    }
    tiers[tier] = body.tiers[tier];
  }
  const previous = JSON.parse(readFileSync(snapshotPath, "utf8"));
  const snapshot = {
    about: previous.about,
    verified: new Date().toISOString().slice(0, 10),
    source: url,
    tiers,
  };
  writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);
  console.log(`check-eval-models: snapshot refreshed from ${url} (${snapshot.verified}).`);
}

const models = JSON.parse(readFileSync(modelsPath, "utf8"));
const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));

const drift = [];
for (const tier of TIERS) {
  const evalModel = models.tiers?.[tier]?.model ?? null;
  const prodModel = snapshot.tiers?.[tier] ?? null;
  if (evalModel !== prodModel) drift.push({ tier, evalModel, prodModel });
}

if (drift.length > 0) {
  console.error(
    `check-eval-models: models.json does not name production's tiers (snapshot verified ${snapshot.verified} from ${snapshot.source}):`,
  );
  for (const { tier, evalModel, prodModel } of drift) {
    console.error(`  ${tier}: eval ${evalModel ?? "(none)"} != production ${prodModel ?? "(none)"}`);
  }
  console.error(
    "Update models.json to the production ids (with where they were read from), or, if production changed since the snapshot, refresh it first: node scripts/check-eval-models.mjs --refresh",
  );
  process.exit(1);
}

console.log(
  `check-eval-models: OK — models.json matches production's tiers (snapshot verified ${snapshot.verified}).`,
);
