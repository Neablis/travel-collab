import type { z } from "zod";
import {
  ApiErrorCode,
  type ApiScope,
  type TripDetail,
  type TripRole,
} from "@tc/contracts";
import { touchLastUsed } from "@/server/api-tokens";
import { touchGrantLastUsed } from "@/server/oauth/grants";
import { oauthChallenge, oauthIssuer } from "@/server/oauth/metadata";
import { inMcpDispatch } from "@/server/oauth/dispatchContext";
import { poppyError } from "@/server/poppy/errors";
import { poppyGate, unknownTokenResponse } from "@/server/poppy/sessions";
import type { AccessRefusal } from "@/server/oauth/verifyAccess";
import { PublicApiError } from "./commands";
import { TOO_LARGE, readCapped } from "@/server/platform/readBody";
import { tripAccessFor, type TripAccessDenial } from "@/server/access/trip-access";
import { consumeQuota, signedOutClientReadQuota, signedOutReadQuota, type QuotaPolicy } from "@/server/entitlements/quota";
import {
  completeKey,
  readIdempotencyKey,
  releaseKey,
  REPLAYED_HEADER,
  requestHash,
  reserveKey,
} from "./idempotency";
import {
  actorHasScope,
  actorMayReachTrip,
  actorPremiumScopeBlocked,
  credentialKey,
  resolveActor,
  SIGNED_OUT_ACTOR,
  type Actor,
  type ActorRefusal,
} from "./actor";

// **The one wrapper every public endpoint is declared through** (M22 Phase 2,
// Decision 2). Modelled on ADR-037's `WidgetDef`: one module carries everything
// about itself, and nothing about it lives anywhere else.
//
// **This file is the milestone's thesis.** Everything cross-cutting happens here
// exactly once — credential resolution, scope check, trip confinement, the role
// gate, request parsing, response validation, the error envelope, status codes,
// `WWW-Authenticate`, rate limiting, `last_used_at`, pagination. What a new
// endpoint costs is a declaration of intent: a scope string, maybe a role, the
// schemas it needed anyway, and the thing it actually does.
//
// **That irreducible declaration is a feature, not a residue.** `MINIMUM_ROLE`
// in `accessPolicy.ts` makes the same trade for the same reason — *"an
// exhaustive Record so a new TripCommand fails to compile until someone decides
// who may run it."* A route that had to declare nothing would be a route nobody
// decided the authority of.
//
// **There is no route registry here or anywhere.** A route is public if and only
// if its file lives under `src/app/api/v1/**` (Decision 1). The Next.js file
// router already decides the URL and cannot drift from itself; a hand-kept list
// beside it is the second copy invariant 5 exists to stop. What makes that
// enforceable rather than aspirational is `conformance.test.ts`, which walks
// `v1/**` and fails on an export that did not come through this function.

/** The HTTP methods a `v1` route may export. */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Where the wrapper finds the trip id a trip-scoped endpoint is about.
 *
 * - `"path"` — the `[tripId]` segment, so every request names one.
 * - `{ body }` — read out of the *parsed* body, for a write that names its
 *   source trip there (`POST /v1/library`, `POST /v1/playbooks`). `null` means
 *   this request is about no trip: it runs tripless, and a trip-confined token
 *   is refused on it exactly as on an endpoint with no trip at all.
 *
 * **One mode, not a per-handler check** (KI-2026-09-24-a). A trip named in the
 * body used to be gated by hand in the handler, which a confined token never
 * reached — `route()` had already refused it as tripless — so a token confined
 * to trip T could not keep a day of T. Declared here, the same two gates run in
 * the same order whichever place the id came from.
 */
export type TripSource = "path" | { readonly body: (body: unknown) => string | null };

/**
 * An error status a handler may declare in `errors` — the ones a handler's own
 * refusal can add to what the wrapper already answers. 400/401/402/403/429/
 * 500/503 are the wrapper's or the scope's and are derived, never declared.
 */
export type DeclaredErrorStatus = 404 | 409 | 422;

interface BaseDef {
  /**
   * One plain line saying what this endpoint does, in the caller's words —
   * published as the operation's OpenAPI `summary`.
   *
   * **Required, so the compiler refuses an endpoint without one.** The generated
   * reference used to title every operation `"GET /v1/…"`, which restates the
   * path and tells an integrator nothing; an external agent reading it missed
   * the place search entirely because `GET /v1/trips/{tripId}/geocode` did not
   * say what it was for.
   */
  readonly summary: string;
  /**
   * The operation's published `operationId`, when the derived one would mislead.
   *
   * **Derived by default, declared only as an override.** The generator names
   * every operation from its method and route (`listTrips`, `deleteTripShare`),
   * which is stable exactly as long as the route is — and a route rename
   * breaks a generated client either way. An endpoint whose route noun is not
   * its verb (`GET /v1/geocode` is a place search, not a "get geocode")
   * declares the name a client should call it. Uniqueness across the document
   * is the generator's to refuse, since no declaration can see the others.
   */
  readonly operationId?: string;
  /**
   * Error statuses this handler can answer beyond the ones the wrapper and
   * the declaration already imply.
   *
   * **The published error contract, declared where it is true.** Every
   * operation can answer the wrapper's own refusals (400, 401, 403, 429, 500,
   * 503), a Premium scope adds 402, a named trip or path id adds 404, and an
   * idempotent write adds the in-flight 409 — the generator derives those, so
   * they cannot drift from the gates that produce them. What it cannot derive
   * is a handler's own `PublicApiError`: a command write losing the append
   * race (409), a cover URL refused at set time (422). Those are declared
   * here, beside the handler that throws them, and published as that status's
   * `ApiError` component. A status the wrapper already implies does not
   * belong here; `declare` refuses a repeat and anything outside the set a
   * handler may add.
   */
  readonly errors?: readonly DeclaredErrorStatus[];
  /**
   * Optional prose for what the one-line `summary` cannot hold — a shape
   * difference a caller would otherwise trip over, an ordering rule. Published
   * after the scope and role lines in the operation's OpenAPI `description`.
   */
  readonly description?: string;
  /**
   * The single scope a token must hold. A session holds every scope.
   *
   * **Absent only on a public read** (`signedOut`): the data is published
   * for everyone, so no scope is asked of any caller, signed in or out
   * (gap 9, Mitchell 2026-12-12). A grant that unticks every read scope
   * still reads it; what stays gated is everything private, by the scopes
   * on those endpoints. `declare` refuses the absence anywhere else, and
   * refuses a scope beside `signedOut`, so the two spellings of a public
   * read cannot drift apart.
   */
  readonly scope?: ApiScope;
  /**
   * A second scope that also satisfies this endpoint — the narrow `current:*`
   * twin of a `trips:*` scope (`current:read` for `trips:read`,
   * `current:write` for `trips:write`). The current-trip question stays in the
   * handler, via `tripNow`; this only opens the wrapper's gate. A refusal
   * still names `scope`, and `details.required` stays that one string, so the
   * wire shape never depends on which of the two the caller holds.
   */
  readonly orScope?: ApiScope;
  /**
   * A public read. Answers a Personal Agent's Session that carries no access
   * token (Poppy 5.4, ADR-089 decision 5), and only that: a request with no
   * `Poppy-Session`, or with a credential that fails, is refused as ever.
   * No scope is asked of anyone, so `scope` is left out beside it; it may
   * not be declared on a write or a trip endpoint. `ctx.actor.via` is
   * `"signed-out"` for the tokenless Session.
   */
  readonly signedOut?: true;
  /**
   * Declares this endpoint is about one trip, and where its id comes from.
   *
   * Setting it buys three things at once: the token's trip confinement is
   * checked, the member role gate runs, and `ctx.trip` arrives as a parsed
   * `TripDetail` the handler did not have to load.
   */
  readonly trip?: TripSource;
  /** The minimum `TripRole` on that trip. Required with `trip`, meaningless without. */
  readonly role?: TripRole;
  readonly query?: z.ZodTypeAny;
  readonly body?: z.ZodTypeAny;
  /**
   * A ceiling on the request body, in bytes. Refused as a 400 **naming the
   * limit**, never clamped or truncated — the same rule `?limit=` follows, and
   * for the same reason: a caller who sent 8 MB and silently got the first 2
   * has a trip missing its last four days and nothing to read about why.
   *
   * **Here rather than in a handler**, because the wrapper owns body reading
   * and a handler never sees the `Request`. Doing it in a handler would mean a
   * second read of a body that has already been consumed, and a second error
   * shape on a surface whose whole claim is one envelope.
   *
   * Only endpoints whose legitimate body can pass the wrapper's default
   * ceiling (`DEFAULT_MAX_BODY_BYTES`) set it — the file-shaped imports, a
   * notebook page, an inline Playbook. Everything else inherits the default:
   * before Dec 27, 2026 an undeclared body was buffered unbounded, bounded in
   * production only by Cloudflare's ~100 MB upload cap, which is a platform
   * assumption and not a code guarantee.
   */
  readonly maxBodyBytes?: number;
  /**
   * The success status, when the default is wrong.
   *
   * `GET`/`PATCH`/`DELETE` answer 200 and `POST` answers 201, because a POST
   * usually creates something. The exceptions are the three actions REST has no
   * noun for — undo, redo and revert — which are POSTs that create nothing and
   * should say 200. One number, declared where it is true.
   */
  readonly status?: number;
  /** Response headers this endpoint may set, name → description, published in openapi.json. */
  readonly responseHeaders?: Readonly<Record<string, string>>;
  /**
   * Honour an `Idempotency-Key` header (ADR-051). `POST` and `PATCH` only.
   *
   * **Opt-in, per endpoint**, because a replay answers with a stored body
   * rather than running the handler — right for a write that creates
   * something, or for a change a late repeat would put back over a newer one,
   * wrong for anything whose answer should be fresh. The contract
   * (reservation, replay, mismatch, in flight, an unfinished or retryable
   * answer not kept, 24-hour expiry)
   * lives in `idempotency.ts` and is the same for every endpoint that sets this.
   *
   * `onReplay` runs when a stored answer is replayed instead of the handler, so
   * an endpoint that logs its outcomes can log that one too.
   */
  readonly idempotent?: true | { readonly onReplay?: (replay: ReplayInfo) => void };
}

/** What `idempotent.onReplay` is told: who asked, about what, and what they were given again. */
export interface ReplayInfo {
  readonly actor: Actor;
  readonly params: Readonly<Record<string, string>>;
  /** The parsed request body — the same request as the one first answered. */
  readonly request: unknown;
  readonly status: number;
  readonly body: unknown;
}

/** An endpoint returning one resource. */
export interface ResourceDef extends BaseDef {
  readonly response: z.ZodTypeAny;
  readonly handle: (ctx: HandlerContext) => Promise<unknown> | unknown;
}

/** An endpoint returning a page of a collection. */
export interface CollectionDef<I = unknown> extends BaseDef {
  readonly collection: {
    // Any input: an item schema with a defaulted field anywhere in it
    // (`TripCover.alt`, inside `DiscoverDay.cover`) takes less than it gives,
    // and only what it gives is published.
    readonly item: z.ZodType<I, unknown>;
    /**
     * The opaque cursor for an item — whatever the handler orders by.
     *
     * One line per collection endpoint, and it is the only pagination cost a
     * route pays. The wrapper owns the `?limit=` bounds, the `?cursor=`
     * round-trip, the `{ items, nextCursor }` envelope and the decision that
     * there is one shape for all of them.
     */
    readonly cursorOf: (item: I) => string;
  };
  readonly handle: (ctx: HandlerContext) => Promise<I[] | CollectionPage<I>> | I[] | CollectionPage<I>;
}

/**
 * A page that names its own cursor, for a handler that filters what it reads
 * and stops at a budget: its page can be short without being the end, which
 * the wrapper's one rule cannot tell from the items alone.
 */
export interface CollectionPage<I> {
  readonly items: I[];
  readonly nextCursor: string | null;
}

/**
 * **The response/handler correspondence is enforced at RUNTIME, not by the
 * compiler, and that is the deliberate trade.**
 *
 * Typing `handle`'s return against `response`'s inferred output is expressible,
 * and it costs the ergonomics this wrapper exists for: the declaration object
 * has to become eight inference sites, and a handler whose return needs a
 * widening cast starts fighting the schema instead of describing the endpoint.
 *
 * The runtime check is also the stronger one for a *public* API. A compiler
 * check proves the handler's declared type matches; it cannot prove the row the
 * database actually returned does. `route()` validates every response against
 * its own schema on the way out and answers 500 with a logged diff if it does
 * not — so a contract we published and then broke is caught by the first
 * request rather than by a caller's parser.
 * `route.int.test.ts` proves that refusal happens.
 */
export type MethodDef = ResourceDef | CollectionDef<CollectionItem>;

/**
 * The item type a collection declaration is checked against.
 *
 * **`any` as a CONSTRAINT, not as the declaration's own type.** A collection
 * endpoint annotates its `cursorOf` parameter with the real schema's type — one
 * word, at the one place in a collection where the item's shape matters — and is
 * fully checked there. What this widens is only what `route()` will *accept*,
 * and it has to be bivariant: `unknown` here rejects every honest declaration,
 * because `(trip: TripSummary) => string` is not assignable to
 * `(item: unknown) => string`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type CollectionItem = any;

/** The declaration object a `v1` route module exports. */
export type RouteDefs = { readonly [K in HttpMethod]?: MethodDef };

/**
 * Everything a handler is given.
 *
 * **One context type for both kinds of endpoint, deliberately.** Splitting it
 * into `HandlerContext` and a `PageContext` that extends it reads better and
 * costs the thing this wrapper exists for: TypeScript cannot contextually type a
 * parameter through a union of two function types whose parameters differ, so
 * every declaration's `({ actor, trip })` would become an implicit `any` and
 * each route would have to annotate its own context. One shared shape keeps the
 * declaration a declaration.
 */
export interface HandlerContext {
  readonly actor: Actor;
  readonly params: Readonly<Record<string, string>>;
  readonly query: unknown;
  readonly body: unknown;
  /**
   * Present exactly when the request is about a trip: always for `trip: "path"`,
   * and for `trip: { body }` when the body named one. Parsed, member-overlaid.
   */
  readonly trip?: TripDetail;
  /** The actor's role on that trip, when `trip` is present. */
  readonly role?: TripRole;
  /**
   * The page a collection endpoint was asked for.
   *
   * Always parsed, because the wrapper always owns `?limit=` and `?cursor=`.
   * A resource endpoint ignores it — `GET /v1/trips/:id` has one answer, and a
   * caller passing `?limit=2` to it is not paging anything.
   */
  readonly page: {
    /** Refused outside `[1, MAX_PAGE_LIMIT]`, never clamped into it. */
    readonly limit: number;
    /** The opaque cursor, or `null` for the first page. */
    readonly after: string | null;
  };
  /**
   * Headers the handler wants on its response. Sent on success and on a
   * deliberate `PublicApiError` refusal (e.g. `Retry-After` on a 429), never on
   * a 500 — a crashed handler's half-set headers describe nothing.
   */
  readonly responseHeaders: Headers;
}

/**
 * Build the cursor for a list ordered by `(sortKey, id)`.
 *
 * **Every keyset cursor needs the tie-break, not just the sort key.** Three of
 * this surface's collections paged on a bare timestamp, and a bare timestamp
 * ties: two rows written in the same millisecond compare equal, so `createdAt <
 * cursor` steps straight past the second one and it is never returned on any
 * page. The row is not skipped visibly — the caller just receives a library
 * with a day missing and no way to tell.
 */
export function keyedCursor(sortKey: string, id: string): string {
  return `${sortKey}|${id}`;
}

/**
 * Split a cursor `keyedCursor` minted, or `null` to start from the beginning.
 *
 * A cursor we did not mint is treated as no cursor, matching
 * `listTripSummariesPage`: it can only cost the caller a first page, and
 * 400-ing on an opaque string we asked them not to interpret would be punishing
 * them for obeying.
 */
export function decodeKeyedCursor(after: string | null): { sortKey: string; id: string } | null {
  if (after === null) return null;
  const sep = after.indexOf("|");
  if (sep === -1) return null;
  const sortKey = after.slice(0, sep);
  const id = after.slice(sep + 1);
  return sortKey === "" || id === "" ? null : { sortKey, id };
}

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;

/**
 * The rate limit every token-authenticated request passes.
 *
 * **Reuses `consumeQuota` with no new infrastructure** — the Postgres counter
 * table, the window arithmetic, the 429 with `Retry-After` and the
 * fail-closed-to-503 when the counter store itself fails all already exist.
 *
 * **One deviation from the design worth naming**: it specified a bucket
 * `"api:token:<tokenId>"`, and `consumeQuota` composes its own bucket names as
 * `"<policy>:user:<id>"`. Rather than fork the quota module to spell one string
 * differently, the token id is passed as the identity — so the real buckets are
 * `api:user:<tokenId>` and `api:global`. The second is exactly what the design
 * asked for; the first differs in spelling only, and forking a counter module
 * over a substring would have been the more expensive mistake.
 *
 * **Session traffic is untouched**, because a session actor has no token id and
 * this is not called for one.
 */
export const API_TOKEN_QUOTA: QuotaPolicy = {
  name: "api",
  windowMs: 60 * 60 * 1000,
  perUser: 1000,
  global: 50_000,
};

/** Marks a handler as having come through `route()`. The conformance test reads it. */
export const DECLARED = Symbol.for("tc.publicApi.declared");

export interface DeclaredHandler {
  (request: Request, context: { params: Promise<Record<string, string>> }): Promise<Response>;
  [DECLARED]: {
    readonly method: HttpMethod;
    /** Absent on a public read (`signedOut`), which asks for no scope. */
    readonly scope?: ApiScope;
    readonly orScope?: ApiScope;
    readonly trip?: TripSource;
    readonly role?: TripRole;
    readonly kind: "resource" | "collection";
    /**
     * The declaration itself, so the OpenAPI generator reads the very schemas
     * the wrapper validates against.
     *
     * **Not a copy of them.** A generator given its own list of shapes is the
     * second source of truth this design exists to avoid — the docs would then
     * be able to drift from the implementation, which is the thing Decision 9
     * claims is impossible here.
     */
    readonly def: MethodDef;
  };
}

function fail(
  code: z.infer<typeof ApiErrorCode>,
  message: string,
  status: number,
  extra?: { details?: unknown; headers?: Record<string, string> },
): Response {
  return Response.json(
    { error: { code, message, ...(extra?.details === undefined ? {} : { details: extra.details }) } },
    { status, headers: extra?.headers },
  );
}

/**
 * The refusal for a body over `maxBodyBytes`, **naming the limit**.
 *
 * **400 and not 413, deliberately.** `413 Payload Too Large` is the more
 * precise status and M25's exit gate says 400 — *"refused with the limit named,
 * as a 400 and not a truncation, a timeout or a 500"* — and a gate definition
 * changes only by Mitchell's explicit decision, not by a build preferring a
 * different number. The `details`-free message is what a caller acts on either
 * way. Recorded here so the next reader finds the reason rather than the
 * discrepancy.
 */
function tooLarge(max: number): string {
  return `That file is too large. The limit is ${max.toLocaleString("en-US")} bytes.`;
}

/**
 * The body ceiling an endpoint gets when it declares none: 1 MB.
 *
 * Sized from the largest legitimate undeclared bodies, not from the platform.
 * Everything undeclared is a small JSON write — a trip, a stop (notes cap at
 * 2,000 characters), a guest, a cover URL — orders of magnitude under this.
 * The bodies that can legitimately pass it declare their own: notebook pages
 * at 512 KB, trip/playbook imports and inline Playbook create/replace at
 * 2 MB (500 stops with full notes is ~1.1 MB before locations). 1 MB shrinks
 * the old worst case — Cloudflare's ~100 MB, buffered and JSON-parsed by the
 * one web container — by two orders of magnitude without touching a real
 * caller.
 */
const DEFAULT_MAX_BODY_BYTES = 1_000_000;

/** 401s carry `WWW-Authenticate`, because a bearer scheme that does not is guessing. */
const BEARER_CHALLENGE = { "WWW-Authenticate": "Bearer" };

/** v1's words for a trip id that does not exist, which MCP also gives a stranger (M55 part 11). */
export const NO_SUCH_TRIP = "No such trip.";

/** v1's words for a fault it caught and logged, which MCP's own trip re-check also gives (M55 part 11). */
export const SERVER_FAILED = "Something went wrong. The failure has been logged.";

const DENIAL_TO_ERROR: Record<TripAccessDenial, { code: z.infer<typeof ApiErrorCode>; status: number; message: string }> = {
  // A stranger and an under-privileged member get the same answer, because
  // telling them apart would confirm the trip exists.
  "not-found": { code: "not-found", status: 404, message: NO_SUCH_TRIP },
  forbidden: { code: "forbidden", status: 403, message: "You do not have access to this trip." },
  "malformed-trip": {
    code: "server-error",
    status: 500,
    message: "This trip could not be read. The failure has been logged.",
  },
};

/**
 * The wire code for a `PublicApiError` thrown without one.
 *
 * **The fallback used to be `invalid-request`, and that was wrong above 4xx.**
 * A handler throwing `PublicApiError(500, ...)` — the history route's broken
 * invariant, say — answered a server failure with the code that means "you sent
 * something bad", which is the one reading an integrator must not be given.
 * Defaulting by status class means a declaration only spells a code out when it
 * wants a *more specific* one than the status implies.
 */
function codeForStatus(status: number): z.infer<typeof ApiErrorCode> {
  if (status >= 500) return "server-error";
  if (status === 409) return "conflict";
  if (status === 404) return "not-found";
  if (status === 403) return "forbidden";
  if (status === 401) return "unauthenticated";
  if (status === 429) return "rate-limited";
  return "invalid-request";
}

function isCollection(def: MethodDef): def is CollectionDef<CollectionItem> {
  return "collection" in def;
}

/**
 * Declare a public endpoint.
 *
 * ```ts
 * export const { GET } = route({
 *   GET: {
 *     scope: "trips:read",
 *     trip: "path",
 *     role: "viewer",
 *     response: TripDetail,
 *     handle: ({ trip }) => trip!,
 *   },
 * });
 * ```
 */
export function route<D extends RouteDefs>(defs: D): { [K in keyof D]: DeclaredHandler } {
  const handlers: Partial<Record<HttpMethod, DeclaredHandler>> = {};
  for (const [method, def] of Object.entries(defs) as [HttpMethod, MethodDef][]) {
    handlers[method] = declare(method, def);
  }
  // **Exactly the methods that were declared.** The mapped return type is what
  // makes `export const { GET, POST } = route({ GET: ... })` a compile error
  // rather than an undefined export Next.js would happily route traffic to.
  return handlers as { [K in keyof D]: DeclaredHandler };
}

function declare(method: HttpMethod, def: MethodDef): DeclaredHandler {
  // A declaration error, thrown at import so `conformance.test.ts` and the
  // openapi generator both trip on it rather than a caller.
  if (def.idempotent !== undefined && method !== "POST" && method !== "PATCH") {
    throw new Error(`idempotent is declared on ${method}; it is only meaningful on POST and PATCH`);
  }
  if (def.signedOut === true && (method !== "GET" || def.trip !== undefined)) {
    throw new Error(`signedOut is declared on ${method}; it is only for a GET with no trip, a public read`);
  }
  if (def.scope === undefined && def.signedOut !== true) {
    throw new Error(`no scope is declared on ${method}; only a signedOut public read may leave it out`);
  }
  if (def.scope !== undefined && def.signedOut === true) {
    throw new Error(`scope "${def.scope}" is declared beside signedOut on ${method}; a public read asks for no scope, so leave it out`);
  }
  if (def.orScope !== undefined && def.scope === undefined) {
    throw new Error(`orScope "${def.orScope}" is declared with no scope on ${method}; a public read takes no scope at all`);
  }
  if (typeof def.trip === "object" && def.body === undefined) {
    throw new Error(`trip: { body } is declared on ${method} with no body schema to read it from`);
  }
  if (def.operationId !== undefined && !/^[a-z][A-Za-z0-9]+$/.test(def.operationId)) {
    throw new Error(`operationId "${def.operationId}" on ${method} is not a camelCase identifier`);
  }
  if (def.errors !== undefined) {
    const declared = new Set(def.errors);
    if (declared.size !== def.errors.length) {
      throw new Error(`errors on ${method} repeats a status: ${def.errors.join(", ")}`);
    }
    for (const status of def.errors as readonly number[]) {
      if (status !== 404 && status !== 409 && status !== 422) {
        throw new Error(
          `errors on ${method} declares ${status}; only 404, 409 and 422 are a handler's to add — ` +
            `the wrapper's and the scope's statuses are derived`,
        );
      }
    }
  }
  const handler = async (
    request: Request,
    context: { params: Promise<Record<string, string>> },
  ): Promise<Response> => {
    // ---- Personal Agent Session ------------------------------------------
    // A request that carries `Poppy-Session` is verified before anything reads
    // its credential (Poppy 5.3); one that does not never enters `poppyGate`.
    // Its refusals are Poppy's own 400s, outside this envelope, because agents
    // read them by that shape (ADR-089). A throw is infrastructure, as below.
    let session: Exclude<Awaited<ReturnType<typeof poppyGate>>, { refused: Response }>;
    try {
      const gate = await poppyGate(request, { unknownClientOk: def.signedOut === true }, inMcpDispatch() ? "mcp" : "v1");
      if ("refused" in gate) return gate.refused;
      session = gate;
    } catch (error) {
      console.error("v1 session verification threw", { method, scope: def.scope, error });
      return fail("server-error", SERVER_FAILED, 500);
    }

    // ---- credential ------------------------------------------------------
    // **The first thing that touches the database, and the first thing that
    // needed its own catch.** `resolveActor` reads `api_tokens` to find the
    // digest; it answers a refusal for every credential it can reason about,
    // so anything it THROWS is infrastructure — an unreachable database, a
    // missing table, a missing pepper. That throw had nowhere to land: this
    // call sits above every `try` below, so it left `route()` entirely and
    // the caller got whatever the platform renders for an unhandled throw.
    //
    // Found on production, 2026-09-17, with `0023_api_tokens` still pending:
    // a request with no token answered `401` in the envelope, and the same
    // request WITH a well-formed bearer answered a bare `500` with an empty
    // body and no content-type. An API whose contract is "every error is an
    // `{error:{code,message}}` envelope" must not have a hole at the one step
    // every single request passes through. Same defect, same shape and same
    // reason as the trip gate's catch below — fixed there, missed here.
    let resolution: Awaited<ReturnType<typeof resolveActor>>;
    try {
      resolution = await resolveActor(request);
    } catch (error) {
      console.error("v1 credential resolution threw", { method, scope: def.scope, error });
      return fail("server-error", SERVER_FAILED, 500);
    }
    // **No `Authorization` at all, and a verified Session, is signed out** (Poppy
    // 5.4): a bad or malformed credential is still refused as itself, never
    // downgraded, for the reason `resolveActor` gives.
    const signedOut =
      !resolution.ok &&
      def.signedOut === true &&
      resolution.refusal.reason === "anonymous" &&
      session.claims !== null &&
      request.headers.get("authorization") === null;
    if (!resolution.ok && !signedOut) return refusalResponse(resolution.refusal, def.scope);
    const actor = resolution.ok ? resolution.actor : SIGNED_OUT_ACTOR;

    // ---- rate limit, credentials only -----------------------------------
    // A token's bucket is its id, an OAuth grant's its grant id (ADR-083 §7):
    // every access token a grant is refreshed into shares one allowance.
    // A signed-out Session has no credential, so its share is the Session's own.
    const credential = credentialKey(actor);
    const charges: { policy: readonly QuotaPolicy[]; key: string }[] =
      session.claims !== null && actor.via === "signed-out"
        ? [
            // The client's own ceiling first: a request over it is refused before any global share is
            // charged, so one agent hammering its limit cannot spend what every other agent draws on.
            { policy: signedOutClientReadQuota(), key: session.claims.clientId },
            { policy: signedOutReadQuota(), key: `${session.claims.clientId}:${session.claims.sid}` },
          ]
        : credential !== null
          ? [{ policy: [API_TOKEN_QUOTA], key: credential }]
          : [];
    for (const charge of charges) {
      const decision = await consumeQuota(charge.policy, charge.key);
      if (!decision.allowed) {
        // **Fail closed when the counter store is down.** A rate limiter that
        // opens under load is not a rate limiter; `quota.ts` already made this
        // call and this inherits it rather than re-deciding.
        return decision.reason === "unavailable"
          ? fail("service-unavailable", "Try again shortly.", 503, {
              headers: { "Retry-After": String(decision.retryAfterSeconds) },
            })
          : fail("rate-limited", "Too many requests.", 429, {
              headers: { "Retry-After": String(decision.retryAfterSeconds) },
            });
      }
    }

    // ---- Session, once the credential is accepted -------------------------
    // Opened here and not at the gate: a request refused for its token writes no
    // row, and the account recorded is one the actor accepted.
    try {
      const ended = await session.open(actor.via === "oauth" ? actor.userId : null);
      if (ended !== null) return ended;
    } catch (error) {
      console.error("v1 session open threw", { method, scope: def.scope, error });
      return fail("server-error", SERVER_FAILED, 500);
    }

    // ---- scope -----------------------------------------------------------
    // **Names the scope it wanted.** That leaks nothing a caller does not
    // already know about its own token, and it saves a support round trip.
    // With `orScope`, either scope satisfies the endpoint; a refusal still
    // names the primary one, so `details.required` stays one string.
    const holdsScope =
      def.scope === undefined ||
      actorHasScope(actor, def.scope) ||
      (def.orScope !== undefined && actorHasScope(actor, def.orScope));
    // **Granted, but Premium** (decision 10): reading is free, so this is the
    // one refusal a lapsed or free credential meets, and it must be readable
    // by an agent without a person translating it: 402, the scope named, the
    // upgrade page in `details`. No `WWW-Authenticate` challenge: over MCP a
    // challenge would make this a credential refusal and end the connection,
    // when the connection is fine and only this call needs a plan. A public
    // read (no scope, gap 9) holds scope by definition, so it never lands here.
    const premiumScope = holdsScope ? null : actorPremiumScopeBlocked(actor, [def.scope, def.orScope]);
    if (premiumScope !== null) {
      return fail(
        "not-entitled",
        `The "${premiumScope}" scope is on the Premium plan. Reading through the API is free; upgrade to Premium to use this scope.`,
        402,
        {
          details: {
            required: def.scope,
            premiumScope,
            premium: true,
            upgradeUrl: `${oauthIssuer()}/plans`,
          },
        },
      );
    }
    if (actor.via !== "signed-out" && !holdsScope && def.scope !== undefined) {
      return fail(
        "insufficient-scope",
        `This token does not hold the "${def.scope}" scope.`,
        403,
        {
          details: { required: def.scope },
          // Poppy 7: what makes an agent refresh for the scope or sign in again, not give up.
          headers: { "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${def.scope}"` },
        },
      );
    }

    const params = await context.params;

    // ---- session-write fence ---------------------------------------------
    // A session actor carries the user's full authority on a cookie, so a
    // write it makes must be one the app itself sent. Two fences, because
    // each covers the other's hole (Dec 27, 2026 review): the content-type
    // check below kills the CORS simple request a form can send, and this
    // one refuses a write the browser itself marks as coming from another
    // site — including a sibling subdomain, which SameSite=Lax does not
    // separate. Only a present-and-foreign header refuses: token and OAuth
    // callers are not cookie authority and are untouched, and a non-browser
    // session caller sends no header at all.
    if (actor.via === "session" && method !== "GET") {
      const site = request.headers.get("sec-fetch-site");
      if (site !== null && site !== "same-origin" && site !== "none") {
        return fail("forbidden", "This write did not come from the app.", 403);
      }
    }

    // ---- request shape ---------------------------------------------------
    let query: unknown;
    if (def.query !== undefined) {
      const url = new URL(request.url);
      const parsed = def.query.safeParse(Object.fromEntries(url.searchParams));
      if (!parsed.success) {
        return fail("invalid-request", "The query string is not valid.", 400, {
          details: parsed.error.issues,
        });
      }
      query = parsed.data;
    }

    let body: unknown;
    if (def.body !== undefined) {
      // **The body must declare itself JSON.** The OpenAPI document promises
      // `application/json`; parsing JSON out of any content type made a
      // session write forgeable as a CORS simple request — a cross-site form
      // posting a `text/plain` JSON body, no preflight — with only
      // SameSite=Lax in the way (Dec 27, 2026 review). A form cannot set
      // this header, so requiring it kills that vector for every actor, and
      // every legitimate caller already sends it: the app's apiClient, MCP
      // dispatch, and the published code samples all do. `+json` suffix
      // types are JSON by RFC 6839 and stay welcome.
      const contentType = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (contentType !== "application/json" && !/^application\/[^/]+\+json$/.test(contentType)) {
        return fail(
          "invalid-request",
          "The request body must be sent as application/json.",
          400,
        );
      }
      // **Measured, not trusted.** `Content-Length` is a claim a client makes
      // and can be absent entirely on a chunked upload, so it is worth an early
      // refusal and is never the answer on its own. The text below is what
      // actually arrived. Every body has a ceiling now — the endpoint's
      // declared one, or the wrapper default — so the read is always the
      // chunked, counted one, never an unbounded buffer.
      const max = def.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
      const claimed = Number(request.headers.get("content-length"));
      if (Number.isFinite(claimed) && claimed > max) {
        return fail("invalid-request", tooLarge(max), 400);
      }
      const text = await readCapped(request, max);
      if (text === TOO_LARGE) return fail("invalid-request", tooLarge(max), 400);
      let raw: unknown;
      try {
        raw = text === undefined ? undefined : JSON.parse(text);
      } catch {
        raw = undefined;
      }
      const parsed = def.body.safeParse(raw);
      if (!parsed.success) {
        return fail("invalid-request", "The request body is not valid.", 400, {
          details: parsed.error.issues,
        });
      }
      body = parsed.data;
    }

    // ---- pagination ------------------------------------------------------
    const url = new URL(request.url);
    const rawLimit = url.searchParams.get("limit");
    let limit = DEFAULT_PAGE_LIMIT;
    if (rawLimit !== null) {
      const n = Number(rawLimit);
      // **Refused, not clamped.** A caller who asked for 5,000 and silently got
      // 200 will page forever and never know why.
      if (!Number.isInteger(n) || n < 1 || n > MAX_PAGE_LIMIT) {
        return fail("invalid-request", `"limit" must be between 1 and ${MAX_PAGE_LIMIT}.`, 400);
      }
      limit = n;
    }
    const page = { limit, after: url.searchParams.get("cursor") };

    // ---- the two gates, in order ----------------------------------------
    let trip: TripDetail | undefined;
    let role: TripRole | undefined;
    let tripId: string | undefined;
    if (def.trip === "path") {
      tripId = params["tripId"];
      if (tripId === undefined) {
        // A declaration error, not a caller's: `trip: "path"` on a route with
        // no `[tripId]` segment. 500 rather than 404, because pretending the
        // trip is missing would hide our own mistake.
        return fail("server-error", "This endpoint is misdeclared.", 500);
      }
    } else if (def.trip !== undefined) {
      // Read from the body the schema above already accepted, so the id has
      // been validated before either gate sees it.
      tripId = def.trip.body(body) ?? undefined;
    }
    if (tripId !== undefined) {
      // **Gate one: may this CREDENTIAL reach this trip.** A trip-scoped token
      // asking about a trip it does not name is refused here, before the
      // membership question — so the answer cannot leak whether the trip
      // exists or whether its owner is a member.
      if (!actorMayReachTrip(actor, tripId)) {
        return fail("trip-out-of-scope", "This token is not scoped to that trip.", 403);
      }
      // **Gate two: may this USER act on this trip.** The unchanged seam, with
      // the actor handed in rather than resolved again. This is what makes a
      // token unable to grant more than its owner holds, and what makes it
      // degrade the instant a membership changes.
      //
      // **And it needs its own catch, because it runs before the handler's.**
      // `tripAccessFor` converts a stored document it cannot parse into a
      // denial, and deliberately lets everything else through — a dropped
      // connection, a `22P02`, a pool timeout. Those are real and they are not
      // "this trip is unreadable", so they propagate. But this call sits above
      // the `try` below, so a propagated one left `route()` entirely and the
      // caller got whatever Next renders for an unhandled throw, on a surface
      // whose whole claim is one envelope, always.
      let outcome: Awaited<ReturnType<typeof tripAccessFor>>;
      try {
        outcome = await tripAccessFor(actor.userId, tripId, def.role ?? "viewer");
      } catch (error) {
        console.error("v1 trip gate threw", { method, scope: def.scope, tripId, error });
        return fail("server-error", SERVER_FAILED, 500);
      }
      if (!outcome.ok) {
        const mapped = DENIAL_TO_ERROR[outcome.denial];
        return fail(mapped.code, mapped.message, mapped.status);
      }
      trip = outcome.detail;
      role = outcome.role;
    } else if (actor.via !== "session" && actor.tripIds !== null) {
      // **A trip-scoped token is refused on a request with no trip dimension.**
      // `POST /v1/trips`, `GET /v1/account` and an inline Playbook are
      // widenings for a credential restricted to named trips, and the safe
      // answer is the boring one.
      return fail(
        "trip-out-of-scope",
        def.trip === undefined
          ? "This token is scoped to specific trips, and this endpoint is not about one."
          : "This token is scoped to specific trips, and this request names none.",
        403,
      );
    }

    // ---- Idempotency-Key, where declared ---------------------------------
    // After every gate and the body parse, so a key is only ever spent on a
    // request the handler would actually run.
    const run = () => respond(method, def, { actor, params, query, body, trip, role, page });
    if (def.idempotent === undefined) return (await run()).response;
    const header = readIdempotencyKey(request.headers);
    if ("refused" in header) return fail("invalid-request", header.refused, 400);
    if (header.key === null) return (await run()).response;
    return idempotently(method, def, actor, params, header.key, new URL(request.url).pathname, body, run);
  };

  return Object.assign(handler, {
    [DECLARED]: {
      method,
      scope: def.scope,
      orScope: def.orScope,
      trip: def.trip,
      role: def.role,
      kind: isCollection(def) ? ("collection" as const) : ("resource" as const),
      def,
    },
  }) as DeclaredHandler;
}

/**
 * Run a request under its `Idempotency-Key` (ADR-051): reserve, then run, then
 * keep the answer — or replay, or refuse. The store's own failures are 500s in
 * the envelope, like every other infrastructure failure on this surface.
 */
async function idempotently(
  method: HttpMethod,
  def: MethodDef,
  actor: Actor,
  params: Readonly<Record<string, string>>,
  key: string,
  path: string,
  body: unknown,
  run: () => Promise<Responded>,
): Promise<Response> {
  const reservedAt = new Date();
  let reservation: Awaited<ReturnType<typeof reserveKey>>;
  try {
    reservation = await reserveKey(actor.userId, key, { method, path, requestHash: requestHash(body) }, reservedAt);
  } catch (error) {
    console.error("v1 idempotency reserve threw", { method, scope: def.scope, error });
    return fail("server-error", SERVER_FAILED, 500);
  }
  switch (reservation.kind) {
    case "mismatch":
      return fail("invalid-request", "Idempotency-Key reused with a different request.", 400);
    case "in-flight":
      return fail("conflict", "A request with this Idempotency-Key is still in progress.", 409, { headers: { "Retry-After": "1" } });
    case "replay": {
      if (typeof def.idempotent === "object") {
        def.idempotent.onReplay?.({
          actor,
          params,
          request: body,
          status: reservation.status,
          body: reservation.body,
        });
      }
      return Response.json(reservation.body, {
        status: reservation.status,
        headers: { [REPLAYED_HEADER]: "true" },
      });
    }
    case "run":
      break;
  }

  const { response, keep } = await run();
  // **The answer is kept only once it is known to be one worth replaying.** A
  // failure to keep it is logged and not surfaced: the caller's request did
  // succeed, and the key is left in flight until its lease runs out.
  //
  // **Kept is decided by whether the handler finished, not by the status.** A
  // 500 from a payload that failed its own schema comes after the handler's
  // writes committed; releasing that key would let a retry write them twice.
  try {
    if (!keep) {
      await releaseKey(actor.userId, key, reservedAt);
    } else {
      await completeKey(actor.userId, key, reservedAt, response.status, await response.clone().json(), new Date());
    }
  } catch (error) {
    console.error("v1 idempotency completion threw", { method, scope: def.scope, error });
  }
  return response;
}

/**
 * A response, and whether an `Idempotency-Key` may keep it (ADR-051). `keep` is
 * false only when the handler did not finish — it threw something other than a
 * `PublicApiError`, so its writes may or may not have landed — or when it
 * refused with one marked `retryable`.
 */
interface Responded {
  readonly response: Response;
  readonly keep: boolean;
}

/** The handler, its response check, and bookkeeping — everything after the gates. */
async function respond(
  method: HttpMethod,
  def: MethodDef,
  gated: Omit<HandlerContext, "responseHeaders">,
): Promise<Responded> {
  const { actor } = gated;
  // ---- the thing the endpoint actually does ----------------------------
  const responseHeaders = new Headers();
  const base: HandlerContext = { ...gated, responseHeaders };
  let payload: unknown;
  try {
    payload = isCollection(def)
      ? await declareCollection(def as CollectionDef<CollectionItem>, base)
      : await (def as ResourceDef).handle(base);
  } catch (error) {
    // **A handler may refuse deliberately**, and that is not a crash. A write
    // that maps to a command gets its answer from the domain — "no such day",
    // "not an editor" — and rethrowing it as a 500 would tell a caller the
    // server broke when in fact they were told no.
    if (error instanceof PublicApiError) {
      const response = fail(
        (error.code as z.infer<typeof ApiErrorCode> | undefined) ?? codeForStatus(error.status),
        error.message,
        error.status,
        { details: error.details, headers: Object.fromEntries(responseHeaders) },
      );
      return { response, keep: error.retryable !== true };
    }
    // Anything else is ours to explain and never the caller's to read.
    console.error("v1 handler threw", { method, scope: def.scope, error });
    return { response: fail("server-error", SERVER_FAILED, 500), keep: false };
  }

  // ---- response shape --------------------------------------------------
  // **Validated on the way out, every time.** A response that does not match
  // its declared schema is a contract we published and then broke, and the
  // one place to find that is here rather than in a caller's parser.
  const shape = isCollection(def)
    ? undefined
    : (def as ResourceDef).response.safeParse(payload);
  if (shape !== undefined && !shape.success) {
    console.error("v1 response failed its own schema", {
      method,
      scope: def.scope,
      issues: shape.error.issues,
    });
    return { response: fail("server-error", SERVER_FAILED, 500), keep: true };
  }

  // ---- bookkeeping, never blocking -------------------------------------
  if (actor.via === "token") {
    // Fire-and-forget: a token that worked must not 500 because a
    // five-minute-coarsened bookkeeping update lost a race.
    void touchLastUsed(actor.tokenId).catch((error: unknown) => {
      console.error("last_used_at touch failed", { tokenId: actor.tokenId, error });
    });
  } else if (actor.via === "oauth") {
    // The grant is what Connected apps lists, so the grant is what was used.
    void touchGrantLastUsed(actor.grantId);
  }

  return {
    response: Response.json(shape === undefined ? payload : shape.data, {
      status: def.status ?? (method === "POST" ? 201 : 200),
      headers: responseHeaders,
    }),
    keep: true,
  };
}

/** Run a collection handler and wrap its page, validating each item. */
async function declareCollection(
  def: CollectionDef<CollectionItem>,
  ctx: HandlerContext,
): Promise<{ items: unknown[]; nextCursor: string | null }> {
  const page = await def.handle(ctx);
  const raw = Array.isArray(page) ? page : page.items;
  // **The parse output is what ships, as on the resource path.** Validating
  // and then sending the handler's object left every collection one DTO
  // column away from publishing a field its schema never declared — two
  // endpoints hand-stripped fields for exactly that reason — and left
  // defaulted fields unfilled. Parsing once and returning the result makes
  // the schema the wire shape, not just a check on it.
  const items = raw.map((item) => def.collection.item.parse(item));
  if (!Array.isArray(page)) return { items, nextCursor: page.nextCursor };
  // **A full page means there may be more; a short one is the end.** The
  // handler is asked for `limit` items and the cursor is the last one's key, so
  // there is no count query and no offset — which is what keeps this the same
  // decision for every collection rather than a per-endpoint negotiation.
  const nextCursor =
    items.length === ctx.page.limit && items.length > 0
      ? def.collection.cursorOf(items[items.length - 1]!)
      : null;
  return { items, nextCursor };
}

/** The 401 or 402 an OAuth credential's refusal answers, with the challenge that sends the client back into the flow. */
export function oauthRefusalResponse(refusal: AccessRefusal, at: "mcp" | "v1" = "mcp"): Response {
  switch (refusal.reason) {
    case "audience":
      return fail("unauthenticated", "This token is for another endpoint than this one: a connector token works only at /api/mcp, and a Personal Agent's only on the REST API.", 401, {
        headers: oauthChallenge(true, at),
      });
    case "resource":
      // Not "use /api/mcp": the client is already there. Only a new
      // connection, made against this server, gives it a token we honour.
      return fail("unauthenticated", "This token was issued for a different server. Connect again.", 401, {
        headers: oauthChallenge(true, at),
      });
    case "expired":
      return fail("token-expired", "This access token has expired. Refresh it.", 401, { headers: oauthChallenge(true, at) });
    case "revoked":
      return fail("token-revoked", "This access token was revoked.", 401, { headers: oauthChallenge(true, at) });
    case "account-closed":
      // The grant may never have been revoked (consent raced the close);
      // the wire answer is the revoked one, because that is what the
      // client must do: stop, and not refresh its way back in.
      return fail("token-revoked", "This account is closed.", 401, { headers: oauthChallenge(true, at) });
    case "blocked":
      // On v1 the words Poppy 7 gives a refused client_id, which an agent reads by this shape.
      return at === "v1"
        ? poppyError("invalid_session", "this client_id is refused")
        : fail("unauthenticated", "This client has been blocked.", 401, { headers: oauthChallenge(true, at) });
    case "unknown":
    default:
      return unknownTokenResponse(at);
  }
}

function refusalResponse(refusal: ActorRefusal, scope: ApiScope | undefined): Response {
  if (refusal.reason === "oauth") return oauthRefusalResponse(refusal.refusal, inMcpDispatch() ? "mcp" : "v1");
  if (refusal.reason === "anonymous") {
    // Poppy 7: a signed-out request to an account endpoint is told which scopes to sign in for.
    // A public read names none: any token, or a signed-out Session, may read it.
    return fail("unauthenticated", "This endpoint needs an API token.", 401, {
      headers: scope === undefined ? BEARER_CHALLENGE : { "WWW-Authenticate": `Bearer scope="${scope}"` },
    });
  }
  switch (refusal.refusal.reason) {
    case "expired":
      // **Distinct from revoked, deliberately** (Decision 13). An integrator
      // reading this learns "mint a new one" rather than "you were cut off".
      return fail("token-expired", "This token has expired. Mint a new one.", 401, {
        headers: BEARER_CHALLENGE,
      });
    case "revoked":
      // Migration 0069 revoked every token minted before storage changed
      // (ADR-083 §3). The integrator did nothing, so the message says what did.
      if (refusal.refusal.revokedReason === "storage-changed") {
        const on = refusal.refusal.revokedAt.toISOString().slice(0, 10);
        return fail(
          "token-revoked",
          `This token was revoked when token storage changed on ${on}. Mint a new one.`,
          401,
          { headers: BEARER_CHALLENGE },
        );
      }
      return fail("token-revoked", "This token was revoked.", 401, { headers: BEARER_CHALLENGE });
    case "account-closed":
      // As the OAuth refusal above: revoked on the wire, whatever the row says.
      return fail("token-revoked", "This account is closed.", 401, {
        headers: BEARER_CHALLENGE,
      });
    case "unknown":
    default:
      return fail("unauthenticated", "This token is not valid.", 401, {
        headers: BEARER_CHALLENGE,
      });
  }
}
