import { describe, expect, it, vi } from "vitest";
import { authEnvironment, devLoginIdentity, googleProfile } from "./authConfig";

// Dev login exists to resemble a real Google sign-in closely enough that
// email-shaped features are testable end to end (ADR-025's seam, and the gap
// ADR-026 leaned on). These pin the two things that makes true: what is
// rejected, and what address a name produces.

describe("devLoginIdentity", () => {
  it("builds a plus-addressed email off one inbox, so each dev user is distinct but reachable", () => {
    expect(devLoginIdentity("alice")).toEqual({
      id: "dev-alice",
      name: "alice",
      email: "dev+alice@example.com",
    });
    expect(devLoginIdentity("bob")!.email).toBe("dev+bob@example.com");
  });

  it("keeps the id shape `actor_id` has always carried", () => {
    // Unchanged from before emails existed: this exact string is what sits in
    // events.actor_id, pages.actor_id and TripMember.userId (ADR-025).
    expect(devLoginIdentity("alice")!.id).toBe("dev-alice");
  });

  it("trims surrounding whitespace rather than rejecting it", () => {
    expect(devLoginIdentity("  alice  ")).toEqual(devLoginIdentity("alice"));
  });

  // The charset is what makes the address well-formed rather than cosmetic —
  // a username carrying whitespace or `@` would build something that is not an
  // email, and normalizeIdentity would store rubbish against a durable row.
  it("rejects anything that would not survive being put in an address", () => {
    for (const bad of [
      "",
      "   ",
      "two words",
      "a@b",
      "alice+bob",
      "alice.smith",
      "../etc",
      "<script>",
      "a".repeat(33),
    ]) {
      expect(devLoginIdentity(bad), `expected ${JSON.stringify(bad)} to be rejected`).toBeNull();
    }
  });

  // A misconfigured AUTH_DEV_EMAIL_BASE must fail the sign-in rather than
  // mint a malformed address. Exercised through the module's own parsing by
  // re-importing with the env var set, since the base is read at module load.
  it("refuses to build an identity from a malformed email base", async () => {
    const original = process.env.AUTH_DEV_EMAIL_BASE;
    try {
      for (const bad of ["ops@", "@example.com", "ops@internal@example.com", "noatsign", "op s@x.com"]) {
        process.env.AUTH_DEV_EMAIL_BASE = bad;
        vi.resetModules();
        const { devLoginIdentity: fresh } = await import("./authConfig");
        expect(fresh("alice"), `expected base ${JSON.stringify(bad)} to be refused`).toBeNull();
      }
    } finally {
      if (original === undefined) delete process.env.AUTH_DEV_EMAIL_BASE;
      else process.env.AUTH_DEV_EMAIL_BASE = original;
      vi.resetModules();
    }
  });

  it("honours a well-formed override", async () => {
    const original = process.env.AUTH_DEV_EMAIL_BASE;
    try {
      process.env.AUTH_DEV_EMAIL_BASE = "team@example.com";
      vi.resetModules();
      const { devLoginIdentity: fresh } = await import("./authConfig");
      expect(fresh("alice")!.email).toBe("team+alice@example.com");
    } finally {
      if (original === undefined) delete process.env.AUTH_DEV_EMAIL_BASE;
      else process.env.AUTH_DEV_EMAIL_BASE = original;
      vi.resetModules();
    }
  });

  it("rejects a non-string credential", () => {
    for (const bad of [undefined, null, 42, {}, ["alice"]]) {
      expect(devLoginIdentity(bad)).toBeNull();
    }
  });

  it("accepts the punctuation a username legitimately carries", () => {
    expect(devLoginIdentity("alice-2")!.email).toBe("dev+alice-2@example.com");
    expect(devLoginIdentity("alice_2")!.email).toBe("dev+alice_2@example.com");
    expect(devLoginIdentity("a".repeat(32))).not.toBeNull();
  });
});

// `id` is what `actor_id` and every membership row carry, so casing that
// survives into it mints two people out of one. `normalizeIdentity` lowercases
// the EMAIL, which is why this looked handled and was not (CodeRabbit, #71).
describe("dev login is case-insensitive in the identity, not just the address", () => {
  it("converges every spelling of a username on one id", () => {
    const spellings = ["alice", "Alice", "ALICE", "AlIcE", "  Alice  "];
    const ids = new Set(spellings.map((s) => devLoginIdentity(s)!.id));
    expect([...ids]).toEqual(["dev-alice"]);
  });

  it("carries that same canonical form into the name and the address", () => {
    const identity = devLoginIdentity("Alice")!;
    expect(identity).toEqual({
      id: "dev-alice",
      name: "alice",
      email: "dev+alice@example.com",
    });
  });
});

// The provider registration itself, not just the identity it mints. Until
// this existed, nothing anywhere asserted that a password-less credentials
// provider is ABSENT when it should be — the gate was one env var, one
// mis-scoped Vercel variable away from production accepting credential-less
// sign-in as any existing `dev-*` member (project review M1, PR #71 §7).
describe("the dev-login provider's registration gate", () => {
  // Keyed on `type`, not on our `id`. Auth.js's `Credentials()` factory
  // returns a defaults object (`id: "credentials"`) that stashes the config
  // we passed under `options` and merges it only during `NextAuth()`
  // initialization — so the `id: "dev-login"` we set is not visible on the
  // static config, and asserting on it would be asserting on an Auth.js
  // internal. `type` is also the stronger claim: what must be absent from a
  // production deployment is ANY password-less credentials provider, not
  // specifically the one named dev-login.
  async function credentialsProviderRegistered(env: Record<string, string | undefined>): Promise<boolean> {
    const saved = { AUTH_DEV_LOGIN: process.env.AUTH_DEV_LOGIN, VERCEL_ENV: process.env.VERCEL_ENV };
    try {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      vi.resetModules();
      const { authConfig } = await import("./authConfig");
      return authConfig.providers.some((p) => typeof p === "object" && p !== null && p.type === "credentials");
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      vi.resetModules();
    }
  }

  it("registers nothing when the opt-in is unset", async () => {
    expect(await credentialsProviderRegistered({ AUTH_DEV_LOGIN: undefined, VERCEL_ENV: undefined })).toBe(false);
  });

  it("registers nothing for any value other than the exact opt-in string", async () => {
    for (const value of ["", "false", "1", "TRUE", "yes", " true "]) {
      expect(
        await credentialsProviderRegistered({ AUTH_DEV_LOGIN: value, VERCEL_ENV: undefined }),
        `expected AUTH_DEV_LOGIN=${JSON.stringify(value)} not to register the provider`,
      ).toBe(false);
    }
  });

  // The clause the review asked for: VERCEL_ENV is set by Vercel, never by
  // us, so this is the part an operator cannot get wrong by scoping
  // AUTH_DEV_LOGIN to "All Environments".
  it("registers nothing in production even with the opt-in on", async () => {
    expect(await credentialsProviderRegistered({ AUTH_DEV_LOGIN: "true", VERCEL_ENV: "production" })).toBe(false);
  });

  it("registers the provider in local development, where VERCEL_ENV is unset", async () => {
    expect(await credentialsProviderRegistered({ AUTH_DEV_LOGIN: "true", VERCEL_ENV: undefined })).toBe(true);
  });

  it("registers the provider in preview and in Vercel's own dev environment", async () => {
    for (const env of ["preview", "development"]) {
      expect(
        await credentialsProviderRegistered({ AUTH_DEV_LOGIN: "true", VERCEL_ENV: env }),
        `expected VERCEL_ENV=${env} to keep dev login available`,
      ).toBe(true);
    }
  });
});

// RED-FIRST, run 2026-09-02 (the rule `docs/guidelines/testing.md` states, and
// what a security guard owes a reviewer — these tests were written before that
// guideline landed and did not carry this evidence until review asked for it):
//
//   Mutation A — delete `if (token.env !== authEnvironment()) return null;`
//     3 failed | 18 passed. Exactly the three refusals:
//       expected { userId: 'dev-alice', env: 'preview' }    to be null
//       expected { userId: 'u1',        env: 'production' } to be null
//       expected { userId: 'u1' }                           to be null
//
//   Mutation B — delete `token.env = authEnvironment();` at mint time
//     2 failed | 19 passed. Exactly the two that read the stamp:
//       expected { userId: 'dev-alice' } to match object { userId: 'dev-alice', env: 'preview' }
//       expected { userId: 'dev-alice' } to match object { env: 'development' }
//
// Both restored, 21 passed. The two halves of the guard fail independently,
// so neither is carried by the other.
//
// The environment claim (project review M3). Preview and Production share one
// AUTH_SECRET — the redirect proxy needs them to — so a preview-minted JWT
// verifies on production, and Preview is where password-less dev login lives.
// These pin the claim that closes that: where a token says it came from, and
// what happens to one that says the wrong thing.
describe("the session token's environment claim", () => {
  const withEnv = async <T>(value: string | undefined, run: () => Promise<T> | T): Promise<T> => {
    const original = process.env.VERCEL_ENV;
    try {
      if (value === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = value;
      return await run();
    } finally {
      if (original === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = original;
    }
  };

  // The callback is plain data on authConfig, so it can be called directly
  // rather than driven through a whole sign-in.
  const jwt = async (args: {
    token: Record<string, unknown>;
    user?: { id?: string };
    account?: { providerAccountId?: string } | null;
  }) => {
    const { authConfig } = await import("./authConfig");
    return (authConfig.callbacks!.jwt as unknown as (a: unknown) => unknown)(args) as
      | Record<string, unknown>
      | null;
  };

  // A sign-in always carries an account — it is where the durable subject
  // lives, and since 2026-09-05 a mint with no account mints nothing at all.
  const signingIn = { user: { id: "dev-alice" }, account: { providerAccountId: "dev-alice" } };

  it("stamps the minting environment on the token at sign-in", async () => {
    await withEnv("preview", async () => {
      expect(await jwt({ token: {}, ...signingIn })).toMatchObject({
        userId: "dev-alice",
        env: "preview",
      });
    });
  });

  it("reads back a token minted in the same environment", async () => {
    await withEnv("production", async () => {
      expect(await jwt({ token: { userId: "u1", env: "production" } })).toMatchObject({ userId: "u1" });
    });
  });

  // The one that matters: a `dev-alice` cookie lifted off a preview and
  // pasted onto caesura.today. Null is Auth.js's "clear the cookie" signal.
  it("refuses a preview-minted token presented to production", async () => {
    await withEnv("production", async () => {
      expect(await jwt({ token: { userId: "dev-alice", env: "preview" } })).toBeNull();
    });
  });

  it("refuses a production token presented to a preview, in the same way", async () => {
    await withEnv("preview", async () => {
      expect(await jwt({ token: { userId: "u1", env: "production" } })).toBeNull();
    });
  });

  // Deliberate, and the reason the fix costs one forced re-sign-in: a token
  // with no claim is exactly one whose origin cannot be established.
  it("refuses a token carrying no claim at all", async () => {
    await withEnv("production", async () => {
      expect(await jwt({ token: { userId: "u1" } })).toBeNull();
    });
  });

  it("treats off-Vercel as one stable environment, so local dev and the test lane work", async () => {
    await withEnv(undefined, async () => {
      const minted = await jwt({ token: {}, ...signingIn });
      expect(minted).toMatchObject({ env: "development" });
      expect(await jwt({ token: minted! })).not.toBeNull();
    });
  });
});

// The Google provider's identity mapping (2026-09-05 regression, see
// `server/users.test.ts` for the full mechanism).
//
// @auth/core's `defaultProfile` maps `id: profile.sub` — a bare 21-digit
// string — and that `id` survives only as `account.providerAccountId`. This
// override exists so the Google provider NAMESPACES its own subject, exactly
// as dev login already namespaces its username as `dev-<username>`. With both
// providers doing that, the identity seam in `server/identity/users.ts` reads
// `account.providerAccountId` with no per-provider branching at all.
describe("googleProfile", () => {
  // The claim shape Google's OIDC userinfo actually returns.
  const raw = {
    sub: "104928374651029384756",
    name: "Mitchell DeMarco",
    email: "neablis121@gmail.com",
    picture: "https://lh3.googleusercontent.com/a/ACg8ocJ",
  };

  it("namespaces Google's subject, the way dev login namespaces its username", () => {
    expect(googleProfile(raw).id).toBe("google-104928374651029384756");
  });

  it("is stable across sign-ins — the same Google account is the same id, forever", () => {
    const ids = new Set([googleProfile(raw).id, googleProfile({ ...raw }).id, googleProfile(raw).id]);
    expect(ids.size).toBe(1);
  });

  it("carries through exactly the profile fields the users row keeps", () => {
    expect(googleProfile(raw)).toEqual({
      id: "google-104928374651029384756",
      name: "Mitchell DeMarco",
      email: "neablis121@gmail.com",
      image: "https://lh3.googleusercontent.com/a/ACg8ocJ",
    });
  });

  // `sub` is the one claim OIDC guarantees; the rest are optional, and a
  // Google account can carry no picture. Absent must not become "undefined".
  it("survives a profile carrying nothing but its subject", () => {
    expect(googleProfile({ sub: "1" })).toEqual({
      id: "google-1",
      name: null,
      email: null,
      image: null,
    });
  });
});

// The other half of the 2026-09-05 identity fix. `token.userId` is what
// `session.user.id` is read from on every request, so if it is minted from the
// throwaway `user.id` then every authenticated request for that whole 30-day
// cookie is acting as an account that only exists for this one sign-in. The
// `signIn` callback and this one must agree, or the gate admits one identity
// and the session carries another.
describe("the session token's identity claim", () => {
  const jwt = async (args: {
    token: Record<string, unknown>;
    user?: { id?: string };
    account?: { provider?: string; providerAccountId?: string } | null;
  }) => {
    const { authConfig } = await import("./authConfig");
    return (authConfig.callbacks!.jwt as unknown as (a: unknown) => unknown)(args) as
      | Record<string, unknown>
      | null;
  };

  it("stamps the provider's durable subject, not the id Auth.js re-rolls each sign-in", async () => {
    const minted = await jwt({
      token: {},
      user: { id: "3c469060-84e8-4e8b-996a-5bd886ab2c2b" },
      account: { provider: "google", providerAccountId: "google-104928374651029384756" },
    });
    expect(minted).toMatchObject({ userId: "google-104928374651029384756" });
  });

  it("carries dev login's subject through unchanged", async () => {
    expect(
      await jwt({
        token: {},
        user: { id: "dev-alice" },
        account: { provider: "dev-login", providerAccountId: "dev-alice" },
      }),
    ).toMatchObject({ userId: "dev-alice" });
  });

  // Fail-closed, and unreachable in practice: `recordSignIn` has already
  // refused a sign-in with no durable subject by the time this runs. Minting a
  // session off `user.id` here would resurrect the bug behind a passing gate.
  it("mints no session at all when there is no durable subject to name it by", async () => {
    expect(await jwt({ token: {}, user: { id: "3c469060-84e8-4e8b-996a-5bd886ab2c2b" }, account: null })).toBeNull();
  });
});

// KI-2026-09-05-f item 4 (F-A05): CSRF protection for every mutation under
// `app/api/**` rests on the session cookie's `SameSite` attribute and nothing
// else — no Origin check, no token (SECURITY.md, *CSRF*). `authConfig` sets no
// `cookies`, so the attribute is Auth.js's default, and that default can move
// two ways: someone adds a `cookies` override, or an Auth.js bump changes it.
// Reading `authConfig.cookies` would catch only the first, so this drives a
// real Auth.js instance built from the real config into writing the session
// cookie — a token it cannot decode makes it clear the cookie, with the same
// options it sets it with — and reads the attribute off the wire.
describe("the session cookie's SameSite attribute", () => {
  it.each([
    ["https://caesura.test", "__Secure-authjs.session-token"],
    ["http://localhost:3001", "authjs.session-token"],
  ])("is Lax or Strict on %s, never None", async (origin, name) => {
    vi.stubEnv("AUTH_SECRET", "test-secret-for-the-samesite-pin-000000000");
    try {
      vi.resetModules();
      const { default: NextAuth } = await import("next-auth");
      const { NextRequest } = await import("next/server");
      const { authConfig } = await import("./authConfig");
      // The logger is silenced only because the undecodable token is the point;
      // it touches nothing about cookies.
      const { handlers } = NextAuth({ ...authConfig, logger: { error: () => {} } });

      const response = await handlers.GET(
        new NextRequest(`${origin}/api/auth/session`, {
          headers: { cookie: `${name}=not-a-real-token` },
        }),
      );
      const session = response.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
      expect(session, "Auth.js wrote no session cookie to read the attribute from").toBeDefined();
      expect(session).toMatch(/;\s*SameSite=(Lax|Strict)(;|$)/i);
      // The rest of the posture the v1 CSRF reasoning leans on (Dec 27, 2026
      // review): script cannot read it, it is host-only (no Domain widens it
      // to sibling subdomains), and on an https origin it is Secure.
      expect(session).toMatch(/;\s*HttpOnly(;|$)/i);
      expect(session).toMatch(/;\s*Path=\/(;|$)/i);
      expect(session).not.toMatch(/;\s*Domain=/i);
      if (origin.startsWith("https://")) expect(session).toMatch(/;\s*Secure(;|$)/i);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The attributes above are pinned in `authConfig`, not inherited from
  // Auth.js defaults a library upgrade could quietly change underneath the
  // CSRF reasoning in `server/public-api/route.ts`.
  it("pins the session cookie options in config rather than inheriting defaults", async () => {
    const { authConfig } = await import("./authConfig");
    expect(authConfig.cookies?.sessionToken?.options).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      path: "/",
    });
    expect(authConfig.cookies?.sessionToken?.options).not.toHaveProperty("domain");
  });
});

// M62 (ADR-092): the token records what passed, and a database-backed copy of
// the callback refuses one minted under an older `security_epoch`. The lookup is
// a stand-in here; `server/mfa/model.int.test.ts` drives the real one.
describe("the second-factor claims", () => {
  const signingIn = { user: { id: "dev-alice" }, account: { providerAccountId: "dev-alice" } };
  const fresh = (token: Record<string, unknown>) => ({ env: authEnvironment(), userId: "dev-alice", ...token });

  const lookupWith = (state: { enabled: boolean; epoch: number; closed?: boolean }, proves: "otp" | null = null) => ({
    stateFor: async () => ({ enabled: state.enabled, epoch: state.epoch, closed: state.closed ?? false }),
    secondFactorFrom: () => (proves ? { method: proves, expiresAt: 1_000 } : null),
  });
  const callback = async (lookup?: ReturnType<typeof lookupWith>) => {
    const { createJwtCallback } = await import("./authConfig");
    return createJwtCallback(lookup) as unknown as (a: unknown) => Promise<Record<string, unknown> | null>;
  };

  it("records Google as the first factor and the account's epoch and MFA flag at sign-in", async () => {
    const jwt = await callback(lookupWith({ enabled: true, epoch: 3 }));
    expect(await jwt({ token: {}, ...signingIn })).toMatchObject({ amr: ["google"], epoch: 3, mfaRequired: true });
  });

  // A sign-in that raced a close: `recordSignIn` read the account open, the
  // close committed, and only then did this callback read the account. It
  // must not stamp the new epoch onto a fresh session, and a token that
  // already carries the current epoch (or a fresh second-factor proof) must
  // not survive the close either.
  it("mints no session for a closed account, and refuses one it already holds", async () => {
    const jwt = await callback(lookupWith({ enabled: false, epoch: 5, closed: true }));
    expect(await jwt({ token: {}, ...signingIn })).toBeNull();
    expect(await jwt({ token: fresh({ epoch: 5, amr: ["google"] }) })).toBeNull();

    const proved = await callback(lookupWith({ enabled: true, epoch: 5, closed: true }, "otp"));
    expect(
      await proved({ token: fresh({ epoch: 4, amr: ["google"], sid: "s1" }), trigger: "update", session: {} }),
    ).toBeNull();
  });

  it("records the password, not Google, as the reviewer login's first factor", async () => {
    const jwt = await callback(lookupWith({ enabled: false, epoch: 0 }));
    const token = await jwt({
      token: {},
      user: { id: "reviewer-account" },
      account: { providerAccountId: "reviewer-account", provider: "reviewer-login" },
    });
    expect(token).toMatchObject({ userId: "reviewer-account", amr: ["password"], mfaRequired: false });
  });

  it("refuses a token minted under an older epoch", async () => {
    const jwt = await callback(lookupWith({ enabled: false, epoch: 2 }));
    expect(await jwt({ token: fresh({ epoch: 1, amr: ["google"] }) })).toBeNull();
    expect(await jwt({ token: fresh({ epoch: 2, amr: ["google"] }) })).not.toBeNull();
  });

  it("treats a token with no epoch as 0, so one minted before M62 survives an untouched account", async () => {
    const untouched = await callback(lookupWith({ enabled: false, epoch: 0 }));
    expect(await untouched({ token: fresh({}) })).toMatchObject({ amr: ["google"], mfaRequired: false });
    const bumped = await callback(lookupWith({ enabled: false, epoch: 1 }));
    expect(await bumped({ token: fresh({}) })).toBeNull();
  });

  it("adds a second factor on update only when the lookup vouches for it, and then adopts the current epoch", async () => {
    const proved = await callback(lookupWith({ enabled: true, epoch: 4 }, "otp"));
    const upgraded = await proved({
      token: fresh({ epoch: 3, amr: ["google"], sid: "s1" }),
      trigger: "update",
      session: {},
    });
    expect(upgraded).toMatchObject({ amr: ["google", "otp"], epoch: 4 });
    expect(typeof upgraded!.mfaAt).toBe("number");

    const unproved = await callback(lookupWith({ enabled: true, epoch: 4 }));
    const claimed = await unproved({
      token: fresh({ epoch: 4, amr: ["google"], sid: "s1" }),
      trigger: "update",
      session: { method: "otp" },
    });
    expect(claimed).toMatchObject({ amr: ["google"] });
  });

  // The proxy's copy re-issues the cookie on the page the person is on, so it is
  // the one that stores the id the routes that page calls will read.
  it("gives a token minted before sessions carried an id a real one, in either copy, and keeps one it has", async () => {
    for (const jwt of [await callback(), await callback(lookupWith({ enabled: false, epoch: 0 }))]) {
      const given = await jwt({ token: fresh({}) });
      expect(given!.sid).toEqual(expect.any(String));
      expect(given!.sid).not.toBe("");
      expect(await jwt({ token: fresh({ sid: "s1" }) })).toMatchObject({ sid: "s1" });
    }
  });

  it("with no database behind it, trusts the token it was handed", async () => {
    const jwt = await callback();
    expect(await jwt({ token: fresh({ epoch: 0, amr: ["google"] }) })).toMatchObject({ amr: ["google"] });
  });

  it("marks the session pending exactly while the account wants a second factor the token lacks", async () => {
    const { authConfig } = await import("./authConfig");
    const session = (token: Record<string, unknown>) =>
      (authConfig.callbacks!.session as unknown as (a: unknown) => { mfaPending?: boolean })({
        session: { user: {} },
        token: { userId: "dev-alice", ...token },
      }).mfaPending;
    expect(session({ mfaRequired: true, amr: ["google"] })).toBe(true);
    expect(session({ mfaRequired: true, amr: ["google", "webauthn"] })).toBe(false);
    expect(session({ mfaRequired: false, amr: ["google"] })).toBe(false);
  });

  // What a fresh check (M62 D6) is judged on: Google's sign-in time stamped once
  // at sign-in and never by an update, and both times readable from the session.
  it("stamps when Google signed the session in, keeps it through an update, and exposes both times", async () => {
    const { authConfig } = await import("./authConfig");
    const jwt = await callback(lookupWith({ enabled: true, epoch: 0 }, "otp"));
    const signedIn = await jwt({ token: {}, ...signingIn });
    expect(typeof signedIn!.signedInAt).toBe("number");
    const updated = await jwt({ token: { ...signedIn }, trigger: "update", session: {} });
    expect(updated!.signedInAt).toBe(signedIn!.signedInAt);

    const read = (authConfig.callbacks!.session as unknown as (a: unknown) => { mfaAt?: number; signedInAt?: number })({
      session: { user: {} },
      token: updated,
    });
    expect(read).toMatchObject({ signedInAt: signedIn!.signedInAt, mfaAt: updated!.mfaAt });
  });
});
