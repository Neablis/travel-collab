import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { db as defaultDb, type Db } from "../db/client";
import { externalDataCache } from "../db/schema";
import { UpstreamError, type CacheValidators, type Fetched } from "./upstream";

// The read-through cache in front of every outside source (ADR-052 decision 2),
// and **the only module that writes `external_data_cache`**
// (`external.soleWriter.test.ts`).
//
// Postgres rather than memory because serverless has no shared memory — the
// argument `rate_limit_counters`' header already makes — and rather than Next's
// data cache because that cannot send `If-Modified-Since`, cannot take its
// lifetime from a per-response `Expires`, and has no serve-stale-on-error we
// control. The read path, in order:
//
// 1. a fresh row (`now < expires_at`) is served, and nothing is called;
// 2. a key in back-off (a 429 said to wait, a 403 or a 5xx — `backoffAfter`)
//    calls nothing, and serves what it has;
// 3. a call is CHARGED to our own quota first — only here, on a miss — and a
//    refusal serves what it has;
// 4. an expired row is revalidated with `If-Modified-Since`; a 304 moves
//    `expires_at` and keeps the payload;
// 5. a failed call — an error, a timeout, a 4xx or 5xx — serves the expired row if
//    there is one, with its own older as-of, and answers `null` only when
//    there is no row at all.
//
// Two instances missing the same key at once both fetch; at this scale that is
// cheaper than a lease (decision 2).

/** A row as the read path sees it. */
export interface CacheRow {
  key: string;
  payload: unknown;
  fetchedAt: Date;
  expiresAt: Date;
  lastModified: string | null;
  sourceUpdatedAt: Date | null;
  backoffUntil: Date | null;
}

/** The table's I/O, injected so the read path is testable without Postgres. */
export interface CacheStore {
  read(key: string): Promise<CacheRow | null>;
  /** Every row among `keys` that exists, by key, in one read: a page that needs many keys asks once, not once each. */
  readMany(keys: readonly string[]): Promise<Map<string, CacheRow>>;
  write(row: CacheRow): Promise<void>;
}

/** The `external_data_cache` table as a `CacheStore`: read a row (or many) by key, upsert a row whole. */
export function pgCacheStore(database: Db = defaultDb): CacheStore {
  return {
    async read(key) {
      const [row] = await database.select().from(externalDataCache).where(eq(externalDataCache.key, key));
      return row ?? null;
    },
    async readMany(keys) {
      if (keys.length === 0) return new Map();
      const rows = await database.select().from(externalDataCache).where(inArray(externalDataCache.key, [...keys]));
      return new Map(rows.map((row) => [row.key, row]));
    },
    async write(row) {
      await database
        .insert(externalDataCache)
        .values(row)
        .onConflictDoUpdate({
          target: externalDataCache.key,
          set: {
            payload: row.payload, fetchedAt: row.fetchedAt, expiresAt: row.expiresAt, lastModified: row.lastModified,
            sourceUpdatedAt: row.sourceUpdatedAt, backoffUntil: row.backoffUntil,
          },
        });
    },
  };
}

/**
 * Delete one key family's rows whose expiry, and any back-off, has passed. For
 * a family whose keys rarely recur (world place search), where nothing
 * overwrites an expired row; a recurring key is not swept, because its expired
 * row is what a failed call serves and what a 304 revalidates.
 */
export async function sweepExpiredRows(keyPrefix: string, now: Date, database: Db = defaultDb): Promise<void> {
  await database.delete(externalDataCache).where(
    and(
      sql`starts_with(${externalDataCache.key}, ${keyPrefix})`,
      lte(externalDataCache.expiresAt, now),
      or(isNull(externalDataCache.backoffUntil), lte(externalDataCache.backoffUntil, now)),
    ),
  );
}

/** What the cache answered: the value, and whether it is past its `Expires`. */
export interface Cached<T> {
  value: T;
  stale: boolean;
}

export interface ReadThrough<T> {
  key: string;
  /** Reads a stored payload back; one written by an older build that no longer fits is treated as absent. */
  schema: z.ZodType<T>;
  /** The port call. Throws on failure (`UpstreamError` for a 429's back-off). */
  call: (prior?: CacheValidators) => Promise<Fetched<T>>;
  /** Charges one call to our own quota; `false` is a refusal (decision 8). */
  charge: () => Promise<boolean>;
  store: CacheStore;
  /**
   * The key's row when the caller already read it with `readMany` (`null`:
   * there is none); omitted, it is read here. The path below is the same.
   */
  row?: CacheRow | null;
  now: Date;
  /** Decision 8: each upstream call gets this long, and then the row is served as if it had failed. */
  timeoutMs: number;
}

class TimedOut extends Error {}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimedOut(`no answer in ${ms} ms`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const MINUTE_MS = 60_000;
// Decision 8: a 403 is OUR request being wrong (no User-Agent, too many
// decimals), so asking again cannot help until someone deploys a fix — a day.
// A 5xx is the source down, and five minutes is short enough that a recovered
// source is seen on the next few loads. Before either, each was retried and
// CHARGED on every page load (M14 PART 3 review, finding 3).
const FORBIDDEN_BACKOFF_MS = 24 * 60 * MINUTE_MS;
const SERVER_ERROR_BACKOFF_MS = 5 * MINUTE_MS;

/** How long a failure keeps the key from being asked again, or `null` to try on the next request. */
function backoffAfter(error: unknown, now: Date): Date | null {
  if (!(error instanceof UpstreamError)) return null;
  if (error.status === 429) return error.retryAfter;
  if (error.status === 403) return new Date(now.getTime() + FORBIDDEN_BACKOFF_MS);
  if (error.status !== null && error.status >= 500) return new Date(now.getTime() + SERVER_ERROR_BACKOFF_MS);
  return null;
}

/** A row's payload read back through `schema`; `null` when there is none, or it no longer fits. */
function heldIn<T>(row: CacheRow | null, schema: z.ZodType<T>): T | null {
  const parsed = row?.payload == null ? null : schema.safeParse(row.payload);
  return parsed?.success ? parsed.data : null;
}

/** Which of the header's steps 1-3 a row is at: served fresh, held back by a back-off, or to be charged. */
function stepOf(row: CacheRow | null, held: unknown, now: Date): "fresh" | "backoff" | "charge" {
  if (row && held !== null && now < row.expiresAt) return "fresh";
  if (row?.backoffUntil && now < row.backoffUntil) return "backoff";
  return "charge";
}

/**
 * Whether `readThrough` would CHARGE for this row, so a caller that charges a
 * page's misses together (the weather route) counts exactly the ones the read
 * path will ask to spend — the same `stepOf`, not a copy of it.
 */
export function wouldCharge<T>(row: CacheRow | null, schema: z.ZodType<T>, now: Date): boolean {
  return stepOf(row, heldIn(row, schema), now) === "charge";
}

/**
 * One key through the read path in this file's header. Returns the value and
 * whether it is past its `Expires`, or `null` when there is nothing to serve.
 * Never throws for the source; a store error propagates.
 */
export async function readThrough<T>(options: ReadThrough<T>): Promise<Cached<T> | null> {
  const { key, schema, store, now } = options;
  const row = options.row !== undefined ? options.row : await store.read(key);
  const held = heldIn(row, schema);
  const serveHeld = (): Cached<T> | null => (held === null ? null : { value: held, stale: true });

  const step = stepOf(row, held, now);
  if (step === "fresh" && held !== null) return { value: held, stale: false };
  if (step === "backoff") return serveHeld();
  if (!(await options.charge())) return serveHeld();

  // Conditional only when there is a payload to keep: a 304 to a request for
  // a row that holds nothing would leave nothing to serve.
  const prior = held !== null && row?.lastModified ? { lastModified: row.lastModified } : undefined;
  let fetched: Fetched<T>;
  try {
    fetched = await withTimeout(options.call(prior), options.timeoutMs);
  } catch (error) {
    const backoffUntil = backoffAfter(error, now);
    if (backoffUntil) {
      // A row that never held anything is still written, so the back-off
      // outlives this request; it expires at once and serves nothing.
      await store.write({
        key,
        payload: row?.payload ?? null,
        fetchedAt: row?.fetchedAt ?? now,
        expiresAt: row?.expiresAt ?? now,
        lastModified: row?.lastModified ?? null,
        sourceUpdatedAt: row?.sourceUpdatedAt ?? null,
        backoffUntil,
      });
    }
    // 403 and 203 are logged where they are understood, in the adapter.
    console.warn(`[external] ${key}: ${error instanceof Error ? error.message : String(error)}`);
    return serveHeld();
  }

  if (fetched.kind === "not-modified") {
    if (held === null || !row) return null;
    await store.write({
      ...row,
      expiresAt: fetched.expiresAt,
      lastModified: fetched.lastModified ?? row.lastModified,
      backoffUntil: null,
    });
    return { value: held, stale: false };
  }
  await store.write({
    key,
    payload: fetched.value,
    fetchedAt: now,
    expiresAt: fetched.expiresAt,
    lastModified: fetched.lastModified,
    sourceUpdatedAt: fetched.sourceUpdatedAt,
    backoffUntil: null,
  });
  return { value: fetched.value, stale: false };
}
