import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "../db/client";
import { users } from "../db/schema";
import { upsertUser } from "../identity/users";
import { identityFor } from "./identity";

// ADR-094 decision 2: what Umami holds about a visitor is a closed list of three
// properties. Everything else about an account stays out of it.

async function newUser(patch: Partial<typeof users.$inferInsert> = {}, createdAt = "2026-11-29T12:00:00.000Z") {
  const id = `identity-${randomUUID()}`;
  await upsertUser({ id, email: `${id}@example.com`, name: "Identity", image: null }, createdAt);
  if (Object.keys(patch).length > 0) await db.update(users).set(patch).where(eq(users.id, id));
  return id;
}

describe("identityFor", () => {
  it("is exactly plan, signup_week and ref, and nothing that names the person", async () => {
    const id = await newUser();
    const identity = await identityFor(id);
    expect(Object.keys(identity ?? {}).sort()).toEqual(["plan", "ref", "signup_week"]);
    expect(JSON.stringify(identity)).not.toContain(id);
    expect(JSON.stringify(identity)).not.toContain("example.com");
  });

  it("gives a new direct signup `free`, its ISO signup week and `direct`", async () => {
    const id = await newUser();
    expect(await identityFor(id)).toEqual({ plan: "free", signup_week: "2026-W48", ref: "direct" });
  });

  it("reads the ISO week across a year boundary (Sunday 3 January 2027 is 2026-W53)", async () => {
    const id = await newUser({}, "2027-01-03T12:00:00.000Z");
    expect((await identityFor(id))?.signup_week).toBe("2026-W53");
  });

  it("carries the stored first-touch channel (ADR-079)", async () => {
    const id = await newUser({ signupRef: "showhn" });
    expect((await identityFor(id))?.ref).toBe("showhn");
  });

  it("reads the held plan in live mode", async () => {
    const id = await newUser({ planId: "premium", planLivemode: true });
    expect((await identityFor(id))?.plan).toBe("premium");
  });

  // ADR-076: the business sees nothing of test mode, so a plan held from a test
  // checkout reads as `free`.
  it("reads a plan held from a test-mode checkout as `free`", async () => {
    const id = await newUser({ planId: "premium", planLivemode: false });
    expect((await identityFor(id))?.plan).toBe("free");
  });

  it("is null for an account with no row", async () => {
    expect(await identityFor(`identity-${randomUUID()}`)).toBeNull();
  });
});
