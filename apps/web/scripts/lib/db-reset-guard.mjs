// Which DATABASE_URL targets db-reset.mjs may truncate without an explicit
// override. Split out of db-reset.mjs so db-reset.test.ts can cover the
// decision without provisioning a database — the same reason
// with-test-db.mjs exports assertLocalHost.
//
// Why the database NAME is the guard and the host is not enough:
// production (`caesura`) and preview (`caesura_preview`) live on the
// Coolify box and are reached through an SSH tunnel, so their URLs are
// loopback too (127.0.0.1:15432 — see any *-production.yml workflow). A
// loopback-only check, which is the right shape for with-test-db.mjs,
// would wave production straight through here. What separates the
// targets is the name:
//
//   travel          local dev (docker-compose, :5433) and CI (:5432)
//   tc_test_*       per-run test databases (with-test-db.mjs)
//   caesura_preview the one shared preview database, disposable by
//                   design; resetting it is a documented flow
//                   (docs/guidelines/environments-and-deploys.md)
//   caesura         production. Never on this list.
//
// Both conditions must hold: loopback host AND an allowlisted name. A
// remote host named `travel` is somebody else's database that happens to
// share our dev name; a loopback `caesura` is production through the
// tunnel. Either one alone is exactly the accident this prevents —
// `db:reseed` chains `db:reset --yes`, so before this guard an exported
// production DATABASE_URL plus one habitual reseed truncated production
// with no prompt at all.
//
// The override is `--allow-database=<name>` and must name the exact
// database being truncated. It is deliberately not an env var (env vars
// get exported once and forgotten, which is the failure mode above) and
// deliberately not implied by `--yes` (which db:reseed passes).

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

// Exact names, plus the per-run test prefix. Prefix-matching the exact
// names would admit `caesura_preview_backup` and `travel_prod`, so those
// are compared whole; tc_test_ names carry a timestamp and suffix by
// construction (runDbName in with-test-db.mjs), so the prefix is the name.
const ALLOWED_NAMES = new Set(["travel", "caesura_preview"]);
const ALLOWED_PREFIXES = ["tc_test_"];

/**
 * The database name a postgres URL points at, or "" when it names none.
 * @param {URL} parsed - the parsed DATABASE_URL.
 * @returns {string} the decoded database name.
 */
function databaseName(parsed) {
  return decodeURIComponent(parsed.pathname.replace(/^\//, ""));
}

/**
 * Refuse to truncate anything that is not provably a dev/test/preview
 * database, unless the caller explicitly named that exact database in
 * the override.
 * @param {string} url - the DATABASE_URL db-reset is about to truncate.
 * @param {string} [allowOverride] - value of --allow-database=<name>, if given.
 * @returns {{ host: string, database: string, overridden: boolean }} the
 *   target, for the prompt; `overridden` is true when the allowlist refused
 *   and only the explicit override let it through.
 */
export function assertResettableTarget(url, allowOverride) {
  const parsed = new URL(url);
  const host = parsed.hostname;
  const database = databaseName(parsed);

  const allowlisted =
    LOOPBACK.has(host) &&
    (ALLOWED_NAMES.has(database) ||
      ALLOWED_PREFIXES.some((prefix) => database.startsWith(prefix)));
  if (allowlisted) return { host, database, overridden: false };

  if (allowOverride !== undefined && allowOverride !== "" && allowOverride === database) {
    return { host, database, overridden: true };
  }

  throw new Error(
    `db-reset: refusing to truncate database '${database || "(none)"}' on '${host}'.\n` +
      "           Only loopback dev/test/preview databases may be reset " +
      "(travel, tc_test_*, caesura_preview).\n" +
      "           Production is 'caesura' and arrives over a loopback tunnel, " +
      "so a local-looking host proves nothing.\n" +
      `           If you truly mean this target, re-run with --allow-database=${database || "<name>"}`,
  );
}

/**
 * Read the --allow-database=<name> override out of argv.
 * @param {string[]} argv - process.argv.slice(2).
 * @returns {string | undefined} the named database, or undefined.
 */
export function parseAllowOverride(argv) {
  const flag = argv.find((arg) => arg.startsWith("--allow-database="));
  return flag === undefined ? undefined : flag.slice("--allow-database=".length);
}
