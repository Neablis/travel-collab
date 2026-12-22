import { BASE_URL } from "@/config";
import { beginWrite, endWrite } from "@/lib/queryCache";

// The one place a browser request to the app is made (ADR-099, M69). Reads,
// writes, polls and keepalive flushes all go through `send()`; the fetch wall
// (`apps/web/eslint.config.mjs`) exempts this file and nothing else, so a
// request that goes around it fails `pnpm lint`.
//
// It is a choke point and nothing more yet: what the client modules sent with a
// bare `fetch`, `send()` sends, with one honest difference. A write scope used to
// be closed (`endWrite`) after the caller had read and parsed the body; `send()`
// closes it when the response HEADERS arrive and the caller reads the body after.
// That is safe: the server has committed before it sends headers, so a read begun
// in the gap sees post-write data, and one begun earlier is kept out of the cache
// by the `invalidate` stamped at `endWrite`. `net.test.ts` pins the ordering.
// Offline (ADR-098) and optimism (part 6) will hang off the same function, which
// is the reason a write names its family now and must say why it is not optimistic.

export type ApiError = { status: number; message: string; code?: string };
export type ApiResult<T> = { ok: true; value: T } | { ok: false; error: ApiError };

/**
 * The kinds of write the offline policy will give a mode to (ADR-098). One
 * convention: a family is the resource a write CHANGES, so a create and its
 * revoke share one (`share`), and a write that reverts or merges into the trip's
 * own planning data is `trip` even when it starts from a snapshot or a saved day.
 */
export type Family =
  | "account"
  | "admin"
  | "assistant"
  | "chat"
  | "cover"
  | "notebook"
  | "page"
  | "poll"
  | "preferences"
  | "publish"
  | "report"
  | "review"
  | "saved-day"
  | "share"
  | "snapshot"
  | "trip"
  | "units";

/**
 * Why a write is not optimistic. The list only shrinks (ADR-099 decision 4):
 * `NOT_YET_CONVERTED` leaves it when part 6 converts the write, and the rest are
 * permanent. `net.optOuts.test.ts` pins every use.
 */
export const OPT_OUT_REASON = {
  NOT_YET_CONVERTED: "not yet converted (M69 part 6)",
  NEEDS_SERVER_ID: "never optimistic: it needs an id from the server",
  OWN_QUEUE: "never optimistic here: the board's units keep their own queue (ADR-066)",
  ASSISTANT: "never optimistic: an assistant call",
  ADMIN: "never optimistic: an admin action",
  ACCOUNT: "never optimistic: an account, token or connected-app write",
  AUTH: "never optimistic: a sign-in or second-step write",
  MONEY: "never optimistic: a billing write",
  COVER_LINK: "never optimistic: a pasted cover link needs the server's refusal reason",
} as const;

export type SendRequest = RequestInit & {
  /** A path on the app's own origin, `/api/...`; `send()` resolves it with `apiUrl`. */
  path: string;
};

export type SendOptions = {
  /** What the request is about, for the offline policy. A read may leave it out; a write must name it. */
  family?: Family;
  /** A write waits for the server until part 6 brings in the optimistic default. */
  optimistic?: false;
  /** Required with `optimistic: false`: an opt-out is never silent. */
  reason?: (typeof OPT_OUT_REASON)[keyof typeof OPT_OUT_REASON];
  /** Send with `keepalive`, so the request outlives the page (an unload flush). Never an outbox. */
  keepalive?: boolean;
  /**
   * A write scope to hold open around the request (`queryCache.beginWrite`), so
   * the cached reads under it are cleared on the way out, whatever the outcome.
   */
  scope?: string;
};

const READ_METHODS = new Set(["GET", "HEAD"]);

// Browsers resolve relative URLs against the page; Node's fetch (jsdom tests)
// rejects them. Resolve explicitly against the window origin, falling back to
// the dev config (Task 0) when no DOM is present.

/** `path` as an absolute URL on the app's own origin, which is also what a link meant to be pasted needs. */
export function apiUrl(path: string): string {
  const origin =
    typeof window !== "undefined" && window.location.origin !== "null"
      ? window.location.origin
      : BASE_URL;
  return new URL(path, origin).toString();
}

/**
 * Make one request to the app. Resolves the `Response`, whatever its status, and
 * REJECTS only for a request that never produced one (offline, DNS) or a write
 * that names no opt-out; the client modules turn both into an `ApiResult`.
 *
 * A write must carry a `family`, `optimistic: false` and a `reason` until part 6, so no
 * write is added without its place in `net.optOuts.test.ts`.
 */
export async function send(request: SendRequest, options: SendOptions = {}): Promise<Response> {
  const { path, ...init } = request;
  const method = (init.method ?? "GET").toUpperCase();
  if (!READ_METHODS.has(method) && (!options.family || options.optimistic !== false || !options.reason)) {
    throw new TypeError(
      `send(): a ${method} to ${path} needs { family, optimistic: false, reason } until writes are optimistic (ADR-099)`,
    );
  }
  if (options.keepalive !== undefined) init.keepalive = options.keepalive;
  const { scope } = options;
  if (scope !== undefined) beginWrite(scope);
  try {
    // A bare read keeps the one-argument call it always made.
    return await (Object.keys(init).length > 0 ? fetch(apiUrl(path), init) : fetch(apiUrl(path)));
  } finally {
    if (scope !== undefined) endWrite(scope);
  }
}

// The two failure shapes every client module resolves to, shared so
// `pagesClient` and `savedNotebooksClient` read a failure the way `apiClient`
// does rather than each keeping a copy (PR 223 review).

/** A request that never produced a response: a rejected fetch, or a `.parse` throw on a 200. */
export function networkError(err: unknown): { ok: false; error: ApiError } {
  return { ok: false, error: { status: 0, message: err instanceof Error ? err.message : "Network error" } };
}

/**
 * A not-ok response: the body's `error` field when there is one, the status
 * text when there is not. `code` when the route sent one: two refusals can
 * share a status and want different handling (a 409 `page-changed` must not be
 * retried, a stream conflict may be). `extra` reads any field one route adds
 * from the same body, which can only be read once.
 */
export async function refusal<E extends object = object>(
  res: Response,
  extra?: (body: Record<string, unknown>) => E,
): Promise<{ ok: false; error: ApiError & E }> {
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: unknown };
  const code = typeof data.code === "string" ? { code: data.code } : {};
  const more = extra?.(data as Record<string, unknown>) ?? ({} as E);
  return { ok: false, error: { status: res.status, message: data.error ?? res.statusText, ...code, ...more } };
}
