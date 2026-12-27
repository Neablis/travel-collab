import {
  base64URLStringToBuffer,
  bufferToBase64URLString,
  startAuthentication,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import type { DevicePasskey, DevicePasskeysResponse } from "@/lib/mfaWire";
import { send, OPT_OUT_REASON } from "@/lib/net";
import type { StoreAdapter } from "@/lib/offline/store";

// The installed app's lock (M62 D3b, D16): after a chosen idle time, the app is
// covered until a passkey says the person is back. It is a client gate over a
// session that stays valid, so drafts and the offline cache survive it, and it
// is convenience on a shared device, not a security boundary (ADR-092 §8).
//
// The setting is per device, in this browser's storage, because a phone and a
// laptop want different answers. Every access is wrapped: Safari's private mode
// and a blocked-storage setting throw on `localStorage` itself. A failure reads
// as "off": a lock that cannot remember it was turned on stays out of the way.

/** How long the installed app may sit idle before it locks. */
export type LockAfter = "off" | "15m" | "1h" | "1d";

export const LOCK_AFTER_MS: Record<Exclude<LockAfter, "off">, number> = {
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "1d": 24 * 60 * 60_000,
};

const LOCK_AFTER = "caesura_lock_after";
const LOCK_SETTING_CHANGED = "caesura:lock-setting";
const LAST_ACTIVE = "caesura_last_active";

type StorageAccess = () => Storage;
const local: StorageAccess = () => window.localStorage;

const isLockAfter = (value: string | null): value is Exclude<LockAfter, "off"> =>
  value !== null && Object.hasOwn(LOCK_AFTER_MS, value);

/** This device's lock setting; `off` when unset, garbled or unreadable. */
export function lockSetting(storage: StorageAccess = local): LockAfter {
  try {
    const value = storage().getItem(LOCK_AFTER);
    return isLockAfter(value) ? value : "off";
  } catch {
    return "off";
  }
}

/**
 * Stores the setting, and starts the idle clock from `now` so turning it on does
 * not lock at once over an old timestamp. `false` when storage refused it.
 */
export function setLockSetting(value: LockAfter, now: number = Date.now(), storage: StorageAccess = local): boolean {
  try {
    if (value === "off") storage().removeItem(LOCK_AFTER);
    else {
      storage().setItem(LOCK_AFTER, value);
      storage().setItem(LAST_ACTIVE, String(now));
    }
    if (typeof window !== "undefined") window.dispatchEvent(new Event(LOCK_SETTING_CHANGED));
    return true;
  } catch {
    return false;
  }
}

/**
 * Calls `listener` whenever the setting changes, in this window or another, so a
 * lock already mounted starts or stops watching without a relaunch. Returns the
 * unsubscribe.
 */
export function onLockSettingChange(listener: () => void): () => void {
  const fromStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === LOCK_AFTER) listener();
  };
  window.addEventListener(LOCK_SETTING_CHANGED, listener);
  window.addEventListener("storage", fromStorage);
  return () => {
    window.removeEventListener(LOCK_SETTING_CHANGED, listener);
    window.removeEventListener("storage", fromStorage);
  };
}

const PASSKEYS_CHANGED = "caesura:passkeys";

/** Said once a passkey was added or a factor removed here, so the keys kept on this device are read again. */
export function notePasskeysChanged(): void {
  window.dispatchEvent(new Event(PASSKEYS_CHANGED));
}

/** Calls `listener` on `notePasskeysChanged`. Returns the unsubscribe. */
export function onPasskeysChanged(listener: () => void): () => void {
  window.addEventListener(PASSKEYS_CHANGED, listener);
  return () => window.removeEventListener(PASSKEYS_CHANGED, listener);
}

/** When this device last saw the person use the app, or `null` if never or unreadable. */
export function lastActiveAt(storage: StorageAccess = local): number | null {
  try {
    const at = Number(storage().getItem(LAST_ACTIVE));
    return Number.isFinite(at) && at > 0 ? at : null;
  } catch {
    return null;
  }
}

/** Notes activity now. Kept in storage, not memory, so a closed app reopened after the idle time locks too. */
export function recordActivity(now: number = Date.now(), storage: StorageAccess = local): void {
  try {
    storage().setItem(LAST_ACTIVE, String(now));
  } catch {
    // Refused: `lockSetting` reads off on the same storage, so nothing locks.
  }
}

/**
 * Drops the record of activity, on sign out. The setting is the device's, but the
 * last activity was this person's: left behind, it would lock the next account to
 * sign in at once, over an idle time that was never its own.
 */
export function forgetActivity(storage: StorageAccess = local): void {
  try {
    storage().removeItem(LAST_ACTIVE);
  } catch {
    // Unreadable storage holds no record to forget.
  }
}

// The attribute `globals.css` hides the app under, and how long it may stay.
const EARLY_LOCK_MARK = "data-pwa-locked";
const EARLY_LOCK_FAILSAFE_MS = 10_000;

/**
 * Hides the page before it paints when an installed app is reopened past its idle
 * time. Inlined ahead of the app's server HTML, which would otherwise show for as
 * long as hydration takes, until `PwaLockGate`'s layout effect covers it; the gate
 * shows the page again (`releaseEarlyLock`) once its lock is up, or once it has
 * decided not to lock. The same test as `isStandalone` and `isPastIdle`, which
 * cannot run before the bundle; the keys and durations are this module's.
 *
 * It marks `<html>` and `globals.css` does the hiding, of everything but the M54
 * launch splash, which is still the first frame of a home-screen launch. A bundle
 * that never hydrates would leave the gate unmounted and the page blank for good,
 * Sign out included, so the mark lifts itself after `EARLY_LOCK_FAILSAFE_MS`: long
 * enough for a slow phone to hydrate first, as the splash's own fail-safe is.
 */
export const EARLY_LOCK_SCRIPT =
  `try{var m=${JSON.stringify(LOCK_AFTER_MS)},k=localStorage.getItem(${JSON.stringify(LOCK_AFTER)}),` +
  `a=Number(localStorage.getItem(${JSON.stringify(LAST_ACTIVE)})),h=document.documentElement;` +
  `if((navigator.standalone===true||(typeof matchMedia==="function"&&matchMedia("(display-mode: standalone)").matches))` +
  `&&Object.prototype.hasOwnProperty.call(m,k)&&a>0&&Date.now()-a>=m[k]){h.setAttribute(${JSON.stringify(EARLY_LOCK_MARK)},"");` +
  `setTimeout(function(){h.removeAttribute(${JSON.stringify(EARLY_LOCK_MARK)})},${EARLY_LOCK_FAILSAFE_MS})}}catch(e){}`;

/** Undoes `EARLY_LOCK_SCRIPT`; a no-op when it hid nothing. */
export function releaseEarlyLock(): void {
  document.documentElement.removeAttribute(EARLY_LOCK_MARK);
}

/**
 * Whether the app has been idle past its setting. Never with the lock off, nor
 * with no record of activity, nor with a last activity in the future (a clock set
 * back): each would lock someone who had not walked away.
 */
export function isPastIdle(setting: LockAfter, lastActive: number | null, now: number): boolean {
  if (setting === "off" || lastActive === null) return false;
  return now - lastActive >= LOCK_AFTER_MS[setting];
}

/**
 * `unavailable`: the account has no passkey (or no second step) any more, so
 * there is nothing the lock can ask for. `signed-out`: no session behind the cookie.
 * `offline`: the request never reached the server, so no passkey was judged.
 * `unlocked-on-device`: judged here with no server, which opens the saved trip and
 * nothing else, so the caller must not count it as activity.
 */
export type UnlockResult = "unlocked" | "unlocked-on-device" | "cancelled" | "refused" | "unavailable" | "signed-out" | "offline";

/** The keys kept with the device copy (`StoreAdapter.passkeys`). */
export type KeptPasskeys = () => Promise<DevicePasskey[]>;

/** With a kept key to fall back on, how long the server has to answer each request before a weak signal is no signal. */
const SERVER_WAIT_MS = 4_000;
/** The wait after a device check that did not unlock: the passkey on this phone may be one with no kept key. */
const PATIENT_WAIT_MS = 20_000;

/** What the last press with kept keys learned, for the next one only; `of` is the first key, so it never crosses accounts. */
let lastPress: { of: string; next: "check-here" | "wait-longer" } | null = null;

async function post(body: unknown, signal?: AbortSignal): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const res = await send(
    { path: "/api/mfa/verify", method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal },
    { family: "account", optimistic: false, reason: OPT_OUT_REASON.AUTH },
  );
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null };
}

/** Nothing that judged the request: a gateway with nothing behind it, or an answer that never arrived whole. */
const noAnswer = ({ status, body }: Awaited<ReturnType<typeof post>>) =>
  (status >= 502 && status <= 504) || (status === 200 && body === null);

/** The browser's passkey prompt, with a closed one told apart from a failed one. Never throws. */
async function passkeyPrompt(options: PublicKeyCredentialRequestOptionsJSON): Promise<AuthenticationResponseJSON | "cancelled" | "refused"> {
  try {
    return await startAuthentication({ optionsJSON: options });
  } catch (error) {
    const closed = error instanceof Error && (error.name === "NotAllowedError" || error.name === "AbortError");
    return closed ? "cancelled" : "refused";
  }
}

/**
 * Asks for a passkey with the verify route's `unlock` purpose, which answers
 * without a proof: unlocking leaves the session as it was, where
 * `mfaClient.checkWithPasskey` would restart its second-factor clock. Never throws.
 *
 * The server is asked first. `kept` is given by the saved trip only
 * (ADR-100 decision 10): when the server cannot be reached, the passkey is
 * checked here against those keys instead. The one press that skips the server
 * follows a signature it never answered, which would otherwise repeat for ever.
 */
export async function unlockWithPasskey(kept?: KeptPasskeys): Promise<UnlockResult> {
  try {
    // Read first: with no key to fall back on, a slow server is waited for.
    const passkeys = kept ? await kept().catch(() => []) : [];
    const of = passkeys[0]?.credentialId;
    const learned = lastPress !== null && lastPress.of === of ? lastPress.next : null;
    lastPress = null;
    const learn = (next: "check-here" | "wait-longer") => {
      if (of !== undefined) lastPress = { of, next };
    };
    const checkHere = async () => {
      const result = await unlockOnDevice(passkeys);
      if (result === "cancelled" || result === "refused") learn("wait-longer");
      return result;
    };
    if (learned === "check-here") return await checkHere();
    const limit = () =>
      passkeys.length > 0 ? AbortSignal.timeout(learned === "wait-longer" ? PATIENT_WAIT_MS : SERVER_WAIT_MS) : undefined;
    let asked: Awaited<ReturnType<typeof post>>;
    try {
      asked = await post({ kind: "passkey", step: "options" }, limit());
    } catch {
      return kept ? await checkHere() : "offline";
    }
    // The worker covers a gateway with nothing behind it with the saved trip too.
    if (kept && noAnswer(asked)) return await checkHere();
    if (asked.status === 401) return "signed-out";
    if (asked.status === 409) return "unavailable";
    if (asked.status !== 200 || asked.body === null) return "refused";
    const response = await passkeyPrompt(asked.body.options as PublicKeyCredentialRequestOptionsJSON);
    if (typeof response === "string") return response;
    // This signature is over the server's challenge, so it is not judged here: with no
    // answer the next press checks here, over a challenge of its own.
    const verified = await post({ kind: "passkey", step: "verify", purpose: "unlock", ticket: asked.body.ticket, response }, limit()).catch(
      () => null,
    );
    if (verified === null || (kept && noAnswer(verified))) {
      learn("check-here");
      return "offline";
    }
    if (verified.status === 401 && verified.body?.error === "unauthenticated") return "signed-out";
    return verified.status === 200 && verified.body?.unlocked === true ? "unlocked" : "refused";
  } catch {
    // A rejected request is the only throw here: the prompt's own errors are caught
    // above, and the opt-out `send()` insists on is a literal.
    return "offline";
  }
}

/** A WebAuthn ceremony with no server: a challenge made here, and the signature checked here. Never throws. */
async function unlockOnDevice(passkeys: DevicePasskey[]): Promise<UnlockResult> {
  if (passkeys.length === 0) return "offline";
  // Fresh for every press, so a signature seen before answers nothing.
  const challenge = bufferToBase64URLString(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const response = await passkeyPrompt({
    challenge,
    rpId: location.hostname,
    allowCredentials: passkeys.map((p) => ({
      id: p.credentialId,
      type: "public-key",
      transports: p.transports as AuthenticatorTransport[] | undefined,
    })),
    userVerification: "required",
  });
  if (typeof response === "string") return response;
  return (await signedHere(passkeys, response, challenge).catch(() => false)) ? "unlocked-on-device" : "refused";
}

const bytes = (base64url: string) => new Uint8Array(base64URLStringToBuffer(base64url));
const sha256 = async (data: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));

const ALGORITHMS: Record<DevicePasskey["alg"], { key: AlgorithmIdentifier | RsaHashedImportParams | EcKeyImportParams; verify: AlgorithmIdentifier | EcdsaParams }> = {
  [-7]: { key: { name: "ECDSA", namedCurve: "P-256" }, verify: { name: "ECDSA", hash: "SHA-256" } },
  [-8]: { key: { name: "Ed25519" }, verify: { name: "Ed25519" } },
  [-257]: { key: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
};

/** An ES256 signature as WebAuthn sends it (DER) as WebCrypto reads it: the two numbers, 32 bytes each. */
function rawEcdsa(der: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(64);
  // Past the sequence's tag and its one-byte length: a P-256 pair is under 128.
  let at = 2;
  for (const end of [32, 64]) {
    const length = der[at + 1]!;
    const number = der.subarray(at + 2, at + 2 + length);
    const trimmed = number.subarray(Math.max(0, number.length - 32));
    out.set(trimmed, end - trimmed.length);
    at += 2 + length;
  }
  return out;
}

/** What the server's `verifyAuthentication` checks, less the counter, which there is nowhere here to keep. */
async function signedHere(passkeys: DevicePasskey[], response: AuthenticationResponseJSON, challenge: string): Promise<boolean> {
  const passkey = passkeys.find((p) => p.credentialId === response.id);
  if (passkey === undefined) return false;
  const clientData = bytes(response.response.clientDataJSON);
  const said = JSON.parse(new TextDecoder().decode(clientData)) as { type?: string; challenge?: string; origin?: string };
  if (said.type !== "webauthn.get" || said.challenge !== challenge || said.origin !== location.origin) return false;
  const authData = bytes(response.response.authenticatorData);
  const site = await sha256(new TextEncoder().encode(location.hostname));
  if (!site.every((byte, i) => authData[i] === byte)) return false;
  // Flags: the person was there (1) and was verified (4).
  if ((authData[32]! & 0x05) !== 0x05) return false;
  const signed = new Uint8Array([...authData, ...(await sha256(clientData))]);
  const algorithm = ALGORITHMS[passkey.alg];
  const key = await crypto.subtle.importKey("jwk", passkey.jwk, algorithm.key, false, ["verify"]);
  const signature = bytes(response.response.signature);
  return crypto.subtle.verify(algorithm.verify, key, passkey.alg === -7 ? rawEcdsa(signature) : signature, signed);
}

/**
 * Keeps the account's passkey public keys with the device copy, for the lock with
 * no signal. With no answer what was kept stands, so a passkey removed elsewhere
 * opens the saved trip until this next runs online. An answer for another account
 * (the cookie moved in another tab) is not kept. Never throws.
 */
export async function keepDevicePasskeys(account: string, adapter: Pick<StoreAdapter, "setPasskeys">): Promise<void> {
  try {
    const res = await send({ path: "/api/account/mfa/passkeys" });
    if (!res.ok) return;
    const { account: answeredFor, passkeys } = (await res.json()) as DevicePasskeysResponse;
    if (answeredFor !== account) return;
    await adapter.setPasskeys(passkeys, account);
  } catch {
    // Offline, or storage refused it.
  }
}
