// Originally temporary scaffolding (M2 Task 0c, M1 retro follow-up); the
// "real seed/fixture story" it was waiting on is db-seed.ts, and `pnpm
// db:reseed` chains this + that for a one-command wipe-and-refill.
// Truncates every table the application declares, on whatever DATABASE_URL
// points at.
//
// The list is DERIVED from the Drizzle schema, not written down here (KI-68).
// It used to be `const TABLES = ["events", "trip_details", "trip_summaries"]`,
// written when the schema had four tables; by the time it was noticed the
// schema declared ten, so seven were never cleared and a "clean" database
// still held memberships, invites, shares, saved days and rate-limit counters
// pointing at trips that no longer existed. `rate_limit_counters` was the
// sharpest: a reset that leaves it behind leaves a developer throttled with no
// visible cause. A hardcoded array cannot track a schema — it had already
// fallen behind twice — so the fix is the shape, not five more literals. A new
// pgTable in schema.ts is covered here the day it lands, with no edit.
// Deliberately requires an explicit DATABASE_URL (no config default): pointing
// a destructive tool somewhere should never happen implicitly. `--env-file-
// if-exists=.env.local` (package.json) fills it in from the local dev file
// when present, same as db-seed.ts and the drizzle-kit scripts — it does
// NOT override an already-exported DATABASE_URL (Node's own precedence),
// so `DATABASE_URL=<preview-url> pnpm --filter web db:reset` still targets
// the value you gave it, not whatever .env.local happens to have. That
// precedence is also the hazard: `db:reseed` chains `db:reset --yes`, so
// an exported production DATABASE_URL used to truncate production with no
// prompt. The target guard (lib/db-reset-guard.mjs) therefore runs before
// anything else: only loopback dev/test/preview database names pass, and
// anything else needs `--allow-database=<exact name>` plus typing that
// name at the prompt, `--yes` or not.
import { createInterface } from "node:readline/promises";
import { is } from "drizzle-orm";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";
import pg from "pg";
import * as schema from "../src/server/db/schema.ts";
import { assertResettableTarget, parseAllowOverride } from "./lib/db-reset-guard.mjs";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required (local: postgres://postgres:postgres@localhost:5433/travel)");
  process.exit(1);
}
let target;
try {
  target = assertResettableTarget(url, parseAllowOverride(process.argv.slice(2)));
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const { host, database, overridden } = target;

// Every exported pgTable, by its real SQL name. `is(v, PgTable)` is Drizzle's
// own brand check, so non-table exports (relations, enums, types) are ignored
// rather than needing a naming convention. Drizzle's migrations bookkeeping
// lives in a separate `drizzle` schema and is not exported here, so it cannot
// be caught by this — a reset must never delete the migration history.
const TABLES = Object.values(schema)
  .filter((value) => is(value, PgTable))
  .map((table) => getTableConfig(table).name)
  .sort();

if (TABLES.length === 0) {
  console.error("db-reset: derived zero tables from the schema — refusing to run.");
  process.exit(1);
}

// `--yes` skips the prompt only for an allowlisted target — that is the
// db:reseed flow, and it stays one command. An overridden target always
// prompts, and what must be typed is the database name: the hostname is
// 127.0.0.1 for production-through-the-tunnel, so confirming it confirms
// nothing.
if (overridden || !process.argv.includes("--yes")) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(
    `About to TRUNCATE ${TABLES.join(", ")} in database '${database}' on ${host}.\n` +
      `Type the database name to confirm: `,
  );
  rl.close();
  if (answer.trim() !== database) {
    console.error("aborted (database name mismatch)");
    process.exit(1);
  }
}

const client = new pg.Client({ connectionString: url });
await client.connect();
// One statement naming every table, so there is no order to get wrong, plus
// CASCADE for any future foreign key. Identifiers are quoted because they come
// from the schema rather than from this file's own literals.
const quoted = TABLES.map((t) => `"${t}"`).join(", ");
await client.query(`TRUNCATE ${quoted} RESTART IDENTITY CASCADE`);
await client.end();
console.log(`reset ${TABLES.length} tables on ${host}: ${TABLES.join(", ")}`);
