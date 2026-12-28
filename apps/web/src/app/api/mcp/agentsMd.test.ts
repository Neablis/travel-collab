// **The digest is built from the constants that enforce the limits** (M66 D5):
// `agentsMd()` and `agentDigest()` read the same two, so the MCP `instructions`
// cannot promise an allowance the server does not give. The constants are
// replaced with odd numbers here: asserting against the real ones would pass
// whatever they were.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/public-api/route", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/public-api/route")>()),
  API_TOKEN_QUOTA: { name: "api", windowMs: 3_600_000, perUser: 4321, global: 9 },
}));
vi.mock("@/server/entitlements/quota", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/entitlements/quota")>()),
  placeSearchTokenQuota: () => [{ name: "place-search-token-daily", windowMs: 86_400_000, perUser: 77, global: 9 }],
}));

import { NO_DELETE, agentDigest, agentsMd } from "./agentsMd";

describe("agents.md and decision D7 (no deletes over MCP)", () => {
  it("states the no-delete sentence once, from the digest's own constant, after the tool table", () => {
    const full = agentsMd("https://example.test");
    expect(full.split(NO_DELETE)).toHaveLength(2);
    expect(full.indexOf(NO_DELETE)).toBeGreaterThan(full.indexOf("## MCP tools"));
    expect(full.indexOf(NO_DELETE)).toBeLessThan(full.indexOf("## What never to do"));
  });

  it("tells a client with a stale tool list to disconnect and reconnect, inside the MCP tools section", () => {
    // MCP clients cache the tool list from connect time, so after a deploy that adds tools they keep the old list.
    const full = agentsMd("https://example.test");
    const section = full.slice(full.indexOf("## MCP tools"), full.indexOf("## What never to do"));
    expect(section).toContain("disconnect and reconnect the connector");
  });
});

describe("agentDigest", () => {
  const digest = agentDigest("https://example.test");

  it("names the hourly quota and the place-search allowance the server enforces", () => {
    expect(digest).toContain("4321 requests per hour");
    expect(digest).toContain("77 place searches per day");
  });

  it("agrees with agents.md on both numbers", () => {
    const full = agentsMd("https://example.test");
    expect(full).toContain("4321 requests per hour");
    expect(full).toContain("77 place searches per day");
  });

  it("carries the rules an agent must not learn by failing", () => {
    expect(digest).toContain("expectedVersion");
    expect(digest).toMatch(/never publish[^.]*without asking/i);
    // Exact, so it is held true against part 2's `undo_trip_change`, which reverses an add.
    expect(digest).toContain(
      "No tool deletes a trip, day, stop or Notebook page; `undo_trip_change` reverses the latest change to a trip.",
    );
    expect(digest).toContain("https://example.test/agents.md");
  });
});
