import { BASE_URL } from "@/config";
import { applyOptimistic, beginWrite, endWrite, refillFromWrite, type CacheKey } from "@/lib/queryCache";
import { conflicts } from "@/lib/offline/conflicts";
import { attachAccount, attachedAccount, browserCopy, deviceCopy, deviceStore } from "@/lib/offline/device";
import { openDeviceStore } from "@/lib/offline/store";
import { isUnitKey, outbox, unitKey, type Delivery, type OutboxEntry, type QueuedRequest } from "@/lib/offline/outbox";
import { policyFor, writeModeFor } from "@/lib/offline/rules";

// The one place a browser request to the app is made (ADR-099, M69). Reads,
// writes, polls and keepalive flushes all go through `send()`; the fetch wall
// (`apps/web/eslint.config.mjs`) exempts this file and nothing else, so a
// request that goes around it fails `pnpm lint`.
//
// What the client modules once sent with a bare `fetch`, `send()` sends, with
// one honest difference. A write scope used to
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
//
// **With no signal** (ADR-098 decisions 2 and 3, M69 part 10) `send()` asks the
// policy table what the write does (`writeModeFor`): a `queue` write is kept in
// the outbox and the caller hears `QUEUED_CODE`; a `refuse` write is not sent
// and the caller hears `OFFLINE_REFUSED_CODE`. Both arrive as a failed
// `ApiResult` with that `code`. No data handler or screen decides what a write
// does with no signal, but a caller that shows its own result still reads the
// code: a queued write is not a failed one, and there is no saved value to show
// yet (`useKeptDocument`'s save, `PageScreen`'s rename). `TripProvider` asks the same table row
// ahead of time, so the board never predicts an edit that would be refused.
// The replay of the outbox is also here, since this is the one place a request
// is made. An unload flush is never queued or refused: it goes as it always did.

export type ApiError = { status: number; message: string; code?: string };

/** The write was not sent because there is no signal, and the policy table says this family waits (`outbox.ts`). */
export const QUEUED_CODE = "queued-offline";
/** The write was not sent because there is no signal, and the policy table says this family needs one: the board. */
export const OFFLINE_REFUSED_CODE = "offline-refused";
export const RECONNECT_TO_EDIT = "Reconnect to edit";

/**
 * A write `send()` did not send for want of signal, and says why through `code`.
 * Thrown rather than resolved so the client modules turn it into the failed
 * `ApiResult` they turn any request that produced no response into
 * (`networkError`), which is why none of them changed.
 */
export class WriteNotSent extends Error {
  readonly code: typeof QUEUED_CODE | typeof OFFLINE_REFUSED_CODE;
  constructor(code: typeof QUEUED_CODE | typeof OFFLINE_REFUSED_CODE, message: string) {
    super(message);
    this.name = "WriteNotSent";
    this.code = code;
  }
}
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
  /** Set by the outbox's own replay: the write was queued once and is being sent now, so it is not queued again. */
  replay?: true;
  /**
   * Given at all, this is an unload flush: never optimistic, never an outbox.
   * `true` sends it with `keepalive`, so it outlives the page; `false` is one
   * too large for that.
   */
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
  /**
   * The device keys of the one thing this write changes. A write that names them
   * can wait in the outbox, if their policy row queues: the first is what the
   * outbox merges on.
   */
  target?: readonly string[];
  /**
   * For a write that carries a document: whose words these are, and the document
   * they were typed on. The outbox merges only one lineage's words
   * (`outbox.ts`), and a replay refused as stale is sent again when the server
   * still holds `was`.
   */
  lineage?: string;
  was?: unknown;
};

const READ_METHODS = new Set(["GET", "HEAD"]);

/**
 * The longest a read waits, body included. A weak signal can leave a request with no answer for
 * minutes, and a screen waiting on it draws placeholders all that time.
 */
const READ_WAIT_MS = 30_000;

/**
 * The longest a write that others wait behind may take, answer included: an optimistic one, one with a
 * place in the queue, a board unit, or one sent off the device. Sent again it changes nothing twice: its
 * route keeps the key it carries, or sets a plain value. Long enough that the server is all but surely done with it before a later write
 * goes past. No other write is bounded: the assistant streams and uploads are legitimately slow, and
 * most other routes keep no key.
 */
const WRITE_WAIT_MS = 60_000;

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

/** `navigator.onLine`'s `false` is reliable; its `true` only means not known to be offline. */
function isOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function plainHeaders(headers: HeadersInit | undefined): Record<string, string> {
  return Object.fromEntries(new Headers(headers).entries());
}

function parseBody(body: string): Record<string, unknown> | null {
  try {
    return JSON.parse(body) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * The newer write's fields over the older's, so a rename does not take a typed
 * document with it, and still naming the revision the older was typed against:
 * those words were typed on that page.
 */
function mergeBodies(older: QueuedRequest, newer: QueuedRequest): QueuedRequest {
  const was = parseBody(older.body);
  const now = parseBody(newer.body);
  if (was === null || now === null) return newer;
  const base = "expectedUpdatedAt" in was ? { expectedUpdatedAt: was.expectedUpdatedAt } : {};
  return { ...newer, body: JSON.stringify({ ...was, ...now, ...base }) };
}

/**
 * A write merged in while the one before it was being sent was typed over that one: it names the
 * revision that one made. Only when the one sent carried the document: a rename's answer may hold
 * somebody else's words, and the queued document was not typed on those.
 */
function rebaseBody(newer: QueuedRequest, answer: unknown, delivered: QueuedRequest): QueuedRequest {
  const body = parseBody(newer.body);
  const at = (answer as { page?: { updatedAt?: unknown } } | null)?.page?.updatedAt;
  if (parseBody(delivered.body)?.content === undefined) return newer;
  if (body === null || !("expectedUpdatedAt" in body) || typeof at !== "string") return newer;
  return { ...newer, body: JSON.stringify({ ...body, expectedUpdatedAt: at }) };
}

/**
 * Whether a write must be held back from the network now, and what the table
 * says of it. With no signal that is the policy table's say. With one, a write to
 * something that still has a write waiting joins the queue behind it: sent past
 * it, the older words would land second. Synchronous, because an optimistic
 * write must show on the cached reads the moment `send()` is called.
 */
function heldBy(options: SendOptions): ReturnType<typeof writeModeFor> {
  const mode = writeModeFor(options.family, options.target ?? []);
  if (mode === null || isOffline()) return mode;
  return mode.key !== null && outbox.getSnapshot().pending.includes(mode.key) ? mode : null;
}

/** Throws `WriteNotSent` for a write that was refused or kept; returns when neither could be done, and it goes to the network. */
async function hold(request: SendRequest, options: SendOptions, mode: NonNullable<ReturnType<typeof writeModeFor>>, unread = false): Promise<void> {
  if (mode.mode === "refuse") throw new WriteNotSent(OFFLINE_REFUSED_CODE, RECONNECT_TO_EDIT);
  const { path, body, method = "POST", headers } = request;
  const account = attachedAccount();
  if (mode.key === null || account === null || typeof body !== "string") return;
  // A document whose lineage nobody says is not taken to contain the one queued before it.
  const words = parseBody(body)?.content !== undefined;
  const lineage = words ? (options.lineage ?? mint()) : undefined;
  const was = words ? options.was : undefined;
  const kept = await outbox.enqueue(
    mode.key,
    { path, method, headers: plainHeaders(headers), body },
    { scope: options.scope, family: options.family, target: options.target, account, lineage, was },
    mergeBodies,
  );
  // Not kept is not queued: the write fails as an offline one did before, and the caller's own copy stands.
  if (!kept) {
    // A rename names no revision, so one kept unseen would later be sent over it. A document does, and goes.
    if (unread && !words) throw new WriteNotSent(OFFLINE_REFUSED_CODE, "Not saved: this phone could not read the changes waiting to be sent");
    return;
  }
  if (!isOffline()) void replayOutbox();
  throw new WriteNotSent(QUEUED_CODE, "Saved on this device");
}

/**
 * A write `send()` could not confirm, held for the save light's Retry. `refused` is a retry the server
 * answered for good (403, 409...): nobody awaits it, so the light says why, and Retry only lets it go.
 * `discards`: the words for a change still kept on this device, which the person may now throw away
 * (`discardStuckSends`); no Retry does it.
 */
export type SentFailure = { id: number; at: string; message: string; refused?: true; discards?: string };

type Failed = SentFailure & { request: SendRequest; options: SendOptions; order: number; lost?: string; stuck?: string };
// The kept units a Retry has been pressed for: one the server faults again is offered to be discarded.
const pressed = new Set<string>();

let failed: readonly Failed[] = [];
let nextFailureId = 0;
// The order writes were sent in. A failed write is a stale one once a later write
// to the same key has landed, and this is how that is told.
let nextOrder = 0;
// Per key and part, the latest-sent write that has landed: a write that fails after
// one sent later than it landed is already out of date, however late it answers.
const confirmedOrder = new Map<CacheKey, Map<string, number>>();
// Per target and field, the write made last, sent or held.
const newest = new Map<string, number>();
/** What a queueable write changes, as `newest` names it; the revision it was typed on is not a change. */
const changes = (key: string, body: unknown): string[] =>
  Object.keys((typeof body === "string" && parseBody(body)) || {})
    .filter((field) => field !== "expectedUpdatedAt")
    .map((field) => `${key} ${field}`);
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
  // A refused one is let go only by a press that sends nothing: that press is its Dismiss, offered with the
  // reason. With no signal, a write the table refuses would be refused and lost, so it stays listed too.
  const retrying = failed.some((entry) => !entry.refused);
  // A kept unit is the outbox's to send, in its order, so it stays listed until it lands or is discarded.
  const kept = failed.filter(
    (entry) =>
      entry.stuck !== undefined || (entry.refused ? retrying : isOffline() && heldBy(entry.options)?.mode === "refuse"),
  );
  const batch = failed.filter((entry) => !entry.refused && !kept.includes(entry)).sort((a, b) => a.order - b.order);
  for (const entry of failed) {
    if (!kept.includes(entry)) {
      // Dismissed, so the device stops saying it too.
      if (entry.lost !== undefined) void outbox.forgetLost(entry.lost).catch(() => undefined);
    } else if (entry.stuck !== undefined && !entry.refused) pressed.add(entry.stuck);
  }
  setFailed(kept);
  if (kept.some((entry) => entry.stuck !== undefined)) void replayOutbox();
  for (const { request, options } of batch) {
    void send(request, { ...options, inOrder: true }).catch(() => {});
  }
}

/** Throws away the kept changes offered for it, once the person has said so; what waited behind them goes. */
export function discardStuckSends(): void {
  const gone = failed.filter((entry) => entry.discards !== undefined);
  setFailed(failed.filter((entry) => !gone.includes(entry)));
  for (const entry of gone) {
    pressed.delete(entry.stuck!);
    inLossOrder(() => dropLoss(entry.stuck!));
  }
  void Promise.all(gone.map((entry) => outbox.drop(entry.stuck!))).then(() => replayOutbox());
}

/** The person would rather keep them: the light offers Retry again, until the server faults one once more. */
export function keepStuckSends(): void {
  for (const entry of failed) if (entry.discards !== undefined) pressed.delete(entry.stuck!);
  setFailed(failed.map((entry) => (entry.discards === undefined ? entry : { ...entry, refused: undefined, discards: undefined })));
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
  pressed.clear();
  recordedLosses.clear();
  heldLosses.clear();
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
/** Whose words a replayed write carries: the server refuses them under any other session (`wrongAccount`). */
const EXPECTED_ACCOUNT = "X-Expected-Account";

// `crypto.randomUUID` exists only in a secure context, and a preview opened by a LAN
// address over plain http is not one: there a write that threw here would never be sent.
// `getRandomValues` is available everywhere, so it is the fallback.
/** A new `Idempotency-Key`, in the shape a board unit's key must have (`CommandUnitKey`). */
export function mint(): string {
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
  // The board's units carry the queue's own key (ADR-066), and `apiClient` mints one for a command sent outside it.
  if (isWrite && options.family !== "units") init.headers = withIdempotencyKey(init.headers);
  // `keepalive` set at all marks an unload flush, `false` one too large to outlive the page: neither is held.
  const holdable = isWrite && options.keepalive === undefined && !options.replay;
  // Taken before the write can be held: one held is newer than one still on its way.
  const order = ++nextOrder;
  const madeBy = attachedAccount();
  const key = options.target?.[0];
  const changed = isWrite && key !== undefined ? changes(key, init.body) : [];
  for (const change of changed) newest.set(change, order);
  let mode = holdable ? heldBy(options) : null;
  // Until the queue has been read from the device, "nothing is waiting" is not known.
  let unread = false;
  if (holdable && mode === null && attachedAccount() !== null && !outbox.isHydrated()) {
    const queueing = writeModeFor(options.family, options.target ?? []);
    if (queueing?.mode === "queue") {
      unread = !(await outbox.hydrate().catch(() => false));
      mode = unread ? queueing : heldBy(options);
    }
  }
  if (mode !== null) await hold({ path, ...init }, options, mode, unread);
  // An unload flush goes past whatever is queued: the queued words are told, so they are not sent over it.
  if (options.keepalive !== undefined && key !== undefined && options.lineage !== undefined && typeof init.body === "string") {
    void outbox.passed(key, options.lineage, init.body);
  }
  const { scope } = options;
  // An unload flush has no page left to show anything on, and must not have
  // anything to roll back that would need one.
  const optimistic = isWrite && options.optimistic !== false && affects.length > 0 && options.keepalive !== true;
  const sent = optimistic ? sentFields(init.body) : undefined;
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
    // Counted from here, not from its place in the queue, and kept off `init`: a Retry gets its own.
    const waitedOn = turn !== null || affects.length > 0 || options.family === "units" || options.replay === true;
    const wait = !isWrite ? READ_WAIT_MS : waitedOn && options.keepalive === undefined ? WRITE_WAIT_MS : null;
    // Missing before iOS 16, where a request waits as long as the browser does.
    const bounded = wait !== null && init.signal === undefined && typeof AbortSignal.timeout === "function";
    const sending = bounded ? { ...init, signal: AbortSignal.timeout(wait) } : init;
    // One argument where there is nothing to pass: a read before iOS 16, which gets no signal.
    res = await (Object.keys(sending).length > 0 ? fetch(apiUrl(path), sending) : fetch(apiUrl(path)));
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
      recordFailure({ path, ...init }, options, networkError(err).error.message, order, null);
    }
    // Nothing reached the server, or its answer was lost: a dead or captive Wi-Fi, which the browser calls
    // online, or a signal that went meanwhile. A write the table queues waits as if sent with no signal, unless a newer one has changed the same thing since:
    // that one stands, and this would be sent over it. It may have landed with its answer lost, which
    // sending it again is safe for: the server knows its key, or its words name their revision.
    if (holdable && attachedAccount() === madeBy && changed.every((change) => newest.get(change) === order)) {
      const queueing = writeModeFor(options.family, options.target ?? []);
      if (queueing?.mode === "queue") await hold({ path, ...init }, options, queueing);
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
    // v1's 409 for a key whose first send is still running names a wait: that send may yet fail, so Retry stays.
    const status = res.status === 409 && res.headers.has("Retry-After") ? null : res.status;
    const reason = options.inOrder === true && !retryable(status) ? await refusalReason(res) : undefined;
    recordFailure({ path, ...init }, options, reason ?? (res.statusText || `Refused (${res.status})`), order, status);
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

const NO_CONNECTION = "No connection. Try again once you are back online.";
const UNREADABLE = "The server's answer could not be read.";

/** A request that never produced a response: a rejected fetch, or a `.parse` throw on a 200. */
export function networkError(err: unknown): { ok: false; error: ApiError } {
  // `unreadable`: the server did answer. By name, not `instanceof`: no zod here (`offline/rules.ts`).
  const unreadable = err instanceof Error && err.name === "ZodError" ? { code: "unreadable" } : {};
  const code = err instanceof WriteNotSent ? { code: err.code } : unreadable;
  // A screen prints this as it is, so it is never the thrower's own words ("Failed to fetch", a zod dump).
  const message =
    err instanceof WriteNotSent ? err.message
    : !(err instanceof Error) ? "Network error"
    : err.name === "ZodError" || err.name === "SyntaxError" ? UNREADABLE
    : NO_CONNECTION;
  return { ok: false, error: { status: 0, message, ...code } };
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

// ---- the outbox's replay (ADR-098 decision 2) ---------------------------------

/** Whose session a request made now would carry, or `null` for nobody or for no answer. */
async function sessionAccount(): Promise<string | null> {
  const res = await send({ path: "/api/auth/session", credentials: "same-origin" });
  if (!res.ok) return null;
  return ((await res.json()) as { user?: { id?: string } } | null)?.user?.id ?? null;
}

/** Whether two JSON values say the same, whatever order their keys are in. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => k in b && sameValue((a as never)[k], (b as never)[k]));
}

const documentOf = (body: string): unknown => parseBody(body)?.content;

/**
 * A queued write refused as typed against an older page may be refused by this
 * device's own doing: an answer that was lost, a flush that went past it, a
 * rename. What the page holds now says which. `null`: it is somebody else's.
 */
async function ownDoing(entry: OutboxEntry): Promise<Delivery | null> {
  const res = await send({ path: entry.request.path, credentials: "same-origin" });
  // A page that cannot be read at all (gone, no longer theirs) leaves the refusal to stand.
  if (!res.ok) return retryable(res.status) || res.status === 401 ? { kind: "retry", only: "key" } : null;
  const answer = (await res.json()) as { page?: { content?: unknown; updatedAt?: unknown } };
  const now = answer.page;
  const body = parseBody(entry.request.body);
  if (now === undefined || body === null || typeof now.updatedAt !== "string") return null;
  const holds = (sent: string) => documentOf(sent) !== undefined && sameValue(documentOf(sent), now.content);
  const again = (next: Record<string, unknown>) =>
    deliver(
      { ...entry, request: { ...entry.request, headers: { ...entry.request.headers, [IDEMPOTENCY_KEY.toLowerCase()]: mint() }, body: JSON.stringify(next) } },
      true,
    );
  // Newer words of this lineage are on the page already. A title queued with the older ones still goes.
  if (entry.passed?.some(holds)) {
    const rest = Object.fromEntries(Object.entries(body).filter(([k]) => k !== "content" && k !== "expectedUpdatedAt"));
    return Object.keys(rest).length === 0 ? { kind: "sent", body: answer } : again(rest);
  }
  // Still the page the words were typed on (only its title moved), or words sent from here before.
  if ((entry.was !== undefined && sameValue(entry.was, now.content)) || entry.tried?.some(holds)) {
    return again({ ...body, expectedUpdatedAt: now.updatedAt });
  }
  return null;
}

/** Whether a refusal says the document itself moved under the queued write: the one a person chooses over. */
const movedUnder = (entry: OutboxEntry, code: unknown): boolean =>
  code !== undefined && code === policyFor(entry.key)?.changedCode;

/** Sends one queued write, as `send()` would, and says what it came to. */
async function deliver(entry: OutboxEntry, rebased = false): Promise<Delivery> {
  const { path, method, headers, body } = entry.request;
  try {
    // Another tab can have signed in as someone else: this person's words wait for their own session.
    const account = await sessionAccount();
    if (account === null || account !== entry.account) return { kind: "retry" };
    const res = await send(
      { path, method, headers: { ...headers, [EXPECTED_ACCOUNT]: account }, body },
      // The key is already on `headers` and is kept: a write that did land before the signal dropped is not made twice.
      { family: entry.family as Family, optimistic: false, reason: OPT_OUT_REASON.NO_CACHED_READ, scope: entry.scope, replay: true },
    );
    if (res.ok) {
      const sent = await res.json().catch(() => null);
      if (isUnitKey(entry.key)) {
        inLossOrder(() => dropLoss(entry.key));
        unitLanded(entry.scope);
      }
      return { kind: "sent", body: sent };
    }
    // Signed out between the two, or too many requests: everything waits, as for no signal.
    if (res.status === 401 || res.status === 429) return { kind: "retry" };
    if (retryable(res.status)) {
      if (isUnitKey(entry.key) && res.status >= 500) sayStuck(entry);
      return { kind: "retry", only: "key" };
    }
    const data = (await res.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
    // A board unit that changes nothing is already there: it landed.
    if (isUnitKey(entry.key) && data.code === "no-op") {
      inLossOrder(() => dropLoss(entry.key));
      return { kind: "sent", body: null };
    }
    if (res.status === 409) {
      // A 409 with no code is the trip moving under the request: the route asks for another try.
      if (!movedUnder(entry, data.code)) return { kind: "retry", only: "key" };
      const own = rebased ? ({ kind: "retry", only: "key" } as const) : await ownDoing(entry);
      if (own !== null) return own;
    }
    return {
      kind: "refused",
      status: res.status,
      ...(typeof data.code === "string" ? { code: data.code } : {}),
      message: typeof data.error === "string" ? data.error : res.statusText || `Refused (${res.status})`,
    };
  } catch {
    return { kind: "retry" };
  }
}

/** A replayed unit has no screen waiting on it, so whoever holds its trip is told to read again. */
function unitLanded(scope: string | undefined): void {
  for (const entry of retryListeners) if (entry.scope === scope) entry.listener();
}

/**
 * A kept unit the server faulted: nothing behind it can go, so the save light says it is not saved and
 * offers Retry, as for a live edit. Faulted again after that press, it offers to discard it, which the
 * light asks about first.
 */
function sayStuck(entry: OutboxEntry): void {
  const discards = pressed.has(entry.key) ? `“${entry.label ?? "An edit"}”` : undefined;
  const listed = failed.find((f) => f.stuck === entry.key);
  if (listed !== undefined && listed.discards === discards) return;
  const { path, method, headers, body } = entry.request;
  setFailed([
    ...failed.filter((f) => f !== listed),
    {
      id: ++nextFailureId,
      at: new Date().toISOString(),
      message: `“${entry.label ?? "An edit"}” was not saved: the server could not save it`,
      request: { path, method, headers, body },
      options: {},
      order: ++nextOrder,
      stuck: entry.key,
      ...(discards === undefined ? {} : { refused: true as const, discards }),
    },
  ]);
}

/** A stuck unit that landed, was discarded or left with its copy is no longer a failure. */
function forgetStuck(): void {
  const { pending } = outbox.getSnapshot();
  const gone = failed.filter((f) => f.stuck !== undefined && !pending.includes(f.stuck));
  if (gone.length === 0) return;
  for (const f of gone) pressed.delete(f.stuck!);
  setFailed(failed.filter((f) => !gone.includes(f)));
}

const UNREADABLE_WAIT_MS = 2_000;

// The trips this browser's copy holds units for while nobody is attached yet.
const unseen = new Set<string>();

/** Whether units may wait for `tripId` that the outbox cannot show yet: for a page that is going and cannot look. */
export function unitsUnseen(tripId: string): boolean {
  return unseen.has(tripId) && (attachedAccount() === null || !outbox.isHydrated());
}

/**
 * Whether the unit `unitId` must wait: one made before it is kept for its trip with no sender, and the
 * server has not taken it. Sends those first. Before the session has answered, the device is asked
 * whether there are any, and if so the session is read here.
 */
export async function unitsAhead(tripId: string, unitId: string): Promise<boolean> {
  if (attachedAccount() === null) {
    const adapter = browserCopy();
    if (adapter === null) return false;
    const keys = await adapter.keys().catch(() => null);
    // Unreadable is not empty, so the unit waits. Not answered at once, or a fast failure would be asked in a loop.
    if (keys === null) return new Promise((resolve) => setTimeout(() => resolve(true), UNREADABLE_WAIT_MS));
    if (!keys.some((key) => key.startsWith(`outbox:${unitKey(tripId, "")}`))) return false;
    unseen.add(tripId);
    const account = await sessionAccount().catch(() => null);
    if (account === null) return true;
    // Unless the shell got there first. Another account's copy is wiped as it opens, and its units with it.
    if (attachedAccount() === null) attachAccount(account, (id) => openDeviceStore(id, adapter));
    await deviceStore();
  }
  const key = unitKey(tripId, unitId);
  if (!(await outbox.stranded(tripId, key))) return false;
  await replayOutbox();
  const left = await outbox.stranded(tripId, key);
  // Unreadable counts as left, and is not answered at once either.
  if (left && !(await outbox.hydrate().catch(() => false))) await new Promise((resolve) => setTimeout(resolve, UNREADABLE_WAIT_MS));
  return left;
}

// The refused units whose record was written here, and of those the ones their board still shows with its
// own Retry: said by it, not listed a second time.
const recordedLosses = new Set<string>();
const heldLosses = new Set<string>();
// Changes to those records, in the order asked for: a Retry right after a refusal must not be written over.
let lossWork: Promise<unknown> = Promise.resolve();

function inLossOrder(work: () => Promise<unknown>): void {
  lossWork = lossWork.then(work).catch(() => undefined);
}

function lossMessage(label: string | undefined, behind: number, reason: string): string {
  const after = behind === 0 ? "" : ` (nor ${behind === 1 ? "the edit" : `the ${behind} edits`} made after it)`;
  return `“${label ?? "An edit"}” was not saved${after}: ${reason}`;
}

/**
 * Records on the device a unit the server refused, so a page that goes does not lose it in silence. Its
 * board has it still, so the light does not list it until `leaveLosses`.
 */
export function holdLoss(
  entry: Pick<OutboxEntry, "id" | "request" | "queuedAt" | "account" | "label">,
  behind: number,
  reason: string,
): void {
  const mark = () => {
    recordedLosses.add(entry.id);
    heldLosses.add(entry.id);
  };
  mark();
  inLossOrder(async () => {
    // Again: a removal asked for before this one may have unmarked it since.
    mark();
    if (entry.account === attachedAccount()) await outbox.keepLost(entry, lossMessage(entry.label, behind, reason));
  });
}

/** Takes a unit's record away: it landed, or the person threw it away. The light stops saying it too. */
async function dropLoss(id: string): Promise<void> {
  await outbox.forgetLost(id);
  recordedLosses.delete(id);
  heldLosses.delete(id);
  if (failed.some((f) => f.lost === id)) setFailed(failed.filter((f) => f.lost !== id));
}

/** As `dropLoss`, for a board whose unit is no longer unsaved. Nothing to do for one never refused. */
export function forgetLoss(id: string): void {
  if (recordedLosses.has(id)) inLossOrder(() => dropLoss(id));
}

/** The board of the units under `prefix` (or of the one unit it names) has gone: the light says what is still refused from here. */
export function leaveLosses(prefix: string): void {
  inLossOrder(async () => {
    const left = [...heldLosses].filter((id) => id.startsWith(prefix));
    for (const id of left) heldLosses.delete(id);
    if (left.length > 0) await sayLost();
  });
}

/** Lists the board units the device says were refused: the save light says what was lost, and its press lets it go. */
async function sayLost(): Promise<void> {
  const losses = await outbox.losses();
  // One retried and still waiting to be sent is not lost yet; its record goes when it lands.
  const { pending } = outbox.getSnapshot();
  const unsaid = losses.filter(
    ({ id }) => !heldLosses.has(id) && !pending.includes(id) && !failed.some((f) => f.lost === id),
  );
  if (unsaid.length === 0) return;
  setFailed([
    ...failed,
    ...unsaid.map(({ id, at, message, request }): Failed => ({
      id: ++nextFailureId,
      at,
      message,
      request,
      options: {},
      order: ++nextOrder,
      refused: true,
      lost: id,
    })),
  ]);
}

/** A permanent refusal becomes a conflict record, which is what the person sees and chooses from (invariant 3). */
async function keepRefusal(entry: OutboxEntry, refused: Extract<Delivery, { kind: "refused" }>, behind: number): Promise<boolean> {
  // A board edit is not words to choose between, so it is no conflict record (ADR-100).
  if (isUnitKey(entry.key)) {
    if (entry.account !== attachedAccount()) return false;
    if (!(await outbox.keepLost(entry, lossMessage(entry.label, behind, refused.message)))) return false;
    // An earlier refusal of it, heard by its board, is this same loss.
    await dropLoss(entry.key).catch(() => undefined);
    await sayLost();
    return true;
  }
  let mine: unknown = null;
  try {
    mine = JSON.parse(entry.request.body);
  } catch {
    // Kept as null: the record still says what was refused.
  }
  const base = (mine as { expectedUpdatedAt?: unknown } | null)?.expectedUpdatedAt;
  // The account can change while the refusal is on its way: another's copy is not where these words go.
  if (entry.account !== attachedAccount()) return false;
  return conflicts.record({
    key: entry.key,
    kind: movedUnder(entry, refused.code) ? "changed" : "refused",
    mine,
    base: typeof base === "string" ? base : null,
    message: refused.message,
    at: new Date().toISOString(),
    adopted: false,
    account: entry.account,
    lineage: entry.lineage,
  });
}

/** Sends the outbox, in this tab if no other is. Called on `online`, at start and when a device copy attaches. */
export async function replayOutbox(): Promise<void> {
  clearTimeout(retryTimer);
  let unread = false;
  try {
    // Read even with no signal: a reload offline still shows what waits.
    unread = !(await outbox.hydrate());
    await conflicts.hydrate();
    await sayLost();
    if (isOffline()) return;
    await outbox.replay((entry) => deliver(entry), keepRefusal, rebaseBody);
  } catch {
    // Nothing here may reject: it runs from listeners. A write it could not send is still queued, and
    // the retry below, the next `online`, start or attached copy tries again.
  }
  retryLater(unread);
}

const RETRY_FIRST_MS = 5_000;
const RETRY_MOST_MS = 5 * 60_000;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryDelay = RETRY_FIRST_MS;

/**
 * A server fault or a rate limit leaves writes queued with the signal up, so no
 * `online` is coming: try again, twice as long after each time, until the queue
 * is empty. So too where the queue could not be read: it is not known to be empty.
 */
function retryLater(unread: boolean): void {
  clearTimeout(retryTimer);
  if (attachedAccount() === null || (!unread && outbox.getSnapshot().pending.length === 0)) {
    retryDelay = RETRY_FIRST_MS;
    return;
  }
  // Grown only by its own firing: a replay asked for in between says nothing about the server.
  retryTimer = setTimeout(() => {
    retryDelay = Math.min(retryDelay * 2, RETRY_MOST_MS);
    void replayOutbox();
  }, retryDelay);
}

if (typeof window !== "undefined") {
  window.addEventListener("online", () => {
    retryDelay = RETRY_FIRST_MS;
    void replayOutbox();
  });
  outbox.subscribe(forgetStuck);
  // A copy attaching is the start of a visit to the account's queue; detaching is a sign-out or another
  // account, whose conflicts must not stay on the screen.
  deviceCopy.subscribe(() => {
    conflicts.forget();
    outbox.stale();
    void replayOutbox();
  });
  void replayOutbox();
}
