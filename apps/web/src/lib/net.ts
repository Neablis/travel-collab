import { BASE_URL } from "@/config";
import { applyOptimistic, beginWrite, endWrite, refillFromWrite, type CacheKey } from "@/lib/queryCache";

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
//
// **A write is optimistic unless it opts out** (ADR-099 decisions 3 to 5, M69
// part 6). It names the cached reads it changes (`affects`); `send()` shows the
// change on them at once (`queryCache.applyOptimistic`), confirms in the
// background, and on a refusal or a lost connection takes the change back by
// REPLAYING the writes still pending, never by restoring a snapshot. The failure
// goes to the shared save light (`SaveLight.tsx`) with Retry, which sends the same
// request again. Every write carries an `Idempotency-Key`. Offline (ADR-098) hangs
// off the same function, which is the reason a write names its family and must
// say why it is not optimistic.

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
 * `NOT_YET_CONVERTED` is a write nobody has converted yet, `NO_CACHED_READ` one
 * with no cached read to show its effect on, and the rest are permanent.
 * `net.optOuts.test.ts` pins every use.
 */
export const OPT_OUT_REASON = {
  NOT_YET_CONVERTED: "not yet converted (M69 part 6)",
  NO_CACHED_READ: "no cached read to apply it to: the screen holds the state itself",
  SERVER_RESULT: "never optimistic here: the server computes the result, which no cached read can show in advance",
  UNLOAD_FLUSH: "never optimistic: an unload flush, sent as the page goes",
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

/**
 * One cached read a write changes. `apply` turns the value stored under `key`
 * into the value the write will leave there; without it the fields the write
 * sent (its JSON body) are merged over the stored value, which is right for a
 * write that is "set these fields". A write whose result is anything else
 * (a removal, a changed list) must pass its own, or the screen shows a wrong
 * state until the server answers (ADR-099 Consequences).
 */
export type Affect = {
  key: CacheKey;
  /**
   * Which part of the value this write changes, for a key that holds many things
   * (a member list, a notebook list): `member:<id>:role`. A landed write makes
   * an older failed one out of date only where its part is a prefix of the
   * failed one's, so removing a member (`member:<id>:`) covers their role. Left
   * out, the write is the whole key.
   */
  part?: string;
  apply?: (current: unknown, sent: unknown) => unknown;
};

/**
 * An `Affect` whose `apply` is typed for the value it expects. The cast lives
 * here once: the cache stores `unknown`, and a key names its own shape.
 */
export function affect<T>(key: CacheKey, apply: (current: T, sent: unknown) => T): Affect {
  return { key, apply: apply as (current: unknown, sent: unknown) => unknown };
}

export type SendOptions = {
  /** What the request is about, for the offline policy. A read may leave it out; a write must name it. */
  family?: Family;
  /**
   * The cached reads this write changes. A write that names some is optimistic:
   * `send()` shows its effect on them before the server answers, and takes it back
   * if the server refuses. A write names these or opts out; it never does neither.
   */
  affects?: readonly Affect[];
  /** The write waits for the server: it is not optimistic, and the `reason` says why. */
  optimistic?: false;
  /** Required with `optimistic: false`: an opt-out is never silent. */
  reason?: (typeof OPT_OUT_REASON)[keyof typeof OPT_OUT_REASON];
  /** Send with `keepalive`, so the request outlives the page (an unload flush). Never optimistic, never an outbox. */
  keepalive?: boolean;
  /**
   * Queue on this write's keys: it goes on the wire after the writes already queued there, and later
   * writes to those keys queue behind it. The change still shows at once. Retry's (`retryFailedSends`).
   */
  inOrder?: true;
  /**
   * For a write that opted out: the cached reads it replaces all the same. It shows nothing early, but it
   * takes its turn behind the writes queued on them, and once it lands drops the failed ones it overtook.
   */
  supersedes?: readonly Pick<Affect, "key" | "part">[];
  /**
   * A write scope to hold open around the request (`queryCache.beginWrite`), so
   * the cached reads under it are cleared on the way out, whatever the outcome.
   */
  scope?: string;
  /**
   * The cached entries this write deletes (key prefixes). Their device copies go when it lands; every
   * other copy under `scope` stays, rewritten from the answer where the policy table can.
   */
  removes?: readonly CacheKey[];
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
 * A write `send()` could not confirm, held for the save light's Retry. `refused` is a retry the server
 * answered for good (403, 409...): nobody awaits it, so the light says why, and Retry only lets it go.
 */
export type SentFailure = { id: number; at: string; message: string; refused?: true };

type Failed = SentFailure & { request: SendRequest; options: SendOptions; order: number };

let failed: readonly Failed[] = [];
let nextFailureId = 0;
// The order writes were sent in. A failed write is a stale one once a later write
// to the same key has landed, and this is how that is told.
let nextOrder = 0;
// Per key and part, the latest-sent write that has landed: a write that fails after
// one sent later than it landed is already out of date, however late it answers.
const confirmedOrder = new Map<CacheKey, Map<string, number>>();
const failureListeners = new Set<() => void>();
// The optimistic writes still waiting for their answer, by `order`: the save light counts them as saving.
const unanswered = new Set<number>();
// Per key, or per key and part, the newest write queued on it, settled once that write has its
// answer. With no entry nothing is queued, and a write goes at once.
const queued = new Map<CacheKey, Promise<void>>();

/** Takes a place at the back of the queue on `keys`: wait for `before`, then call `done` once answered. */
function enqueue(keys: readonly CacheKey[]): { before: Promise<unknown> | undefined; done: () => void } {
  const earlier = keys.flatMap((key) => queued.get(key) ?? []);
  let done!: () => void;
  const answered = new Promise<void>((resolve) => (done = resolve));
  for (const key of keys) queued.set(key, answered);
  return {
    before: earlier.length > 0 ? Promise.all(earlier) : undefined,
    done: () => {
      for (const key of keys) if (queued.get(key) === answered) queued.delete(key);
      done();
    },
  };
}

function setFailed(next: readonly Failed[]): void {
  failed = next;
  failureListeners.forEach((listener) => listener());
}

/** How many optimistic writes have no answer yet. */
export function getPendingSends(): number {
  return unanswered.size;
}

function setUnanswered(order: number, waiting: boolean): void {
  if (waiting) unanswered.add(order);
  else unanswered.delete(order);
  failureListeners.forEach((listener) => listener());
}

/** Calls `listener` when a write is sent, answered, fails or leaves the failed list; returns the unsubscribe. */
export function subscribeSendFailures(listener: () => void): () => void {
  failureListeners.add(listener);
  return () => {
    failureListeners.delete(listener);
  };
}

/** The writes that failed and have not been retried: the same array until it changes. */
export function getSendFailures(): readonly SentFailure[] {
  return failed;
}

/**
 * Send every failed write again, with the key it first carried. One that fails again is listed again.
 * Writes that share a key go one at a time, in the order they were first sent: at once, the server
 * could apply the newer first and leave the older value on top. A write made while they wait queues
 * behind them, or it would be overtaken the same way.
 */
export function retryFailedSends(): void {
  const batch = failed.filter((entry) => !entry.refused).sort((a, b) => a.order - b.order);
  // A refused one is let go only by a press that sends nothing: that press is its Dismiss, offered with the reason.
  setFailed(batch.length === 0 ? [] : failed.filter((entry) => entry.refused));
  for (const { request, options } of batch) {
    void send(request, { ...options, inOrder: true }).catch(() => {});
  }
}

const retryListeners = new Set<{ scope: string; listener: () => void }>();

/**
 * Calls `listener` when a Retry's write under `scope` lands; returns the unsubscribe. Nobody awaits
 * that write, so what it moved besides its own cached reads (a trip's per-person totals) is read
 * again by whoever holds it, not by the screen that first sent it.
 */
export function subscribeRetriedWrites(scope: string, listener: () => void): () => void {
  const entry = { scope, listener };
  retryListeners.add(entry);
  return () => {
    retryListeners.delete(entry);
  };
}

/** Forget the failed writes without sending them. For tests. */
export function clearSendFailures(): void {
  confirmedOrder.clear();
  queued.clear();
  unanswered.clear();
  setFailed([]);
}

/**
 * Whether sending the same write again could work: a lost connection, a server
 * fault, a timeout or a rate limit. A refusal (403, 404, 409, 422...) is the
 * server's answer and would be the same answer again, so it is the caller's to
 * report and is not held for Retry, which would only turn the light red for good.
 */
function retryable(status: number | null): boolean {
  return status === null || status >= 500 || status === 408 || status === 429;
}

function recordFailure(
  request: SendRequest,
  options: SendOptions,
  message: string,
  order: number,
  status: number | null,
): void {
  const refused = !retryable(status);
  // The first send's refusal is its caller's to report. A retry has no caller.
  if (refused && !options.inOrder) return;
  const overtaken = (options.affects ?? []).some(({ key, part = "" }) =>
    [...(confirmedOrder.get(key) ?? [])].some(([landed, at]) => at > order && part.startsWith(landed)),
  );
  if (overtaken) return;
  const entry = { id: ++nextFailureId, at: new Date().toISOString(), message, request, options, order };
  setFailed([...failed, refused ? { ...entry, refused } : entry]);
}

/**
 * A write has landed, so a failed one sent before it that touched the same part
 * of the same key is out of date: sending it again would put the older value
 * over the newer one, on the server and on the screen. Also remembered, for one
 * that has not failed yet (`recordFailure`).
 *
 * This works per key and `Affect.part`, not per field of the request body.
 */
function dropSuperseded(affects: readonly Pick<Affect, "key" | "part">[], order: number): void {
  for (const { key, part = "" } of affects) {
    const parts = confirmedOrder.get(key) ?? new Map<string, number>();
    confirmedOrder.set(key, parts.set(part, Math.max(parts.get(part) ?? 0, order)));
  }
  const covers = (older: Pick<Affect, "key" | "part">) =>
    affects.some(({ key, part = "" }) => older.key === key && (older.part ?? "").startsWith(part));
  const next = failed.filter((entry) => !(entry.order < order && (entry.options.affects ?? []).some(covers)));
  if (next.length !== failed.length) setFailed(next);
}

/** The request's own JSON body, for the default merge; `undefined` when it has none. */
function sentFields(body: BodyInit | null | undefined): unknown {
  if (typeof body !== "string") return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The default `apply`: the sent fields over the stored value, shallowly. */
function mergeSent(current: unknown, sent: unknown): unknown {
  return isRecord(current) && isRecord(sent) ? { ...current, ...sent } : current;
}

const IDEMPOTENCY_KEY = "Idempotency-Key";

// `crypto.randomUUID` exists only in a secure context, and a preview opened by a LAN
// address over plain http is not one: there a write that threw here would never be sent.
// `getRandomValues` is available everywhere, so it is the fallback.
function mint(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** `headers` with an `Idempotency-Key`, unless the caller already set one. */
function withIdempotencyKey(headers: HeadersInit | undefined): HeadersInit {
  if (headers === undefined) return { [IDEMPOTENCY_KEY]: mint() };
  if (headers instanceof Headers || Array.isArray(headers)) {
    const all = new Headers(headers);
    if (!all.has(IDEMPOTENCY_KEY)) all.set(IDEMPOTENCY_KEY, mint());
    return all;
  }
  const has = Object.keys(headers).some((name) => name.toLowerCase() === IDEMPOTENCY_KEY.toLowerCase());
  return has ? headers : { ...headers, [IDEMPOTENCY_KEY]: mint() };
}

/**
 * Make one request to the app. Resolves the `Response`, whatever its status, and
 * REJECTS only for a request that never produced one (offline, DNS) or a write
 * that names neither `affects` nor an opt-out; the client modules turn both into
 * an `ApiResult`.
 *
 * An optimistic write has its effect on the cached reads from the moment this is
 * called. It still resolves when the server answers, so a caller that wants the
 * server's own answer (to prime a cache entry with it, to learn a refusal's
 * reason) reads it as before.
 */
export async function send(request: SendRequest, options: SendOptions = {}): Promise<Response> {
  const { path, ...init } = request;
  const method = (init.method ?? "GET").toUpperCase();
  const isWrite = !READ_METHODS.has(method);
  const affects = options.affects ?? [];
  const optedOut = options.optimistic === false && Boolean(options.reason);
  if (isWrite && (!options.family || (!optedOut && affects.length === 0))) {
    throw new TypeError(
      `send(): a ${method} to ${path} needs a family and either affects or { optimistic: false, reason } (ADR-099)`,
    );
  }
  if (options.keepalive !== undefined) init.keepalive = options.keepalive;
  // The board's units carry the queue's own key (ADR-066), or none by design.
  if (isWrite && options.family !== "units") init.headers = withIdempotencyKey(init.headers);
  const { scope } = options;
  // An unload flush has no page left to show anything on, and must not have
  // anything to roll back that would need one.
  const optimistic = isWrite && options.optimistic !== false && affects.length > 0 && options.keepalive !== true;
  const sent = optimistic ? sentFields(init.body) : undefined;
  const order = ++nextOrder;
  // Applied BEFORE the scope opens: `beginWrite` clears the scope's entries, and
  // an entry with a layer on it is kept (and cleared once the layer settles), so
  // the layer must exist first.
  const write = optimistic
    ? applyOptimistic(
        affects.map(({ key, apply }) => ({ key, apply: (current: unknown) => (apply ?? mergeSent)(current, sent) })),
      )
    : null;
  if (scope !== undefined) beginWrite(scope);
  // Taken now, before anything is awaited, so the queue is in call order. A write queues behind any
  // other to the same part of a key (a double toggle must land as clicked), behind the whole key where
  // it names no part, and behind whole keys once a Retry has queued on them.
  const replaced = optimistic ? affects : isWrite && options.keepalive !== true ? (options.supersedes ?? []) : [];
  const keys = replaced.map(({ key }) => key);
  const parts = replaced.flatMap(({ key, part }) => (part === undefined ? [] : [`${key} ${part}`]));
  const whole =
    options.inOrder === true || keys.some((key) => queued.has(key))
      ? keys
      : replaced.flatMap(({ key, part }) => (part === undefined ? [key] : []));
  const turn = whole.length + parts.length > 0 ? enqueue([...new Set([...whole, ...parts])]) : null;
  if (write) setUnanswered(order, true);
  let res: Response;
  let landed: boolean;
  try {
    if (turn?.before !== undefined) await turn.before;
    // A bare read keeps the one-argument call it always made.
    res = await (Object.keys(init).length > 0 ? fetch(apiUrl(path), init) : fetch(apiUrl(path)));
    // A retried DELETE answered 404: the first one committed and its answer was lost.
    landed = res.ok || (res.status === 404 && options.inOrder === true && method === "DELETE");
    // Settled before the scope closes, so the entries it clears are the ones the
    // surviving writes' layers no longer sit on.
    if (landed) write?.confirm();
    else write?.rollback();
    if (landed && replaced.length > 0) dropSuperseded(replaced, order);
  } catch (err) {
    write?.rollback();
    if (write) {
      recordFailure({ path, ...init }, options, err instanceof Error ? err.message : "Network error", order, null);
    }
    throw err;
  } finally {
    if (write) setUnanswered(order, false);
    turn?.done();
    if (scope !== undefined) endWrite(scope);
  }
  if (landed && scope !== undefined) refillFromWrite(scope, res, options.removes);
  if (landed && scope !== undefined && options.inOrder === true) {
    for (const entry of retryListeners) if (entry.scope === scope) entry.listener();
  }
  if (write && !landed) {
    const reason = options.inOrder === true && !retryable(res.status) ? await refusalReason(res) : undefined;
    recordFailure({ path, ...init }, options, reason ?? (res.statusText || `Refused (${res.status})`), order, res.status);
  }
  return res;
}

/** What a refusal's body says, in either shape a route answers with. A clone, so the caller can still read it. */
async function refusalReason(res: Response): Promise<string | undefined> {
  const body = (await res.clone().json().catch(() => null)) as { error?: string | { message?: string } } | null;
  return typeof body?.error === "string" ? body.error : body?.error?.message;
}

// The two failure shapes every client module resolves to, shared so
// `pagesClient` and `savedNotebooksClient` read a failure the way `apiClient`
// does rather than each keeping a copy (PR 223 review).

/** A request that never produced a response: a rejected fetch, or a `.parse` throw on a 200. */
export function networkError(err: unknown): { ok: false; error: ApiError } {
  const message = err instanceof Error ? err.message : "Network error";
  // `unreadable`: the server did answer. By name, not `instanceof`: no zod here (`offline/rules.ts`).
  const unreadable = err instanceof Error && err.name === "ZodError" ? { code: "unreadable" } : {};
  return { ok: false, error: { status: 0, message, ...unreadable } };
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
