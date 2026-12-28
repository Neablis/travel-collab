import * as Sentry from "@sentry/nextjs";
import Google from "next-auth/providers/google";
import Credentials from "next-auth/providers/credentials";
import type { Provider } from "next-auth/providers";
import type { NextAuthConfig, Session } from "next-auth";
import { isDevLoginEnabled } from "@/lib/devLogin";
import { REVIEWER_PROVIDER_ID } from "@/lib/reviewerProvider";
import { deployEnv } from "@/lib/deployment/env";

// Proxy-safe Auth.js configuration (ADR-024, superseding ADR-023). This is
// deliberately just data: providers, callbacks, and the pages map — nothing
// here reaches into `@/server/*` or the database, so `apps/web/src/proxy.ts`
// can build an instance from it in front of every matched request and stay
// cheap, as `apps/web/src/server/auth.ts` builds the full one. (ADR-024 also
// gave the Edge runtime as a reason; Next 16 runs `proxy.ts` on Node only, so
// the reason that still holds is keeping the database and server internals
// out of the proxy.) This is Auth.js v5's own documented split-config shape: a
// shared config object, with each consumer building its own
// `NextAuth(authConfig)` instance rather than the proxy importing the server's
// live singleton.
//
// Moving this out of `src/server/auth.ts` makes it importable by genuine UI
// too, which is the one real cost of this restructure — closed by a
// `no-restricted-imports` rule in `apps/web/eslint.config.mjs` that forbids
// `@/lib/authConfig` from `src/components/**` and `src/app/**` (excluding
// `src/app/api/**`). Only `src/server/auth.ts` and `src/proxy.ts` may
// build an Auth.js instance from it.

// Dev-login identities are built to resemble a real Google one as closely as a
// password-less local provider can: a stable id, a display name, and an email
// address that is well-formed and — once AUTH_DEV_EMAIL_BASE points at a real
// inbox — actually deliverable.
//
// The email is the point. Google sign-in always yields one; dev login yielding
// none meant every email-shaped feature was untestable end to end, and that
// gap — not a considered trade-off — is what ADR-026 leaned on when it made an
// invite's email a label rather than something checked at accept time. Closing
// it lets that decision be revisited on its merits later.
//
// Plus-addressing is what makes one inbox serve every dev user: `base+alice@`
// and `base+bob@` are distinct addresses that both deliver to `base@`, so
// invite mail can actually be received and read. Set AUTH_DEV_EMAIL_BASE to
// your own address to receive it.
//
// The fallback is the RFC 2606 reserved `example.com`, which is undeliverable
// by design: it keeps every dev identity well-formed with the var unset (the
// charset check below is the only thing that has to hold for sign-in to work),
// while making it obvious that no mail is going anywhere until someone opts
// in. It used to be a maintainer's personal address checked into the repo
// (project review, PR #71 §7) — a default that silently sends invite mail to
// one specific human on any deployment that forgets to set the var.
const DEV_EMAIL_BASE = process.env.AUTH_DEV_EMAIL_BASE ?? "dev@example.com";

// Letters, digits, `-` and `_` only. This is what makes the address above
// well-formed rather than cosmetic: a username carrying whitespace or `@`
// would build something that is not an email at all, and `normalizeIdentity`
// would then store rubbish against a durable user row (ADR-025). Bounded
// length for the same reason — an address has a practical ceiling.
const DEV_USERNAME = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * A dev-login username → the identity Auth.js hands to the `signIn` callback.
 *
 * Pure and exported so it can be tested directly: the provider below is
 * awkward to invoke, and the interesting behaviour (what is rejected, and what
 * address a name produces) is entirely here.
 *
 * Returns null for anything the charset rejects, which Auth.js turns into a
 * failed sign-in and the designed `/signup?error=` screen.
 */
export function devLoginIdentity(
  raw: unknown,
): { id: string; name: string; email: string } | null {
  // Lowercased BEFORE anything derives from it. `normalizeIdentity` lowercases
  // the email, but `id` is what `actor_id` and every membership row carry, so
  // casing alone used to mint two people: "Alice" got `dev-Alice` and "alice"
  // got `dev-alice`, and the second one did not inherit the first one's trips
  // (CodeRabbit, PR #71).
  const username = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!DEV_USERNAME.test(username)) return null;
  // Exactly one `@`, with non-empty whitespace-free parts either side.
  // `lastIndexOf` accepted `ops@` (empty domain) and
  // `ops@internal@example.com` (two `@`), either of which builds a string that
  // is not an address and would then be stored against a durable user row
  // (CodeRabbit, PR #70). A misconfigured base fails the sign-in rather than
  // minting a malformed identity.
  const parts = DEV_EMAIL_BASE.split("@");
  if (parts.length !== 2) return null;
  const [local, domain] = parts as [string, string];
  if (local === "" || domain === "" || /\s/.test(DEV_EMAIL_BASE)) return null;
  return {
    id: `dev-${username}`,
    name: username,
    // Already canonical above, so "Alice" and "alice" converge on one
    // identity — id, name and address alike.
    email: `${local}+${username}@${domain}`,
  };
}

/**
 * Which deployment environment minted (or is reading) a session token.
 *
 * Exists because Preview and Production **share one `AUTH_SECRET`** — one
 * variable set on both scopes in Coolify — and sessions here are
 * stateless JWTs with no adapter. A token signed anywhere therefore verifies
 * everywhere, and `AUTH_DEV_LOGIN=true` is set on Preview, where the
 * credentials provider accepts ANY username with no password and yields
 * `dev-<name>` — an identity that post-M11 inherits real trip memberships.
 * Lifting a preview-minted cookie onto `caesura.today` was, until this claim
 * existed, a working sign-in as that member. Deployment Protection on
 * previews was the only thing in the way, and that is a fence, not a check.
 *
 * The sharing is not incidental and cannot simply be undone: Auth.js's
 * redirect proxy (`AUTH_REDIRECT_PROXY_URL`, the fix for KI-50) encrypts the
 * OAuth `state` with this same secret and requires the proxy and the
 * originating deployment to agree on it. So the secret stays shared and the
 * *token* carries the environment instead — which is the second of the two
 * options the 2026-08-28 project review left open under M3, and the one that
 * does not require giving up dev login on previews.
 *
 * The deployment environment (`APP_ENV` / `VERCEL_ENV`) is set by the platform and never by us — the same property
 * `isDevLoginEnabled()` leans on — so a deployment cannot lie about which
 * environment it is. Unset outside a deployment, where "development" covers local dev,
 * `pnpm check` and the Playwright lane alike; those mint and read their own
 * tokens within one process, so the value only has to be stable, not
 * meaningful.
 */
export function authEnvironment(): string {
  return deployEnv() ?? "development";
}

/** The Google OIDC claims we actually consume. `sub` is the only guaranteed one. */
export type GoogleClaims = {
  sub: string;
  name?: string | null;
  email?: string | null;
  picture?: string | null;
};

/**
 * Google's OIDC claims → the identity Auth.js carries for this sign-in.
 *
 * This override exists for one reason: to make the Google provider NAMESPACE
 * its own subject, exactly as `devLoginIdentity` above namespaces a username
 * as `dev-<username>`. Auth.js's `defaultProfile` maps a bare `profile.sub`
 * (`@auth/core/lib/utils/providers.js:80`), and with both providers
 * namespacing themselves, the identity seam in `server/identity/users.ts` can read one
 * field — `account.providerAccountId` — with no per-provider branching at all.
 *
 * **Do not key durable identity off the `user` object Auth.js builds from
 * this.** The `id` returned here survives ONLY as `account.providerAccountId`:
 * `getUserAndAccount` overwrites `user.id` with a fresh `crypto.randomUUID()`
 * on every OAuth sign-in (`@auth/core@0.41.3`
 * `lib/actions/callback/oauth/callback.js:216-236`), deliberately, because
 * with an adapter the durable row is recovered by `getUserByAccount` instead
 * (`lib/actions/callback/index.js:55-66`). ADR-025 has no adapter, so nothing
 * recovers it for us and that UUID is pure per-sign-in noise. Keying off it
 * minted a new account on every single Google sign-in and sent the person back
 * through the M11a invite gate as a stranger — 13 `users` rows for one address
 * in production before this was found (2026-09-05).
 *
 * `sub` is the only claim OIDC guarantees; the rest are optional and map to
 * `null` rather than `undefined`, which is the same "absent, not blank"
 * discipline `normalizeIdentity` applies on the way to the row.
 */
export function googleProfile(profile: GoogleClaims): {
  id: string;
  name: string | null;
  email: string | null;
  image: string | null;
} {
  return {
    id: `google-${profile.sub}`,
    name: profile.name ?? null,
    email: profile.email ?? null,
    image: profile.picture ?? null,
  };
}

const providers: Provider[] = [];

if (process.env.AUTH_GOOGLE_ID && process.env.AUTH_GOOGLE_SECRET) {
  providers.push(Google({ profile: googleProfile }));
}

// Gate shared with the sign-in/sign-up pages rather than repeated here: the
// username box and the provider backing it must never disagree. See
// `lib/devLogin.ts` for why the gate needs a deployment-environment clause on top of the
// opt-in (project review M1).
if (isDevLoginEnabled()) {
  providers.push(
    Credentials({
      id: "dev-login",
      name: "Dev Login",
      credentials: { username: { label: "Username" } },
      authorize: async (credentials) => devLoginIdentity(credentials?.username),
    }),
  );
}

/**
 * `Session` plus the M62 fields. Not a contract: they are server-side reads.
 * `mfaAt` and `signedInAt` are what a fresh check is judged on (`server/mfa/state.ts`):
 * when a second factor last passed, and when Google last signed this session in.
 * `sid` is the cookie's own id, which a second-factor proof is minted for.
 */
export type SessionWithMfa = Session & { mfaPending?: boolean; mfaAt?: number; signedInAt?: number; sid?: string };

/** What the `jwt` callback may ask the server about an account (M62, ADR-092). */
export interface SessionLookup {
  /** The account's current second-factor state: `mfa_enabled_at` set, `security_epoch`, and whether it is closed. */
  stateFor(userId: string): Promise<{ enabled: boolean; epoch: number; closed: boolean }>;
  /**
   * The factor a NextAuth `update` payload proves, or null. The payload comes from
   * the browser, so only a server-minted proof counts (`server/mfa/state.ts`).
   */
  secondFactorFrom(
    userId: string,
    sid: string,
    payload: unknown,
    currentEpoch: number,
  ): { method: "webauthn" | "otp" | "recovery" | "epoch"; expiresAt: number } | null;
}

// Empty only for a token with no account, which every route refuses anyway: a
// signed-in token without one is given one on its next read (`createJwtCallback`).
const sidOf = (token: Record<string, unknown>): string => (token.sid as string | undefined) ?? "";

/**
 * The session `jwt` callback, with or without a database behind it.
 *
 * `authConfig` below uses it with none, as `proxy.ts` must (ADR-024): it can only
 * trust what the token already says. `server/identity/auth.ts` passes the lookup, which is
 * where a token under an older `security_epoch` is refused and where `update` can
 * add a second factor. The proxy's copy therefore never revokes by itself; the
 * next `auth()` on the server does, and that is what every API route and page
 * runs. (ADR-092 expected the callback to read the account already. It did not:
 * it is pure data, so the read is added here, behind a seam.)
 */
export function createJwtCallback(lookup?: SessionLookup): NonNullable<NonNullable<NextAuthConfig["callbacks"]>["jwt"]> {
  return async ({ token, user, account, trigger, session }) => {
    if (user) {
      // From the ACCOUNT, never from `user.id` — see `googleProfile` above.
      // `user.id` is a fresh UUID per OAuth sign-in, so minting the claim
      // from it made every request for the whole 30-day life of the cookie
      // act as an account that existed only for that one sign-in. This must
      // agree with `recordSignIn`'s reading of the same field, or the gate
      // admits one identity and the session then carries another.
      const subject = account?.providerAccountId?.trim();
      // Fail-closed, and unreachable in practice: `recordSignIn` has already
      // refused a sign-in with no durable subject. Null is Auth.js's "this
      // session is over" signal, so no cookie is issued at all — the one
      // thing that must not happen here is quietly falling back to `user.id`
      // and reviving the bug behind a gate that just passed.
      if (!subject) return null;
      token.userId = subject;
      // Stamped at mint time, so the claim describes where the credential
      // was actually issued rather than where it is being presented.
      token.env = authEnvironment();
      // The first factor is whatever actually authenticated: Google (or dev
      // login standing in for it), or the reviewer account's password
      // (`server/identity/reviewerLogin.ts`, registered only in `server/identity/auth.ts`).
      // Naming the password honestly keeps a password session from ever
      // reading as a Google one. A second factor is added by `update`,
      // never here.
      token.amr = [account?.provider === REVIEWER_PROVIDER_ID ? "password" : "google"];
      delete token.mfaAt;
      delete token.proofExp;
      // Adding a first factor to an account with MFA off asks for a fresh Google
      // sign-in (M62 D6), and a token's own `iat` cannot say when that was:
      // Auth.js re-issues it on every session read.
      token.signedInAt = Date.now();
      // This cookie's own id, which a second-factor proof is minted for: one
      // session's proof upgrades no other, whatever the account.
      token.sid = crypto.randomUUID();
      const state = await lookup?.stateFor(subject);
      // A sign-in can race a close: `recordSignIn` read the account open,
      // the close committed (epoch bumped, credentials revoked), and this
      // read is the first to see it. Stamping the new epoch would mint a
      // session that outlives the close, so a closed account gets no
      // session at all, here at mint time.
      if (state?.closed) return null;
      token.epoch = state?.epoch ?? 0;
      token.mfaRequired = state?.enabled ?? false;
      return token;
    }
    // Returning null is Auth.js's own "this session is over" signal: it
    // clears the session cookie and answers with no session
    // (`@auth/core/lib/actions/session.js` — `sessionStore.clean()`), so a
    // cross-environment token is discarded rather than merely ignored.
    //
    // A token with NO claim fails this too, deliberately. Tokens minted
    // before this shipped are exactly the ones whose origin we cannot
    // establish, so they are the ones the check exists for. The cost is one
    // forced re-sign-in for anyone holding a live session when this
    // deploys; the alternative — trusting an unstamped token — would leave
    // the hole open for the 30-day life of every cookie already issued.
    if (token.env !== authEnvironment()) return null;
    // A cookie minted before sessions carried an id (M62 part 1) is given one here,
    // or every route that binds a proof to it would refuse the session. In both
    // instances: the proxy's re-issues the cookie on the guarded page the person is
    // on (`/account`), so the routes that page calls read the id it stored. A copy
    // minted by an `auth()` that cannot write the cookie lives one request.
    if (token.userId && !token.sid) token.sid = crypto.randomUUID();
    if (!lookup) return token;
    const userId = token.userId as string | undefined;
    if (!userId) return token;
    // Fails closed, on purpose (ADR-092 Consequences): if this read throws, Auth.js
    // reads it as "no session" and, on its own handlers, clears the cookie. A
    // revocation check that fell back to the token's own epoch would let a revoked
    // session through for as long as the database was down.
    const state = await lookup.stateFor(userId);
    // Closed ends the session whatever epoch the token carries, and before
    // the proof below can adopt the current epoch: the session that raced
    // the close holds the new epoch already, and a second-factor proof
    // minted before it must not resurrect one that does not.
    if (state.closed) return null;
    // Checked BEFORE the epoch: the session that just changed a factor bumped the
    // epoch under its own token, and this is how it gets a current one. The proof
    // is for this account and this epoch, so a revoked cookie cannot use it.
    const proved =
      trigger === "update" ? lookup.secondFactorFrom(userId, sidOf(token), session, state.epoch) : null;
    // Single use: a proof is accepted once, so one that leaks inside its two
    // minutes cannot be replayed to stretch the fresh-check window.
    if (proved && proved.expiresAt > ((token.proofExp as number | undefined) ?? 0)) {
      token.proofExp = proved.expiresAt;
      // An `epoch` proof presented no factor, so it neither adds one to `amr` nor
      // restarts the fresh-check clock: chaining it would keep a stolen check fresh.
      if (proved.method !== "epoch") {
        token.amr = [(token.amr as string[] | undefined)?.[0] ?? "google", proved.method];
        token.mfaAt = Date.now();
      }
      token.epoch = state.epoch;
      token.mfaRequired = state.enabled;
      return token;
    }
    // A missing epoch is 0: a token minted before M62 predates the counter, and
    // an account nobody has touched is still at 0, so it keeps working.
    if (((token.epoch as number | undefined) ?? 0) < state.epoch) return null;
    // Before M62 there was one factor, so an unstamped token has passed it.
    token.amr ??= ["google"];
    token.mfaRequired = state.enabled;
    return token;
  };
}

export const authConfig: NextAuthConfig = {
  providers,
  // The session cookie's posture, pinned rather than inherited (Dec 27, 2026
  // review). These are Auth.js's current defaults written out — HttpOnly,
  // SameSite=Lax, host-only (no Domain), path / — because the v1 CSRF
  // reasoning in `server/public-api/route.ts` leans on them, and a library
  // upgrade must not be able to weaken them silently. `secure` is forced on
  // a deployed environment and left to Auth.js's https detection elsewhere,
  // so http localhost development keeps working; the merge in @auth/core
  // skips an `undefined` rather than overwriting the default with it.
  cookies: {
    sessionToken: {
      options: {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        secure: deployEnv() === "production" || deployEnv() === "preview" ? true : undefined,
      },
    },
  },
  // M15: our screens replace Auth.js's default sign-in page. `error` points
  // at the same route so a failed or declined Google grant comes back to a
  // designed screen carrying `?error=<code>` rather than Auth.js's own error
  // page. AuthScreen renders that code as human copy.
  pages: { signIn: "/signin", error: "/signin" },
  callbacks: {
    // Called with `user` exactly once, on sign-in; with the decoded token
    // alone on every subsequent session read, in both runtimes.
    jwt: createJwtCallback(),
    session: ({ session, token }) => {
      // `token.userId` only. The `?? token.sub` fallback that used to sit here
      // was not a safety net but a second copy of the bug: for an OAuth
      // sign-in Auth.js sets `sub` from the same throwaway `user.id`
      // (`lib/actions/callback/index.js:74`), so any token that fell through
      // to it named an account that no longer exists. The claim is always
      // stamped above or no token is issued, which leaves nothing to fall
      // back FOR — and an empty id is caught by every owner-scoped read.
      session.user.id = (token.userId as string | undefined) ?? "";
      // Not a secret: a proof also needs the server's pepper. The route that verifies
      // a factor reads it here to mint the proof for this cookie.
      (session as SessionWithMfa).sid = sidOf(token);
      // What `proxy.ts` reads, since it can read nothing else: the account asks for
      // a second factor and this token has only passed the first.
      (session as SessionWithMfa).mfaPending =
        token.mfaRequired === true && ((token.amr as string[] | undefined)?.length ?? 1) < 2;
      (session as SessionWithMfa).mfaAt = token.mfaAt as number | undefined;
      (session as SessionWithMfa).signedInAt = token.signedInAt as number | undefined;
      // Overrides `sendDefaultPii: false` deliberately (Mitchell, 2026-08-30):
      // this is the one seam every `auth()` call in both runtimes passes
      // through, so it's the single place to attach identity to whatever
      // Sentry client is live for that invocation rather than repeating the
      // call at every route.
      if (session.user.id) {
        Sentry.setUser({ id: session.user.id, email: session.user.email ?? undefined });
      }
      return session;
    },
  },
};
