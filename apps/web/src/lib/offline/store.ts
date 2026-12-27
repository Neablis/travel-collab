import type { ListedTripSummary } from "@tc/contracts";
import type { DevicePasskey } from "@/lib/mfaWire";
import { savedTripOf } from "@/lib/offline/nextTrip";
import { policyFor, tripIdOf } from "@/lib/offline/rules";
import { offlineStatus, readSavedRecord } from "@/lib/offline/status";
import { accountKeys } from "@/lib/queryKeys";
import { localTodayIso } from "@/lib/today";

/**
 * **The device copy** (ADR-098 decision 1): what `cachedRead` keeps in
 * IndexedDB, under the same keys as the in-memory cache, so a read that gets no
 * network answer can fall back to what was last seen.
 *
 * The store knows nothing of screens or families. What it keeps, and how a kept
 * value is re-read, comes from the policy table (`policy.ts`, asked through `rules.ts`); this file only
 * holds bytes, drops what it must not return, and forgets another account's.
 */

/** Bumped when the stored shape changes in a way a parse would not catch. An entry of another version is dropped on read. */
export const SCHEMA_VERSION = 1;

export type StoredEntry = { key: string; value: unknown; savedAt: number; schemaVersion: number };

/** The bytes, with no opinion about them. IndexedDB ships; memory is for tests and for a browser that has none. */
export interface StoreAdapter {
  /** What is put here does not outlive the page, so the outbox takes nothing: its writes are said to be saved. */
  volatile?: true | boolean;
  get(key: string): Promise<StoredEntry | undefined>;
  /** With `account`, writes only if the copy is still that account's, checked in the same step as the write. */
  put(entry: StoredEntry, account?: string): Promise<boolean>;
  remove(keys: string[]): Promise<void>;
  keys(): Promise<string[]>;
  /** Who the copy belongs to, or `null` when nothing has claimed it. */
  account(): Promise<string | null>;
  setAccount(account: string): Promise<void>;
  /** The trip chosen by hand to keep offline, or `null`. */
  chosen(): Promise<string | null>;
  /** Keeps the choice, or with `null` forgets it, only if the copy is still `account`'s. */
  setChosen(tripId: string | null, account: string): Promise<void>;
  /** The account's passkey public keys, for the lock with no signal. */
  passkeys(): Promise<DevicePasskey[]>;
  /** Keeps them, only if the copy is still `account`'s. */
  setPasskeys(passkeys: DevicePasskey[], account: string): Promise<void>;
  /** Every entry, the account marker, the choice and the passkeys. */
  clear(): Promise<void>;
}

/** A `StoreAdapter` that lasts as long as the page: for tests, and for a browser with no IndexedDB. */
export function memoryAdapter(): StoreAdapter {
  const entries = new Map<string, StoredEntry>();
  let owner: string | null = null;
  let chosen: string | null = null;
  let passkeys: DevicePasskey[] = [];
  return {
    get: async (key) => entries.get(key),
    put: async (entry, account) => {
      if (account !== undefined && account !== owner) return false;
      entries.set(entry.key, entry);
      return true;
    },
    remove: async (keys) => void keys.forEach((key) => entries.delete(key)),
    keys: async () => [...entries.keys()],
    account: async () => owner,
    setAccount: async (account) => void (owner = account),
    chosen: async () => chosen,
    setChosen: async (tripId, account) => {
      if (account === owner) chosen = tripId;
    },
    passkeys: async () => passkeys,
    setPasskeys: async (next, account) => {
      if (account === owner) passkeys = next;
    },
    clear: async () => {
      entries.clear();
      owner = null;
      chosen = null;
      passkeys = [];
    },
  };
}

const DB_NAME = "tc-device";
const ENTRIES = "entries";
const META = "meta";
const ACCOUNT = "account";
const CHOSEN = "chosen";
const PASSKEYS = "passkeys";

/** An IndexedDB failure as an `Error`: the browser's `DOMException` is one, but it is typed `DOMException | null`. */
function failure(error: DOMException | null): Error {
  return error ?? new Error("IndexedDB failed");
}

/** An IndexedDB request as a promise. */
function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(failure(request.error));
  });
}

function finished(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(failure(tx.error));
    tx.onerror = () => reject(failure(tx.error));
  });
}

/** The longest one call waits for the database before it fails with a `TimeoutError`. */
const DEVICE_WAIT_MS = 5_000;

type Connection = { db: Promise<IDBDatabase>; blocked: boolean; opened: boolean };

// One per factory, not per adapter: the app makes adapters freely, and each held a connection of its own.
const connections = new WeakMap<IDBFactory, Connection>();

/** Forgets `connection` and closes it, so the next call opens afresh. An open answering after this is closed too. */
function drop(factory: IDBFactory, connection: Connection): void {
  if (connections.get(factory) !== connection) return;
  connections.delete(factory);
  connection.db.then((db) => db.close()).catch(() => undefined);
}

function connect(factory: IDBFactory): Connection {
  const held = connections.get(factory);
  if (held) return held;
  const connection = { blocked: false, opened: false } as Connection;
  connections.set(factory, connection);
  connection.db = new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(ENTRIES, { keyPath: "key" });
      request.result.createObjectStore(META);
    };
    request.onblocked = () => (connection.blocked = true);
    request.onsuccess = () => {
      const db = request.result;
      if (connections.get(factory) !== connection) {
        db.close();
        return reject(new DOMException("tc-device opened after it was given up on", "AbortError"));
      }
      connection.opened = true;
      // Another tab opening a newer version waits on this connection; closing lets it through.
      db.onversionchange = () => drop(factory, connection);
      // The browser closed it: iOS does this to an app left in the background.
      db.onclose = () => drop(factory, connection);
      resolve(db);
    };
    // A `VersionError` lands here: the device holds a database from a later build than this one.
    request.onerror = () => reject(failure(request.error));
  });
  // Never memoized once failed. Also stops an unhandled rejection where nothing awaits it.
  connection.db.catch(() => drop(factory, connection));
  return connection;
}

/**
 * `work` against the open database. It settles within `DEVICE_WAIT_MS` whatever the database does: a
 * read that never answers leaves a screen drawing skeletons for ever.
 */
function withDb<T>(factory: IDBFactory, work: (db: IDBDatabase) => Promise<T>, again = true): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const connection = connect(factory);
    // A caller told it failed must not have it done afterwards by the retry.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      const stage = connection.opened ? "reading" : connection.blocked ? "opening, blocked by another tab or window" : "opening";
      drop(factory, connection);
      reject(new DOMException(`tc-device did not answer in ${DEVICE_WAIT_MS / 1000}s (${stage})`, "TimeoutError"));
    }, DEVICE_WAIT_MS);
    connection.db.then(work).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: Error) => {
        clearTimeout(timer);
        drop(factory, connection);
        // A connection closed under us, lost by the browser ("UnknownError" on iOS), or given up on by
        // another caller while this one waited for it ("AbortError"): once more, on a new one.
        if (again && !timedOut && ["InvalidStateError", "UnknownError", "AbortError"].includes(error.name)) {
          withDb(factory, work, false).then(resolve, reject);
        } else reject(error);
      },
    );
  });
}

/** The IndexedDB adapter. `factory` is the browser's `indexedDB`, or a fake one in a test. */
export function openIndexedDbAdapter(factory: IDBFactory = indexedDB): StoreAdapter {
  const run = <T>(store: string, mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> =>
    withDb(factory, async (db) => {
      const tx = db.transaction(store, mode);
      const result = await done(work(tx.objectStore(store)));
      if (mode === "readwrite") await finished(tx);
      return result;
    });
  /** A write to `META` that happens only if the copy is still `account`'s, checked in the same transaction. */
  const writeAsOwner = (account: string, work: (meta: IDBObjectStore) => void) =>
    withDb(factory, async (db) => {
      const tx = db.transaction(META, "readwrite");
      const meta = tx.objectStore(META);
      const owner = meta.get(ACCOUNT);
      owner.onsuccess = () => {
        if (owner.result === account) work(meta);
      };
      await finished(tx);
    });
  return {
    get: (key) => run<StoredEntry | undefined>(ENTRIES, "readonly", (s) => s.get(key)),
    put: (entry, account) =>
      withDb(factory, async (db) => {
        // One transaction over both stores, so another tab cannot claim the copy between the check and the write.
        const tx = db.transaction([ENTRIES, META], "readwrite");
        const owner = tx.objectStore(META).get(ACCOUNT);
        let kept = false;
        owner.onsuccess = () => {
          kept = account === undefined || owner.result === account;
          if (kept) tx.objectStore(ENTRIES).put(entry);
        };
        await finished(tx);
        return kept;
      }),
    remove: (keys) =>
      withDb(factory, async (db) => {
        const tx = db.transaction(ENTRIES, "readwrite");
        for (const key of keys) tx.objectStore(ENTRIES).delete(key);
        await finished(tx);
      }),
    keys: () => run<IDBValidKey[]>(ENTRIES, "readonly", (s) => s.getAllKeys()).then((keys) => keys.map(String)),
    account: () => run<string | undefined>(META, "readonly", (s) => s.get(ACCOUNT)).then((a) => a ?? null),
    setAccount: (account) => run(META, "readwrite", (s) => s.put(account, ACCOUNT)).then(() => undefined),
    chosen: () => run<string | undefined>(META, "readonly", (s) => s.get(CHOSEN)).then((id) => id ?? null),
    setChosen: (tripId, account) =>
      writeAsOwner(account, (meta) => {
        if (tripId === null) meta.delete(CHOSEN);
        else meta.put(tripId, CHOSEN);
      }),
    passkeys: () => run<DevicePasskey[] | undefined>(META, "readonly", (s) => s.get(PASSKEYS)).then((kept) => kept ?? []),
    setPasskeys: (passkeys, account) => writeAsOwner(account, (meta) => void meta.put(passkeys, PASSKEYS)),
    clear: () =>
      withDb(factory, async (db) => {
        const tx = db.transaction([ENTRIES, META], "readwrite");
        tx.objectStore(ENTRIES).clear();
        tx.objectStore(META).clear();
        await finished(tx);
      }),
  };
}

/**
 * IndexedDB when the browser has it and lets this page use it; memory where touching it throws. A database
 * that fails or does not answer has no fallback: the call rejects, naming why, and the next one tries again.
 */
export function defaultAdapter(): StoreAdapter {
  try {
    if (typeof indexedDB !== "undefined") return openIndexedDbAdapter();
  } catch {
    // Some browsers throw on touching `indexedDB` at all (storage blocked).
  }
  return { ...memoryAdapter(), volatile: true };
}

export interface DeviceStore {
  /**
   * The bytes under the policy's reads and writes, for what is not a cache entry but still belongs to this
   * account's copy: the outbox and the conflict records. Being in the same store, they are wiped with it
   * (sign-out, a wrong account) and never outlive the person they were typed by. Absent on a test's stand-in, which holds none.
   */
  readonly adapter?: StoreAdapter;
  /** What was kept under `key` and when, or `null`: nothing, another schema version, or a value that no longer parses (and it is dropped). */
  read(key: string): Promise<{ value: unknown; savedAt: number } | null>;
  /** Keeps `value` if the policy table keeps `key`'s family and the copy is still this account's; resolves whether it did. */
  write(key: string, value: unknown): Promise<boolean>;
  /** The trips that have anything kept, for the sweep of those no longer saved. */
  tripIds(): Promise<string[]>;
  /** Everything kept for one trip (a 403, a 404, or a trip no longer saved). */
  dropTrip(tripId: string): Promise<void>;
  /** Everything kept under a key prefix: one entry the server no longer has, say. Never what waits to be sent (`UNSENT`). */
  dropUnder(prefix: string): Promise<void>;
  /** The keys kept under a prefix. */
  keys(prefix: string): Promise<string[]>;
}

/**
 * Opens the copy for `accountKey`. A copy that belongs to another account is
 * wiped first, so one person's trips are never read back to the next person
 * who signs in on the same browser (ADR-098 decision 6).
 */
export async function openDeviceStore(
  accountKey: string,
  adapter: StoreAdapter = defaultAdapter(),
  now: () => number = Date.now,
): Promise<DeviceStore> {
  // Nothing can be re-read without the table's rows, so they are loaded before a copy exists. Here
  // and not at the top of the file: this file is on the analytics mount's path, which carries no zod.
  await import("@/lib/offline/policy");
  const owner = await adapter.account();
  if (owner !== accountKey) {
    // Also when nobody has claimed it: entries with no owner are not ours to read.
    await adapter.clear();
    await adapter.setAccount(accountKey);
  }
  return {
    adapter,
    async read(key) {
      const row = policyFor(key);
      const entry = row?.persist ? await adapter.get(key) : undefined;
      // Another tab may have signed someone else in since this was opened: their copy is not ours to read.
      // The owner is asked after the entry, so an entry read just before a change of hands is refused too.
      if (entry === undefined || (await adapter.account()) !== accountKey) return null;
      if (row === null || entry.schemaVersion !== SCHEMA_VERSION) return forget(adapter, key);
      try {
        return { value: row.parse(entry.value), savedAt: entry.savedAt };
      } catch {
        return forget(adapter, key);
      }
    },
    async write(key, value) {
      if (!policyFor(key)?.persist) return false;
      return adapter.put({ key, value, savedAt: now(), schemaVersion: SCHEMA_VERSION }, accountKey);
    },
    async tripIds() {
      return [...new Set((await adapter.keys()).map(tripIdOf).filter((id) => id !== null))];
    },
    async dropTrip(tripId) {
      await adapter.remove((await adapter.keys()).filter((key) => tripIdOf(key) === tripId));
    },
    async dropUnder(prefix) {
      await adapter.remove((await adapter.keys()).filter((key) => key.startsWith(prefix) && !UNSENT.test(key)));
    },
    async keys(prefix) {
      return (await adapter.keys()).filter((key) => key.startsWith(prefix));
    },
  };
}

/**
 * Drops every trip but the saved one, going by the list of trips kept here, the
 * choice by hand and the day, so a trip nobody opens again does not stay on the disk until
 * sign-out. The one that is whole stays while the one to save is not. What was
 * typed and not yet sent is under no trip's key, and stays.
 *
 * With no list kept nothing can be judged, and everything is left.
 */
export async function sweepExpired(store: DeviceStore, clock: { at: number }): Promise<void> {
  const record = store.adapter === undefined ? null : await readSavedRecord(store.adapter);
  offlineStatus.setSaved(record);
  const chosen = (await store.adapter?.chosen()) ?? null;
  if (store.adapter !== undefined) offlineStatus.setChosen(chosen);
  const list = await store.read(accountKeys.trips);
  if (list === null) return;
  const trips = list.value as ListedTripSummary[];
  const target = savedTripOf(trips, localTodayIso(new Date(clock.at)), chosen)?.tripId ?? null;
  // `null` when there is nothing to save: then the earlier copy goes too.
  const whole = target !== null && trips.some((trip) => trip.tripId === record?.tripId) ? (record?.tripId ?? null) : null;
  offlineStatus.setSaved({
    target,
    tripId: whole,
    confirmedAt: whole === null ? null : (record?.confirmedAt ?? null),
    missing: record?.target === target ? (record?.missing ?? null) : null,
  });
  for (const tripId of await store.tripIds()) {
    if (tripId !== target && tripId !== whole) await store.dropTrip(tripId);
  }
}

async function forget(adapter: StoreAdapter, key: string): Promise<null> {
  await adapter.remove([key]);
  return null;
}

/** The rows that hold what a person typed and the server has not taken: the outbox, conflict and lost records. */
const UNSENT = /^(outbox|conflict|lost):/;

/**
 * Empties the copy of what was read, keeping what was typed and not yet sent, and
 * the owner's mark: a session that ended without anyone signing out (ADR-098
 * decision 6). Only that account is ever sent them; another account opening the
 * copy wipes it, and so does sign-out (`wipeDeviceStore`).
 */
export async function shedDeviceCopy(adapter: StoreAdapter = defaultAdapter()): Promise<void> {
  await adapter.remove((await adapter.keys()).filter((key) => !UNSENT.test(key)));
  const account = await adapter.account();
  if (account !== null) await adapter.setPasskeys([], account);
}

/** Empties the copy and its owner's mark: sign-out. Works on whichever store this browser holds, open here or not. */
export async function wipeDeviceStore(adapter: StoreAdapter = defaultAdapter()): Promise<void> {
  await adapter.clear();
}
