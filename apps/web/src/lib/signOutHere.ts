import { signOut } from "next-auth/react";
import { forgetAskConversationsOf } from "@/lib/askOwnership";
import { forgetActivity } from "@/lib/pwaLock";
import { clearSignedInHint } from "@/lib/sessionHint";
import { wipeDeviceStore } from "@/lib/offline/store";
import { announceAccount, detachAccount } from "@/lib/offline/device";

/** The longest sign-out waits on the device copy being emptied. A blocked database must not keep a person signed in. */
const WIPE_WAIT_MS = 2_000;

/** The longest a sign-out waits for the server's answer before it is taken as no connection. */
const ANSWER_WAIT_MS = 10_000;

/**
 * Signs this browser out: the account menu's Sign out, and the installed app's
 * lock screen, which is the only Sign out on offer while the menu is under it.
 * Resolves `false`, with nothing on this device touched, when the server did not
 * say the session is over. An answer that comes after that still finishes the
 * sign-out: the cookie is gone by then, and the copy must not outlive it.
 *
 * **The server first** (KI-2026-12-25): the session cookie is the server's to
 * clear, so a wipe with no answer would lose the saved trips and leave the
 * person signed in once signal returned. `navigator.onLine` alone cannot say:
 * it is `true` on a Wi-Fi with no way out.
 *
 * Then what this account left here: what it asked (PR 426 review), its last
 * activity for the installed app's lock (`forgetActivity`), the signed-in hint
 * (or the landing's script would send the visitor back to `/home`), and the
 * copy of its trips (ADR-098 decision 6). The page is left only once that wipe
 * has finished, since leaving would cut it short; never for long, and a wipe
 * that fails does not hold it.
 *
 * `ended` is for an account the server has already closed: its session is dead
 * whatever this answer is, so the device is emptied regardless.
 */
export async function signOutHere(userId: string | null | undefined, { ended = false } = {}): Promise<boolean> {
  if (navigator.onLine === false && !ended) return false;
  const asked = endSession();
  const over = await Promise.race([asked, after(ANSWER_WAIT_MS)]);
  if (over !== true && !ended) {
    if (over === "late") void asked.then((late) => (late ? leaveDevice(userId) : undefined));
    return false;
  }
  await leaveDevice(userId);
  return true;
}

/** Everything this account left in this browser goes, then the page is left. Only once the server has ended the session. */
async function leaveDevice(userId: string | null | undefined): Promise<void> {
  if (userId) forgetAskConversationsOf(userId);
  forgetActivity();
  clearSignedInHint();
  // Wiped whether or not THIS page attached the copy: `/signin/verify` has no AppShell, so
  // its Sign out never has one, yet the account it signs out may have left trips on disk.
  const wipe = withinWait(wipeDeviceStore());
  // Nothing may be answered from the copy from here on, wiped yet or not.
  detachAccount();
  // Only now: a tab told earlier would go to sign in while the session still stood, and open the copy again.
  announceAccount(null);
  await wipe;
  location.assign("/");
}

/**
 * Whether the server ended the session. next-auth's `signOut` resolves on any JSON: a refusal
 * (`url` carrying an `error`) and a server fault (no `url`) clear no cookie. `redirect: false`,
 * because this page has a wipe to finish.
 */
async function endSession(): Promise<boolean> {
  try {
    const answer = (await signOut({ redirect: false, callbackUrl: "/" })) as { url?: unknown } | undefined;
    if (typeof answer?.url !== "string") return false;
    return !new URL(answer.url, "http://localhost").searchParams.has("error");
  } catch {
    return false;
  }
}

const after = (ms: number) => new Promise<"late">((resolve) => setTimeout(() => resolve("late"), ms));

/** Settles when `work` does, fails or not, or when the wait runs out. */
function withinWait(work: Promise<unknown>): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, WIPE_WAIT_MS);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    work.then(done, done);
  });
}
