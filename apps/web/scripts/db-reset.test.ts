// The one decision in db-reset.mjs that is not a transcript of a Postgres
// call, and where being wrong is catastrophic rather than loud: which
// DATABASE_URL targets may be truncated without an explicit override.
//
// The trap this exists for: production and preview are reached through an
// SSH tunnel, so their URLs are loopback too (127.0.0.1:15432). A
// loopback-only guard — the shape with-test-db.mjs uses — would wave the
// production database straight through. The database NAME is what
// separates them: production is `caesura`, the disposable preview is
// `caesura_preview`, local/CI is `travel`, per-run test databases are
// `tc_test_*` (docs/guidelines/environments-and-deploys.md).
//
// Lives beside the script; vitest.unit.config.ts's node project names it
// file by file, same as with-test-db.test.ts.
import { describe, expect, it } from "vitest";
import { assertResettableTarget, parseAllowOverride } from "./lib/db-reset-guard.mjs";

describe("assertResettableTarget", () => {
  it("accepts the local dev database on every loopback spelling", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      expect(() =>
        assertResettableTarget(`postgres://postgres:postgres@${host}:5433/travel`),
      ).not.toThrow();
    }
  });

  it("accepts the CI database", () => {
    expect(() =>
      assertResettableTarget("postgres://postgres:postgres@localhost:5432/travel"),
    ).not.toThrow();
  });

  it("accepts a per-run test database", () => {
    expect(() =>
      assertResettableTarget("postgres://postgres:postgres@127.0.0.1:5433/tc_test_1735689600000_abc123"),
    ).not.toThrow();
  });

  it("accepts the disposable preview database through the tunnel", () => {
    // Resetting the preview is a documented flow
    // (environments-and-deploys.md, "Resetting the preview database").
    expect(() =>
      assertResettableTarget("postgres://caesura_preview:pw@127.0.0.1:15432/caesura_preview"),
    ).not.toThrow();
  });

  it("refuses production through the tunnel, where the host is loopback", () => {
    expect(() =>
      assertResettableTarget("postgres://caesura:pw@127.0.0.1:15432/caesura"),
    ).toThrow(/refusing to truncate/);
  });

  it("refuses a remote host even when the database is named travel", () => {
    expect(() =>
      assertResettableTarget("postgres://user:pw@db.example.com:5432/travel"),
    ).toThrow(/refusing to truncate/);
  });

  it("refuses a host that merely contains 'localhost'", () => {
    expect(() =>
      assertResettableTarget("postgres://u:p@localhost.evil.example/travel"),
    ).toThrow(/refusing to truncate/);
  });

  it("refuses an unrecognised database name on loopback", () => {
    expect(() =>
      assertResettableTarget("postgres://postgres:postgres@127.0.0.1:5433/umami"),
    ).toThrow(/refusing to truncate/);
  });

  it("refuses a name that merely starts with an allowed one", () => {
    expect(() =>
      assertResettableTarget("postgres://u:p@127.0.0.1:15432/caesura_preview_backup"),
    ).toThrow(/refusing to truncate/);
    expect(() =>
      assertResettableTarget("postgres://u:p@127.0.0.1:5433/travel_prod"),
    ).toThrow(/refusing to truncate/);
  });

  it("accepts a refused target only with an override naming that exact database", () => {
    const url = "postgres://caesura:pw@127.0.0.1:15432/caesura";
    expect(() => assertResettableTarget(url, "caesura")).not.toThrow();
    expect(() => assertResettableTarget(url, "caesura_preview")).toThrow(
      /refusing to truncate/,
    );
    expect(() => assertResettableTarget(url, "")).toThrow(/refusing to truncate/);
  });

  it("refuses a URL with no database name", () => {
    expect(() => assertResettableTarget("postgres://postgres:postgres@127.0.0.1:5433/")).toThrow(
      /refusing to truncate/,
    );
  });
});

describe("parseAllowOverride", () => {
  it("reads --allow-database=<name>", () => {
    expect(parseAllowOverride(["--yes", "--allow-database=caesura"])).toBe("caesura");
  });

  it("returns undefined when absent, so --yes alone never overrides", () => {
    expect(parseAllowOverride(["--yes"])).toBeUndefined();
    expect(parseAllowOverride([])).toBeUndefined();
  });
});
