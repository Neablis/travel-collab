import { defaultAdapter, openDeviceStore, sweepExpired, type DeviceStore, type StoreAdapter } from "@/lib/offline/store";
import { offlineStatus } from "@/lib/offline/status";
import { attachDeviceStore } from "@/lib/queryCache";
import { HOME_PATH } from "@/lib/homePath";

/**
 * **Whose copy this browser holds**, once the signed-in account is known
 * (ADR-098 decision 6). `openDeviceStore` wipes a copy that belongs to another
 * account, or to nobody, so one person's trips are never read back to the next
 * to sign in; this is the one place that asks it to, from the app shell and
 * nowhere else.
 *
 * It also keeps the opened store, so the warm step (`warm.ts`) writes to the
 * very copy the read cache answers from.
 */
type Open = (accountKey: string) => Promise<DeviceStore>;

/** Bumped when a copy attaches or detaches, so what skipped for want of one can run again (`KeepSavedTrip`). */
let version = 0;
const listeners = new Set<() => void>();
function changed(): void {
  version += 1;
  listeners.forEach((listener) => listener());
}

export const deviceCopy = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getVersion: () => version,
};

let opening: Promise<DeviceStore | null> = Promise.resolve(null);
let attachedFor: string | null = null;
/** A later `attachAccount` or `detachAccount` supersedes an open still running. */
let generation = 0;

const RETRY_FIRST_MS = 5_000;
const RETRY_MOST_MS = 5 * 60_000;

/**
 * Opens the copy for `accountKey` and attaches it to the read cache. Asking
 * again for the account already attached does nothing. While the open fails the
 * app is as it was before M69 (reads go to the network and nothing is kept),
 * and it is tried again, since a phone just woken can be slow to answer.
 */
export function attachAccount(accountKey: string, open: Open = (key) => openDeviceStore(key)): void {
  if (attachedFor === accountKey) return;
  attachedFor = accountKey;
  attachDeviceStore(null);
  listenForAccounts();
  announceAccount(accountKey);
  attempt(accountKey, open, ++generation, RETRY_FIRST_MS);
}

function attempt(accountKey: string, open: Open, mine: number, delay: number): void {
  opening = open(accountKey).then(
    async (store) => {
      if (mine !== generation) return null;
      // Attached first: a read that fails with no signal, early in a cold start, must find the copy
      // rather than none. The sweep follows, and `opening` resolves after it, so a warm never races it.
      attachDeviceStore(store);
      changed();
      // A failed sweep costs a stale copy, not the open.
      await sweepExpired(store, { at: Date.now() }).catch(() => undefined);
      return mine === generation ? store : null;
    },
    () => {
      if (mine === generation) {
        setTimeout(() => {
          if (mine === generation) attempt(accountKey, open, mine, Math.min(delay * 2, RETRY_MOST_MS));
        }, delay);
      }
      return null;
    },
  );
}

type AccountMessage = { account: string | null };

let channel: BroadcastChannel | null = null;

/** Opens the channel this browser's tabs tell each other on. A browser without one still never answers from another account's copy (`openDeviceStore`'s `read`). */
function accountChannel(): BroadcastChannel | null {
  try {
    channel ??= typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("tc-device-account");
  } catch {
    channel = null;
  }
  return channel;
}

/** Tells the other tabs whose copy this browser now holds: `null` once a sign-out has landed. */
export function announceAccount(account: string | null): void {
  accountChannel()?.postMessage({ account } satisfies AccountMessage);
}

/**
 * A tab left on an account that another tab signed out of, or signed over, lets go of the copy and
 * goes to Home: the new account's own, or sign-in when nobody is signed in (KI-2026-12-21). Left as
 * it was, it would show one account's page to whoever signed in next.
 */
function listenForAccounts(): void {
  const open = accountChannel();
  if (open === null || open.onmessage !== null) return;
  open.onmessage = ({ data }: MessageEvent<AccountMessage>) => {
    if (attachedFor === null || data.account === attachedFor) return;
    detachAccount();
    location.assign(HOME_PATH);
  };
}

/** Nobody is signed in, or sign-out is under way: nothing is read from or written to the copy any more. */
export function detachAccount(): void {
  attachedFor = null;
  generation += 1;
  attachDeviceStore(null);
  offlineStatus.reset();
  opening = Promise.resolve(null);
  changed();
}

/** The account whose copy this page attached, or `null`. */
export function attachedAccount(): string | null {
  return attachedFor;
}

/**
 * The bytes this browser already holds, whoever's they are, for the one question that cannot wait for
 * the session (is an edit waiting to be sent?). `null` where nothing outlives a page. Nothing is shown from it.
 */
export function browserCopy(): StoreAdapter | null {
  browser ??= defaultAdapter();
  return browser.volatile ? null : browser;
}
let browser: StoreAdapter | undefined;

/** The attached copy, waiting for an open still running; `null` with none. */
export function deviceStore(): Promise<DeviceStore | null> {
  return opening;
}
