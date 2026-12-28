import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import type {
  ApiScope,
  ApiTokenRevokedReason,
  AvatarKey,
  BatchableCommand,
  DateScope,
  DistanceUnit,
  GrantSource,
  PlanId,
  Origin,
  PersonColor,
  ReportReason,
  ReportStatus,
  ReportTargetKind,
  SavedDayAuthorKind,
  SavedDayVisibility,
  SavedNotebookVisibility,
  TimeFormat,
  SavedStop,
  SubscriptionStatus,
  TripDetail,
  TripMember,
  PageContent,
  PageContext,
  PageKind,
  ChatLink,
  ChatMessageKind,
} from "@tc/contracts";

// M11 link 1 (ADR-025). Identity is an ordinary CRUD module (AGENTS.md module
// map), not event-sourced — ADR-003 scopes the log to planning. The only
// writer is the Auth.js sign-in callback via `server/identity/users.ts`.
//
// `id` is the Auth.js user id verbatim: Google's `sub`, or `dev-<username>`
// from the dev-login provider. That is already the exact string stored in
// `events.actor_id`, `pages.actor_id` and `TripMember.userId`, so adding this
// table changed no column type anywhere — which is the point of keeping JWT
// sessions rather than moving Auth.js onto a database adapter (ADR-025).
export const users = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email"),
  name: text("name"),
  image: text("image"),
  // M17: the preference columns. Separate from `name`/`email`/`image` above,
  // which the sign-in callback overwrites from the OAuth provider on EVERY
  // sign-in — `upsertUser`'s `onConflictDoUpdate` enumerates its `set` list by
  // hand, so these three are absent from it and a name someone typed is not
  // clobbered the next time they sign in with Google. That absence is the
  // whole reason `display_name` is its own column rather than a reuse of
  // `name`; `users.int.test.ts` writes one and runs `recordSignIn` over it.
  displayName: text("display_name"),
  // Uppercase IATA, validated at the route (UserPreferences), never resolved:
  // no airport dataset ships with the app.
  homeAirport: text("home_airport"),
  // Defaulted in the DATABASE, not in the reader: `UserPreferences` has no
  // unset state for this field, so a row must always carry one and no caller
  // ever picks a fallback. `$type` is a compile-time cast only — the read
  // boundary in `server/identity/users.ts` parses it, same as `savedDays.fromRow`.
  distanceUnit: text("distance_unit").$type<DistanceUnit>().notNull().default("km"),
  // Same shape and reasoning as `distance_unit`: no unset state, so the
  // database holds the default ("12h", the design's clock) and every existing
  // row reads as it did before the setting existed.
  timeFormat: text("time_format").$type<TimeFormat>().notNull().default("12h"),
  // M38: the persona. Keys into `AvatarKey` / `PersonColor`, re-validated at
  // the read boundary like the columns above (`$type` is a compile-time cast).
  // Like them, absent from `upsertUser`'s `set` list, so sign-in never clobbers
  // a choice. `public_display_name` gates whether a public page may print
  // `display_name` (M38 D2); off until the person opts in.
  avatar: text("avatar").$type<AvatarKey>(),
  color: text("color").$type<PersonColor>(),
  publicDisplayName: boolean("public_display_name").notNull().default(false),
  // M50 decision 7: trips whose publish-as-a-Playbook offer this person
  // dismissed. A column beside the other preferences rather than a table: it
  // is read with them, and nothing asks "who dismissed this trip".
  dismissedPublishOffers: text("dismissed_publish_offers").array().notNull().default(sql`'{}'::text[]`),
  // M20 link 2 — WHAT THIS ACCOUNT HOLDS. The Entitlements module's second
  // store (ADR-045 rule 1): the committed plan file says what a plan *is*,
  // these two columns say which one this account *has*.
  //
  // Two columns rather than one composite string because Phase 6's console
  // groups by plan ("accounts per plan") and a `LIKE 'premium@%'` is not a
  // grouping. `planVersionRefOf` composes the `PlanVersionRef` the contracts
  // schema validates; nothing stores the composed form.
  //
  // **`plan_version` is a reference that must resolve or fail loudly**
  // (ADR-045 rule 3) — never a silent fall back to the newest entry and never
  // an empty entitlement set. A pinned version whose entry was deleted is the
  // one failure mode the committed-file move introduced, which is why
  // published entries are append-only and never removed.
  planId: text("plan_id").$type<PlanId>().notNull().default("free"),
  // The SQL default is a floor for a row inserted by hand or by a migration,
  // NOT the mechanism. `upsertUser` passes `livePlanVersion("free")`
  // explicitly on insert, which is what makes *"a new account gets v2"* true
  // once v2 is published — a column default frozen at `1` would hand every
  // future signup v1 forever.
  planVersion: integer("plan_version").notNull().default(1),
  // The operator bit. There is no global role concept in this product and this
  // is deliberately not one: it is a single boolean gating an operator tool,
  // not the first rung of a permission ladder. Per-trip roles stay `TripRole`.
  isAdmin: boolean("is_admin").notNull().default(false),
  // **The Stripe mode of the subscription that confers `plan_id`** (ADR-076
  // §3), `true` when the account falls back to `free`. Written only by the
  // webhook, in the same statement as `plan_id` and `plan_version`. What the
  // account may do does not read it; the tier panel does, so a plan held from
  // a test-mode checkout counts as no tier's holder.
  planLivemode: boolean("plan_livemode").notNull().default(true),
  // **The admin's Stripe test-mode switch** (ADR-076 §6). On, this account's
  // new checkouts and its portal use the test pair, so a test card confers a
  // plan. That makes it a free-plan switch, so it is **server-only**: written
  // and read by `server/billing/testMode.ts` behind `requireAdminApi`, and in
  // no payload, session or page props the account itself can read.
  stripeTestMode: boolean("stripe_test_mode").notNull().default(false),
  // **The channel that first brought this account** (ADR-079): the
  // `caesura_ref` cookie's value, written once when `recordSignIn` creates the
  // row and never after. Null is a direct signup, or one that came before
  // attribution existed.
  signupRef: text("signup_ref"),
  // **M62 (ADR-092): when a second factor was turned on**, null while it is off.
  // The proxy cannot read this row, so `authConfig`'s `jwt` callback copies "is it
  // set" onto the token as `mfaRequired`; the epoch below is what makes a stale
  // copy refusable. Absent from `upsertUser`'s `set` list like the other settings.
  mfaEnabledAt: timestamp("mfa_enabled_at", { withTimezone: true, mode: "date" }),
  // **The revocation counter** (ADR-092 §4). Goes up on every factor change,
  // turn-off, code regeneration and operator reset; a token minted under a lower
  // number is refused. An integer in the row, never a claim in the token alone:
  // a token cannot revoke itself.
  securityEpoch: integer("security_epoch").notNull().default(0),
  // **When the account was closed** (2026-12-12 decision 3), null while it is
  // open. Closing is a flag, not a deletion: the row and everything it owns
  // are retained, access ends (sign-in refused in `recordSignIn`, sessions
  // cut off by the epoch bump that accompanies it, tokens and grants
  // revoked), and restoring is support's act, never a sign-in's. Absent from
  // `upsertUser`'s `set` list like the settings above, so a Google sign-in
  // cannot clear it even if it reached the upsert. Erasure, where the law
  // requires it, is a separate support process by email; nothing sweeps or
  // purges on this column.
  closedAt: timestamp("closed_at", { withTimezone: true, mode: "date" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
});

// **M62 (ADR-092): second factors** — passkeys and authenticator apps, owned
// through `users.id` with no foreign key (ADR-025). Not event-sourced: Invariant 1
// scopes the log to planning.
export const userFactors = pgTable(
  "user_factors",
  {
    id: uuid("id").primaryKey(),
    userId: text("user_id").notNull(),
    kind: text("kind").$type<"passkey" | "totp">().notNull(),
    // What the person called it; the only way they will tell two apart.
    name: text("name").notNull(),
    // Passkeys: the WebAuthn credential id (base64url), its COSE public key
    // (base64url) and signature counter. Null on a TOTP row.
    credentialId: text("credential_id"),
    publicKey: text("public_key"),
    counter: integer("counter"),
    transports: text("transports").array(),
    // TOTP: the secret, sealed under `MFA_SECRET_KEY` (`server/secrets/sealed.ts`)
    // because verifying a code needs it back. Null on a passkey row.
    sealedSecret: text("sealed_secret"),
    // TOTP: the last accepted time step, so a code works once.
    lastUsedStep: integer("last_used_step"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [
    index("user_factors_user").on(t.userId),
    // A credential id names one authenticator, whoever's account it is on.
    uniqueIndex("user_factors_credential").on(t.credentialId),
  ],
);

// **M62: one-time recovery codes**, stored as `keyedDigest(code)` like every
// other secret here, never in plaintext. Reissuing deletes the old set.
export const userRecoveryCodes = pgTable(
  "user_recovery_codes",
  {
    id: uuid("id").primaryKey(),
    userId: text("user_id").notNull(),
    codeHash: text("code_hash").notNull(),
    keyVersion: text("key_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    // Set when the code is spent; the row stays so "how many are left" is a count.
    usedAt: timestamp("used_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [
    index("user_recovery_codes_user").on(t.userId),
    // The lookup key: two rows sharing a digest would make "which code was
    // this" unanswerable, so a collision fails loudly.
    uniqueIndex("user_recovery_codes_hash").on(t.codeHash),
  ],
);

// **M62 (D13): wrong code attempts**, one row per failure; the limiter counts
// the rows inside its window. Nothing sweeps it: old rows cost nothing to ignore.
export const mfaAttempts = pgTable(
  "mfa_attempts",
  {
    id: uuid("id").primaryKey(),
    userId: text("user_id").notNull(),
    at: timestamp("at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [index("mfa_attempts_user_at").on(t.userId, t.at)],
);

// **Reviewer password login attempts** (2026-12-12 decision 11): one row per
// attempt against the single allowlisted reviewer account, success, failure
// and lockout alike. The rows are both the rate limiter's memory (five
// failures inside fifteen minutes lock the path, `server/identity/reviewerLogin.ts`)
// and the audit trail. No submitted address and never the password: the
// account is one configured address, so the outcome, the internal reason and
// the source address are the whole record. Growth is bounded by the limiter
// itself, not by a sweeper: failure rows are capped at five per fifteen
// minutes by the lockout and locked rows are capped per lock episode
// (`MAX_LOCKED_AUDIT_ROWS`), so hammering the route cannot flood the table.
// The composite index serves the limiter's one query, latest failures first.
export const reviewerLoginAttempts = pgTable(
  "reviewer_login_attempts",
  {
    id: uuid("id").primaryKey(),
    at: timestamp("at", { withTimezone: true, mode: "date" }).notNull(),
    // `success` | `failure` | `locked`, checked by the writer's type.
    outcome: text("outcome").notNull(),
    // Internal reason (`ok`, `bad-password`, `not-allowlisted`, ...). Never
    // shown to the caller, whose every refusal is the same generic error.
    reason: text("reason").notNull(),
    ip: text("ip"),
  },
  (t) => [index("reviewer_login_attempts_outcome_at").on(t.outcome, t.at)],
);

// **M62 (D15): operator resets**, the audit trail of the one recovery past the
// codes. Written by part 6; the table lands with the rest of the model.
export const mfaResets = pgTable(
  "mfa_resets",
  {
    id: uuid("id").primaryKey(),
    userId: text("user_id").notNull(),
    // The `users.id` of the operator who did it.
    operatorId: text("operator_id").notNull(),
    reason: text("reason").notNull(),
    // What the operator attests they checked with the account's email owner.
    emailConfirmation: text("email_confirmation").notNull(),
    at: timestamp("at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [index("mfa_resets_user").on(t.userId)],
);

// **Who holds what they did not buy** (M20 link 2, ADR-045 rule 1).
//
// Trials, referral rewards, founder grants and admin comps are not four
// features. They are ONE time-bounded grant with four values in `source`,
// resolved by one function — the collapse M20's *The shape* rests on, and the
// whole reason the milestone is small enough to be one.
//
// **A grant pins a version and never restates what it grants** (ADR-045 rule
// 1). `plan_id` + `plan_version` is the pin; the entitlements come from that
// entry in the committed file. Storing the list here too would let the two
// disagree, and the stored copy would win silently.
//
// **No foreign keys**, per the schema's standing convention — every user
// reference in this file is a bare `text` upheld at the sign-in seam
// (ADR-025), and this table follows it rather than introducing the repo's
// first FK.
//
// **Not event-sourced.** Invariant 1 scopes the log to planning; this is
// Identity-adjacent CRUD with audit fields, the same reasoning ADR-003 and
// ADR-029 applied.
//
// **NOTHING MAY DELETE OR SWEEP THIS TABLE.** The trial is one time ever per
// account (Mitchell, 2026-09-13) and eligibility asks *"has this account EVER
// held a trial grant"* — a question only the row can answer, read with
// `expires_at` and `revoked_at` ignored. A cleanup job that removes expired
// rows hands a second trial to everyone who ever had one, and it looks like
// generosity rather than a bug. `grants.retention.test.ts` fails if one is
// added.
export const entitlementGrants = pgTable(
  "entitlement_grants",
  {
    id: uuid("id").primaryKey(),
    // A `users.id`, on the same no-foreign-key terms as `events.actor_id`.
    userId: text("user_id").notNull(),
    planId: text("plan_id").$type<PlanId>().notNull(),
    planVersion: integer("plan_version").notNull(),
    source: text("source").$type<GrantSource>().notNull(),
    // Who did it, when a person did. Null for `trial` (issued by signup) and
    // `referral` (issued by a redemption) — there is no operator behind either,
    // and naming one would be a lie in an audit column.
    grantedBy: text("granted_by"),
    // Why, in the operator's words. Link 7: grant *"with an expiry and a
    // reason"* — a comp nobody can explain six months later is a billing
    // dispute with no evidence.
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    // Null is PERMANENT, which is what a founder grant is. Expiry is resolved
    // on read, never swept: the gate box requires the next request after
    // expiry to be refused with *"nothing revoked by hand and no job run"*.
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    revokedBy: text("revoked_by"),
  },
  (t) => [
    // Every read is "this account's grants", and there is exactly one.
    index("entitlement_grants_user").on(t.userId),
    // **The one-time-ever trial, made true by construction.** An application
    // read-then-write can race two concurrent sign-ins into two trials; a
    // partial unique index cannot. The insert is `ON CONFLICT DO NOTHING`, so
    // the second attempt is a no-op rather than an error — a returning account
    // simply does not get another week.
    //
    // Partial on `source`, so the other three sources are unconstrained: an
    // account may hold many admin comps and many referral rewards.
    uniqueIndex("entitlement_grants_one_trial_ever")
      .on(t.userId)
      .where(sql`${t.source} = 'trial'`),
    // Phase 6's console counts *accounts per active grant source*, which scans
    // by source and filters on the two lifecycle columns.
    index("entitlement_grants_source").on(t.source),
  ],
);

// **Scoped account API tokens** (M22 Phase 1, the 2026-09-16 design).
//
// Shaped on `trip_shares`, which is the closest structural precedent — a bearer
// credential with a lifecycle — but it **breaks with that precedent on one
// thing, deliberately: the secret is hashed.** `trip_invites` and `trip_shares`
// store their tokens in plaintext and say exactly why (*"the owner's invite list
// has to be able to re-show a link they already handed out"*). That
// justification does not transfer. An API token is shown once at creation and
// never again, so nothing needs to re-show it, so nothing needs to store it.
//
// **A keyed HMAC rather than bcrypt/argon2/scrypt, and that is not a shortcut**
// (ADR-083 §2, `server/secrets/keyedDigest.ts`). The secret is 256 bits of
// CSPRNG output; there is no low-entropy space to brute-force, so a deliberately
// slow KDF buys nothing and costs real latency on EVERY API request. Rows minted
// before migration 0069 hold a scrypt digest instead, and 0069 revoked every one
// of them (`revoked_reason = 'storage-changed'`).
//
// **EXPIRY AND REVOCATION ARE RESOLVED ON READ AND NEVER SWEPT** — the
// `entitlement_grants` rule, for a second reason of its own here: an expired
// token is REFUSED, not deleted, so its owner can still see what lapsed and
// revoke what they meant to. A cleanup job would erase the evidence a person
// needs in order to understand why their integration stopped.
// `apiTokens.retention.test.ts` fails if one is added.
//
// **NOTHING HERE CACHES AN ENTITLEMENT.** Whether the owner may use a token is
// resolved per request from the database, never from this row and never from a
// JWT (M20's third rule) — a downgrade must bite before a token refreshes, and a
// token lives for months. There is deliberately no `plan_id` column.
export const apiTokens = pgTable(
  "api_tokens",
  {
    id: uuid("id").primaryKey(),
    // A `users.id`, on the same no-foreign-key terms as every other table here
    // (ADR-025). Do not introduce this repo's first foreign key.
    ownerId: text("owner_id").notNull(),
    // What the person called it. The only way they will tell two apart later.
    name: text("name").notNull(),
    // `keyedDigest(secret)`: HMAC-SHA256 under a key derived from
    // `API_TOKEN_PEPPER`, hex. The lookup key — one indexed equality select, the
    // same cost as the invite lookup.
    tokenHash: text("token_hash").notNull(),
    // `keyedDigest`'s key version: which pepper `token_hash` was made under, so
    // a rotation can tell which rows still need `API_TOKEN_PEPPER_PREVIOUS`.
    // `scrypt` on every row written before 0069.
    keyVersion: text("key_version").notNull(),
    // The first 8 characters of the secret (`tc_7Fq2xR9a`), for the list UI.
    // Display only: far too short to narrow a 256-bit secret.
    prefix: text("prefix").notNull(),
    // Parsed through `ApiScope` on read — a `text[]` column is not a guarantee.
    scopes: text("scopes").array().$type<ApiScope[]>().notNull(),
    // Null means ACCOUNT-WIDE and follows membership live, including trips
    // created after the token was. A list confines the token to those ids —
    // and only while the owner still holds the role each endpoint demands,
    // because the role gate is the unchanged one a session already passes.
    tripIds: uuid("trip_ids").array(),
    // `mode: "date"`, not `"string"` — the newer-table convention (KI-53).
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    // **Coarse to five minutes, on purpose** (Decision 7). Writing a row on
    // every authenticated read is a write on a read path; the only question
    // anyone asks of this column is "was this used today".
    lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: "date" }),
    // **`notNull`, because expiry is mandatory and capped at 365 days**
    // (Decision 13). There is no "never expires" and no null to mean it.
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    // Who cut it off: `owner` from the token list, `storage-changed` from
    // migration 0069. Null on a live token, and on a token revoked before 0069
    // recorded a reason.
    revokedReason: text("revoked_reason").$type<ApiTokenRevokedReason>(),
  },
  (t) => [
    // A reason belongs to a revocation, so a live row cannot carry one.
    check(
      "api_tokens_revoked_reason",
      sql`${t.revokedReason} is null or (${t.revokedAt} is not null and ${t.revokedReason} in ('owner', 'storage-changed'))`,
    ),
    // The verify path: one equality select per authenticated request. Unique,
    // because two rows sharing a hash would make "which token was this"
    // unanswerable — and a collision here is a bug, not a coincidence.
    uniqueIndex("api_tokens_hash").on(t.tokenHash),
    // The list path: "this account's tokens", which is every other read.
    index("api_tokens_owner").on(t.ownerId),
  ],
);

// **The OAuth server's storage** (M55, ADR-083 §1).
//
// Four tables, owned through `users.id` with **no foreign keys** (ADR-025), and
// like `api_tokens` **nothing here is swept**: expiry, revocation and a grant's
// state are resolved on read, so a refused secret can always say why. Every
// secret is stored as `keyedDigest(secret)`, never in plaintext, and each digest
// has a unique index: it is the lookup key, and two rows sharing one would make
// "which secret was this" unanswerable.
//
// Not event-sourced: Invariant 1 scopes the log to planning, and this is
// Identity-adjacent CRUD with audit fields, as `api_tokens` is.

// A client that asked to use the consent page. **Registration is open** (D7):
// anyone can create one, so nothing in this row is trusted, and the consent page
// shows `client_name` as the client's own claim.
export const oauthClients = pgTable(
  "oauth_clients",
  {
    id: uuid("id").primaryKey(),
    // Self-declared. Shown as a claim, never as an identity.
    clientName: text("client_name").notNull(),
    // Matched exactly, as strings, at authorize and at token exchange.
    redirectUris: text("redirect_uris").array().notNull(),
    // `dcr` registered through `/api/oauth/register`; `cimd` was fetched from
    // its client metadata document, whose URL is the protocol `client_id`.
    kind: text("kind").$type<"dcr" | "cimd">().notNull(),
    cimdUrl: text("cimd_url"),
    // A hash of the IP that registered it, for the per-IP registration limit.
    // Null for a `cimd` client, which nobody registered.
    registeredIpHash: text("registered_ip_hash"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    // Null until its first grant. A `dcr` client still null 24 hours after
    // `created_at` has expired: refused on read, never deleted.
    firstUsedAt: timestamp("first_used_at", { withTimezone: true, mode: "date" }),
    // The logo a Personal Agent's document named, as of the last Allow, so
    // Account → Connected apps shows it without fetching anything.
    logoUri: text("logo_uri"),
  },
  (t) => [
    check("oauth_clients_kind", sql`${t.kind} in ('dcr', 'cimd')`),
    check("oauth_clients_cimd_url", sql`(${t.kind} = 'cimd') = (${t.cimdUrl} is not null)`),
    // One row per metadata document, so a second fetch updates rather than forks.
    uniqueIndex("oauth_clients_cimd_url").on(t.cimdUrl),
  ],
);

// One person's consent to one client. Revoking it ends every code and token
// issued under it, on read.
export const oauthGrants = pgTable(
  "oauth_grants",
  {
    id: uuid("id").primaryKey(),
    // A `users.id`, on the same no-foreign-key terms as `api_tokens.owner_id`.
    ownerId: text("owner_id").notNull(),
    // An `oauth_clients.id`.
    clientId: uuid("client_id").notNull(),
    // A snapshot at consent, so a "via <client>" label outlives the client row.
    clientName: text("client_name").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    // What the person consented to. Parsed on read: a `text[]` is not a guarantee.
    scopes: text("scopes").array().notNull(),
    // The default RFC 8707 audience for tokens this grant mints: the resource
    // the sign-in named, else the domain for a Personal Agent and
    // `<origin>/api/mcp` for any other client that named none.
    resource: text("resource").notNull(),
    // Poppy 1.0 §4.5: the grant covers every resource this server serves, not
    // just `resource`. Only a Personal Agent that named no resource at sign-in
    // gets one; every other grant stays single-resource, so a compromised
    // connector refresh token cannot mint a domain token.
    coversAllResources: boolean("covers_all_resources").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    // Coarse to five minutes, as `api_tokens.last_used_at`.
    lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: "date" }),
    // `created_at` + 365 days. No refresh outlives it.
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    // `owner` disconnected it; `client` is the app revoking its own refresh token
    // (RFC 7009); `code-reuse` and `refresh-reuse` are the server
    // cutting off a grant whose secret was presented twice (ADR-083 §4).
    revokedReason: text("revoked_reason").$type<"owner" | "client" | "code-reuse" | "refresh-reuse">(),
    // How the client authenticated at the token endpoint when this was allowed:
    // `private_key_jwt` is a Personal Agent (Poppy 4.1). Stored on the grant, not
    // read from the client's document or a cache, so a public client's refresh and
    // revoke never depend on fetching that document, and a Personal Agent's grant
    // stays one when its document later changes. Grants made before it are `none`.
    tokenEndpointAuthMethod: text("token_endpoint_auth_method").$type<"none" | "private_key_jwt">().notNull().default("none"),
  },
  (t) => [
    check("oauth_grants_auth_method", sql`${t.tokenEndpointAuthMethod} in ('none', 'private_key_jwt')`),
    check(
      "oauth_grants_revoked_reason",
      sql`${t.revokedReason} is null or (${t.revokedAt} is not null and ${t.revokedReason} in ('owner', 'client', 'code-reuse', 'refresh-reuse'))`,
    ),
    // Account → Security → Connected apps lists one person's grants.
    index("oauth_grants_owner").on(t.ownerId),
    // A client's first grant is what keeps it from expiring.
    index("oauth_grants_client").on(t.clientId),
  ],
);

// An authorization code (`tcc_`): one minute, single use. A second use revokes
// its grant.
export const oauthCodes = pgTable(
  "oauth_codes",
  {
    id: uuid("id").primaryKey(),
    codeHash: text("code_hash").notNull(),
    // `keyedDigest`'s key version, as `api_tokens.key_version`.
    keyVersion: text("key_version").notNull(),
    // An `oauth_grants.id`.
    grantId: uuid("grant_id").notNull(),
    // The PKCE S256 challenge the authorize request carried.
    codeChallenge: text("code_challenge").notNull(),
    // Must equal the token request's `redirect_uri` exactly.
    redirectUri: text("redirect_uri").notNull(),
    // The RFC 8707 audience the authorize request named, or null when it
    // named none: a token request naming any other is refused (ADR-083
    // amendment C); a null code binds to no resource.
    resource: text("resource"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    // Set by the one exchange that succeeds; a code seen again is reuse.
    usedAt: timestamp("used_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [uniqueIndex("oauth_codes_hash").on(t.codeHash), index("oauth_codes_grant").on(t.grantId)],
);

// Access tokens (`tco_`, one hour) and refresh tokens (`tcr_`, rotated on every
// use). The grant's state is read with the token's on every use.
export const oauthTokens = pgTable(
  "oauth_tokens",
  {
    id: uuid("id").primaryKey(),
    tokenHash: text("token_hash").notNull(),
    // `keyedDigest`'s key version, as `api_tokens.key_version`.
    keyVersion: text("key_version").notNull(),
    // An `oauth_grants.id`.
    grantId: uuid("grant_id").notNull(),
    kind: text("kind").$type<"access" | "refresh">().notNull(),
    // The RFC 8707 audience this access token was issued for, so a grant that
    // covers every resource (Poppy 1.0 §4.5) can mint a domain token and an
    // MCP token from one sign-in and each still works at its own endpoint
    // only. Null on refresh tokens, which are not audience-bound, and on
    // access tokens minted before this column, which read as their grant's.
    resource: text("resource"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
    // A refresh token's successor was issued; presented again, it is reuse.
    rotatedAt: timestamp("rotated_at", { withTimezone: true, mode: "date" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [
    check("oauth_tokens_kind", sql`${t.kind} in ('access', 'refresh')`),
    uniqueIndex("oauth_tokens_hash").on(t.tokenHash),
    index("oauth_tokens_grant").on(t.grantId),
  ],
);

// **`Idempotency-Key` reservations for `v1` writes that opt in** (ADR-051).
//
// Keyed by the USER, not the token, so two of one person's tokens share a key
// space and two people's keys never collide. The row is written BEFORE the
// handler runs (`INSERT … ON CONFLICT DO NOTHING`), which is what stops two
// concurrent requests with one key both running; `completed_at` null means in
// flight. A 5xx deletes the row, so only answers the caller should see again are
// kept. Rows older than 24 hours are treated as absent and overwritten on the
// next use of the key — there is no sweep.
export const apiIdempotencyKeys = pgTable(
  "api_idempotency_keys",
  {
    // A `users.id`, on the same no-foreign-key terms as `api_tokens.owner_id`
    // (ADR-025).
    userId: text("user_id").notNull(),
    key: text("key").notNull(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    // sha256 of the parsed body's canonical JSON, hex.
    requestHash: text("request_hash").notNull(),
    statusCode: integer("status_code"),
    response: jsonb("response"),
    // The start of the current attempt: the 24-hour expiry and the in-flight
    // lease are both measured from it.
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] })],
);

export const events = pgTable(
  "events",
  {
    globalSeq: bigserial("global_seq", { mode: "number" }).primaryKey(),
    streamId: uuid("stream_id").notNull(),
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    version: integer("version").notNull(),
    payload: jsonb("payload").notNull(),
    // Refers to `users.id` (ADR-025), deliberately with no database foreign
    // key. The log carries actors that are not people — `pages.actor_id` is
    // 'system' for lazily seeded default pages — plus every row written in the
    // eight milestones before the table existed; and a FK here would put an
    // Identity write on the planning-command path, the ADR-003 boundary smell.
    // The reference is upheld at the single seam that mints an actor id
    // instead: sign-in writes the user row before a session exists, so every
    // actor id derived from a session already has one (users.int.test.ts).
    actorId: text("actor_id").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "string" }).notNull(),
    batchId: uuid("batch_id").notNull(),
    origin: jsonb("origin").$type<Origin>().notNull(),
  },
  (t) => [
    uniqueIndex("events_stream_seq").on(t.streamId, t.seq),
    // The operator console's reads by actor (M36 D6): *Last active* for one
    // page of the accounts table, and the account page's edits a day and six
    // newest events. Without it each was a sequential scan of the whole log.
    // Migration 0040, whose header says how it locks.
    index("events_actor_occurred").on(t.actorId, t.occurredAt),
  ],
);

// One row per client unit of work the command pipeline has applied to a trip,
// keyed by the id the client minted for it (ADR-066, KI-5). Written in the same
// transaction as the unit's events, so "this key is here" and "this unit's
// events are on the stream" are one fact. The primary key is the guarantee: two
// requests carrying the same unit, from a page and from its unload flush, cannot
// both commit. Not a projection. Nothing is rebuilt from it, and losing it only
// loses de-duplication of a retry.
export const commandReceipts = pgTable(
  "command_receipts",
  {
    tripId: uuid("trip_id").notNull(),
    key: text("key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.tripId, t.key] })],
);

export const tripSummaries = pgTable("trip_summaries", {
  tripId: uuid("trip_id").primaryKey(),
  name: text("name").notNull(),
  members: jsonb("members").$type<TripMember[]>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  status: text("status").notNull().default("active"),
  // KI-034: `YYYY-MM-DD`, copied from `TripStartDateSet`; null = undated.
  // `text`, not `date`: the stored event is validated by shape only, and a
  // `date` column would refuse a shape-valid, calendar-invalid string that
  // history is allowed to hold (see `TripDateInput` in the contract). ISO
  // dates sort correctly as text.
  startDate: text("start_date"),
}, (t) => [
  // Every list of "my trips" (Home, `/api/trips`, `/api/v1/trips`, the
  // assistant) asks `members @> '[{"userId": …}]'` — the projection's half of
  // `visibleTripIds` in `projections.ts`. Without this it was a sequential scan
  // of every trip on the instance per request. `jsonb_path_ops` because
  // containment is the only operator anything applies to this column, and it
  // builds a smaller index than the default `jsonb_ops`.
  index("trip_summaries_members").using("gin", t.members.op("jsonb_path_ops")),
]);

export const tripDetails = pgTable("trip_details", {
  tripId: uuid("trip_id").primaryKey(),
  // `$type<T>()` IS A CAST, NOT A GUARANTEE (KI-2026-09-05-r). Drizzle applies
  // no runtime check: it relabels `unknown` as `TripDetail` for the compiler
  // and nothing else, so a `doc` written by an older version of the contract —
  // or by hand — is typed `TripDetail` while satisfying none of it. Reading
  // this column is therefore only safe through `getTripDetail`, which parses,
  // or `getStoredTripMembers`, which parses each member of a doc that failed
  // that parse (KI-2026-10-28-c); a `db.select().from(tripDetails)` written
  // anywhere else re-opens the hole.
  // The same caveat applies to every `$type` in this file.
  doc: jsonb("doc").$type<TripDetail>().notNull(),
});

export const pages = pgTable(
  "pages",
  {
    id: uuid("id").primaryKey(),
    tripId: uuid("trip_id").notNull(),
    title: text("title").notNull(),
    context: jsonb("context").$type<PageContext>().notNull(),
    content: jsonb("content").$type<PageContent>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
    // 'system' for the lazily seeded default pages below; otherwise a
    // `users.id`, on the same terms as `events.actor_id` above.
    actorId: text("actor_id").notNull(),
    // Which default notebook this page is the trip's seed of (`Page.seedKey`),
    // or null. Projected from `PageCreated` like every other field here, and
    // never moved by an edit: a renamed seed is still that seed (2026-09-27).
    seedKey: text("seed_key"),
    // `Page.kind`: "overview" on the trip's Overview, null on every other page
    // (M43 decision 2). Projected beside `seedKey`, whose kind it is
    // (`pageKindOf`), so it moves wherever the Overview's key moves.
    kind: text("kind").$type<PageKind>(),
  },
  (t) => [
    index("pages_trip").on(t.tripId),
    // KI-6: `listPages` seeds a trip's default pages when it sees zero rows.
    // Two concurrent first visits both observe zero rows, so the check alone
    // is not atomic — this partial unique index is what actually makes the
    // seed idempotent (the loser's INSERT ... ON CONFLICT DO NOTHING is a
    // no-op). One page per default per trip, by KEY: it replaced
    // `pages_system_seed_unique` (trip, title) on 2026-09-27, so any notebook
    // may take any title, a seed's included, and two may share one.
    uniqueIndex("pages_seed_key_unique")
      .on(t.tripId, t.seedKey)
      .where(sql`${t.seedKey} is not null`),
    // One Overview per trip, as data rather than as every writer's care.
    uniqueIndex("pages_overview_unique")
      .on(t.tripId)
      .where(sql`${t.kind} = 'overview'`),
  ],
);

// ── Access & Membership (M11 link 3) ─────────────────────────────────────────
//
// Ordinary CRUD with audit fields, exactly as the AGENTS.md module map says:
// this module owns invites, roles and revocation and knows nothing about what a
// trip contains. It is NOT event-sourced — ADR-003 scopes the log to planning,
// and the mirror-image of that boundary is what keeps these two tables out of
// the event store rather than inventing `MemberAdded` planning events.
//
// The OWNER is deliberately not a row here. It is derived from the log's
// `TripCreated.createdBy` (`TripState.members`), which is what already makes
// every trip written in the eight milestones before this table existed work
// unchanged, with no backfill. `server/access/members.ts` merges the two.
export const tripMemberships = pgTable(
  "trip_memberships",
  {
    tripId: uuid("trip_id").notNull(),
    // A `users.id`, on the same no-foreign-key terms as `events.actor_id`
    // (ADR-025): the reference is upheld at the sign-in seam, and accepting an
    // invite requires a session, so every row here has a user row behind it.
    userId: text("user_id").notNull(),
    role: text("role").notNull(),
    invitedBy: text("invited_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tripId, t.userId] }),
    index("trip_memberships_user").on(t.userId),
  ],
);

export const tripInvites = pgTable(
  "trip_invites",
  {
    id: uuid("id").primaryKey(),
    tripId: uuid("trip_id").notNull(),
    email: text("email"),
    role: text("role").notNull(),
    // The bearer credential (ADR-026). Stored as issued, not hashed, because
    // the owner's invite list has to be able to re-show a link they already
    // handed out; the only route that returns it requires `owner`.
    token: text("token").notNull(),
    status: text("status").notNull().default("pending"),
    invitedBy: text("invited_by").notNull(),
    // `mode: "date"`, not `"string"` — see the note above `savedDays` (KI-53).
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    acceptedBy: text("accepted_by"),
    acceptedAt: timestamp("accepted_at", { withTimezone: true, mode: "date" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    // Whether the person who accepts will be travelling (travellers spec D3).
    // Defaults true so every invite written before the column reads as it
    // always did (D2); `acceptInvite` turns a false into a `trip_travellers` row.
    travelling: boolean("travelling").notNull().default(true),
  },
  (t) => [
    uniqueIndex("trip_invites_token").on(t.token),
    index("trip_invites_trip").on(t.tripId),
  ],
);

// Who on a trip is travelling (travellers spec D1). A separate table rather
// than a column on `trip_memberships`, because the owner has no membership row
// and can be not travelling too (D5). A MISSING row means travelling (D2): no
// backfill, so no live total moves on deploy. Keyed by user, not by membership,
// so `removeMember` and `revokeInvite` delete it explicitly — a re-invite
// starts from the new invite's choice.
export const tripTravellers = pgTable(
  "trip_travellers",
  {
    tripId: uuid("trip_id").notNull(),
    // A `users.id`, on the same no-foreign-key terms as `trip_memberships`.
    userId: text("user_id").notNull(),
    travelling: boolean("travelling").notNull(),
    updatedBy: text("updated_by").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.tripId, t.userId] })],
);

// Named travellers with no account ("Baby", "Grandma") — trip guests. Access
// CRUD, counted as heads at read time (extends ADR-065's model: D1's
// `trip_travellers` is per-user; a guest has no user id to key by, so it gets
// its own table). A MISSING row is not a state: guests are opt-in, so there
// is no D2 default to preserve the way members have. `guestId` is generated
// in code (`addGuest`), never client-chosen, on this repo's terms for uuids.
// `linkedUserId` claims the record when the person signs up — link/unlink is an
// owner-or-self-claim operation, not a membership. `removeGuest` deletes the
// row only: historical `participants` picks referencing the guest id stay,
// like a departed member's.
export const tripGuests = pgTable(
  "trip_guests",
  {
    tripId: uuid("trip_id").notNull(),
    guestId: text("guest_id").notNull(),
    name: text("name").notNull(),
    travelling: boolean("travelling").notNull().default(true),
    linkedUserId: text("linked_user_id"),
    createdBy: text("created_by").notNull(),
    // `mode: "date"`, not `"string"` — the newer-table convention (KI-53).
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [primaryKey({ columns: [t.tripId, t.guestId] })],
);

// The events poll's `accessRev` (travellers spec D11, W5): one counter per
// trip, bumped inside every transaction that changes who is on the trip, their
// role, whether they travel, or the pending invites. A counter rather than
// `max(updated_at)` over the Access tables, because revoking and removing
// DELETE rows and a max over the survivors cannot see a deletion. One primary
// key read on a poll that runs every 2s. No row means nothing has changed yet.
export const tripAccessRevs = pgTable("trip_access_revs", {
  tripId: uuid("trip_id").primaryKey(),
  rev: integer("rev").notNull(),
});

// A trip's chat (M46, ADR-073): ordinary CRUD beside the event log, never in
// it. Keyed by trip id with no foreign key, on `trip_covers`' terms: a deleted
// trip keeps its messages, so a restore brings the conversation back.
//
// The whole row is settled here so later parts change no column: `link_*` is
// D3's optional day or stop, or since the M46 walk a notebook or a person (an
// id, never repaired when the target goes; text, because a person's is);
// `deleted_*` is D6's soft delete by the author or the owner; `hidden_at` is an
// admin's hide from a report. A row is never deleted.
export const tripMessages = pgTable(
  "trip_messages",
  {
    id: uuid("id").primaryKey(),
    tripId: uuid("trip_id").notNull(),
    // A `users.id`, on the same no-foreign-key terms as `trip_memberships`.
    authorId: text("author_id").notNull(),
    // M52 (ADR-073's 2026-10-23 amendment): who wrote it, and on an assistant
    // message the member whose `@assistant` it answers.
    kind: text("kind").$type<ChatMessageKind>().notNull().default("member"),
    requestedBy: text("requested_by"),
    // On an assistant message, the member's message it answers and the
    // `trip_suggestions` row its turn stored, so the thread can pair a reply
    // with its question and put the asker's card under it. No foreign keys, as
    // above: a message is never deleted, and neither is a suggestion.
    replyTo: uuid("reply_to"),
    suggestionId: uuid("suggestion_id"),
    // On a member's message, that it was an `@assistant` (M52, migration 0064),
    // so the thread can show everyone a reply is on its way.
    asksAssistant: boolean("asks_assistant").notNull().default(false),
    body: text("body").notNull(),
    linkKind: text("link_kind").$type<ChatLink["kind"]>(),
    linkId: text("link_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    editedAt: timestamp("edited_at", { withTimezone: true, mode: "date" }),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    deletedBy: text("deleted_by"),
    hiddenAt: timestamp("hidden_at", { withTimezone: true, mode: "date" }),
    // The poster's key for the send that stored it (`PostChatMessage.clientKey`,
    // KI-2026-10-14-a); null for a send without one and for the app's and the
    // assistant's own lines.
    clientKey: uuid("client_key"),
  },
  (t) => [
    // A send is stored once (KI-2026-10-14-a, after ADR-066): a retry under the
    // same key loses here and is answered with this row. Per poster, so one
    // member's key can never reach, or answer with, another's message.
    uniqueIndex("trip_messages_client_key")
      .on(t.tripId, t.authorId, t.clientKey)
      .where(sql`${t.clientKey} is not null`),
    // The page read and the unread count both walk one trip's messages by time,
    // and both order — or compare a cursor — on `(created_at, id)`, so `id` is
    // in the key: a trip's newest page is then read straight off the index with
    // no sort. One index for both rather than a partial one for the unread
    // count (`deleted_at is null and hidden_at is null`): removed messages are
    // a sliver of any conversation, so a partial index would be this one again.
    index("trip_messages_trip_created_id").on(t.tripId, t.createdAt, t.id),
    check("trip_messages_link_kind", sql`${t.linkKind} in ('day', 'stop', 'notebook', 'person')`),
    check("trip_messages_link_whole", sql`(${t.linkKind} is null) = (${t.linkId} is null)`),
    check("trip_messages_kind", sql`${t.kind} in ('member', 'assistant', 'system')`),
  ],
);

// A poll's votes (M58 decision 8, ADR-088 §8): ordinary CRUD beside the event
// log, never in it. A vote is not a change to the plan, so it is not in
// History and a revert cannot undo it. `poll_id` is the `pollId` param of a
// `poll` widget in one of the trip's pages, with no foreign key (the page is a
// projection); `server/polls/votes.ts` is the sole writer and checks it
// against the trip's pages. One row per person per poll, changed in place
// until the poll closes. Keyed by trip as well as poll, so a poll id that
// turns up on a second trip (a pasted widget) is a poll of its own there and
// never overwrites a vote on the first. `option_ids` are the option ids the
// widget stores, kept as text so a removed option's vote just stops counting.
export const pollVotes = pgTable(
  "poll_votes",
  {
    pollId: uuid("poll_id").notNull(),
    tripId: uuid("trip_id").notNull(),
    // A `users.id`, on the same no-foreign-key terms as `trip_memberships`.
    userId: text("user_id").notNull(),
    optionIds: jsonb("option_ids").$type<string[]>().notNull(),
    votedAt: timestamp("voted_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [uniqueIndex("poll_votes_trip_poll_user").on(t.tripId, t.pollId, t.userId)],
);

// A poll an editor closed by hand. Its own table rather than a column on the
// votes, because a poll with no votes can be closed too. A closing date is a
// param of the widget and needs no row.
export const pollCloses = pgTable(
  "poll_closes",
  {
    pollId: uuid("poll_id").notNull(),
    tripId: uuid("trip_id").notNull(),
    closedBy: text("closed_by").notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.tripId, t.pollId] })],
);

// Each person's read cursor on a trip's chat (M46 D5): the newest message they
// have seen, as its `(created_at, id)`, the order the conversation is listed
// in. The time alone would count a second message stamped the same
// millisecond as read. Unread is computed from this at read time.
export const tripChatReads = pgTable(
  "trip_chat_reads",
  {
    tripId: uuid("trip_id").notNull(),
    userId: text("user_id").notNull(),
    lastReadAt: timestamp("last_read_at", { withTimezone: true, mode: "date" }).notNull(),
    lastReadId: uuid("last_read_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.tripId, t.userId] })],
);

// The events poll's `chatRev` (ADR-073 §2), on `trip_access_revs`' model: a
// counter bumped in the transaction of every chat write, because a soft delete
// or an edit moves nothing a `max(created_at)` could see.
export const tripChatRevs = pgTable("trip_chat_revs", {
  tripId: uuid("trip_id").primaryKey(),
  rev: integer("rev").notNull(),
});

// Who has a trip open (M46 D7, ADR-073 §6): each member's last poll of the
// trip, written at most once per heartbeat by `server/presence/presence.ts`.
// No foreign key, on `trip_travellers`' terms. A removed member's row is left
// behind: the served ids are filtered to current members, so it is never read.
export const tripPresence = pgTable(
  "trip_presence",
  {
    tripId: uuid("trip_id").notNull(),
    userId: text("user_id").notNull(),
    seenAt: timestamp("seen_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.tripId, t.userId] })],
);

// The columns a cover row has in `trip_covers` and `saved_day_covers` alike
// (M37, M49): a function, so each table gets its own column builders.
const coverColumns = () => ({
  source: text("source").$type<"unsplash" | "url">().notNull().default("unsplash"),
  unsplashId: text("unsplash_id"),
  urlRaw: text("url_raw"),
  urlRegular: text("url_regular"),
  urlSmall: text("url_small"),
  photographerName: text("photographer_name"),
  photographerUrl: text("photographer_url"),
  photoPageUrl: text("photo_page_url"),
  url: text("url"),
  alt: text("alt"),
  creditName: text("credit_name"),
  creditUrl: text("credit_url"),
  position: integer("position").notNull().default(50),
});

/** Each source's required columns present, a credit link only with a name, and `position` in 0–100. */
function coverChecks(table: string, t: { [K in keyof ReturnType<typeof coverColumns>]: AnyPgColumn }) {
  const unsplash = [t.unsplashId, t.urlRaw, t.urlRegular, t.urlSmall, t.photographerName, t.photographerUrl, t.photoPageUrl];
  return [
    check(
      `${table}_source`,
      sql`(${t.source} = 'unsplash' and ${sql.join(unsplash.map((c) => sql`${c} is not null`), sql` and `)}) or (${t.source} = 'url' and ${t.url} is not null)`,
    ),
    check(`${table}_credit`, sql`${t.creditUrl} is null or ${t.creditName} is not null`),
    check(`${table}_position`, sql`${t.position} between 0 and 100`),
  ];
}

// A trip's cover photo (M37 D1): one row per trip, set and cleared by an
// editor through `server/library/tripCovers.ts`. Ordinary CRUD, NOT a projection — a
// cover is a decoration, not a plan fact, so it is never an event and
// `rebuildProjections` never touches it.
//
// **No foreign key**, on `trip_travellers`' terms, and here it is not only
// precedent: the only table keyed by trip id is `trip_summaries`, a projection
// that a rebuild deletes and re-inserts, so `ON DELETE CASCADE` to it would
// wipe every cover on every rebuild. A soft-deleted trip keeps its cover, so a
// restore brings it back. The images are hotlinked, never copied (D3); the
// credit is stored with them so no page asks Unsplash for it (D2).
//
// Since M49 (ADR-081) a row is one of two sources, as `TripCover` is: the
// Unsplash columns, or a referenced `url` with an optional credit. The columns
// are nullable so either fits, and `coverColumns`' check holds each row to
// its own. `position` frames it vertically, 0–100.
export const tripCovers = pgTable(
  "trip_covers",
  {
    tripId: uuid("trip_id").primaryKey(),
    ...coverColumns(),
    // A `users.id`, on the same no-foreign-key terms as `trip_memberships`.
    setBy: text("set_by").notNull(),
    setAt: timestamp("set_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => coverChecks("trip_covers", t),
);

// Pinned read-only shares (M11 link 4, ADR-027). `seq` is the pin: the read
// replays the trip's first `seq` events instead of serving the materialized
// `trip_details` projection, which is what makes a link keep showing the trip
// as it was when it was created. Immutable once written — re-pinning is a new
// row, so a link already handed out can never change under the person holding
// it.
export const tripShares = pgTable(
  "trip_shares",
  {
    id: uuid("id").primaryKey(),
    tripId: uuid("trip_id").notNull(),
    token: text("token").notNull(),
    seq: integer("seq").notNull(),
    createdBy: text("created_by").notNull(),
    // `mode: "date"`, not `"string"` — see the note above `savedDays` (KI-53).
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [uniqueIndex("trip_shares_token").on(t.token), index("trip_shares_trip").on(t.tripId)],
);

// A public notebook (M58, ADR-088): a revocable link to one LIVE page. CRUD with
// audit fields, **never an event**, so undo, revert and a history replay can
// never bring a revoked link back. `revoked_at` is set once and never cleared:
// publishing again inserts a new row with a new token.
//
// No foreign key to `pages` or the trip, on `trip_shares`' terms: both are
// projections that rebuild by delete-and-insert. Deleting the page or the trip
// revokes its rows from the projection (`applyPageEvents`, `applyTripEvents`).
export const pageShares = pgTable(
  "page_shares",
  {
    id: uuid("id").primaryKey(),
    pageId: uuid("page_id").notNull(),
    tripId: uuid("trip_id").notNull(),
    token: text("token").notNull(),
    createdBy: text("created_by").notNull(),
    // `mode: "date"`, as `trip_shares` (KI-53).
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [
    uniqueIndex("page_shares_token").on(t.token),
    index("page_shares_trip").on(t.tripId),
    uniqueIndex("page_shares_page_live").on(t.pageId).where(sql`${t.revokedAt} is null`),
  ],
);

// Named snapshots (M40 D4): a label on a position in a trip's log. CRUD with
// audit fields, **never an event** — a snapshot occupies no `seq`, and the only
// way one reaches the trip is a restore, which is `RevertToState { toSeq: seq }`
// through the pipeline. `server/snapshots/` is the sole writer.
//
// **No foreign key to the trip**, on `trip_covers`' terms and for its reason:
// the only table keyed by trip id is `trip_summaries`, a projection
// `rebuildProjections` deletes and re-inserts, so `ON DELETE CASCADE` to it
// would wipe every snapshot on every rebuild (invariant 2). A trip is only
// ever soft-deleted, and a restored trip keeps its snapshots.
// `snapshots.int.test.ts` rebuilds and counts them.
//
// `created_by` is a `users.id` on ADR-025's no-foreign-key terms.
export const tripSnapshots = pgTable(
  "trip_snapshots",
  {
    id: uuid("id").primaryKey(),
    tripId: uuid("trip_id").notNull(),
    seq: integer("seq").notNull(),
    name: text("name").notNull(),
    createdBy: text("created_by").notNull(),
    // `mode: "date"` — see the note above `savedDays` (KI-53).
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [
    // The list reads a trip's snapshots newest first, and the cap counts them.
    index("trip_snapshots_trip_created").on(t.tripId, t.createdAt),
    check("trip_snapshots_name_length", sql`char_length(${t.name}) between 1 and 80`),
    check("trip_snapshots_seq_positive", sql`${t.seq} > 0`),
  ],
);

// Suggestions (ADR-064): a `suggester`'s board edits, held for an editor or the
// owner to accept or dismiss one change at a time. CRUD with audit fields, and
// **never planning state** — nothing here is on the trip's stream, and the only
// way a row reaches the trip is `executeTripCommandBatch` replaying its
// `commands` as the reviewer. `server/suggestions/` is the sole writer.
//
// `author_id` / `resolved_by` are `users.id`s on ADR-025's no-foreign-key terms.
// The one foreign key is within the module: a change cannot outlive the
// suggestion it was sent in. `base_seq` is the head the units were dry-run
// against (spec W4) — a record, not a precondition; accepting sets no
// `expectedSeq` (W10).
export const tripSuggestions = pgTable(
  "trip_suggestions",
  {
    id: uuid("id").primaryKey(),
    tripId: uuid("trip_id").notNull(),
    authorId: text("author_id").notNull(),
    note: text("note"),
    baseSeq: integer("base_seq").notNull(),
    // `mode: "date"` — see the note above `savedDays` (KI-53).
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    // `'assistant'` when the asking editor's assistant turn stored it (ADR-067
    // decision 2); null for one a person sent. No CHECK: like `status` below,
    // the contract's enum is what a row is parsed against on the way out.
    via: text("via"),
    // The one member who may accept it, and dismiss it beside the owner: the
    // asker of the chat's `@assistant` turn that stored it (ADR-067's
    // 2026-10-23 amendment). Null keeps the old rule, any editor.
    requestedBy: text("requested_by"),
    // The assistant turn that stored it (M57, ADR-085): an `ai_usage.id`, so a
    // later accept joins to the turn. Null for one a person sent, and for rows
    // written before 0072. No foreign key (ADR-025).
    turnId: uuid("turn_id"),
  },
  // No index on `trip_id`: every read goes through the changes table below.
);

// One change = one optimistic-queue unit (spec W1). `trip_id` is repeated from
// the suggestion so the list and the poll's revision read one table on the
// `(trip_id, status, created_at)` index — `openAt` is `status = 'pending' and
// created_at >= <expiry>`, and the poll runs it every two seconds per open
// tab, so the range bound is in the key rather than filtered off the heap. `depends_on` holds the ids of earlier changes of
// the same suggestion (W9); `position` is the unit's index in the draft.
// `suggestion_id` is indexed for the cascade walk, which reads a suggestion's
// changes by it, and for the foreign key's own cascade on delete.
export const tripSuggestionChanges = pgTable(
  "trip_suggestion_changes",
  {
    id: uuid("id").primaryKey(),
    suggestionId: uuid("suggestion_id")
      .notNull()
      .references(() => tripSuggestions.id, { onDelete: "cascade" }),
    tripId: uuid("trip_id").notNull(),
    position: integer("position").notNull(),
    commands: jsonb("commands").$type<BatchableCommand[]>().notNull(),
    description: text("description").notNull(),
    dependsOn: jsonb("depends_on").$type<string[]>().notNull(),
    status: text("status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    resolvedBy: text("resolved_by"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [
    index("trip_suggestion_changes_trip_status_created").on(t.tripId, t.status, t.createdAt),
    index("trip_suggestion_changes_suggestion").on(t.suggestionId),
  ],
);

// Saved parts (M11 link 6, ADR-029). A personal library of reusable day
// fragments — CRUD, owned by a person rather than by a trip, and not
// event-sourced (ADR-003 scopes the log to planning).
//
// `stops` is a jsonb array rather than a child table: a saved day is a
// value, copied in and copied out whole, never queried into. `source_trip_name`
// is a snapshot at save time, on the same terms as a trip's lineage (ADR-028) —
// the credit has to survive the source being renamed or deleted.
//
// The Access-module timestamps (here, `trip_invites`, `trip_shares`) are
// `mode: "date"` where the older tables are `mode: "string"`. `mode: "string"`
// hands the write path back exactly the ISO string it was given while the read
// path gets Postgres's own rendering ("2026-01-01 00:00:00+00"), so the same
// field had two shapes depending on whether you had just written the row —
// KI-53. `mode: "date"` makes the column a `Date` on both sides and each
// module's `toDto` does the one `.toISOString()` at the DTO boundary, so the
// shape is decided in one place instead of by which path you came in on. This
// is a client-side mapping only: the column stays `timestamptz` and no
// migration is involved.
export const savedDays = pgTable(
  "saved_days",
  {
    id: uuid("id").primaryKey(),
    // A `users.id`, on the same no-foreign-key terms as `events.actor_id`
    // (ADR-025).
    ownerId: text("owner_id").notNull(),
    name: text("name").notNull(),
    // `$type` is a compile-time cast, NOT a runtime check — it says what the
    // write path intends and nothing about what the bytes are. The runtime
    // guarantee lives at the read boundary instead: `savedDays.ts`'s `fromRow`
    // parses this column with `SavedStop.array()` on every read, so a row
    // written before the contract moved is dropped-and-logged rather than
    // trusted (KI-71). Do not add a caller that reads `row.stops` directly.
    stops: jsonb("stops").$type<SavedStop[]>().notNull(),
    // **How many days this sequence spans** (M23, ADR-048 decision 2).
    //
    // `1` by default, and the default is the whole migration: every row written
    // before M23 is a one-day playbook, which is exactly what it has always
    // been. NOT NULL DEFAULT 1 is metadata-only in modern Postgres, so this
    // lands on the existing rows with no rewrite and no backfill step.
    //
    // **Its own column rather than `max(stops[].dayIndex) + 1`, and Discover is
    // the reason that settles it.** The length filter ("1 / 2-3 / 4-6 / 7+
    // days", Mitchell 2026-09-19) is a real SQL predicate here, alongside
    // `cities` and the season months. Derived, it could only be applied in
    // application code over the truncated 200-row candidate window — which is
    // exactly how the budget band's sibling chips came to count a different set
    // from the page below them (KI-2026-08-31). The other two reasons are in
    // `SavedDay.dayCount` in packages/contracts: a gap in `dayIndex` covers an
    // interior empty day but nothing covers a TRAILING one, and an insert
    // promises this number ("a 3 day bundle becomes days 6, 7, 8") before it
    // acts.
    //
    // **The stops impose a floor, not the value.** `day_count >=
    // max(dayIndex) + 1` is repaired UPWARD at the read boundary
    // (`parseSavedDayColumns`) rather than enforced here: a CHECK constraint
    // would reject a write the application can simply fix, and dropping or
    // refusing a row over an arithmetic disagreement is how a library empties
    // itself (KI-20260905-l).
    dayCount: integer("day_count").notNull().default(1),
    // **The content revision** (ADR-050, Pass A). Moves by exactly one on every
    // change to `name`, `summary` or the days, and never on a visibility flip.
    // The only writer that moves it is `updatePlaybookContent`, whose UPDATE is
    // guarded by `version = expectedVersion` — the compare and the bump are one
    // statement, so two editors holding the same version cannot both win.
    // NOT NULL DEFAULT 1 is metadata-only, `day_count`'s reason: every existing
    // row is "never edited", which is what 1 says.
    version: integer("version").notNull().default(1),
    // One authored paragraph, or null. Length (500) is the contract's to
    // enforce, as `name`'s is — no CHECK here, for `day_count`'s reason.
    summary: text("summary"),
    // The cities this day touches, derived from `stops` at SAVE time by
    // `citiesOfStops` (@tc/domain) — a snapshot, exactly like
    // `source_trip_name` below (M11b link 1).
    //
    // Its own column, and this is the whole point: `stops` is jsonb because a
    // saved day is a value that is never queried into (ADR-029), and Discover
    // has to ask "which days contain Kyoto" on every keystroke. Deriving it
    // per query would query into the thing the ADR says is not queried into.
    //
    // `text[]`, not jsonb: this column exists to be searched by containment,
    // and `cities && ARRAY['Kyoto']` over a real array with a GIN index is the
    // operation link 5 ranks on ("a day matches on ANY city it contains").
    // Defaulted to the empty array so the migration that adds it lands on
    // existing rows without a rewrite; the backfill then fills them in.
    cities: text("cities").array().notNull().default([]),
    // **`cities`, each one folded to the key Discover matches on**
    // (KI-2026-10-05-d): the city's slug (`slugify` in `lib/playbookUrls.ts`,
    // the rule the city pages already merge spellings by), or the city itself
    // when it has no slug ("東京"), distinct. `cityKey` is the same rule in
    // TS; `cityKey.int.test.ts` holds the two equal over every BMP character.
    //
    // **Generated by Postgres, not written by the save path.** `cities` has
    // writers in the save path, the importer, the backfill and dozens of
    // tests that set it directly; a second column each of them had to
    // remember would drift the first time one forgot, and a stale fold is a
    // day Discover silently cannot find. Generated, there is no writer to
    // forget, and migration 0077 filled every existing row in the same
    // statement that added it. `tc_city_keys` lowers under the ICU root
    // collation, never the database's, so no locale enters it — only the
    // server's Unicode and ICU tables, as any normalized or ICU index.
    //
    // Only `matchPredicate` and `matchedCount` (`playbooks.ts`) read it. Drizzle never inserts
    // a generated column, so `$inferInsert` does not offer it.
    citiesFolded: text("cities_folded")
      .array()
      .notNull()
      .generatedAlwaysAs(sql`public.tc_city_keys("cities")`),
    // Private by default (M11b link 3) — the default is the guarantee, not a
    // convention the publish endpoint has to remember. Every row that existed
    // before this column did is private, and a future writer that forgets the
    // field gets private too.
    //
    // `text` with a `$type` rather than a pg enum, matching `trip_invites`
    // and `trip_shares`' `status`. See `SavedDayVisibility` in
    // packages/contracts for why the CONTRACT is an enum rather than a
    // boolean; the column follows the contract's spelling so the two never
    // need a mapping table between them.
    visibility: text("visibility").$type<SavedDayVisibility>().notNull().default("private"),
    // **Who wrote this day** — `"human"` or `"ai"` (Mitchell, 2026-09-06:
    // *"we will need to indicate in the database when its a human playbook or a
    // AI seed data"*). See `SavedDayAuthorKind` in packages/contracts for why
    // the contract is an enum rather than a boolean, why the two values are
    // about AUTHORSHIP rather than about how the row got here, and why it is
    // not called `origin` — `events.origin` above already means something else
    // entirely.
    //
    // `text` with a `$type` rather than a pg enum, following `visibility`
    // directly above and `trip_invites.status` before it — the column follows
    // the contract's spelling so the two never need a mapping between them.
    //
    // **Defaulted to `'human'`, and the default is the guarantee.** Every row
    // that existed before this column did was written by a person through
    // `POST /api/saved-days`, and so is every row that route writes now; only
    // the content importer passes anything else, and it passes it explicitly.
    // A future writer that forgets the field gets the truthful answer rather
    // than a claim nobody made.
    authorKind: text("author_kind").$type<SavedDayAuthorKind>().notNull().default("human"),
    // Which content bundle imported this row, or null for a day a person saved.
    //
    // Re-import was already idempotent — ids derive from (bundle.id, key), so a
    // write replaces exactly what it wrote before. What it could not see was a
    // REMOVAL: a playbook deleted from a bundle left a row nothing could
    // identify. This makes "everything from bundle X minus what X now declares"
    // an answerable question, which is the whole of `--prune`.
    //
    // Nullable on purpose. Rows written by people have no bundle, and NULL says
    // that rather than inventing a sentinel — which is also what keeps them out
    // of the prune, since it only ever looks at rows where this is set.
    sourceBundle: text("source_bundle"),
    // The denormalised counter over `saved_day_adds` (M11b link 4). The LEDGER
    // is the authority and this is recomputable from it
    // (`count(*) where saved_day_id = ?`) — it exists so the leaderboard and
    // every Discover card can rank and render without an aggregate per row.
    // Nothing may increment it except the path that inserts a ledger row, or
    // the two disagree and the board's credibility goes with them.
    adds: integer("adds").notNull().default(0),
    // The two denormalised counters over `saved_day_reviews` (M12 link 2), on
    // `adds`' terms exactly: the review rows are the authority, these exist so
    // Discover can sort and floor on rating without an aggregate per card, and
    // both are RECOMPUTED from the rows (never ++/--) in the same transaction as
    // every review write or hide. Hidden reviews count in neither.
    //
    // `rating` is null exactly when `review_count` is 0 — "nobody has rated
    // this yet" is a state, and a 0.0 would rank an unrated day below a
    // one-star one. `double precision` rather than `numeric`: it is an average
    // for sorting and display, never money, and a JS number is what reads it.
    rating: doublePrecision("rating"),
    reviewCount: integer("review_count").notNull().default(0),
    // The countries this day touches, as ISO-3166 alpha-2 codes — `cities`'
    // sibling, derived at save time by `countriesOfStops` (M12 link 7), with
    // `cities`' reasons for being a `text[]` column and its GIN index.
    //
    // Codes and never names: names are `Intl.DisplayNames`, which is
    // locale-dependent and runs in JS, so a stored English label would be a
    // fact that goes stale the day anyone wants another language. Defaulted to
    // the empty array so this lands without a rewrite; the backfill fills it.
    countries: text("countries").array().notNull().default([]),
    // An operator took this day out of the library (M12 link 6). Null = not
    // moderated. A moderated day leaves every non-owner surface — Discover,
    // the board, profiles, place search, the shared-day read — and stays in
    // its owner's library.
    //
    // A column of its own and NOT a third `visibility` member, although
    // `SavedDayVisibility`'s docstring anticipated one: the author's own
    // publish/unpublish must not undo a moderator's decision, and folding the
    // two into one field is exactly how it would. Independent axes, so neither
    // writer can overwrite the other. `moderation_note` is the operator's one
    // line on why, shown to the author.
    //
    // **Every non-owner read filters on it, `deletedAt`'s risk exactly.** The
    // list: `savedDays.ts` (`readableSavedDay` — the shared-day read, insert
    // and report paths, non-owners only), `playbooks.ts` (`notModerated` in
    // `publishedPlaybookCount`, `review_totals`, `leaderboard`, `publicAuthor` and
    // `citiesKnownBy`; `notModeratedUnlessMine` in `matchPredicate`, which
    // keeps the owner's own day in Discover but not on their profile) and
    // `cities.ts` (`searchCities`). NOT filtered, deliberately: `listSavedDays`
    // and `getSavedDay`, the owner's library. The only writer is `reports.ts`.
    //
    // `mode: "date"` — see the `savedDays` note above (KI-53).
    moderatedAt: timestamp("moderated_at", { withTimezone: true, mode: "date" }),
    moderationNote: text("moderation_note"),
    // When this day was last made public — null while it is private, set when
    // `visibility` flips to "public", cleared on unpublish. The two only ever
    // move together, in `setSavedDayVisibility` and nowhere else.
    //
    // It exists because Discover's "newest" sort has nothing else honest to
    // read. `created_at` is SAVE time, so a day kept in June and published this
    // morning would sort as June, six weeks below days nobody could see yet —
    // on the one sort whose whole job is to surface what has just arrived.
    // Nullable rather than defaulted, because "never published" is a real state
    // and a default would have to invent a date for it.
    //
    // `mode: "date"` — see the `savedDays` note above (KI-53).
    publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }),
    // The FIRST time this day was made public, set once and never cleared or
    // overwritten (M61 decision 11). `published_at` above is the honest "newest"
    // date and moves on every republish; Discover's new-day lift must not, or an
    // author could re-earn it by unpublishing and publishing again, and a
    // content re-import without `keptOn` would re-earn it for a whole bundle.
    // Null while never published; the lift falls back to `created_at`. Written
    // by `setSavedDayVisibility` and `updatePlaybookContent` (coalesce),
    // `newSavedDayRow`, and carried
    // across the importer's delete and re-insert.
    firstPublishedAt: timestamp("first_published_at", { withTimezone: true, mode: "date" }),
    // A SOFT delete: when the owner removes this day from their library, the
    // row stays and this takes the moment. Mitchell, 2026-09-01: *"add a button
    // to delete a notebook activity you own ... for now we can even just add a
    // new db column deletedAt and set the deleted at date, and set a filter to
    // not return deletedAt activities so we have a way to restore in the
    // future"* — the restore path is the whole reason the row survives, and
    // there is no code that writes it back to null yet.
    //
    // **Nullable, never defaulted, and no backfill.** "Never deleted" is a real
    // state and a default would have to invent a date for it — the same
    // argument `published_at` above makes for itself.
    //
    // **This does NOT unwind anything.** The adds ledger keeps every row, and a
    // copy already taken into somebody's trip stays in their trip: an inserted
    // day is a VALUE, minted with fresh ids into that trip's own event stream
    // (ADR-029, and `insertCommands`' remapping), so there is nothing pointing
    // back here to remove. Mitchell's words for the same rule: *"it doesn't
    // remove it from anyone, it just removes it here."*
    //
    // **Every read filters on it, and missing one is the whole risk.** The list
    // is in `savedDays.ts` (`listSavedDays`, `getSavedDay`, `readableSavedDay`,
    // `setSavedDayVisibility`), `playbooks.ts` (`matchPredicate`, which covers
    // Discover and the sibling chips, plus `publishedPlaybookCount`, `leaderboard`,
    // `publicAuthor` and `citiesKnownBy`) and `cities.ts` (`searchCities`). A
    // deleted day must 404 exactly the way a private one does — see
    // `access/saved-day-access.ts` on why those two answers must be the same.
    //
    // `mode: "date"` — see the `savedDays` note above (KI-53).
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    sourceTripId: uuid("source_trip_id").notNull(),
    sourceTripName: text("source_trip_name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [
    index("saved_days_owner").on(t.ownerId),
    // GIN, because every read of this column is a containment test
    // (`cities && ARRAY[...]`) and btree cannot serve one. It ships with the
    // column rather than with its first query: the column has exactly one
    // reason to exist, and adding the index later means a second migration
    // for a table whose access pattern was known when it was designed.
    index("saved_days_cities").using("gin", t.cities),
    // What Discover's city filter overlaps since KI-2026-10-05-d; GIN for the
    // reason above.
    index("saved_days_cities_folded").using("gin", t.citiesFolded),
    // Discover's length filter is a range predicate on this column, run on
    // every Discover query alongside the city containment above. It ships with
    // the column for the same reason `saved_days_cities` did: the access
    // pattern is known the day the column is designed, and adding it later is a
    // second migration for a table that already knew.
    index("saved_days_day_count").on(t.dayCount),
    // Country containment, for the reason `saved_days_cities` gives.
    index("saved_days_countries").using("gin", t.countries),
    // What a stranger can open: public, not deleted, not moderated — the
    // `notDeleted`/`notModerated` predicate in `playbooks.ts` that the sitemap,
    // `publishedPlaybookCount` (run on every Discover read) and the place and
    // tag pages all filter on. Keyed in `sitemapDays`' own order so the sitemap
    // reads it without a sort. Partial, because the predicate is the point:
    // private days, a user's own library, never enter it.
    index("saved_days_public_published")
      .on(t.publishedAt.desc().nullsLast(), t.id)
      .where(sql`${t.visibility} = 'public' and ${t.deletedAt} is null and ${t.moderatedAt} is null`),
    // No index for the rating sorts: they order a set the predicates above
    // have already narrowed and `CANDIDATE_LIMIT` caps, the same position the
    // unindexed `adds` sort has always been in.
  ],
);

// The adds ledger (M11b link 4). One row per (saved day, trip) — the day
// somebody took, and the trip they took it into.
//
// **A table, not an `adds++`.** The rule: *an add only counts once per trip;
// copying your own day into your own trip does not count.* A build that counts
// raw inserts produces a different and gameable order, and the leaderboard's
// whole credibility is that rule holding — so the ledger records what was added
// and `saved_days.adds` is derived from it, never the other way round. (The
// design's copy had a third clause, *and only after the trip has dates*;
// Mitchell dropped it on 2026-09-08 and an add into an undated trip now counts.
// `savedDayAdds.ts` carries the reasoning.)
//
// **The composite primary key is the "once per trip" half of that rule, made
// true by construction.** Inserting the same day into the same trip twice
// raises a unique violation at the database rather than depending on an
// application read-then-write that a future caller could forget, or lose a
// race with. The other clause — the author is not their own audience — is a
// fact about a day and an actor, not about this table, so it stays in the write
// path (PR2) where those values are in hand.
//
// `added_by` is recorded but does not key anything: it is what makes "copying
// your own day into your own trip does not count" auditable after the fact,
// and what Discover's `saved` scope reads ("days you have taken":
// `scopePredicate` in `playbooks.ts`) — hence the `(added_by, saved_day_id)`
// index below, which answers that EXISTS from the index alone.
export const savedDayAdds = pgTable(
  "saved_day_adds",
  {
    savedDayId: uuid("saved_day_id").notNull(),
    tripId: uuid("trip_id").notNull(),
    // A `users.id`, on the same no-foreign-key terms as `events.actor_id`
    // (ADR-025).
    addedBy: text("added_by").notNull(),
    // `mode: "date"` — see the `savedDays` note above (KI-53).
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  // No separate index on `saved_day_id`: the primary key leads with it, so
  // "how many times was this day added" already has one.
  (t) => [
    primaryKey({ columns: [t.savedDayId, t.tripId] }),
    index("saved_day_adds_added_by_day").on(t.addedBy, t.savedDayId),
  ],
);

// Reviews of a published Playbook (M12 link 1). One row per (saved day,
// reviewer) — the whole sequence, not a day inside it (M12 D1).
//
// **An ordinary table, and it must not enter the event log.** A review is not
// trip state: it is not versioned, not undoable and in no trip's history —
// ADR-029's reasoning for saved days, applied one table over.
//
// **The composite primary key is "one review per person per day", made true
// by construction** — `saved_day_adds`' argument. A second post is an upsert
// on the key, not a read-then-write a caller could forget or race.
//
// `saved_days.rating` / `review_count` are derived from these rows and never
// the other way round; `hidden_at` (a moderator's, M12 link 6) takes a row out
// of both without deleting what the reviewer wrote.
export const savedDayReviews = pgTable(
  "saved_day_reviews",
  {
    savedDayId: uuid("saved_day_id").notNull(),
    // A `users.id`, on the same no-foreign-key terms as `events.actor_id`
    // (ADR-025).
    reviewerId: text("reviewer_id").notNull(),
    stars: smallint("stars").notNull(),
    note: text("note"),
    // `mode: "date"` — see the `savedDays` note above (KI-53).
    hiddenAt: timestamp("hidden_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  // The contract (`ReviewStars`, `ReviewNote`) is where a bad value is refused
  // with a message; these are the backstop for a writer that skipped it.
  // `char_length` counts code points, which is why `ReviewNote` does too.
  //
  // No index on `reviewer_id`: no query asks "which reviews did I write" yet,
  // and `invite_codes` sets the precedent for not indexing one nobody makes.
  // "The reviews of this day" is served by the primary key, which leads with it.
  (t) => [
    primaryKey({ columns: [t.savedDayId, t.reviewerId] }),
    check("saved_day_reviews_stars", sql`${t.stars} between 1 and 5`),
    check("saved_day_reviews_note_length", sql`char_length(${t.note}) <= 140`),
  ],
);

// Discover's stored score (M61, ADR-090): one row per public day, written by
// `recomputeDiscoverRanks` and by nothing else. A derived projection in the
// sense of invariant 2 — rebuildable from `saved_day_adds`, `saved_day_reviews`
// and `saved_days` by running the recompute — and so it holds no history and
// stays out of the event log, on `saved_day_reviews`' terms.
//
// **No foreign key, and a row for a day that left the library is deleted.**
// The recompute removes the rows of unpublished, deleted, moderated and pruned
// days, so the table is what truncating it and recomputing would give. The
// reads still join through `matchPredicate`, because between two recomputes a
// day can leave and its row linger.
//
// The components are columns, not just the product, so the operator tab can
// show why a day ranks where it does (decision 8) without redoing the maths.
export const savedDayRanks = pgTable("saved_day_ranks", {
  savedDayId: uuid("saved_day_id").primaryKey(),
  score: doublePrecision("score").notNull(),
  addsRecent: doublePrecision("adds_recent").notNull(),
  commentsRecent: doublePrecision("comments_recent").notNull(),
  quality: doublePrecision("quality").notNull(),
  newDayLift: doublePrecision("new_day_lift").notNull(),
  // `mode: "date"` — see the `savedDays` note above (KI-53).
  computedAt: timestamp("computed_at", { withTimezone: true, mode: "date" }).notNull(),
});

// A playbook day's cover photo (M37 part 5): `trip_covers`' columns, one row
// per saved day, set and cleared by the day's author through
// `server/library/savedDayCovers.ts`. Community CRUD beside a CRUD table, so not a
// projection and not an event.
//
// **No foreign key**, `saved_day_adds`' and `saved_day_reviews`' terms: no
// table keyed by a saved day carries one. A person's delete is soft, and a
// deleted or moderated day hides its cover by the reads, which reach this
// table only through a day they may already show (`readableSavedDay`,
// `matchPredicate`); an undeleted day gets its cover back. The hard deletes —
// the content importer and the dev seed routes — handle it themselves: a
// re-inserted day keeps its cover (same id, so the row is the carry), and a
// day the importer prunes has its row deleted beside its `saved_day_adds`.
export const savedDayCovers = pgTable(
  "saved_day_covers",
  {
    savedDayId: uuid("saved_day_id").primaryKey(),
    ...coverColumns(),
    // A `users.id`, on `saved_days.owner_id`'s no-foreign-key terms (ADR-025).
    setBy: text("set_by").notNull(),
    setAt: timestamp("set_at", { withTimezone: true, mode: "string" }).notNull(),
  },
  (t) => coverChecks("saved_day_covers", t),
);

// Saved notebooks (M14 link 10): a person's notebook kept as a template for a
// future trip. `saved_days`' shape one level down, on ADR-029's terms — owned by
// a person, ordinary CRUD, NOT event-sourced — and the only writer is
// `server/planning/savedNotebooks.ts` (`savedNotebooks.soleWriter.test.ts` sweeps for a
// second). Instantiating one writes no row here: it creates a page through the
// page command path, into the TARGET trip's stream.
export const savedNotebooks = pgTable(
  "saved_notebooks",
  {
    id: uuid("id").primaryKey(),
    // A `users.id`, on `saved_days.owner_id`'s no-foreign-key terms (ADR-025).
    ownerId: text("owner_id").notNull(),
    title: text("title").notNull(),
    // The snapshot, as `serializePageDoc` writes it: the wire form, at the
    // version it was taken at — never migrated here. `$type` is a compile-time
    // cast; the strict parse happens on instantiate (`instantiateTemplate`),
    // and the read boundary is permissive for `pages.content`'s reason.
    content: jsonb("content").$type<PageContent>().notNull(),
    // The snapshot's `v`, written in the same insert (ADR-038). A column so the
    // list can carry it without reading every document.
    docVersion: integer("doc_version").notNull(),
    // The page's `dateScope` (ADR-080 §4), which a copy of the page keeps.
    // Null for a page that reads every day, as absent is on the page itself.
    dateScope: jsonb("date_scope").$type<DateScope>(),
    // Private by default, and the only value today (`SavedNotebookVisibility`).
    // `text` with a `$type`, following `saved_days.visibility`.
    visibility: text("visibility").$type<SavedNotebookVisibility>().notNull().default("private"),
    // Provenance (ADR-040 decision 1): where the snapshot came from. Nothing
    // reads through these ids; a dangling one is a page or trip that moved on.
    sourceTripId: uuid("source_trip_id").notNull(),
    sourceTripName: text("source_trip_name").notNull(),
    sourcePageId: uuid("source_page_id").notNull(),
    // `mode: "date"` — see the `savedDays` note above (KI-53).
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    // A SOFT delete, `saved_days.deleted_at`'s rule and reason: every read
    // filters on it, and nothing writes it back to null yet.
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [index("saved_notebooks_owner").on(t.ownerId)],
);

// Reports against a published day, a review (M12 link 6) or a trip's chat
// message (M46 D6), and the operator's queue over them. Ordinary CRUD, like
// the reviews above.
//
// A review has no id of its own, so a review target is (`saved_day_id`,
// `review_author_id`) — the reviews table's own key — and a day target leaves
// `review_author_id` null. A message target is (`trip_id`, `trip_message_id`)
// and names no day. The CHECK holds `target_kind` and those columns to the
// same story, so no row can claim to be about a review or a message without
// naming one.
//
// **One report per reporter per target**, by a unique constraint with NULLS
// NOT DISTINCT: without it, Postgres treats every day target's null
// `review_author_id` as distinct, and the same person could file the same day
// report twice. A re-report is therefore an idempotent no-op, and "how many
// people reported this" is a count of rows. A message id is unique on its
// own, so `trip_id` is not in the key.
export const contentReports = pgTable(
  "content_reports",
  {
    id: uuid("id").primaryKey(),
    targetKind: text("target_kind").$type<ReportTargetKind>().notNull(),
    savedDayId: uuid("saved_day_id"),
    reviewAuthorId: text("review_author_id"),
    tripId: uuid("trip_id"),
    tripMessageId: uuid("trip_message_id"),
    // `users.id`s, on the ADR-025 no-foreign-key terms.
    reporterId: text("reporter_id").notNull(),
    reason: text("reason").$type<ReportReason>().notNull(),
    note: text("note"),
    status: text("status").$type<ReportStatus>().notNull().default("open"),
    // `mode: "date"` — see the `savedDays` note above (KI-53).
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: "date" }),
    resolvedBy: text("resolved_by"),
    resolutionNote: text("resolution_note"),
  },
  (t) => [
    unique("content_reports_reporter_target")
      .on(t.reporterId, t.targetKind, t.savedDayId, t.reviewAuthorId, t.tripMessageId)
      .nullsNotDistinct(),
    // Spelled out per kind rather than as a CASE: a CASE with no matching arm
    // is null, and a CHECK that is null passes.
    check(
      "content_reports_target_shape",
      sql`(${t.targetKind} = 'saved_day' and ${t.savedDayId} is not null and ${t.reviewAuthorId} is null and ${t.tripId} is null and ${t.tripMessageId} is null)
        or (${t.targetKind} = 'review' and ${t.savedDayId} is not null and ${t.reviewAuthorId} is not null and ${t.tripId} is null and ${t.tripMessageId} is null)
        or (${t.targetKind} = 'trip_message' and ${t.savedDayId} is null and ${t.reviewAuthorId} is null and ${t.tripId} is not null and ${t.tripMessageId} is not null)`,
    ),
    // The operator queue reads "open, oldest first" and nothing else yet.
    index("content_reports_status").on(t.status, t.createdAt),
  ],
);

// Single-use admission codes (M11a link 4). The invite gate's third way
// through: a code minted by hand, handed to one person, and burned when they
// sign in. That is what makes this an invite system rather than a shared
// password — a leaked code admits one account, and the row records who came in
// on whose invitation.
//
// `code` is the primary key, not a surrogate id with a unique index. The only
// query on the redemption path is "claim the row for exactly this string", and
// making the string itself the key is what makes the conditional
// `UPDATE ... WHERE code = ? AND redeemed_by IS NULL RETURNING` in
// `server/identity/admission.ts` a single indexed statement with nothing to race
// against — the same construction `acceptInvite` already uses on
// `trip_invites.token`.
//
// **`created_by` is indexed; `redeemed_by` is not.** This used to say no
// secondary index, because "which codes did I issue" had no caller. Referrals
// gave it two (`entitlements/referrals.ts`: the outstanding-code cap on every
// mint, and the account sheet's `codesMintedBy`), both `where created_by = ?`,
// so it has its index. "Who did I let in" (`redeemed_by`) still has no caller.
export const inviteCodes = pgTable("invite_codes", {
  code: text("code").primaryKey(),
  // A `users.id`, on the same no-foreign-key terms as `events.actor_id`
  // (ADR-025). Today it is whoever ran the INSERT by hand.
  createdBy: text("created_by").notNull(),
  // `mode: "date"` — the Access-module convention, see the `savedDays` note (KI-53).
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
  // Null until redeemed. This column IS the single-use guarantee: the claim is
  // conditional on it still being null, so two concurrent sign-ins with the
  // same code produce exactly one winner without a transaction or a lock.
  redeemedBy: text("redeemed_by"),
  redeemedAt: timestamp("redeemed_at", { withTimezone: true, mode: "date" }),
}, (t) => [index("invite_codes_created_by").on(t.createdBy)]);

// **What an account costs** (M20 link 9). One row per AI request.
//
// **Tokens and model ids, never dollars.** Prices move — DeepSeek's rates for
// the configured model changed on 2026-08-16, mid-scoping, and the milestone's
// own cost table was wrong by 1.7x on input and 2.5x on output until it was
// corrected against the live catalogue. A stored dollar figure freezes one
// price into history, cannot be re-derived, and silently corrupts the series
// the day a model changes. Tokens plus a dated rate record re-price history
// correctly and survive a model swap.
//
// **`Money` must not be used for this**, and the reason is arithmetic rather
// than taste. ADR-008 defines `Money` in integer minor units — whole cents for
// USD — and a live request costs **$0.0006**, six hundredths of a cent, which
// rounds to **zero**. Every request would record as free. That is the KI-1 /
// KI-14 / `budgetPerPerson` defect class on its third recurrence, and
// `usage.noMoney.test.ts` fails if a currency type or a dollar column
// appears anywhere on this path.
//
// **Turn and classifier tokens stay separate, permanently.** *"Did the
// classifier save more than it cost"* is unanswerable if its spend is folded
// into the turn's, and the whole reason the classifier has its own model id is
// that the question is worth asking.
//
// **No question text and no trip content.** `askAnalytics` already logs the
// question to the console deliberately; a durable table is the wrong place for
// it, and this table has no column one could be written to.
//
// CRUD, not evented (invariant 1) — this is not planning state.
export const aiUsage = pgTable(
  "ai_usage",
  {
    id: uuid("id").primaryKey(),
    // A `users.id`, on the same no-foreign-key terms as `events.actor_id`.
    userId: text("user_id").notNull(),
    /** `ask`, `ask.apply` or `ask.account` — `TurnCost.endpoint`. */
    endpoint: text("endpoint").notNull(),
    /** `completed` | `error` | `abort`. A turn that failed partway still has a row. */
    outcome: text("outcome").notNull(),
    taskClass: text("task_class").notNull(),
    // **The RESOLVED model id, never a compiled default.** `config.ts` compiles
    // `anthropic/claude-haiku-4-5` while production runs whatever its tier
    // variables name (`deepseek/deepseek-v4-flash-0731` when this was written,
    // `zai/glm-5.3-flash` since 2026-10-03), and costing the compiled default
    // overstates the bill by roughly an order of magnitude — a mistake made
    // once already while scoping this milestone. Storing what actually ran is
    // what makes it unavailable to any later analysis.
    turnModel: text("turn_model").notNull(),
    // Null means the provider reported no usage. **Never zero**, which is a
    // measurement — a turn that really used no tokens and a turn nobody
    // measured are different facts and a rate join must be able to tell them
    // apart.
    turnTokensIn: integer("turn_tokens_in"),
    turnTokensOut: integer("turn_tokens_out"),
    // Null when no classification round-trip was made at all: a bare "yes go
    // ahead" short-circuits the classifier, and a page turn is never
    // classified. Neither has a round-trip to price.
    classifierModel: text("classifier_model"),
    classifierTokensIn: integer("classifier_tokens_in"),
    classifierTokensOut: integer("classifier_tokens_out"),
    // `sure` | `unsure` | `failed` (2026-10-10): how sure the classifier was,
    // so the off-topic gate's near-misses — and the guess rate generally —
    // outlive the hour the `ai.ask` log is kept for. Null when no
    // classification was made (a page turn before ADR-058, an `ask.apply`).
    // Text with no CHECK, like every enum column in this schema.
    classifierCertainty: text("classifier_certainty"),
    /** The agent's own round-trips. The classifier's is the column above. */
    steps: integer("steps").notNull(),
    // Which per-user ceiling was in force. A purchase PINS a version, so this
    // is not derivable from `created_at`: two accounts billing on the same day
    // can sit on different versions.
    planVersionRef: text("plan_version_ref"),
    // Request arrival to the recorder's latch, in milliseconds (M31 Phase 1).
    // Null on rows written before it existed. The parity gate's p75 latency
    // is read from here rather than from a log nobody keeps (ADR-062 §7).
    latencyMs: integer("latency_ms"),
    // How many retrieved example days went into a plan turn's prompt (M48,
    // ADR-075). 0 means retrieval ran and nothing reached the prompt, which
    // includes a lookup that failed or timed out (the `rag: plan example
    // lookup failed` log tells those apart); null means it never ran — not a
    // plan turn, or `RAG_PLAN_RETRIEVAL` off. A count, never the ids.
    planExamples: integer("plan_examples"),
    // The persona the turn entered at (M57, ADR-085): where the page put it,
    // before any switch. A `PersonaId`; text with no CHECK, like every enum
    // column here. Null on rows written before 0071.
    entryPersona: text("entry_persona"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [
    // Every question the console asks is "this account, over this window" or
    // "every account, over this window", and both lead with time.
    index("ai_usage_user_created").on(t.userId, t.createdAt),
    index("ai_usage_created").on(t.createdAt),
  ],
);

// **One row per agent step** (M31 Phase 1, ADR-062 §5).
//
// `ai_usage` has one model per turn, and a turn that escalates runs its later
// steps on a different one — so pricing the turn at `turn_model` bills every
// step at the first model's rate (KI-2026-09-17-c). The step is the grain at
// which a price can be right, and the grain at which cached reads, which
// prompt caching makes most of a long turn's input, can be seen at all.
//
// Keyed `(turn_id, step_index)` so writing a turn twice leaves one row per
// step: a durable runtime that replays a step must upsert, not append.
//
// **The same two rules as `ai_usage`**: no dollars (`usage.noMoney.test.ts`
// covers this table and this migration), and no content — token counts, ids
// and a finish reason, and no column a sentence could go in. No user id
// either: the turn's row carries that, and a join reaches it.
export const aiUsageSteps = pgTable(
  "ai_usage_steps",
  {
    // An `ai_usage.id`, on the schema's no-foreign-key terms (ADR-025).
    turnId: uuid("turn_id").notNull(),
    stepIndex: integer("step_index").notNull(),
    // The RESOLVED model this step ran on, as `prepareStep` chose it.
    model: text("model").notNull(),
    tier: text("tier"),
    // Null means the provider did not report it. Never zero.
    tokensIn: integer("tokens_in"),
    cacheReadTokens: integer("cache_read_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    tokensOut: integer("tokens_out"),
    finishReason: text("finish_reason"),
    escalated: boolean("escalated").notNull(),
    pivoted: boolean("pivoted").notNull(),
    // Wall-clock ms from the previous step's end (or the agent's start) to
    // this one's, tool calls included (M32). Null for rows written before 0037.
    durationMs: integer("duration_ms"),
    // Which provider AI Gateway routed this step to, and its generation id:
    // the billed cost is looked up from the Gateway by that id, not stored
    // (no dollars, above). Null off the Gateway and for rows before 0038.
    provider: text("provider"),
    gatewayGenerationId: text("gateway_generation_id"),
    // The persona this step ran as (M57, ADR-085), and, when the step is the
    // first after a switch, where it came from and by what kind of edge
    // (`switch` | `hand-off`). Null on rows before 0071; `from_persona` and
    // `edge_kind` are null on every step that did not cross an edge.
    persona: text("persona"),
    fromPersona: text("from_persona"),
    edgeKind: text("edge_kind"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.turnId, t.stepIndex] }), index("ai_usage_steps_created").on(t.createdAt)],
);

// **One row per capability gap** (M57, ADR-085; ADR-084 §2): a task the
// assistant understood and handed off because no tool does it. It was the
// `ai.capability_gap` log line alone, which the host's logs keep briefly; a row is
// what lets "which persona declines what" be a query.
//
// `task` is the model's own words for it, through `sanitizeForLog` and capped
// at write time — never the person's message. Not keyed by turn: a turn ends
// on one outcome, but the id is only a join, and no foreign key (ADR-025).
//
// **The first content-bearing ledger table.** `ai_usage` and its step and
// tool-call rows hold counts and sizes only (M36 D7); `task` holds
// model-paraphrased text, which can still carry a place, a date or a
// companion's name, and it joins to a person through `turn_id` ->
// `ai_usage.user_id`. Readable by operators only. Retention is UNDECIDED
// (nothing prunes it, and `ai_usage` is not pruned either) and is flagged for
// Mitchell on PR 670. The exception is limited to this one column: the "carries
// no content" test in usage.int.test.ts lists the table's columns exactly.
export const aiCapabilityGaps = pgTable(
  "ai_capability_gaps",
  {
    id: uuid("id").primaryKey(),
    // An `ai_usage.id`.
    turnId: uuid("turn_id").notNull(),
    persona: text("persona").notNull(),
    /** The hand-off's `to` (`HandOffTo`). */
    target: text("target").notNull(),
    task: text("task").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [index("ai_capability_gaps_turn").on(t.turnId), index("ai_capability_gaps_created").on(t.createdAt)],
);

// **What a person did with a turn's answer** (M57, ADR-085): one row per turn and
// kind of press or approval, joined to the turn by `turn_id` (an `ai_usage.id`, no foreign
// key — ADR-025). `kind` is a `TurnOutcomeKind` (turnOutcomes.ts); `actor` the
// person who acted, who is the turn's asker for every kind but a suggestion
// accepted by someone else. Never the text of anything.
export const aiTurnOutcomes = pgTable(
  "ai_turn_outcomes",
  {
    id: uuid("id").primaryKey(),
    turnId: uuid("turn_id").notNull(),
    kind: text("kind").notNull(),
    at: timestamp("at", { withTimezone: true, mode: "date" }).notNull(),
    actor: text("actor").notNull(),
  },
  (t) => [uniqueIndex("ai_turn_outcomes_turn_kind").on(t.turnId, t.kind), index("ai_turn_outcomes_at").on(t.at)],
);

// **One row per tool call** (M31 Phase 1, ADR-062 §5) — which tools work, and
// which earn the schema they cost on every step.
//
// `outcome` is `ok | failed | repaired | refused-by-grant | unfinished`
// (`ToolCallOutcome`, ledger.ts). A refused call never ran, and an unfinished
// one was still running when the turn ended, so neither has a duration. Sizes are bytes
// of JSON, never the JSON: the input is the model's arguments and the output
// is trip content, and neither belongs in a durable table.
//
// Keyed `(turn_id, call_id)` on the SDK's `toolCallId`, for the upsert reason
// `ai_usage_steps` gives.
export const aiUsageToolCalls = pgTable(
  "ai_usage_tool_calls",
  {
    turnId: uuid("turn_id").notNull(),
    callId: text("call_id").notNull(),
    stepIndex: integer("step_index"),
    tool: text("tool").notNull(),
    outcome: text("outcome").notNull(),
    durationMs: integer("duration_ms"),
    inputBytes: integer("input_bytes"),
    outputBytes: integer("output_bytes"),
    // Null for a tool that cannot propose; false for a write on a turn that
    // produced no proposal, or one whose every collected intent was dropped.
    reachedProposal: boolean("reached_proposal"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.turnId, t.callId] }), index("ai_usage_tool_calls_created").on(t.createdAt)],
);

// Vendor-spend rate limiting (security review 2026-08-28, H1/L4). Not part of
// any module's domain data — it is infrastructure, disposable in the same sense
// projections are: dropping every row costs one window of over-permissiveness
// and nothing else.
//
// One row per bucket, not per bucket per window: `server/entitlements/quota.ts` carries the
// window forward in the same upsert that increments, so row count is bounded by
// the number of actors — until the actor is a client IP, which is why
// `sweepExpiredCounters` exists. `bucket` is the primary key for exactly that
// reason — the atomic `ON CONFLICT DO UPDATE ... RETURNING`
// it enables is what makes the counter correct across concurrent serverless
// instances, where an in-memory counter caps nothing.
export const rateLimitCounters = pgTable(
  "rate_limit_counters",
  {
    // "<policy>:user:<userId>" or "<policy>:global" — see server/entitlements/quota.ts.
    bucket: text("bucket").primaryKey(),
    // `mode: "date"` — the Access-module convention, see the `savedDays` note (KI-53).
    windowStart: timestamp("window_start", { withTimezone: true, mode: "date" }).notNull(),
    hits: integer("hits").notNull(),
  },
  (t) => [
    // For the sweep, and only the sweep (`sweepExpiredCounters`, run for
    // `linkPreviewQuota`). The primary key cannot serve it: `starts_with` over
    // an en_US-collated key is not a range the planner derives, and a
    // bucket-led index would walk every live link-preview row to find the
    // ended ones anyway. Partial on the one swept policy and led by the window,
    // so a sweep reads exactly the rows it deletes, and account rows (which are
    // never swept, and keep ancient windows forever) are not in it at all.
    // EXPLAIN at 20k rows: 5.2 ms seq scan → 0.16 ms index scan (PR body).
    //
    // The predicate must match the query's text: the sweep passes the prefix as
    // a bound parameter, which a custom plan folds to this constant. Rename the
    // policy and this index silently stops being used — quota.int.test.ts's
    // plan test is what notices.
    index("rate_limit_counters_link_preview_window")
      .on(t.windowStart)
      .where(sql`starts_with(${t.bucket}, 'link-preview-minute:')`),
    // The same, for the other IP-keyed policy: signed-out reads of the playbook
    // library (`publicLibraryQuota`, ADR-061; KI-2026-10-02-a). One partial
    // index per swept policy rather than one over both, because each sweep
    // binds its own prefix and only a predicate with that exact text is used.
    index("rate_limit_counters_public_library_window")
      .on(t.windowStart)
      .where(sql`starts_with(${t.bucket}, 'public-library-minute:')`),
    // And for client registration, IP-keyed too (`oauthRegisterQuota`, ADR-083 §6).
    index("rate_limit_counters_oauth_register_window")
      .on(t.windowStart)
      .where(sql`starts_with(${t.bucket}, 'oauth-register-hourly:')`),
  ],
);

// **Outside data, cached per source and rounded point** (ADR-052 decision 2):
// MET Norway forecasts and NASA POWER normals, in the NORMALIZED shape the
// adapters return, never a vendor body. Infrastructure in `rate_limit_counters`'
// sense — not event-sourced (Invariant 1 scopes the log to planning), and
// dropping every row costs one round of refetches and nothing else.
//
// Keyed by point and not by date: one call returns a point's whole forecast
// series or all twelve months, so a date in the key would multiply calls by the
// trip's length for the same bytes. The key holds only the rounded point, so
// the table cannot say whose trip asked. These rows are overwritten, never swept.
//
// World place search (M56 D3) adds a second family: one row per distinct
// typed query, keyed `locationiq:autocomplete:<sha256 of the query>` so the
// key holds no text anyone typed. Those keys rarely recur, so expired rows are
// not overwritten, and `sweepExpiredRows` deletes them instead.
//
// **One writer**: `server/external/cache.ts`. `external.soleWriter.test.ts`
// sweeps the tree for a second.
export const externalDataCache = pgTable("external_data_cache", {
  // "met:forecast:59.91,10.75" | "power:normals2:59.91,10.75" (normals2 since KI-2026-09-27-b)
  key: text("key").primaryKey(),
  // `null` only on a row that exists to hold a back-off (`backoff_until`) for a
  // key that has never been fetched: there is nothing to serve, but the 429
  // still has to stop the next request from calling.
  payload: jsonb("payload"),
  fetchedAt: timestamp("fetched_at", { withTimezone: true, mode: "date" }).notNull(),
  // MET: its `Expires` header. POWER: fetched_at + 30 days.
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
  // MET's `Last-Modified`, sent back as `If-Modified-Since`.
  lastModified: text("last_modified"),
  // MET's `meta.updated_at`: the as-of the reader sees (decision 7).
  sourceUpdatedAt: timestamp("source_updated_at", { withTimezone: true, mode: "date" }),
  // Set by a 429: no call is made for this key until it passes (decision 8).
  // Not in the ADR's column list, which says only that "a 429 records a
  // back-off on the row" — this is that record.
  backoffUntil: timestamp("backoff_until", { withTimezone: true, mode: "date" }),
});

// **What an account pays for** (M21 link 1).
//
// The Billing module's only store. It holds what Stripe told us, pinned to the
// plan version that was bought — and it says nothing about what an account may
// DO. That question is the Entitlements resolver's, exactly as it was before
// this milestone: M21 adds no entitlement and no gate.
//
// **One writer, and it is the webhook** (M21 link 4). Nothing else in the
// product inserts or updates a row here. A checkout redirect is a hint, never a
// grant — a client returning from Stripe proves only that a browser followed a
// URL, and deriving entitlement from a success URL is the classic way a paywall
// becomes free. `billing.soleWriter.test.ts` sweeps the tree for a second
// writer of this table or of `users.plan_id`.
//
// **`plan_id` + `plan_version` is a pin, not a description** — the same
// convention `entitlement_grants` follows and for the same reason (ADR-045
// rule 1). What `plus@v1` grants and what it costs both come from the committed
// plan file; storing either here would let the two disagree, and the stored
// copy would win silently. It is what makes M21 link 2's *what you bought is
// what you get* true: republishing `plus` at a new price leaves this row
// pointing at the version this subscriber actually agreed to.
//
// **No foreign keys**, per the schema's standing convention (ADR-025).
//
// **Not event-sourced.** Invariant 1 scopes the log to planning.
export const subscriptions = pgTable(
  "subscriptions",
  {
    id: uuid("id").primaryKey(),
    // A `users.id`, on the same no-foreign-key terms as every other user
    // reference in this file.
    userId: text("user_id").notNull(),
    stripeCustomerId: text("stripe_customer_id").notNull(),
    // Stripe's `sub_...`. Unique, and that uniqueness is what makes the webhook
    // idempotent at the row level as well as at the event level: two deliveries
    // of the same subscription's events cannot produce two rows.
    stripeSubscriptionId: text("stripe_subscription_id").notNull(),
    // **Which Stripe mode this subscription lives in** (ADR-076 §1). No
    // default: every writer names it, because a test-mode row read as live is
    // revenue nobody paid. Every money read counts `true` only
    // (`subscriptionsWithStatus`, the console's `accountsMatching`).
    livemode: boolean("livemode").notNull(),
    planId: text("plan_id").$type<PlanId>().notNull(),
    planVersion: integer("plan_version").notNull(),
    // Stripe's own word, stored verbatim — see `SubscriptionStatus` in
    // contracts for why this is a transcription rather than a model.
    status: text("status").$type<SubscriptionStatus>().notNull(),
    // **Reconciled from the event's own data, never from arrival sequence**
    // (M21 link 4's ordering tolerance). This is the period end Stripe reported
    // on the subscription object in the event that was applied, which is what
    // the account sheet renders as the renewal date and what a cancellation
    // runs to.
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true, mode: "date" }),
    // Cancelling sets this rather than ending anything (M21 link 5). Access
    // runs to `current_period_end` and then lapses through M20's resolver —
    // there is deliberately no second downgrade path to keep in sync.
    cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
    // **When the card was declined** — the anchor for M21 link 6's grace
    // window, which is measured from the decline and NOT from the period end.
    //
    // Its own column rather than derived from `status`, because the window is
    // three days and Stripe's own retry schedule spreads several attempts over
    // about two weeks: a `past_due` subscription can sit in that status far
    // longer than the window, and "how long has this been failing" is a
    // question `status` cannot answer. Cleared the moment a payment succeeds,
    // so a card fixed inside the window costs the account nothing.
    pastDueSince: timestamp("past_due_since", { withTimezone: true, mode: "date" }),
    // **The `created` of the newest Stripe event applied to this row.**
    //
    // The whole of the out-of-order defence, and it is a comparison rather than
    // a sequence number because Stripe issues no sequence. Events arrive in any
    // order and a stale one must not overwrite a fresh one; an event older than
    // this is dropped, an event at exactly this timestamp is applied (two
    // events can share a second, and dropping the second would lose a real
    // transition). See `applyStripeEvent`.
    lastEventAt: timestamp("last_event_at", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [
    uniqueIndex("subscriptions_stripe_subscription").on(t.stripeSubscriptionId),
    // "What does this account pay for" — the account sheet's read, on every
    // load of the Plan section.
    index("subscriptions_user").on(t.userId),
    // "What is every live subscription worth" — link 7's MRR, which scans by
    // status and is the only query here that is not about one account.
    index("subscriptions_status").on(t.status),
  ],
);

// **Every Stripe event this deployment has already applied** (M21 link 4's
// idempotency).
//
// Stripe retries a delivery until it gets a 2xx, and a retry of an event we
// already applied must not apply it twice — a redelivered
// `customer.subscription.updated` is harmless, a redelivered one that moved a
// period end is not, and there is no class of event where double-applying is
// *guaranteed* to be safe. So the check is on the event, not on the effect.
//
// **The insert is the lock.** `INSERT ... ON CONFLICT DO NOTHING` returning no
// row means "someone already has this one" — an atomic claim that works across
// concurrent serverless invocations, where a read-then-write would not. It is
// the same reasoning `rate_limit_counters` gives for its own upsert.
//
// **Nothing sweeps this table**, for the same reason nothing sweeps
// `entitlement_grants`: the row IS the idempotency guarantee, and deleting old
// rows re-opens replay for exactly the events old enough that nobody is
// watching. Stripe retries for up to three days; the rows are small and the
// volume is one per billing event per account.
export const billingEvents = pgTable("billing_events", {
  // Stripe's `evt_...`, verbatim. The primary key IS the idempotency key.
  id: text("id").primaryKey(),
  // What kind of event it was, for reading the table back when something looks
  // wrong. Never branched on after the fact — the handler did that at the time.
  type: text("type").notNull(),
  // Stripe's `created` on the event, which is what the ordering check above
  // compares. Stored so that "what did we apply and in what order" is
  // answerable from this table alone.
  eventAt: timestamp("event_at", { withTimezone: true, mode: "date" }).notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true, mode: "date" }).notNull(),
  // Which Stripe mode the event came from (ADR-076 §1), with no default for
  // the same reason as `subscriptions.livemode`.
  livemode: boolean("livemode").notNull(),
  // **When the work finished — null while a delivery is still in flight.**
  //
  // The claim alone was not enough, and the gap it left was the worst one in
  // this milestone. `claimEvent` writes this row BEFORE any work runs. If a
  // later step threw — `retrieveSubscription`, the insert, `syncHeldPlan` — the
  // route answered 500, Stripe retried the same event id, the claim said
  // "already have it", and the effect was never applied. For
  // `checkout.session.completed` that is terminal: the `client_reference_id`
  // naming the account appears on no later event, so a paid account sits on
  // `free` with no retry path left.
  //
  // With this column a claim is provisional: a conflicting row that never
  // completed is re-claimable, and only a row stamped here is a true replay.
  // CodeRabbit, PR #177.
  appliedAt: timestamp("applied_at", { withTimezone: true, mode: "date" }),
});

// **The Stripe customer an account is, per Stripe mode** (ADR-076 §2).
//
// Stripe's test and live modes are separate customer spaces, so one id per
// account (`users.stripe_customer_id`, which this replaced: 0055 copied it
// here, 0059 dropped it) could hold only one of them. A row per `(user_id, livemode)` is the fact's own shape; a
// column per mode would put the mode in a column name and make every reader
// branch on it.
//
// **Written by checkout, not by the webhook** — the one table outside M21 link
// 4's sole-writer rule, on the argument the old `users` column made: a
// customer id is who you are at Stripe, not what you may do, and it has to
// exist before a Checkout Session can name it. Permanent once written, so the
// portal can still open after a cancellation. `stripeCustomerFor` is its only
// reader and writer.
//
// No foreign keys (ADR-025).
export const stripeCustomers = pgTable(
  "stripe_customers",
  {
    userId: text("user_id").notNull(),
    livemode: boolean("livemode").notNull(),
    customerId: text("customer_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  // The key is the uniqueness `stripeCustomerFor`'s insert-if-absent leans on:
  // two concurrent first checkouts cannot both write a customer for one
  // account and mode.
  (t) => [primaryKey({ columns: [t.userId, t.livemode] })],
);

// **Accounts per tier at the end of each week** (M47 decision 1). The tier
// panel counts `users.plan_id`, which says what an account holds now and keeps
// no history; this is that count, kept per week by `rollupTiers`.
//
// **Written daily, keyed weekly.** The cron upserts this week's row every day,
// so a week ends holding its last day's count and a missed day heals on the
// next. Nothing back-fills weeks before the job shipped: no record of past
// holdings has been checked against Stripe's, and a guess would be drawn as a
// fact (decision 1).
//
// **A derived count that cannot be rebuilt**, and not a planning projection:
// `users.plan_id` keeps no history, so a week the job missed stays missing.
export const tierWeekly = pgTable(
  "tier_weekly",
  {
    // The Monday (UTC) the week starts on, as `YYYY-MM-DD`.
    weekStart: date("week_start", { mode: "string" }).notNull(),
    planId: text("plan_id").$type<PlanId>().notNull(),
    accounts: integer("accounts").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  // The uniqueness the rollup's `ON CONFLICT DO UPDATE` lands on: a second run
  // in one week rewrites the week's row instead of adding one.
  (t) => [uniqueIndex("tier_weekly_week_plan").on(t.weekStart, t.planId)],
);

// Retrieval-augmented plan generation, part 1 (pgvector).
//
// The corpus: one row per EMBEDDABLE DAY — a playbook day (`saved_days` row)
// or a trip day. Day-level, not trip- and not stop-level: a 6-day Tokyo plan
// wants Tokyo *days*, and a whole 14-day trip as one vector would bury the
// relevant part. Vector operations (`<=>`, the HNSW index) run through raw
// SQL in `server/ai/retrieval.ts` — drizzle has no first-class vector type —
// so these columns exist to make the shape honest, and to carry Part 2's
// writes; the retrieval query never reads through them.
//
// `embedding` is nullable because Part 2 embeds asynchronously: the row (or
// `pending_embeddings` below) exists before the provider answers. `fts` is
// built in SQL (`to_tsvector`), never in TypeScript, for the same reason the
// index lives in Postgres: the text search dictionary must be the database's,
// not a JS port's.
//
// Privacy lives in the QUERY, not in rows (app-layer filter in
// `retrieveDayChunks`, not Postgres RLS — this codebase has no RLS
// precedent). The columns it needs are denormalized here: `visibility` +
// `ownerId` for playbooks, `ownerId` for trips too (Part 2 fills it from the
// trip's `TripCreated.createdBy` at write time, because the owner has no
// `trip_memberships` row — without it the owner could never see their own
// trip's days back).
const vector384 = customType<{ data: number[] | null; driverData: string | null }>({
  dataType: () => "vector(384)",
  // node-postgres has no idea what a vector is: hand it the text form
  // pgvector accepts (`[0.1,0.2,...]`).
  toDriver: (value) => (value === null ? null : `[${value.join(",")}]`),
  // Without the pgvector client-side type parser registered, the driver
  // hands back the same text form; parse it so reads see numbers.
  fromDriver: (value) =>
    value === null ? null : value.slice(1, -1).split(",").map((n) => Number(n)),
});

const tsvector = customType<{ data: string | null; driverData: string | null }>({
  dataType: () => "tsvector",
});

export const dayEmbeddings = pgTable(
  "day_embeddings",
  {
    id: uuid("id").primaryKey(),
    // Which corpus the day belongs to: a playbook (`saved_days` id) or a
    // trip (planning id). Deliberately no foreign keys — `saved_days` rows
    // are soft-deleted, not removed, and a trip id's lifecycle belongs to
    // the event store; the CHECK is the whole integrity story here.
    sourceType: text("source_type").notNull(),
    sourceId: uuid("source_id").notNull(),
    dayIndex: integer("day_index").notNull(),
    // Day title + stop titles + stop notes + tags + city/country, built at
    // embed time (Part 2). What the model sees when this day is retrieved.
    chunkText: text("chunk_text").notNull(),
    embedding: vector384("embedding"),
    // Which model made `embedding` (`EMBEDDING_MODEL`). Vectors from two models
    // are not comparable even at the same width, so retrieval reads only rows
    // stamped with the configured one and the sweep re-embeds the rest.
    embeddingModel: text("embedding_model"),
    fts: tsvector("fts"),
    city: text("city"),
    countryCode: text("country_code"),
    // The day's stop tags, mirroring the 13-tag enum (meal/lodging/ticketed/
    // outdoors/drinks/nightlife/museum/sight/beach/shopping/show/tour/
    // wellness): retrieval can pre-filter or boost by the request's theme.
    tags: text("tags").array().notNull().default([]),
    visibility: text("visibility").notNull().default("private"),
    // A `users.id` on the same no-foreign-key terms as `trip_memberships`.
    ownerId: text("owner_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [
    check("day_embeddings_source_type", sql`${t.sourceType} in ('playbook', 'trip')`),
    // One chunk per day, idempotent re-embeds: the Part 2 writer upserts on
    // this key, so a retried embed job never duplicates a day.
    unique("day_embeddings_source_day").on(t.sourceType, t.sourceId, t.dayIndex),
    // HNSW with cosine, not IVFFlat: approximate recall without the
    // training step IVFFlat needs before it answers (lists must be built
    // from data), which fits a corpus that grows one day at a time. Cosine,
    // because the bge and e5 models are trained to be compared by angle.
    // The opclass is explicit: pgvector has no default
    // opclass for HNSW, so omitting it is a migration-time error, not a
    // slower index.
    index("day_embeddings_embedding").using("hnsw", t.embedding.op("vector_cosine_ops")),
    // The sparse leg of the hybrid query (`fts @@ plainto_tsquery`).
    index("day_embeddings_fts").using("gin", t.fts),
  ],
);

// The async embed queue for `day_embeddings` (Part 2's embed-on-write and
// backfill feed it; a cron sweep drains it). A row per pending chunk,
// claimed by the sweep — one row per (source, day), so a double-enqueued
// write is a no-op and a crashed claim is re-claimable on `attempts`.
export const pendingEmbeddings = pgTable(
  "pending_embeddings",
  {
    id: uuid("id").primaryKey(),
    sourceType: text("source_type").notNull(),
    sourceId: uuid("source_id").notNull(),
    dayIndex: integer("day_index").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [
    check("pending_embeddings_status", sql`${t.status} in ('pending','processing','done','dead')`),
    unique("pending_embeddings_source_day").on(t.sourceType, t.sourceId, t.dayIndex),
    // The sweep's claim query (`WHERE status = 'pending' ORDER BY created_at
    // LIMIT n`, `claimPendingRows`) is the table's reason to exist. With
    // `created_at` in the key the claim reads the oldest n pending rows off the
    // index in order instead of sorting every pending row to take n.
    index("pending_embeddings_status_created").on(t.status, t.createdAt),
  ],
);

// **A Personal Agent's Session** (Poppy 5, ADR-089 decision 8): one row per
// `(client_id, sid, agent_user_id)`, written by the first verified request
// with a new `sid`. `agent_user_id` is the agent's pairwise ID for a person
// and is joined to nothing but `account_id`. Idle for 30 days or ended, a row
// answers `session_ended`. Like the OAuth tables: CRUD, not events, and no
// foreign keys (ADR-025).
export const agentSessions = pgTable(
  "agent_sessions",
  {
    id: uuid("id").primaryKey(),
    // The agent's protocol `client_id`: its metadata document's URL.
    clientId: text("client_id").notNull(),
    sid: text("sid").notNull(),
    agentUserId: text("agent_user_id").notNull(),
    agentId: text("agent_id"),
    // A `users.id`, set by the first request that carried an access token.
    accountId: text("account_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: "date" }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [
    uniqueIndex("agent_sessions_client_sid_user").on(t.clientId, t.sid, t.agentUserId),
    // The retention sweep deletes by it (`sweepAgentSessions`).
    index("agent_sessions_last_seen").on(t.lastSeenAt),
  ],
);

// A Personal Agent the operator cut off (ADR-089 decision 3), by protocol
// `client_id`. Part 4 reads and writes it; this part only creates the table so
// the milestone has one migration.
export const oauthClientBlocks = pgTable("oauth_client_blocks", {
  clientId: text("client_id").primaryKey(),
  blockedAt: timestamp("blocked_at", { withTimezone: true, mode: "date" }).notNull(),
  // A `users.id`: the operator who blocked it.
  blockedBy: text("blocked_by").notNull(),
});

// What a Personal Agent reported about a task (ADR-089 decision 11, part 5).
// The text is data, never a prompt.
export const agentFeedback = pgTable(
  "agent_feedback",
  {
    id: uuid("id").primaryKey(),
    clientId: text("client_id").notNull(),
    task: text("task").notNull(),
    description: text("description").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [index("agent_feedback_created").on(t.createdAt)],
);
