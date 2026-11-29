import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "./db/client";
import { users } from "./db/schema";
import { signupsByRef } from "./entitlements/admin";
import { recordSignIn, upsertUser, type SignupRefJar } from "./users";
import { distinctIdFor } from "./analytics/distinctId";
import { captureAnalytics } from "@/test-support/analytics";

// ADR-079: a new account keeps the channel that first brought its browser, and
// an existing one never changes. Mail is the one thing `recordSignIn` sends out
// of the process, so it is replaced, as in `users.int.test.ts`.
vi.mock("./email/send", () => ({ sendEmail: vi.fn(async () => ({ sent: true, id: null })) }));

const signInAs = (subject: string) => ({ user: { name: "Ref" }, account: { providerAccountId: subject } });

// No admission credential: open signup (ADR-063), so these stay about the ref.
const noAdmission = () => ({ read: () => Promise.resolve(null), clear: () => Promise.resolve() });

// `next/headers` has no request to read here; the jar is the seam, as for
// `pending_admission`.
function refJar(value: string | null): SignupRefJar & { cleared: boolean } {
  const jar = {
    cleared: false,
    read: () => Promise.resolve(value),
    clear: () => {
      jar.cleared = true;
      return Promise.resolve();
    },
  };
  return jar;
}

async function signupRefOf(id: string): Promise<string | null | undefined> {
  const [row] = await db.select({ signupRef: users.signupRef }).from(users).where(eq(users.id, id));
  return row?.signupRef;
}

describe("recordSignIn copies the first-touch ref onto a new account (ADR-079)", () => {
  it("writes the cookie's channel to a new account, and clears the cookie", async () => {
    const id = `ref-${randomUUID()}`;
    const jar = refJar("showhn");
    await expect(recordSignIn(signInAs(id), noAdmission(), jar)).resolves.toBe(true);
    expect(await signupRefOf(id)).toBe("showhn");
    expect(jar.cleared).toBe(true);
  });

  it("never changes an existing account, and leaves its cookie alone", async () => {
    const id = `ref-${randomUUID()}`;
    await recordSignIn(signInAs(id), noAdmission(), refJar("showhn"));
    const jar = refJar("other");
    await recordSignIn(signInAs(id), noAdmission(), jar);
    expect(await signupRefOf(id)).toBe("showhn");
    expect(jar.cleared).toBe(false);
  });

  it("drops a cookie value that is not a channel label", async () => {
    const id = `ref-${randomUUID()}`;
    await recordSignIn(signInAs(id), noAdmission(), refJar("not a channel!"));
    expect(await signupRefOf(id)).toBeNull();
  });
});

// M65 decision 10: Umami holds a copy of the first-touch channel, and the copy
// must be the record. The parity test reads both sides for each channel, so a
// signup whose event drifts from `users.signup_ref` fails here, not in a report.
describe("recordSignIn sends a signup event that matches the stored ref (M65 decision 10)", () => {
  afterEach(() => vi.unstubAllEnvs());

  async function signUp(ref: string | null) {
    vi.stubEnv("UMAMI_ID_SECRET", "parity-secret");
    const capture = captureAnalytics();
    const id = `ref-${randomUUID()}`;
    await recordSignIn(signInAs(id), noAdmission(), refJar(ref));
    await capture.flush();
    capture.restore();
    return { id, events: capture.events.filter((event) => event.name === "signup") };
  }

  it.each([
    ["a ref'd signup", "showhn"],
    ["a direct signup", null],
  ])("%s: the event's ref is the stored signup_ref", async (_label, ref) => {
    const { id, events } = await signUp(ref);
    expect(events).toHaveLength(1);
    // Absent on the wire is how a direct signup (stored null) reads in the event.
    expect(events[0]?.data?.ref ?? null).toBe(await signupRefOf(id));
    expect(events[0]?.data?.ref ?? null).toBe(ref);
  });

  it("is stitched to the account's distinct id, never its raw id", async () => {
    vi.stubEnv("UMAMI_ID_SECRET", "parity-secret");
    const capture = captureAnalytics();
    const id = `ref-${randomUUID()}`;
    await recordSignIn(signInAs(id), noAdmission(), refJar(null));
    await capture.flush();
    const expected = distinctIdFor(id);
    capture.restore();
    expect(expected).toMatch(/^[0-9a-f]{32}$/);
    expect(capture.events[0]?.distinctId).toBe(expected);
    expect(JSON.stringify(capture.events)).not.toContain(id);
  });

  it("sends nothing for a returning account", async () => {
    const id = `ref-${randomUUID()}`;
    await recordSignIn(signInAs(id), noAdmission(), refJar(null));
    const capture = captureAnalytics();
    await recordSignIn(signInAs(id), noAdmission(), refJar(null));
    await capture.flush();
    capture.restore();
    expect(capture.events).toEqual([]);
  });

  it("still signs the person in, and keeps their row, when Umami refuses the connection", async () => {
    vi.stubEnv("UMAMI_INTERNAL_URL", "http://umami.test");
    vi.stubEnv("UMAMI_WEBSITE_ID", "test-website");
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("connect ECONNREFUSED"))));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const id = `ref-${randomUUID()}`;
    await expect(recordSignIn(signInAs(id), noAdmission(), refJar("showhn"))).resolves.toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await signupRefOf(id)).toBe("showhn");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("signup not sent"));
    warn.mockRestore();
    vi.unstubAllGlobals();
  });
});

describe("signupsByRef (M50 decision 14)", () => {
  const DAY = 24 * 60 * 60 * 1000;

  // Other files share this database, so the channel is this run's own and the
  // direct row is only checked for being there.
  it("counts each channel's signups over 7 days, 30 days and all time, with direct as null", async () => {
    const now = new Date("2026-10-19T12:00:00.000Z");
    const ref = `t-${randomUUID().slice(0, 8)}`;
    const ago = (days: number) => new Date(now.getTime() - days * DAY).toISOString();
    for (const days of [1, 6, 20, 45]) {
      await upsertUser({ id: `ref-${randomUUID()}`, email: null, name: null, image: null, signupRef: ref }, ago(days));
    }
    await upsertUser({ id: `ref-${randomUUID()}`, email: null, name: null, image: null }, ago(1));

    const rows = await signupsByRef(now);
    expect(rows.find((row) => row.ref === ref)).toEqual({ ref, last7Days: 2, last30Days: 3, allTime: 4 });
    expect(rows.find((row) => row.ref === null)?.last7Days).toBeGreaterThanOrEqual(1);
  });
});
