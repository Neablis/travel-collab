import { eq } from "drizzle-orm";
import { cookies } from "next/headers";
import {
  AvatarKey,
  DistanceUnit,
  PersonColor,
  TimeFormat,
  UserPreferences,
  type UpdateUserPreferences,
} from "@tc/contracts";
import {
  cookiePendingAdmission,
  normalizeCredential,
  redeemAdmission,
  type AdmissionGrant,
  type PendingAdmission,
} from "./admission";
import { closedAtOf } from "./accountClosed";
import { db } from "../db/client";
import { users } from "../db/schema";
import { livePlanVersion } from "../entitlements/planVersions";
import { invalidateAuthor } from "../platform/libraryCache";
import { offerTrial } from "../entitlements/grants";
import { rewardReferrer } from "../entitlements/referrals";
import { isDevLoginEnabled } from "@/lib/devLogin";
import { isReviewerLoginConfigured } from "@/lib/reviewerLogin";
import { REVIEWER_PROVIDER_ID } from "@/lib/reviewerProvider";
import { WELCOME_COOKIE, WELCOME_COOKIE_MAX_AGE_SECONDS, type WelcomeKind } from "@/lib/welcomeCue";
import { SIGNUP_REF_COOKIE, normalizeSignupRef } from "@/lib/signupRef";
import { isBootstrapAdmin } from "@/lib/adminBootstrap";
import { deploymentOrigin } from "@/lib/deploymentOrigin";
import { sendEventForAccount } from "../analytics/sendForAccount";
import { sendEmail } from "../email/send";
import { welcomeEmail } from "../email/templates";

// The Identity module's whole write surface (AGENTS.md module map): a user row
// is created or refreshed on sign-in and nothing else touches it. Identity is
// ordinary CRUD, not event-sourced — ADR-003 scopes the log to planning.
//
// ADR-025: sessions stay JWT-only, so this table is not an Auth.js adapter and
// Auth.js never reads it. It exists so that `actor_id` — already the Auth.js
// user id verbatim — refers to something durable that outlives a token, which
// is what inviting a person requires (M11 link 1).

/** A sign-in payload reduced to the fields we durably keep. */
export type SignInIdentity = {
  id: string;
  email: string | null;
  name: string | null;
  image: string | null;
};

/**
 * The structural subset of Auth.js's `User`/`AdapterUser` that we read.
 *
 * `id` is deliberately ABSENT. Auth.js does supply one, and it is worthless:
 * `getUserAndAccount` overwrites it with a fresh `crypto.randomUUID()` on
 * every OAuth sign-in (`@auth/core@0.41.3`
 * `lib/actions/callback/oauth/callback.js:216-236`). Leaving the field off the
 * type is what makes the mistake this module made for a week — reading the id
 * from here — fail to compile rather than fail in production.
 */
type SignInUser = {
  email?: string | null;
  name?: string | null;
  image?: string | null;
};

/**
 * The structural subset of Auth.js's `Account` that we read: the provider's
 * own subject for this person, and the only stable identifier in the payload.
 *
 * For Google this is `google-<sub>`, namespaced by `googleProfile`; for dev
 * login it is `dev-<username>`, namespaced by the provider itself. Both are
 * therefore already distinct across providers, which is why nothing here
 * branches on `account.provider`.
 */
type SignInAccount = {
  providerAccountId?: string | null;
  // WHICH provider authenticated, not which one the caller claims. Auth.js
  // builds this from the provider that actually handled the request, so it is
  // the only trustworthy way to recognise a dev-login sign-in — a `dev-`
  // prefix on `providerAccountId` is a string anyone can present through
  // Google. See `recordSignIn`'s dev-login branch.
  provider?: string | null;
};

/** What Auth.js hands the `signIn` callback, reduced to what identity needs. */
export type SignInPayload = {
  user?: SignInUser | null;
  account?: SignInAccount | null;
};

function blankToNull(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Pure: what an Auth.js sign-in payload means as durable identity.
 *
 * **The id comes from the ACCOUNT, the profile fields from the USER.** That
 * split is the whole point of taking one payload rather than two arguments:
 * `account.providerAccountId` is the provider's own subject and is the string
 * already stored in `events.actor_id`, `pages.actor_id` and
 * `TripMember.userId`, while `user.id` is a per-sign-in UUID Auth.js mints and
 * discards (see `SignInUser` above, and `googleProfile` in `lib/authConfig`).
 * Reading the id from the user is the 2026-09-05 bug; `SignInUser` has no `id`
 * field so that this cannot be written again.
 *
 * No subject means no identity, and no identity means no row: there is
 * deliberately no fallback to anything else in the payload, because every
 * candidate fallback is exactly the value that caused the incident.
 *
 * Email is lowercased because it is the only field a human will later type to
 * invite someone (link 3), and "Ana@Example.com" inviting "ana@example.com"
 * must not produce two people.
 */
export function normalizeIdentity(payload: SignInPayload | null | undefined): SignInIdentity | null {
  const id = blankToNull(payload?.account?.providerAccountId);
  if (id === null) return null;
  const email = blankToNull(payload?.user?.email);
  return {
    id,
    email: email === null ? null : email.toLowerCase(),
    name: blankToNull(payload?.user?.name),
    image: blankToNull(payload?.user?.image),
  };
}

/**
 * Create the row, or refresh the profile fields on an existing one.
 *
 * Last sign-in wins, including with a null: a provider is fixed per id, so the
 * fields it omits it always omits, and preferring the stored value would make
 * a genuinely cleared Google avatar unclearable.
 *
 * **The plan columns are INSERT-only, and that absence from the `set` list is
 * load-bearing** (M20 link 2). `onConflictDoUpdate` enumerates what a returning
 * sign-in overwrites; adding `planId`/`planVersion` to it would reset a paying
 * account to `free` every time they signed in. The preference columns are
 * absent for the same reason and the same list — see `displayName` above.
 *
 * **The version is read from the file, not left to the column default.** The
 * SQL `DEFAULT 1` is a floor for a row inserted by hand; passing
 * `livePlanVersion("free")` here is what makes the gate box's *"a new account
 * gets v2"* true the day `free@v2` is published.
 *
 * `signupRef` is INSERT-only for the same reason (ADR-079): the channel that
 * brought an account is written when the row is made and never by a later
 * sign-in, a racing one included.
 */
export async function upsertUser(
  identity: SignInIdentity & { signupRef?: string | null },
  now: string = new Date().toISOString(),
): Promise<void> {
  const free = livePlanVersion("free");
  // **The operator bootstrap** (M20 link 7). Nothing in the product sets
  // `is_admin` — granting writes `entitlement_grants`, not this column — so
  // without a configured allowlist the first operator could only be made with a
  // psql session. It only ever PROMOTES: `isAdmin` is absent from the `set`
  // list below unless the id is configured, so an id removed from the variable
  // keeps the bit until somebody takes it away deliberately. Demoting on
  // absence would mean a deploy that forgot the variable locking every operator
  // out of the console.
  const bootstrapAdmin = isBootstrapAdmin(identity.id);
  // The sign-in name is what the library shows when no display name is set,
  // or its owner has not opted in to publishing one (ADR-061 decision 4, M38
  // D2), so a change to it clears the cached library; read
  // first, because the upsert cannot say what it replaced.
  const before = await db.select({ name: users.name }).from(users).where(eq(users.id, identity.id)).limit(1);
  await db
    .insert(users)
    .values({
      ...identity,
      planId: free.planId,
      planVersion: free.version,
      isAdmin: bootstrapAdmin,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: users.id,
      set: {
        email: identity.email,
        name: identity.name,
        image: identity.image,
        updatedAt: now,
        ...(bootstrapAdmin ? { isAdmin: true } : {}),
      },
    });
  // A new account has nothing in the library to rename.
  if (before[0] !== undefined && before[0].name !== identity.name) await invalidateAuthor(identity.id);
}

/**
 * What a user row means as preferences, when there is no user row.
 *
 * Spelled once, here, so the API's answer for a session whose row has gone and
 * the database's own `DEFAULT 'km'` and `DEFAULT '12h'` cannot drift apart.
 * `null` is the DTO's "unset" for the two settable fields; `distanceUnit` and
 * `timeFormat` have no unset state, which is why their columns are
 * `not null default …` rather than nullable.
 */
const PREFERENCE_DEFAULTS: UserPreferences = {
  displayName: null,
  homeAirport: null,
  distanceUnit: DistanceUnit.enum.km,
  timeFormat: TimeFormat.enum["12h"],
  avatar: null,
  color: null,
  publicDisplayName: false,
  dismissedPublishOffers: [],
};

type UserRow = typeof users.$inferSelect;

/**
 * The read boundary: a stored row becomes a `UserPreferences`, the same shape
 * `savedDays.fromRow` uses and for the same reason.
 *
 * `distance_unit` is `text().$type<DistanceUnit>()`, and `$type` is a
 * COMPILE-TIME cast on Drizzle's side — it describes what the write path
 * intends, never what the bytes are. Handing `row.distanceUnit` straight into
 * the DTO would let any string in the column out as a typed contract value, and
 * the readers of it (`kmLabel`) branch on exactly two. A row holding anything
 * else falls back to the default rather than failing the read: unlike a saved
 * day, a preference nobody can parse has an obviously correct substitute, and
 * refusing to render the whole account over it would be the wrong trade. It is
 * LOGGED, never silent.
 *
 * `display_name` and `home_airport` are re-validated for the same reason — the
 * columns are plain `text`, so a row written before the contract's bounds
 * existed (or by hand) can hold a 500-character name or "San Francisco".
 * A value the contract refuses reads back as unset, which is what the account
 * settings Sheet can actually offer to fix.
 */
function toPreferences(row: UserRow): UserPreferences {
  const parsed = UserPreferences.safeParse({
    displayName: row.displayName,
    homeAirport: row.homeAirport,
    distanceUnit: row.distanceUnit,
    timeFormat: row.timeFormat,
    avatar: row.avatar,
    color: row.color,
    publicDisplayName: row.publicDisplayName,
    dismissedPublishOffers: row.dismissedPublishOffers,
  });
  if (parsed.success) return parsed.data;
  console.error("users preference columns failed UserPreferences parse", {
    userId: row.id,
    issues: parsed.error.issues,
  });
  return {
    displayName: UserPreferences.shape.displayName.safeParse(row.displayName).data ?? null,
    homeAirport: UserPreferences.shape.homeAirport.safeParse(row.homeAirport).data ?? null,
    distanceUnit: DistanceUnit.safeParse(row.distanceUnit).data ?? PREFERENCE_DEFAULTS.distanceUnit,
    timeFormat: TimeFormat.safeParse(row.timeFormat).data ?? PREFERENCE_DEFAULTS.timeFormat,
    avatar: AvatarKey.safeParse(row.avatar).data ?? null,
    color: PersonColor.safeParse(row.color).data ?? null,
    publicDisplayName: row.publicDisplayName,
    dismissedPublishOffers: UserPreferences.shape.dismissedPublishOffers.safeParse(row.dismissedPublishOffers).data ?? [],
  };
}

/**
 * This person's preferences, or the storage defaults.
 *
 * **A missing row is not an error here.** Sessions are JWT-only (ADR-025), so a
 * token outlives the row it was minted from — a database restored from before
 * the account existed, or a row removed by hand, leaves a perfectly valid
 * session pointing at nothing. Throwing would turn that into a 500 on every
 * authenticated page rather than an account that shows its defaults, and the
 * defaults are what a brand-new row would have said anyway.
 */
export async function readPreferences(userId: string): Promise<UserPreferences> {
  const rows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  return rows[0] === undefined ? PREFERENCE_DEFAULTS : toPreferences(rows[0]);
}

/**
 * Apply a partial update and answer with the whole of what is now stored.
 *
 * The patch's two states are kept apart all the way down, which is the reason
 * `UpdateUserPreferences` is not a `Partial<>` of an optional-field schema: an
 * ABSENT key is left alone, an explicit `null` clears the column. `in` is the
 * test, not truthiness — `?? undefined` would silently turn "clear my name"
 * into "leave my name", the one bug this shape exists to make impossible.
 *
 * `null` for no such row, the idiom every owner-scoped write in `savedDays`
 * already uses. It must NOT quietly insert one: the sign-in callback is the
 * Identity module's only creator of rows (`upsertUser`), and a settings PATCH
 * minting an account would be a second door into that with none of the
 * admission gate behind it (M11a).
 */
export async function writePreferences(
  userId: string,
  patch: UpdateUserPreferences,
  now: string = new Date().toISOString(),
): Promise<UserPreferences | null> {
  // The display name is the library's name for this person (ADR-061 decision
  // 4) once they opt in (M38 D2); only a real change to either clears the
  // cached library.
  const before =
    "displayName" in patch || "publicDisplayName" in patch
      ? await db
          .select({ displayName: users.displayName, publicDisplayName: users.publicDisplayName })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1)
      : [];
  const updated = await db
    .update(users)
    .set({
      ...("displayName" in patch ? { displayName: patch.displayName } : {}),
      ...("homeAirport" in patch ? { homeAirport: patch.homeAirport } : {}),
      ...("distanceUnit" in patch ? { distanceUnit: patch.distanceUnit } : {}),
      ...("timeFormat" in patch ? { timeFormat: patch.timeFormat } : {}),
      ...("avatar" in patch ? { avatar: patch.avatar } : {}),
      ...("color" in patch ? { color: patch.color } : {}),
      ...("publicDisplayName" in patch ? { publicDisplayName: patch.publicDisplayName } : {}),
      ...(patch.dismissedPublishOffers !== undefined ? { dismissedPublishOffers: patch.dismissedPublishOffers } : {}),
      updatedAt: now,
    })
    .where(eq(users.id, userId))
    .returning();
  if (updated[0] === undefined) return null;
  if (
    before[0] !== undefined &&
    (before[0].displayName !== updated[0].displayName ||
      before[0].publicDisplayName !== updated[0].publicDisplayName)
  )
    await invalidateAuthor(userId);
  return toPreferences(updated[0]);
}

/**
 * How to address this person to someone else: the name they chose over the
 * provider's, and their address. For outgoing mail (an invite's sender line
 * and Reply-To); `null` fields for a session whose row has gone, same
 * tolerance as `readPreferences`.
 */
export async function readContact(userId: string): Promise<{ name: string | null; email: string | null }> {
  const rows = await db
    .select({ displayName: users.displayName, name: users.name, email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const row = rows[0];
  return { name: row?.displayName ?? row?.name ?? null, email: row?.email ?? null };
}

/**
 * Has this person been here before?
 *
 * Asked BEFORE the upsert, because after it the answer is always yes:
 * `upsertUser` is a bare `onConflictDoUpdate` with no `RETURNING` and cannot
 * say whether the row it left behind is one it just created. Do not try to
 * infer admission from the upsert.
 */
async function hasUserRow(id: string): Promise<boolean> {
  const found = await db.select({ id: users.id }).from(users).where(eq(users.id, id)).limit(1);
  return found.length > 0;
}

// `closedAtOf` (accountClosed.ts) is asked before the upsert, for
// `hasUserRow`'s reason and one more: a closed account must be refused
// before anything refreshes its row, so a Google sign-in can neither
// reactivate it nor quietly update it (2026-12-12 decision 3; restoring
// is support's act).

/** The `caesura_ref` cookie as `recordSignIn` sees it: a seam, like `PendingAdmission`, so the integration suite needs no request. */
export type SignupRefJar = {
  read(): Promise<string | null>;
  clear(): Promise<void>;
};

/** The real cookie jar; mutable in the Auth.js route handler, as `cookiePendingAdmission` explains. */
export function cookieSignupRef(): SignupRefJar {
  return {
    async read() {
      return (await cookies()).get(SIGNUP_REF_COOKIE)?.value ?? null;
    },
    async clear() {
      (await cookies()).delete({ name: SIGNUP_REF_COOKIE, path: "/" });
    },
  };
}

/** The `tc_welcome` cue as `recordSignIn` sets it: a seam, like `SignupRefJar`. */
export type WelcomeJar = {
  cue(kind: WelcomeKind): Promise<void>;
};

/**
 * The real cookie jar (mutable here, as `cookiePendingAdmission` explains).
 *
 * Not httpOnly, because the page's own script reads it and spends it. It says
 * only that a sign-in just happened, so it carries no `secure` either: nothing
 * in it is worth guarding.
 */
export function cookieWelcome(): WelcomeJar {
  return {
    async cue(kind) {
      (await cookies()).set(WELCOME_COOKIE, kind, {
        path: "/",
        sameSite: "lax",
        maxAge: WELCOME_COOKIE_MAX_AGE_SECONDS,
      });
    },
  };
}

/**
 * Auth.js `signIn` callback. Wired in `server/identity/auth.ts`; deliberately fail-closed
 * on every path, because the point of the table is that no session can exist
 * for a person who has no row. A payload with no id is refused (`false` → the
 * designed `/signup?error=` screen), and a database failure propagates rather
 * than being swallowed into a session with no durable identity behind it.
 *
 * The return type is still `boolean | string` (ADR-025 amendment 2026-08-30),
 * but since signup opened (ADR-063) no path returns a refusal string: a
 * brand-new account is admitted whether or not it presented a code. A code
 * that IS claimable is still claimed, so who-invited-whom is still recorded
 * and the referral reward below still fires.
 *
 * An existing row is admission, full stop, with no credential consumed — a
 * returning user never spends a code they still hold.
 *
 * The `pending_admission` cookie is cleared unconditionally, before either
 * answer is returned: an admission credential must not outlive the sign-in that
 * used it, and that includes a sign-in that turned out not to need it.
 *
 * A brand-new account also takes the `caesura_ref` channel (ADR-079), and that
 * cookie is cleared once copied. A returning account's is neither read nor
 * cleared: it changes nothing here.
 *
 * Last, an admitted sign-in cues the welcome moment (M54 decision 19): `signin`,
 * or `signup` when this sign-in made the account.
 */
export async function recordSignIn(
  payload: SignInPayload,
  pending: PendingAdmission = cookiePendingAdmission(),
  signupRefJar: SignupRefJar = cookieSignupRef(),
  welcome: WelcomeJar = cookieWelcome(),
): Promise<boolean | string> {
  // Refused here means refused before the gate is consulted and before any row
  // exists — including a payload carrying no account, which after 2026-09-05
  // is the shape that must never be admitted rather than quietly given an id.
  const identity = normalizeIdentity(payload);
  if (identity === null) return false;

  // A closed account stays closed (2026-12-12 decision 3). Refused before
  // the gate, the upsert and every side effect below, whatever provider
  // presented it, so signing in again neither recreates nor reactivates
  // it; restoring one is support's act, by email. The pending credential
  // is still cleared: it must not outlive this attempt either.
  if ((await closedAtOf(identity.id)) !== null) {
    await pending.clear();
    return false;
  }

  const returning = await hasUserRow(identity.id);
  // DEV LOGIN IS ITS OWN ADMISSION, and claims no code. The invite gate
  // existed to control who reaches a real deployment; dev login cannot reach one. `isDevLoginEnabled()`
  // requires AUTH_DEV_LOGIN=true AND the deployment environment !== "production", and the
  // platform sets that itself (APP_ENV / VERCEL_ENV), so production cannot satisfy it however the opt-in
  // was scoped — the provider is not even registered there
  // (`lib/authConfig.ts`). Requiring an invite code on top of that gated a door
  // that is already locked, and locked out every fresh dev user on preview and
  // on a new local database: reported 2026-09-07, "i cant log in, sign in with
  // dev login errors because i dont have a invite code".
  //
  // BOTH conditions, in the repo's fail-closed idiom (`isDemoDataResetEnabled`,
  // `matchesSuperCode`): the environment must allow dev login, and the sign-in
  // must have come THROUGH the dev-login provider. Keying on `identity.id`
  // starting with `dev-` would be the bug — that string arrives from the
  // provider's subject and a Google account could carry it.
  //
  // THE ONE OPT-OUT. Dev-login sign-ins skip the code entirely, so without
  // this a browser test could never prove a code is claimed through the real
  // cookie round trip — and dev login is the only way a browser test can mint
  // an identity the app has never seen. `m11a-invite-gate.spec.ts` relies on
  // it to prove who-invited-whom is still recorded now that signup is open
  // (ADR-063). Set in `playwright.config.ts` beside `INVITE_SUPER_CODE`,
  // nowhere else: a human never sets it, and a deployment never should.
  const gateAppliesAnyway = process.env.DEV_LOGIN_HONOURS_INVITE_GATE === "true";
  const viaDevLogin =
    isDevLoginEnabled() && payload?.account?.provider === "dev-login" && !gateAppliesAnyway;
  // THE REVIEWER LOGIN IS ITS OWN ADMISSION TOO (2026-12-12 decision 11).
  // The password and allowlist were checked in `server/identity/reviewerLogin.ts`
  // before Auth.js called this callback, so there is no invite code to claim
  // (claiming one would credit a referrer for an operator-provisioned
  // account), and below it takes no trial and no welcome email: Premium is
  // granted deliberately by the operator, and the first sign-in is the
  // operator provisioning the account, not the reviewer arriving. Both
  // conditions, as with dev login: configured on this deployment, and
  // through the reviewer provider itself.
  const viaReviewerLogin =
    isReviewerLoginConfigured() && payload?.account?.provider === REVIEWER_PROVIDER_ID;
  // Read ONCE into a local, because two things need it and the jar is cleared
  // below: the gate redeems it, and — if a single-use code is what admitted a
  // brand-new account — M20 link 8 has to know which code, to reward whoever
  // minted it. Reading it twice would mean reading it after `clear()`, which
  // is the same bug as not reading it at all but harder to see.
  //
  // Not read at all on the two paths that never consult it (a returning user,
  // dev login), so neither pays for a cookie read it has no use for.
  const presented = returning || viaDevLogin || viaReviewerLogin ? null : await pending.read();
  const outcome = returning
    ? ({ admitted: true, via: "returning-user" } as const)
    : viaDevLogin
      ? ({ admitted: true, via: "dev-login" } as const)
      : viaReviewerLogin
        ? ({ admitted: true, via: "reviewer-login" } as const)
        : await redeemAdmission(presented, identity.id);
  // OPEN SIGNUP (ADR-063). A refusal no longer keeps anyone out — it only
  // means nothing was claimed, so nobody is credited. Missing, unknown and
  // already-spent codes all land here.
  const via: AdmissionGrant = outcome.admitted ? outcome.via : "open-signup";

  // After the decision and before either answer, so a refusal cannot leave the
  // rejected credential behind to be replayed by the next sign-in attempt. Not
  // in a `finally`: a database failure above must propagate as itself rather
  // than be masked by whatever this throws.
  await pending.clear();

  // Re-validated, not trusted: the cookie is the browser's to edit. Cleared
  // after the row exists, so a failed insert leaves it for the next attempt.
  const signupRef = returning || viaReviewerLogin ? null : normalizeSignupRef(await signupRefJar.read());
  await upsertUser({ ...identity, signupRef });
  if (!returning) await signupRefJar.clear();
  // The copy Umami holds of the first touch (ADR-094 decision 6): the value just
  // stored, so `users.signup_ref` stays the record (null when direct) and the
  // event says `direct`, as identity does, so Umami's breakdown by ref has a
  // bucket for it. After the row exists, so a failed insert sends nothing.
  if (!returning && !viaReviewerLogin) {
    sendEventForAccount({ name: "signup", data: { ref: signupRef ?? "direct" } }, identity.id);
  }
  // **The one-week `plus` trial, offered exactly once ever** (M20 link 2,
  // Mitchell 2026-09-13). Only for an account that had no row before this
  // sign-in — `returning` was read above, before `upsertUser` created one.
  //
  // `offerTrial` is idempotent regardless: it asks whether this account has
  // EVER held a trial, and a partial unique index refuses a second one even
  // under a race. The `returning` guard is what keeps the common path — every
  // sign-in by every existing account — from doing a pointless read.
  //
  // **Never fatal.** A failure here means one account silently starts without
  // its trial, which an admin grant can fix. Letting it throw would mean the
  // account cannot sign in at all, which nothing can fix from the outside. It
  // is logged loudly rather than swallowed: a trial that stops being issued is
  // a retention bug that would otherwise show up as a support ticket months
  // later.
  if (!returning && !viaReviewerLogin) {
    try {
      await offerTrial(identity.id);
    } catch (error) {
      console.error("entitlements: signup trial was not issued", { userId: identity.id, error });
    }
    // **The referral reward** (M20 link 8): *someone I invited got an account*.
    // Only for a genuinely new account, and only when a single-use code was
    // what admitted them — `via` is the gate's own answer, so a super code, a
    // trip invite, dev login and open signup each earn nobody anything, which
    // is correct: none of them was somebody's referral.
    //
    // **After admission, never in its path.** A reward that failed must not
    // stop someone getting an account. M11a decides who reaches the product;
    // this decides what their inviter earns, and keeping them separate is why
    // `rewardReferrer` reports its refusals rather than throwing them.
    if (via === "invite-code") {
      try {
        const code = normalizeCredential(presented);
        if (code !== null) await rewardReferrer(code, identity.id);
      } catch (error) {
        console.error("entitlements: referral reward was not issued", {
          userId: identity.id,
          error,
        });
      }
    }
    // **The welcome email**, once, for the same "no row before this sign-in"
    // reason as the trial above. There is no "confirm your address" step:
    // every way in hands us an address its provider already verified (Google),
    // or one we built ourselves (dev login). `sendEmail` never throws and
    // does nothing without RESEND_API_KEY, so like the reward it can cost a
    // sign-in some latency but never the sign-in itself.
    if (identity.email !== null) {
      await sendEmail(welcomeEmail({ to: identity.email, name: identity.name, appUrl: deploymentOrigin() }));
    }
  }
  // **Never fatal**, like the trial: a moment that cannot be cued costs a
  // flourish, and a throw here would cost the sign-in.
  try {
    await welcome.cue(returning ? "signin" : "signup");
  } catch {
    // Nothing to tell anyone: the person is signed in, only unwelcomed.
  }
  return true;
}
