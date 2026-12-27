import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WALL = join(dirname(fileURLToPath(import.meta.url)), "..", "check-migration-safety.mjs");

/**
 * Writes a drizzle directory from `{ "0083_tag": sql }` and runs the wall.
 * The grandfather cutoff defaults to 82 in the wall; tests pass it
 * explicitly so the fixtures read as history-vs-new at a glance.
 */
function runWall(migrations, grandfatheredThrough = 82) {
  const dir = mkdtempSync(join(tmpdir(), "tc-migration-safety-"));
  const drizzle = join(dir, "drizzle");
  mkdirSync(drizzle, { recursive: true });
  for (const [tag, sql] of Object.entries(migrations)) {
    writeFileSync(join(drizzle, `${tag}.sql`), sql);
  }
  const result = spawnSync(
    process.execPath,
    [WALL, drizzle, "--grandfathered-through", String(grandfatheredThrough)],
    { encoding: "utf8" },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// THE CASE THE WALL EXISTS FOR. Merging applies the migration to production
// before the new code serves (ADR-091), so a DROP COLUMN generated in the
// same PR that stops reading the column breaks the still-running code for
// a build's length — and rollback cannot undo it.
test("rejects an undeclared DROP COLUMN in a new migration", () => {
  const { status, stderr } = runWall({
    "0083_drop_legacy": 'ALTER TABLE "users" DROP COLUMN "legacy_id";',
  });
  assert.equal(status, 1);
  assert.match(stderr, /0083_drop_legacy: DROP of a schema object/);
  // The message has to carry the escape hatch and the alternative.
  assert.match(stderr, /-- contract:/);
  assert.match(stderr, /expand in this PR, contract in a later one/);
});

test("accepts the same DROP with a contract marker naming the review", () => {
  const { status, stdout } = runWall({
    "0083_drop_legacy":
      '-- contract: PR #900 stopped reading legacy_id and deployed 2026-12-20\nALTER TABLE "users" DROP COLUMN "legacy_id";',
  });
  assert.equal(status, 0, stdout);
});

test("a bare marker with no reason is not a review", () => {
  const { status } = runWall({
    "0083_drop_legacy": '-- contract:\nALTER TABLE "users" DROP COLUMN "legacy_id";',
  });
  assert.equal(status, 1);
});

test("grandfathered history is not re-litigated", () => {
  // 0059/0069/0080 shipped destructive SQL under the checkbox regime; they
  // are applied everywhere and editing them would rewrite history.
  const { status, stdout } = runWall({
    "0059_drop_users_stripe_customer_id": 'ALTER TABLE "users" DROP COLUMN "stripe_customer_id";',
    "0083_expand_only": 'ALTER TABLE "users" ADD COLUMN "nickname" text;',
  });
  assert.equal(status, 0, stdout);
  assert.match(stdout, /1 migration\(s\) newer than 0082 checked, 1 grandfathered/);
});

test("expand-only migrations pass without a marker", () => {
  const { status } = runWall({
    "0083_expand":
      'ALTER TABLE "trips" ADD COLUMN "slug" text;--> statement-breakpoint\n' +
      'CREATE INDEX "trips_slug" ON "trips" ("slug");--> statement-breakpoint\n' +
      'ALTER TABLE "trips" ADD COLUMN "archived" boolean DEFAULT false NOT NULL;',
  });
  assert.equal(status, 0);
});

test("loosening statements are not flagged", () => {
  // DROP INDEX/CONSTRAINT/DEFAULT/NOT NULL keep the old code working;
  // flagging them would cry wolf on routine index work (0058).
  const { status } = runWall({
    "0083_loosen":
      'DROP INDEX "trips_old";--> statement-breakpoint\n' +
      'ALTER TABLE "trips" DROP CONSTRAINT "trips_shape";--> statement-breakpoint\n' +
      'ALTER TABLE "trips" ALTER COLUMN "slug" DROP NOT NULL;',
  });
  assert.equal(status, 0);
});

test("comments about a drop are not a drop", () => {
  const { status } = runWall({
    "0083_index_work":
      '-- The three DROPs come last, after every build. DROP TABLE would be\n' +
      '-- a different story; this only replaces an index.\n' +
      'DROP INDEX "trips_old";',
  });
  assert.equal(status, 0);
});

test("tightening statements need the marker", () => {
  for (const sql of [
    'ALTER TABLE "trips" ALTER COLUMN "slug" SET NOT NULL;',
    'ALTER TABLE "trips" ADD CONSTRAINT "trips_slug_shape" CHECK ("slug" <> \'\');',
    'CREATE UNIQUE INDEX "trips_slug_unique" ON "trips" ("slug");',
    'ALTER TABLE "trips" RENAME COLUMN "name" TO "title";',
    'ALTER TABLE "embeddings" ALTER COLUMN "vec" SET DATA TYPE vector(384);',
    'ALTER TABLE "trips" ADD COLUMN "owner_id" text NOT NULL;',
    'TRUNCATE "sessions";',
    'DELETE FROM "sessions";',
  ]) {
    const { status, stderr } = runWall({ "0083_tighten": sql });
    assert.equal(status, 1, `expected breach for: ${sql}\n${stderr}`);
  }
});

test("DELETE with a WHERE and ADD COLUMN with a DEFAULT pass", () => {
  const { status } = runWall({
    "0083_data":
      "DELETE FROM \"sessions\" WHERE \"expires_at\" < now();--> statement-breakpoint\n" +
      'ALTER TABLE "trips" ADD COLUMN "archived" boolean NOT NULL DEFAULT false;',
  });
  assert.equal(status, 0);
});

test("every undeclared statement is reported, not just the first", () => {
  const { status, stderr } = runWall({
    "0083_two_drops":
      'ALTER TABLE "users" DROP COLUMN "a";--> statement-breakpoint\n' +
      'ALTER TABLE "users" DROP COLUMN "b";',
  });
  assert.equal(status, 1);
  assert.match(stderr, /2 undeclared contracting statement\(s\)/);
});
