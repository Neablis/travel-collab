import { z } from "zod";
import { Location, NameMatch } from "./activity.ts";

/**
 * The public REST API's wire vocabulary (M22, the 2026-09-16 design).
 *
 * **Two surfaces, and this file owns the words of exactly one.**
 * `apps/web/src/app/api/v1/**` is the public API: versioned, reachable with an
 * account's API token, and documented. Everything else under
 * `apps/web/src/app/api/**` is the frontend's BFF — session-cookie only, never
 * token-reachable, free to change shape without notice. **A route is public if
 * and only if its file is under `v1/`** (Decision 1), which is why there is no
 * registry constant here and must never be one: the Next.js file router already
 * decides the URL, and a second list of the same truth is the drift invariant 5
 * exists to stop.
 *
 * **This file owns the words and nothing else**, on the same split as
 * `entitlement.ts` (ADR-045 rule 6). Which scopes a given *token* holds is a
 * row in `api_tokens`; which scope a given *route* demands is a field on that
 * route's declaration. Neither lives here.
 *
 * **Phase 0 of five.** Nothing reads these yet — the storage, the `route()`
 * wrapper and the token UI are Phases 1 through 3. The vocabulary lands first
 * because everything after it depends on the words, and a word changed after
 * its second consumer exists is a migration rather than an edit.
 */

/**
 * What an API token may do. A capability, never a resource and never a route.
 *
 * **Eleven, deliberately not per-endpoint and not per-table** (Decision 4,
 * confirmed by Mitchell 2026-09-16). Coarser — a single `read` and `write` —
 * makes one token do everything and stops the scope system meaning anything.
 * Finer, per resource, is roughly sixteen strings most callers would never set
 * differently from their neighbour.
 *
 * **`sharing:write` is separate from `trips:write`, and that separation was a
 * gap found by writing this list out in plain language rather than by design.**
 * The first draft had seven, and under it *creating an invite* fell under
 * `trips:write`, because an invite is an ordinary table write against a trip.
 * The module map is what says that is wrong: **"let another person into my trip"
 * is Access & Membership, not Trip Planning.** A token minted to sync an
 * itinerary from a calendar should not be able to hand a stranger editor rights,
 * and under the seven-scope draft it silently could.
 *
 * **No ordering export and no `atLeast`** — the same refusal as `PlanId`, for
 * the same reason (ADR-045 rule 4). A comparison operator anywhere near this
 * forces every later scope to be a superset of an earlier one, permanently and
 * quietly. **`trips:write` does not imply `trips:read`**; a token asks for both.
 *
 * **Three absences are load-bearing rather than TODOs**, each fixed by Mitchell
 * at placement: nothing for AI (a token may not spend model budget, so `/ask`
 * and `/ask/apply` are not in `v1` and no string here names them), nothing for
 * admin (`/api/admin/**` keeps its 404-on-failure posture), and nothing for
 * billing writes (checkout and the portal move money and are session-only
 * forever).
 */
export const ApiScope = z.enum([
  "trips:read",
  "trips:write",
  "notebook:read",
  "notebook:write",
  "library:read",
  "library:write",
  "sharing:write",
  "account:read",
  "places:read",
  "current:read",
  "current:write",
]);
export type ApiScope = z.infer<typeof ApiScope>;

/** Every scope, for a call site that must handle all of them. */
export const API_SCOPES: readonly ApiScope[] = ApiScope.options;

/**
 * Which scopes need Premium, exhaustively (decision 10, 2026-12-12).
 *
 * **Reading through a connector or a token is free; writing is Premium.**
 * Every `:write` scope is Premium, and so is `places:read`, the one
 * read-named exception: it reads nothing of the account's, but every lookup
 * spends a geocoding budget shared by every account, so a free tier holding
 * it could spend Premium accounts' share. That is the same reason
 * `current:read` never carried it. The other five reads, `current:read`
 * included, are free on every plan.
 *
 * **A Record, not a suffix check.** `scope.endsWith(":write")` would classify
 * `places:read` free and would silently classify the next scope anyone adds.
 * A new scope fails to compile here until somebody decides which side of the
 * paywall it is on, the same exhaustiveness `SCOPE_CATALOGUE` forces for copy.
 */
export const SCOPE_REQUIRES_PREMIUM: Readonly<Record<ApiScope, boolean>> = Object.freeze({
  "trips:read": false,
  "trips:write": true,
  "notebook:read": false,
  "notebook:write": true,
  "library:read": false,
  "library:write": true,
  "sharing:write": true,
  "account:read": false,
  "places:read": true,
  "current:read": false,
  "current:write": true,
});

/** Whether using this scope needs the Premium plan (`api.tokens`). */
export function scopeRequiresPremium(scope: ApiScope): boolean {
  return SCOPE_REQUIRES_PREMIUM[scope];
}

/** The scopes a free account may use through a connector or token: the five reads. */
export const FREE_READ_SCOPES: readonly ApiScope[] = API_SCOPES.filter(
  (scope) => !SCOPE_REQUIRES_PREMIUM[scope],
);

/** The scopes only Premium may use: every write, plus `places:read` for its shared geocoding spend. */
export const PREMIUM_SCOPES: readonly ApiScope[] = API_SCOPES.filter(
  (scope) => SCOPE_REQUIRES_PREMIUM[scope],
);

/** One scope, in the words a person reads when deciding whether to grant it. */
export interface ApiScopeDescription {
  /** Two or three words, for the checkbox label. */
  readonly title: string;
  /** Two sentences, in the second person: what the holder may actually do, then which tasks need the scope and whether a task completes without it (Poppy 1.0 §4.7). */
  readonly description: string;
}

/**
 * What each scope means, in the words the token-creation UI has to use.
 *
 * **Exhaustive over `ApiScope`, and that is the entire point.** A new scope
 * **fails to compile** until somebody writes the sentence a person reads when
 * deciding whether to grant it. The alternative — writing the copy when the UI
 * is built — means the sentences get drafted in a hurry by whoever happens to
 * be building a form, long after the person who knew what the scope was for.
 *
 * **Copy in a contracts package is deliberate here**, and it has precedent:
 * `AdminGrantInput`'s refusal message is user-facing text in this same package.
 * These sentences are not one screen's decoration — they are what `openapi.json`
 * will publish (Decision 9) and what the token UI will render (Phase 3), and two
 * copies of them would disagree within a release.
 *
 * **Reads of the sharing surface stay under `trips:read`** — listing your own
 * trip's share links is not more sensitive than reading the trip. One thing to
 * re-check when the DTO exists: if listing invites exposes third-party email
 * addresses, that read earns its own scope after all.
 */
export const SCOPE_CATALOGUE: Readonly<Record<ApiScope, ApiScopeDescription>> = Object.freeze({
  "trips:read": {
    title: "Read trips",
    description:
      "See your trips, their days and stops, costs, history, and existing share links. Reading or listing your trips needs this scope, though current:read also reads the trips under way now or starting within three days; without either, your trips stay hidden, though public Discover playbooks can still be browsed.",
  },
  "trips:write": {
    title: "Change trips",
    description:
      "Create, change and delete trips, days and stops; undo, redo and revert. Creating or changing a trip needs this scope, though current:write also changes the days and stops of a trip under way now or starting within three days; without either, trips can only be read.",
  },
  "notebook:read": {
    title: "Read the Notebook",
    description:
      "Read the Notebook pages on a trip. Opening a Notebook page needs this scope, though current:read also opens the pages on a trip under way now or starting within three days; without either, trip tasks still work but Notebook content stays hidden.",
  },
  "notebook:write": {
    title: "Write the Notebook",
    description:
      "Create, change and delete the Notebook pages on a trip. Writing a Notebook page needs this scope; without it, Notebook pages can only be read.",
  },
  "library:read": {
    title: "Read your library",
    description:
      "Read your saved-days library and your Playbooks (a Playbook is a view over saved days), and browse published Playbooks. Reading your saved days or your Playbooks needs this scope or current:read; without either, trip tasks still work, and only published Playbooks can be browsed.",
  },
  "library:write": {
    title: "Change your library",
    description:
      "Create, edit, import and delete saved days and Playbooks, and publish or unpublish them to Discover. Changing the library needs this scope; without it, saved days and Playbooks can only be read.",
  },
  "sharing:write": {
    title: "Invite and share",
    description:
      "Invite people to a trip and revoke invites, and create or revoke share links. Inviting someone or sharing a trip needs this scope; without it, trips can be managed but not shared.",
  },
  "account:read": {
    title: "Read your account",
    description:
      "See who you are and what plan you hold. Checking your account or plan needs this scope or current:read; without either, trip and library tasks still work.",
  },
  // Honest about the spend (Mitchell, 2026-09-30): it reads nothing of yours,
  // but every lookup costs a geocoding budget everyone shares.
  "places:read": {
    title: "Search places",
    description:
      "Look up real places by name, outside any trip. Searching places is on the Premium plan, because every search counts against your daily geocoding allowance (the one the app's own place search uses) and a daily budget shared by every account; one token may make at most 100 a day. Finding a place by name outside a trip needs this scope, while a trip's own place search takes trips:write instead; without either, stops can still be added with coordinates, but not found by name.",
  },
  // **The narrow pair** (Mitchell, 2026-11-15): an agent that only needs the
  // trip a person is on should not also read every planned and past trip. A
  // current trip is one under way now or starting within three days
  // (`SOON_DAYS = 3`); anything else stays hidden from these scopes.
  // `current:read` also carries the read-only scopes that are not trip-scoped
  // (`library:read`, `account:read`) and the Notebook on a current trip — but
  // never `places:read`, whose every lookup spends the shared geocoding budget.
  "current:read": {
    title: "Read current trips",
    description:
      "See the trips under way now or starting within three days, with their days and stops, costs, history and share links, and the Notebook pages on those trips, plus your saved-days library, Playbooks and account. Reading a current trip needs this scope or trips:read; without either, your trips stay hidden, though public Discover playbooks can still be browsed.",
  },
  "current:write": {
    title: "Change current trips",
    description:
      "Change the days and stops of the trips under way now or starting within three days, and undo, redo or revert those changes. Those changes need this scope or trips:write, while editing the trip itself (its name, dates or cover, or deleting or restoring it) still needs trips:write; without either, current trips can only be read.",
  },
});

/** How much a scope can change, as the Personal Agent Protocol words it (spec 4.7). */
export type ScopeChanges = "none" | "reversible" | "irreversible";

/** What the most consequential action under one scope does, for `poppy.json`'s `scope_hints`. */
export interface ScopeHint {
  readonly changes: ScopeChanges;
  /** Whether any action under the scope shows or changes the person's own data. */
  readonly personal_data: boolean;
}

/**
 * A hint for every scope (ADR-089 decision 9), exhaustive for the same reason
 * `SCOPE_CATALOGUE` is. The spec asks for the **most consequential** action
 * under a scope, so a scope that can delete anything is `irreversible` even
 * where undo covers the rest: the hint is the worst case, not the usual one.
 * Publishing to Discover is why `library:write` is `irreversible`.
 */
export const SCOPE_HINTS: Readonly<Record<ApiScope, ScopeHint>> = Object.freeze({
  "trips:read": { changes: "none", personal_data: true },
  "trips:write": { changes: "irreversible", personal_data: true },
  "notebook:read": { changes: "none", personal_data: true },
  "notebook:write": { changes: "irreversible", personal_data: true },
  "library:read": { changes: "none", personal_data: true },
  "library:write": { changes: "irreversible", personal_data: true },
  "sharing:write": { changes: "irreversible", personal_data: true },
  "account:read": { changes: "none", personal_data: true },
  "places:read": { changes: "none", personal_data: false },
  "current:read": { changes: "none", personal_data: true },
  "current:write": { changes: "irreversible", personal_data: true },
});

/**
 * Every way a `v1` request can fail, as a wire code.
 *
 * **An enum rather than free strings, so a route cannot invent one.** The
 * wrapper owns the envelope (Decision 10) and every code below is emitted by the
 * wrapper itself, not by a handler — which is what keeps the set small and
 * keeps a caller's error handling from breaking when an endpoint is added.
 *
 * Kebab-case, matching the one wire code that already exists
 * (`ai-not-entitled`, `modelSelection.ts:181`).
 *
 * **`token-expired` and `token-revoked` are two codes for one HTTP status, on
 * purpose** (Decision 13). Both are 401, and an integrator reading the response
 * has to be able to tell "mint a new one" from "you were cut off" — a single
 * `unauthenticated` makes a scheduled expiry look like a security incident.
 *
 * **`insufficient-scope` names the scope it wanted.** That leaks nothing a
 * caller does not already know about its own token, and it saves a support round
 * trip.
 *
 * **`not-entitled` is 402**, matching `AI_NOT_ENTITLED_STATUS` rather than
 * inventing a second shape for the same idea. Since decision 10 (2026-12-12)
 * it is per scope: reading is free, so it answers only a Premium scope
 * (`SCOPE_REQUIRES_PREMIUM`) presented by an account without Premium, whether
 * the credential was minted free, granted free, or kept through a lapse. A
 * lapse disables Premium scopes without revoking the credential, so the code
 * says "your plan", not "your token", and `details` names the scope and the
 * upgrade page.
 */
export const ApiErrorCode = z.enum([
  /** 400 — the request did not parse against the endpoint's declared schema. */
  "invalid-request",
  /** 401 — no credential, or one that does not resolve to an account. */
  "unauthenticated",
  /** 401 — the token was real and its `expiresAt` has passed. Mint a new one. */
  "token-expired",
  /** 401 — the token was real and someone revoked it. */
  "token-revoked",
  /** 402 — this scope is Premium and the owner's plan does not grant `api.tokens`. */
  "not-entitled",
  /** 403 — the token does not hold the scope this endpoint declares. */
  "insufficient-scope",
  /** 403 — the token is restricted to trips that do not include this one. */
  "trip-out-of-scope",
  /** 403 — the *account* lacks the role this endpoint declares on this trip. */
  "forbidden",
  /** 404 — no such resource, or one this account may not know exists. */
  "not-found",
  /**
   * 409 — the resource moved under the request. Retry with a fresh read.
   *
   * **The planning domain's own refusal, and the reason this code exists at
   * all.** `executeTripCommand` answers `concurrency-conflict` when an append
   * loses the optimistic-concurrency race, and every other route in the app has
   * mapped that to 409 since M1. `v1` mapped it to 400 and this enum had no
   * word for it, which told an integrator their request was malformed when what
   * it actually was, was early.
   */
  "conflict",
  /**
   * 422 — a cover URL failed the set-time check (ADR-081 item 4) and nothing
   * was saved. `details.reason` says which check, and never what the host
   * resolved to.
   */
  "cover-url-rejected",
  /** 429 — rate limited. Carries `Retry-After`. */
  "rate-limited",
  /** 500 — ours, and unexplained. */
  "server-error",
  /** 503 — a dependency we fail closed on, including the rate-limit counter store. */
  "service-unavailable",
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCode>;

/**
 * The one error envelope every `v1` route returns.
 *
 * Today's BFF routes return `{ error: "unauthenticated" }` as a bare string,
 * inconsistently. **That is not migrated and this does not replace it** — the
 * frontend routes keep what they have, and this is the shape `v1` commits to.
 *
 * `details` is for the machine-readable half of a validation failure (which
 * field, what was wrong). It is `unknown` rather than a shape because the only
 * producer is the wrapper's own zod error formatting, and pinning that here
 * would freeze zod's error shape into our public contract.
 */
export const ApiError = z.object({
  error: z.object({
    code: ApiErrorCode,
    /** Plain English, safe to show a developer. Never a stack, never SQL. */
    message: z.string().min(1),
    details: z.unknown().optional(),
  }),
});
export type ApiError = z.infer<typeof ApiError>;

/**
 * The `tc_` prefix every token secret carries.
 *
 * **Greppability is the whole reason it exists**: GitHub's secret scanning
 * matches on a known prefix, and a human reading a log can tell what they are
 * looking at. It is not a namespace and nothing parses it.
 */
export const API_TOKEN_PREFIX = "tc_";

/**
 * How many leading characters of a secret are stored and shown (`tc_7Fq2xR9a…`).
 *
 * Display only. Long enough to tell two tokens apart in a list, far too short to
 * narrow a 256-bit secret.
 */
export const API_TOKEN_PREFIX_LENGTH = 8;

/**
 * The prefixes of the OAuth server's three secrets (ADR-083 §4): an access
 * token, a refresh token and an authorization code. Greppable for the same
 * reason `tc_` is, and distinct from it so a leaked one says which it is.
 */
export const OAUTH_ACCESS_PREFIX = "tco_";
export const OAUTH_REFRESH_PREFIX = "tcr_";
export const OAUTH_CODE_PREFIX = "tcc_";

/**
 * Why a token was revoked: `owner` from the token list, `storage-changed` when
 * token storage moved to a keyed HMAC (migration 0069, ADR-083 §3) and every
 * token minted before it was cut off. Null on a live token, and on one revoked
 * before reasons were recorded.
 */
export const ApiTokenRevokedReason = z.enum(["owner", "storage-changed"]);
export type ApiTokenRevokedReason = z.infer<typeof ApiTokenRevokedReason>;

/**
 * The longest life a token may be given, in days (Decision 13).
 *
 * **Mandatory expiry, and "never" is not offerable.** Mitchell, 2026-09-16:
 * *"yes mandatory token expiration, but lets pick a reasonable max, 1 year
 * long?"* One year is a defensible ceiling rather than an arbitrary one —
 * GitHub's fine-grained personal access tokens cap at 366 days for the same
 * reason: an unbounded credential is one whose blast radius only ever grows.
 *
 * **A longer request is a 400, never a silent clamp.** Quietly shortening a
 * lifetime someone asked for is how an integration dies on a date nobody chose.
 */
export const API_TOKEN_MAX_LIFETIME_DAYS = 365;

/** The lifetime offered by default — the length most integrations actually need. */
export const API_TOKEN_DEFAULT_LIFETIME_DAYS = 90;

/**
 * The owner's view of a token they hold. **Never the secret.**
 *
 * The secret is returned exactly once, by the creation call, and is not stored
 * in a form anything can return again (Decision 6) — a keyed HMAC at rest, and this
 * DTO is why that costs nothing: no screen needs the plaintext back.
 *
 * **This breaks with the invite/share precedent deliberately.** `TripShare`
 * carries its `token` in plain text and the schema says exactly why — *"because
 * the owner's invite list has to be able to re-show a link they already handed
 * out."* That justification does not transfer: an API token is shown once and
 * never again, which is what a user expects and what every comparable product
 * does.
 *
 * **No entitlement field, and there must never be one.** Whether the owner may
 * use this token is resolved per request from the database — never cached here
 * and never read from a JWT — because a downgrade must bite before a token
 * refreshes, and a token lives for months (M20's third rule, Decision 12).
 *
 * **No `expired` or `expiresIn` boolean either.** `expiresAt` and `revokedAt`
 * are the facts; "expires in 12 days" and "expired" are renderings of them
 * against the reader's own clock. A server-computed boolean would be stale the
 * moment it was serialised.
 */
export const ApiToken = z.object({
  tokenId: z.string().guid(),
  /** What the user called it. */
  name: z.string().min(1),
  /** The first `API_TOKEN_PREFIX_LENGTH` characters, for the list. Display only. */
  prefix: z.string().min(1),
  /**
   * What this token may do — a set, stored as an array and never ordered.
   *
   * Parsed through `ApiScope` on the way out of the database, because a `text[]`
   * column is not a guarantee.
   *
   * **No `.min(1)` here, unlike `ApiTokenCreateInput`, and the asymmetry is the
   * point.** Minting a scopeless token is refused; *listing* one is not. If a
   * row ever ends up with no scopes — a bad migration, someone's SQL — the
   * owner needs to see it in order to revoke it, and a read schema that refuses
   * to parse it would hide the one token they most need to find.
   */
  scopes: z.array(ApiScope),
  /**
   * The trips this token is confined to, or `null` for account-wide.
   *
   * **`null` follows membership live** — every trip the owner can reach,
   * including ones created later. A list is exactly those trips, and only while
   * the owner still holds the role the endpoint demands, because the role check
   * is the unchanged one that already runs for a session.
   */
  tripIds: z.array(z.string().guid()).nullable(),
  createdAt: z.string(),
  /**
   * When this token was last accepted, coarse to five minutes (Decision 7).
   *
   * **Deliberately imprecise.** Writing a row on every authenticated read is a
   * write on a read path; the only question anyone asks of this field is "was
   * this used today", and five-minute precision answers it. `null` until first
   * use.
   */
  lastUsedAt: z.string().nullable(),
  /** Mandatory, and at most `API_TOKEN_MAX_LIFETIME_DAYS` after creation. */
  expiresAt: z.string(),
  /**
   * When someone revoked it, or `null`.
   *
   * **Expiry and revocation are resolved on read and never swept** — the
   * `entitlement_grants` rule. An expired token is refused, not deleted, so its
   * row stays listable and a user can see what lapsed and why.
   */
  revokedAt: z.string().nullable(),
  /** Why it was revoked, so the list can say what to do. Null while live. */
  revokedReason: ApiTokenRevokedReason.nullable(),
});
export type ApiToken = z.infer<typeof ApiToken>;

/**
 * The one and only response that carries a token's secret.
 *
 * A separate type from `ApiToken` rather than an optional field on it, because
 * an optional secret is one a list endpoint can forget not to fill in. A shape
 * that only the creation path can construct cannot leak from the read path.
 */
export const ApiTokenCreated = z.object({
  token: ApiToken,
  /**
   * `tc_<base64url(32 random bytes)>`. **Shown once, stored nowhere.**
   *
   * The only copy that will ever exist is the one in this response body.
   */
  secret: z.string().min(1),
});
export type ApiTokenCreated = z.infer<typeof ApiTokenCreated>;

/**
 * What a person fills in to mint a token.
 *
 * **`expiresInDays` is required, because expiry is** (Decision 13). Optional
 * with a default would let "forever" be chosen by an omitted field, which is the
 * same reasoning that made `AdminGrantInput.expiresAt` nullable rather than
 * optional — except that here there is no "forever" to choose at all.
 *
 * **`tripIds` is nullable rather than optional** for the same reason: confining
 * a token to two trips and forgetting to confine it are different intentions,
 * and an absent field would express both.
 */
export const ApiTokenCreateInput = z.object({
  name: z.string().min(1).max(100).refine(
    (name) => name.trim().length > 0,
    "Give the token a name — a blank one is indistinguishable from every other in the list.",
  ),
  /**
   * At least one scope. A token with none is a credential that can do nothing,
   * which is not a safe default but a mistake wearing one.
   */
  scopes: z.array(ApiScope).min(1),
  /** `null` for account-wide; a non-empty list to confine it to those trips. */
  tripIds: z.array(z.string().guid()).min(1).nullable(),
  expiresInDays: z
    .number()
    .int()
    .min(1)
    .max(
      API_TOKEN_MAX_LIFETIME_DAYS,
      `A token may live at most ${API_TOKEN_MAX_LIFETIME_DAYS} days. Ask for fewer, or mint a new one when this expires.`,
    ),
});
export type ApiTokenCreateInput = z.infer<typeof ApiTokenCreateInput>;

/**
 * Why a connected app's grant ended (ADR-083 §4): `owner` pressed Disconnect;
 * `client` is the app revoking its own refresh token (RFC 7009);
 * `code-reuse` and `refresh-reuse` are the server cutting off a grant whose
 * secret was presented twice. Null while it is live.
 */
export const ConnectedAppRevokedReason = z.enum(["owner", "client", "code-reuse", "refresh-reuse"]);
export type ConnectedAppRevokedReason = z.infer<typeof ConnectedAppRevokedReason>;

/**
 * One app a person connected through OAuth, as Account → Connected apps lists
 * it (M55 D10). Session-only, like the token list, and for the same reason.
 *
 * **What the person consented to and nothing of the server's.** No secret, no
 * client id, and the redirect only as its host: the host is where the codes
 * went, which is the fact a person can judge; the path is not.
 *
 * As `ApiToken`: the timestamps are the facts and no derived verdict is sent,
 * and no entitlement is cached here, because a lapse is read per request.
 */
export const ConnectedApp = z.object({
  grantId: z.string().guid(),
  /** What the client called itself at consent: its own claim, never verified. */
  clientName: z.string(),
  redirectHost: z.string(),
  /** The redirect is Claude's own callback (`RECOGNISED_REDIRECTS`), so the name can be trusted. */
  recognised: z.boolean(),
  /** What the person allowed. No `.min(1)`: a grant to list is a grant to disconnect. */
  scopes: z.array(ApiScope),
  createdAt: z.string(),
  /** Coarse to five minutes, as `ApiToken.lastUsedAt`. */
  lastUsedAt: z.string().nullable(),
  /** A year after consent; no refresh outlives it. */
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  revokedReason: ConnectedAppRevokedReason.nullable(),
  /**
   * Set when the app is a Personal Agent (Poppy 4.1): one that signs in as
   * itself with a key. `logoUri` is the logo its own metadata document named,
   * on its own domain, or null. Null for every other app.
   */
  personalAgent: z.object({ logoUri: z.string().nullable() }).nullable(),
});
export type ConnectedApp = z.infer<typeof ConnectedApp>;

/**
 * What happened to a stop's location on a v1 write, sent as the
 * `Geocode-Outcome` response header whenever the body carried a `location`.
 *
 * A header rather than a body field so `TripDetail`, the published response,
 * does not change shape. The body also shows the result directly:
 * `location.lat` is absent when nothing resolved.
 */
export const GeocodeOutcome = z.enum([
  "provided",        // the caller sent lat/lng; nothing was looked up
  "address",         // coordinates came from geocoding `location.address`
  "name",            // coordinates came from geocoding `location.name`
  "no-match",        // looked up, vendor found nothing; saved without coordinates
  // A name lookup's answer was refused (KI-2026-11-03): its own name is a
  // different place's, or it sits outside the trip's region (unless the
  // caller named a country the trip has no stop in yet). Never stored. `city`: pinned at the centre of the stop's
  // `city` instead, `precision: "city"`. `rejected`: saved without coordinates.
  "city",
  "rejected",
  "quota-exhausted", // the owner's daily geocode allowance is spent; saved without coordinates
  "unavailable",     // geocoder unconfigured, erroring, or quota store down; saved without coordinates
]);
export type GeocodeOutcome = z.infer<typeof GeocodeOutcome>;
export const GEOCODE_OUTCOME_HEADER = "Geocode-Outcome";
/**
 * The same outcome vocabulary for a stop's `endLocation` (M24). Sent only when
 * the body carried one, so `Geocode-Outcome` keeps meaning exactly what it
 * meant before: the outcome for `location`.
 */
export const GEOCODE_OUTCOME_END_HEADER = "Geocode-Outcome-End";

/**
 * `GET /v1/geocode` and `GET /v1/trips/{tripId}/geocode` — each result is a `Location` a caller can send
 * back as a stop's `location` unchanged (the extra `nameMatch` is dropped by the write), plus whether
 * its own name is the place `q` asked for. `not-comparable` is a name the check cannot read (a
 * local-script name for a romanised query), which is not a mismatch.
 */
export const GeocodeCandidate = Location.extend({
  nameMatch: NameMatch.describe("Whether this candidate's own name is the place `q` asked for. Treat a `mismatch` as a different place."),
});
export type GeocodeCandidate = z.infer<typeof GeocodeCandidate>;
export const GeocodeCandidates = z.object({ results: z.array(GeocodeCandidate) });
export type GeocodeCandidates = z.infer<typeof GeocodeCandidates>;
