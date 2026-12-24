"use client";

import { useEffect } from "react";
import { useSessionUser } from "@/components/account/useSessionUser";
import { attachAccount, detachAccount } from "@/lib/offline/device";
import { shedDeviceCopy } from "@/lib/offline/store";

/**
 * Opens the copy of trips this browser keeps for whoever is signed in
 * (ADR-098 decision 6), once the session says who that is. Renders nothing.
 *
 * The one place it is done: every read goes through the shared cache, so no
 * screen opens, attaches or wipes anything. Mounted by the app shell and by
 * `/signin`, where an ended session is redirected before any shell renders. A copy that belongs to another
 * account, or to nobody, is wiped as it opens (`openDeviceStore`).
 */
export function DeviceCopy() {
  const user = useSessionUser();
  const accountKey = user?.id ?? null;
  useEffect(() => {
    if (accountKey !== null) attachAccount(accountKey);
    // `undefined` is "not known yet": leave whatever is attached alone. A confirmed sign-out is `null`.
    else if (user === null) {
      detachAccount();
      // A session that ended without this page's Sign out (it expired, the account was closed on
      // another device, an admin reset its second step) leaves the copy readable on the disk, so what
      // was read is emptied; words still waiting to be sent stay for their author. Only while online:
      // offline, a session that could not be confirmed is not one that ended. Once, at the answer: this
      // tab's answer goes stale, and by a later return of signal another tab may have signed someone in.
      if (navigator.onLine) void shedDeviceCopy().catch(() => undefined);
    }
  }, [accountKey, user]);
  return null;
}
