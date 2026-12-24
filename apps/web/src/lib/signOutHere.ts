import { signOut } from "next-auth/react";
import { forgetAskConversationsOf } from "@/lib/askOwnership";
import { forgetActivity } from "@/lib/pwaLock";
import { clearSignedInHint } from "@/lib/sessionHint";
import { wipeDeviceStore } from "@/lib/offline/store";
import { detachAccount } from "@/lib/offline/device";
import { forgetFailures } from "@/lib/offline/lastFailure";

/** The longest sign-out waits on the device copy being emptied. A blocked database must not keep a person signed in. */
const WIPE_WAIT_MS = 2_000;

/**
 * Signs this browser out: the account menu's Sign out, and the installed app's
 * lock screen, which is the only Sign out on offer while the menu is under it.
 *
 * What this account asked on this browser goes with it (PR 426 review), and so
 * does its last activity for the installed app's lock (`forgetActivity`). Then to
 * the landing at `/`. This used to be `/welcome`, because `/` was Home for a
 * signed-in request and `signOut`'s navigation could outrun the Set-Cookie that
 * clears the session (`GET /` answered Home in 4 of 16 runs of
 * e2e/m15-front-door.spec.ts on Next 16). Since ADR-078 `/` is a static page
 * with no session check, so there is nothing left to race, provided the
 * signed-in hint goes first, or the landing's script would send the visitor to
 * `/home`, and from there to sign in.
 *
 * **The copy of the trips kept on this device goes first** (ADR-098 decision 6),
 * and `signOut` waits for it: its navigation unloads the page, and a wipe still
 * running then may never finish. Never for long, and never on a failure: the
 * person asked to sign out.
 */
export function signOutHere(userId: string | null | undefined): void {
  if (userId) forgetAskConversationsOf(userId);
  forgetActivity();
  clearSignedInHint();
  // Wiped whether or not THIS page attached the copy: `/signin/verify` has no AppShell, so
  // its Sign out never has one, yet the account it signs out may have left trips on disk.
  // The addresses noted for `/offline-status` go with it: they name this account's trips.
  const wipe = withinWait(Promise.allSettled([wipeDeviceStore(), forgetFailures()]));
  // Nothing may be answered from the copy from here on, wiped yet or not.
  detachAccount();
  void wipe.then(() => signOut({ callbackUrl: "/" }));
}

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
