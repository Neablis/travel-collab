"use client";

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Fingerprint, Lock, LockOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Heading } from "@/components/ui/heading";
import { Text } from "@/components/ui/text";
import type { MfaStatusResponse } from "@/lib/mfaWire";
import { isStandalone } from "@/lib/installPrompt";
import {
  isPastIdle,
  keepDevicePasskeys,
  lastActiveAt,
  lockSetting,
  onLockSettingChange,
  onPasskeysChanged,
  recordActivity,
  releaseEarlyLock,
  setLockSetting,
  unlockWithPasskey,
} from "@/lib/pwaLock";
import { useSignOut } from "@/components/account/useSignOut";
import { cn } from "@/lib/cn";
import { send } from "@/lib/net";
import { deviceCopy } from "@/lib/offline/device";
import { defaultAdapter } from "@/lib/offline/store";

// The installed app's idle lock (M62 D3b, `lib/pwaLock.ts`). The app stays
// mounted under the lock, only `inert`, so whatever was open is still there,
// half-typed, when the passkey clears it. Only in the installed app, and only for
// an account with a passkey (D16): an account without one is not locked, and the
// device's setting is left for whoever chose it.

// How often a foreground app looks at the clock, and how often a run of taps is
// written down: the shortest setting is 15 minutes, so neither needs to be finer.
const CHECK_EVERY_MS = 15_000;
const RECORD_EVERY_MS = 10_000;

// How long "Unlocked" holds before the app shows: the strokes part (420ms),
// then the screen lifts (360ms after a 480ms wait, in `globals.css`). None
// under reduced motion, where nothing moves and the app shows at once.
const OPENING_MS = 840;

/** Where the lock is: shut, asking the passkey, or accepted and lifting off. */
type LockPhase = "locked" | "verifying" | "opening";

const STATUS: Record<LockPhase, { icon: typeof Lock; label: string }> = {
  locked: { icon: Lock, label: "Locked" },
  verifying: { icon: Fingerprint, label: "Waiting for your passkey…" },
  opening: { icon: LockOpen, label: "Unlocked" },
};

function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

async function accountHasPasskey(): Promise<boolean | null> {
  try {
    const res = await send({ path: "/api/account/mfa/factors" });
    if (!res.ok) return null;
    const status = (await res.json()) as MfaStatusResponse;
    return status.enabled && status.factors.some((factor) => factor.kind === "passkey");
  } catch {
    // Offline: the setting was turned on beside a passkey, so it stands.
    return null;
  }
}

/** When this device last saw use: in storage, or, for what the device's own check opened, the later of that and `onDevice`. */
const lastSeen = (onDevice: number | null) => (onDevice === null ? lastActiveAt() : Math.max(lastActiveAt() ?? 0, onDevice));

/**
 * Covers the app with a lock screen once the installed app has sat idle past this
 * device's setting. With a setting chosen it asks the server on mount whether the
 * account still has a passkey; with no answer the setting stands.
 */
export function PwaLockGate({
  signedIn,
  userId,
  opensOnDevice = false,
  children,
}: {
  signedIn: boolean;
  userId: string | null;
  /** The saved trip's alone: with no server, a passkey checked on the device opens it. */
  opensOnDevice?: boolean;
  children: React.ReactNode;
}) {
  const [watching, setWatching] = useState(false);
  const [locked, setLocked] = useState(false);
  const [phase, setPhase] = useState<LockPhase>("locked");
  // Set on a refused passkey, so the mark shakes its head once; cleared when it has.
  const [shake, setShake] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Bumped when the setting changes, here or in another window, so turning the
  // lock on in Account takes hold without a relaunch.
  const [settingChanges, setSettingChanges] = useState(0);
  const lastRecorded = useRef(0);
  // Set while what is open was opened by the device's own check: its use is timed
  // here, never in storage, so the app behind stays idle and asks the server.
  const openedOnDevice = useRef<number | null>(null);
  const lockScreen = useRef<HTMLDivElement>(null);
  const unlockButton = useRef<HTMLButtonElement>(null);
  const focusBeforeLock = useRef<Element | null>(null);
  const { signOut, dialog: signOutDialog } = useSignOut(userId);

  useEffect(() => onLockSettingChange(() => setSettingChanges((n) => n + 1)), []);

  // While there is a lock here, the keys that open it with no signal are kept fresh.
  // Again when the copy attaches (before that there is nobody to keep them for), when a
  // passkey changes here, and when the app comes back to the front or to a signal:
  // an installed app is resumed for days without a reload.
  const copy = useSyncExternalStore(deviceCopy.subscribe, deviceCopy.getVersion, deviceCopy.getVersion);
  useEffect(() => {
    if (!signedIn || userId === null || !isStandalone(window)) return;
    const refresh = () => {
      if (lockSetting() !== "off") void keepDevicePasskeys(userId, defaultAdapter());
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    refresh();
    const unsubscribe = onPasskeysChanged(refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      unsubscribe();
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [signedIn, userId, settingChanges, copy]);

  // A layout effect, so a cold start past the idle time locks before the first
  // client frame rather than after it.
  // `EARLY_LOCK_SCRIPT` may have hidden the server's paint: shown again here when
  // there is no lock to put up, and by the lock's own effect when there is.
  useLayoutEffect(() => {
    if (!signedIn || !isStandalone(window) || lockSetting() === "off") {
      setWatching(false);
      releaseEarlyLock();
      return;
    }
    // Locked at once if it was closed past its time, before the check below
    // answers: the app must not show for the length of a request.
    const pastIdle = isPastIdle(lockSetting(), lastSeen(openedOnDevice.current), Date.now());
    setLocked(pastIdle);
    if (!pastIdle) releaseEarlyLock();
    setWatching(true);
    let current = true;
    void accountHasPasskey().then((has) => {
      // The setting stays: it is the device's, and another account here may have chosen it.
      if (!current || has !== false) return;
      setWatching(false);
      setLocked(false);
    });
    return () => {
      current = false;
    };
  }, [signedIn, settingChanges]);

  useEffect(() => {
    if (!watching || locked) return;
    const lock = () => {
      // Read before the app goes inert, which drops focus to the body.
      focusBeforeLock.current = document.activeElement;
      setLocked(true);
    };
    const check = () => {
      if (isPastIdle(lockSetting(), lastSeen(openedOnDevice.current), Date.now())) lock();
    };
    const activity = () => {
      const now = Date.now();
      if (now - lastRecorded.current < RECORD_EVERY_MS) return;
      // Looked at first: a tap that wakes an app already past its time is not activity that resets it.
      if (isPastIdle(lockSetting(), lastSeen(openedOnDevice.current), now)) return lock();
      lastRecorded.current = now;
      if (openedOnDevice.current === null) recordActivity(now);
      else openedOnDevice.current = now;
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    const timer = window.setInterval(check, CHECK_EVERY_MS);
    window.addEventListener("pointerdown", activity, { capture: true });
    window.addEventListener("keydown", activity, { capture: true });
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("pointerdown", activity, { capture: true });
      window.removeEventListener("keydown", activity, { capture: true });
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [watching, locked]);

  // Everything beside the lock goes inert, not only the app: a dialog or sheet
  // open when it locked is portalled to the body too. Its Radix layer has set
  // `pointer-events: none` on the body and traps focus, so the lock takes pointer
  // events back (`pointer-events-auto`) and keeps its own pointerdown and focusin from
  // the document, where that layer would close the dialog or pull focus back in.
  // Focus goes to Unlock, and back to whatever held it once opened (ADR-082).
  useLayoutEffect(() => {
    const overlay = lockScreen.current;
    if (!locked || overlay === null) return;
    const others = [...document.body.children].filter((el) => el !== overlay && !el.hasAttribute("inert"));
    for (const el of others) el.setAttribute("inert", "");
    const keep = (event: Event) => event.stopPropagation();
    overlay.addEventListener("pointerdown", keep);
    overlay.addEventListener("focusin", keep);
    // Escape is caught on the document in the capture phase, past `inert`: stopped
    // here on the window, before it, or the dialog underneath closes with what was typed in it.
    const keepEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") event.stopPropagation();
    };
    window.addEventListener("keydown", keepEscape, { capture: true });
    unlockButton.current?.focus();
    releaseEarlyLock();
    return () => {
      overlay.removeEventListener("pointerdown", keep);
      overlay.removeEventListener("focusin", keep);
      window.removeEventListener("keydown", keepEscape, { capture: true });
      for (const el of others) el.removeAttribute("inert");
      const before = focusBeforeLock.current;
      focusBeforeLock.current = null;
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    };
  }, [locked]);

  async function unlock() {
    setPhase("verifying");
    setProblem(null);
    const result = await unlockWithPasskey(opensOnDevice ? () => defaultAdapter().passkeys() : undefined);
    if (result === "unlocked" || result === "unlocked-on-device" || result === "unavailable") {
      // `unavailable` is the server saying the account has no passkey now: the lock is not for it.
      if (result === "unavailable") setLockSetting("off");
      else if (result === "unlocked") recordActivity();
      lastRecorded.current = Date.now();
      // The unlock's own moment, kept here as well: storage that refuses the
      // write above would leave the old idle time, and the check below would
      // then refuse a passkey that worked (PR 880 review).
      const unlockedAt = lastRecorded.current;
      openedOnDevice.current = result === "unlocked-on-device" ? unlockedAt : null;
      // "Unlocked" is said, and the strokes part, before the app shows: the
      // lock opening is the answer, so it is not skipped past.
      const open = () => {
        setPhase("locked");
        // Looked at again when the pause ends: an app suspended during it and
        // woken past its time stays locked (PR 880 review).
        if (isPastIdle(lockSetting(), lastSeen(unlockedAt), Date.now())) return;
        setLocked(false);
      };
      if (prefersReducedMotion()) open();
      else {
        setPhase("opening");
        window.setTimeout(open, OPENING_MS);
      }
      return;
    }
    setPhase("locked");
    if (result === "signed-out") {
      window.location.assign("/api/session-expired");
    } else if (result === "refused") {
      setShake(true);
      setProblem("That passkey could not unlock the app. Try again.");
    } else if (result === "offline") {
      setProblem("You're offline. Your passkey can open the app once you're connected.");
    }
  }

  const status = STATUS[phase];
  const StatusIcon = status.icon;

  return (
    <>
      {children}
      {locked
        ? createPortal(
            <div
              ref={lockScreen}
              role="dialog"
              aria-modal="true"
              // A fixed name, while the heading below says where the lock is.
              aria-label="Caesura is locked"
              data-phase={phase}
              data-shake={shake || undefined}
              // Scrolls when its panel is taller than the screen (a short window, large text);
              // `my-auto` centres the panel only when it fits (PR 880 review).
              className="lock-screen overlay-layer pointer-events-auto fixed inset-0 flex flex-col items-center overflow-y-auto bg-surface p-6 text-center"
            >
              <div className="my-auto flex w-full max-w-sm shrink-0 flex-col items-center gap-5">
                {/* The logo is the lock (2026-12-16, Mitchell: "a bit more
                    stylistic play on our logo"): its strokes are pressed shut
                    while locked and part when the passkey opens it
                    (`.lock-mark-strokes` in `globals.css`). Drawn here, not with
                    `BrandMark`, because the gap is what moves. */}
                <span
                  aria-hidden
                  data-testid="lock-mark"
                  className="lock-mark grid size-24 place-items-center rounded-lg bg-brand text-surface shadow-raised"
                  onAnimationEnd={() => setShake(false)}
                >
                  <span className="lock-mark-strokes">
                    <span />
                    <span />
                  </span>
                </span>

                <p
                  role="status"
                  data-testid="lock-status"
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold tracking-wide uppercase",
                    phase === "opening" ? "bg-brand-tint text-brand-pressed" : "border border-hairline text-slate",
                  )}
                >
                  <StatusIcon aria-hidden className="size-3.5" />
                  {status.label}
                </p>

                <div className="flex flex-col gap-2">
                  <Heading level={2} id="pwa-lock-title">
                    {phase === "opening" ? "Opening Caesura" : "Caesura is locked"}
                  </Heading>
                  <Text variant="secondary">
                    {phase === "opening"
                      ? "Right where you left off."
                      : "It locked itself while you were away. Your passkey opens it again, right where you left off."}
                  </Text>
                </div>

                {problem === null ? null : (
                  <Text variant="secondary" role="alert" className="text-danger-ink">
                    {problem}
                  </Text>
                )}

                <div className="flex w-full flex-col items-center gap-2">
                  <Button
                    ref={unlockButton}
                    variant="primary"
                    className="w-full"
                    pending={phase === "verifying"}
                    disabled={phase === "opening"}
                    onClick={() => void unlock()}
                  >
                    <Fingerprint aria-hidden className="size-4" />
                    Unlock with passkey
                  </Button>
                  {/* Only at a desk (`fine:`): a passkey kept on a phone opens a
                      computer through the browser's own prompt, which offers a
                      code to scan (WebAuthn's cross-device sign-in). Nothing of
                      ours to install; this says where to look for it. */}
                  <Text variant="muted" className="hidden text-xs fine:block" data-testid="lock-phone-hint">
                    Passkey on your phone? In the prompt, choose to use a phone or tablet, then scan the code with your
                    phone&apos;s camera.
                  </Text>
                </div>

                <div className="flex flex-col items-center gap-1 border-t border-hairline pt-4">
                  <Text variant="muted" className="text-xs">
                    This keeps the app private on this device. It does not sign you out.
                  </Text>
                  <Button variant="ghost" size="sm" disabled={phase === "opening"} onClick={signOut}>
                    Sign out
                  </Button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
      {/* After the lock in the body, so it stacks over it and is not made inert with the app. */}
      {locked ? signOutDialog : null}
    </>
  );
}
