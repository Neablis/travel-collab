import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

// THE MIGRATION SAFETY WALL: a NEW migration that contracts the schema must
// say so, in the SQL, with a `-- contract:` marker naming the review that
// made it safe.
//
// WHY. Merging applies migrations to production BEFORE the new code serves
// (ADR-091; `deploy-production.yml` migrates, then deploys), so for a
// build's length the OLD code runs against the NEW schema. Expand/contract
// is the discipline that keeps that window safe: add in one PR, stop using
// the old shape, deploy, then drop/rename/tighten in a later PR
// (`docs/guidelines/environments-and-deploys.md`, *Migrations run before
// the code that needs them*). Until this wall, that discipline was a PR
// template checkbox — the guideline said so itself: "Nothing checks this
// mechanically." Destructive SQL shipped under that regime (`DROP COLUMN`
// in 0059, `SET NOT NULL` in 0069, a type change in 0080), each presumably
// a correct second step, but nothing would have stopped the same SQL
// landing one PR too early, against code still reading the column, with
// rollback unable to undo it (migrations are forward-only).
//
// WHAT THIS WALL IS. It cannot tell whether a DROP is safe — that depends
// on what the running code reads, which no regex knows. What it does is
// make the contract step *declared*: destructive SQL in a new migration
// fails lint unless the file carries a `-- contract: <why this is safe
// against the code already running>` marker. Writing the marker is the
// review; the wall's job is that nobody skips it by accident, which is
// exactly how a generated migration lands a DROP nobody looked at.
//
// SCOPE. Migrations up to and including 0082 are grandfathered: they are
// history, already applied everywhere, and editing them to add markers
// would rewrite applied migrations. The cutoff is a constant, not a git
// baseline, on purpose — the journal wall's baseline can be absent in CI
// and degrade to shape-only (its header tells that story); this wall must
// not have a degraded mode. Every migration after 0082 is checked,
// forever, with no ref to fetch. The journal wall guarantees idx is the
// file's position, so the numeric prefix is a reliable "newer than".
//
// WHAT COUNTS AS CONTRACTING. Statements that break or reject the old
// code's reads/writes during the migrate-then-deploy window:
//   DROP TABLE/COLUMN/TYPE/SCHEMA/SEQUENCE/VIEW/FUNCTION — old code may
//     still read them.
//   RENAME — same, under a new name old code does not know.
//   SET NOT NULL, ADD CONSTRAINT, CREATE UNIQUE INDEX — old code's
//     writes can now be rejected.
//   ALTER COLUMN ... TYPE / SET DATA TYPE — old code's values may not
//     cast, and the rewrite locks the table.
//   ADD COLUMN ... NOT NULL without DEFAULT — fails on a non-empty table
//     and rejects old code's inserts that omit the column.
//   TRUNCATE, DELETE without WHERE — data the old code expects is gone.
// Deliberately NOT flagged: DROP INDEX / DROP CONSTRAINT / DROP DEFAULT /
// DROP NOT NULL loosen or merely slow the schema; the old code keeps
// working. Flagging them would cry wolf on routine index work (0058's
// three DROP INDEXes) and get the wall deleted within the week.
//
// Comments are stripped before matching, so prose ABOUT a drop (0058's
// header discusses its DROPs at length) is not a drop. The marker itself
// is read from the comments before stripping.

/** Migrations at or below this idx predate the wall and are history. */
export const GRANDFATHERED_THROUGH = 82;

/** The escape hatch: a comment declaring the contract review happened. */
const MARKER = /--[^\S\n]*contract:[^\S\n]*(\S.*)$/im;

/** Contracting statements, labelled for the failure message. */
const DESTRUCTIVE = [
  [/\bDROP\s+(?:TABLE|COLUMN|TYPE|SCHEMA|SEQUENCE|MATERIALIZED\s+VIEW|VIEW|FUNCTION|DOMAIN)\b/i, "DROP of a schema object the running code may still read"],
  [/\bRENAME\s+(?:TABLE|COLUMN|TO)\b/i, "RENAME — the running code knows the old name"],
  [/\bSET\s+NOT\s+NULL\b/i, "SET NOT NULL — the running code's writes may now be rejected"],
  [/\bADD\s+CONSTRAINT\b/i, "ADD CONSTRAINT — the running code's writes may now be rejected"],
  [/\bCREATE\s+UNIQUE\s+INDEX\b/i, "CREATE UNIQUE INDEX — the running code may write duplicates"],
  [/\bALTER\s+COLUMN\s+\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i, "column type change — values may not cast under the running code"],
  [/\bTRUNCATE\b/i, "TRUNCATE — data the running code expects is gone"],
];

/** Removes `--` line comments and block comments, keeping line structure. */
export function stripComments(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/--[^\n]*/g, "");
}

/**
 * The contracting statements in one migration's SQL, as
 * `{ label, statement }`. Statement-level checks (ADD COLUMN, DELETE)
 * run per statement because their safety depends on the rest of the
 * statement (a DEFAULT, a WHERE).
 */
export function destructiveStatements(sql) {
  const found = [];
  const statements = stripComments(sql)
    .split(/;|--> statement-breakpoint/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const statement of statements) {
    for (const [pattern, label] of DESTRUCTIVE) {
      if (pattern.test(statement)) found.push({ label, statement });
    }
    if (/\bADD\s+COLUMN\b/i.test(statement) && /\bNOT\s+NULL\b/i.test(statement) && !/\bDEFAULT\b/i.test(statement)) {
      found.push({
        label: "ADD COLUMN ... NOT NULL without DEFAULT — fails on a non-empty table and rejects the running code's inserts",
        statement,
      });
    }
    if (/^\s*DELETE\s+FROM\b/i.test(statement) && !/\bWHERE\b/i.test(statement)) {
      found.push({ label: "DELETE without WHERE — data the running code expects is gone", statement });
    }
  }
  return found;
}

/** True when the SQL carries a `-- contract: <reason>` marker. */
export function hasContractMarker(sql) {
  return MARKER.test(sql);
}

/**
 * Violations across a drizzle directory's migrations: every migration
 * newer than `grandfatheredThrough` whose SQL contracts the schema
 * without declaring it. `migrations` is `[{ idx, tag, sql }]`.
 */
export function safetyViolations(migrations, grandfatheredThrough = GRANDFATHERED_THROUGH) {
  const problems = [];
  for (const { idx, tag, sql } of migrations) {
    if (idx <= grandfatheredThrough) continue;
    const destructive = destructiveStatements(sql);
    if (destructive.length === 0) continue;
    if (hasContractMarker(sql)) continue;
    for (const { label, statement } of destructive) {
      const snippet = statement.replace(/\s+/g, " ").slice(0, 120);
      problems.push(
        `${tag}: ${label}\n      ${snippet}\n` +
          `      Merging applies this to production before the new code serves, so the code\n` +
          `      already running must survive it. If it does — the prior PR stopped using the\n` +
          `      old shape and deployed — declare that review in the SQL:\n` +
          `        -- contract: <prior PR / why the running code no longer needs the old shape>\n` +
          `      If it does not, split the change: expand in this PR, contract in a later one.`,
      );
    }
  }
  return problems;
}

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const positional = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));

const drizzleDir = resolve(positional[0] ?? "apps/web/drizzle");
const grandfatheredThrough = Number(flag("--grandfathered-through") ?? GRANDFATHERED_THROUGH);

if (!existsSync(drizzleDir)) {
  console.error(`MIGRATION SAFETY WALL: no drizzle directory at ${drizzleDir}.`);
  process.exit(1);
}

const migrations = readdirSync(drizzleDir)
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .sort()
  .map((f) => ({
    idx: Number(f.slice(0, 4)),
    tag: f.slice(0, -4),
    sql: readFileSync(join(drizzleDir, f), "utf8"),
  }));

const violations = safetyViolations(migrations, grandfatheredThrough);
if (violations.length > 0) {
  for (const line of violations) console.error(`  ${line}`);
  console.error(
    `\nMIGRATION SAFETY WALL BREACHED: ${violations.length} undeclared contracting statement(s) ` +
      `in ${relative(process.cwd(), drizzleDir) || drizzleDir}.\n` +
      "Expand/contract is the discipline that keeps the migrate-then-deploy window safe\n" +
      "(docs/guidelines/environments-and-deploys.md). The marker is the review, written down.",
  );
  process.exit(1);
}

const checked = migrations.filter((m) => m.idx > grandfatheredThrough).length;
console.log(
  `migration safety wall OK (${checked} migration(s) newer than ${String(grandfatheredThrough).padStart(4, "0")} checked, ` +
    `${migrations.length - checked} grandfathered)`,
);
