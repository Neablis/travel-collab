"use client";

import { useEffect, useState } from "react";
import { AppShell } from "@/components/AppShell";
import { PwaLockGate } from "@/components/PwaLockGate";
import { DeviceAccount } from "@/components/offline/DeviceCopy";
import { OfflineRouter } from "@/components/offline/OfflineRouter";
import { Button } from "@/components/ui/button";
import { PageContainer } from "@/components/ui/page-container";
import { Text } from "@/components/ui/text";
import { defaultAdapter } from "@/lib/offline/store";
import { hasSignedInHint } from "@/lib/sessionHint";

/**
 * Whose trips this device keeps, or `null`: no copy, one emptied of all but what waits to be sent,
 * or nobody signed in here. Sign-out clears the hint at once, and its wipe can fail or run out of time.
 */
async function savedAccount(): Promise<string | null | "unreadable"> {
  if (!hasSignedInHint(document.cookie)) return null;
  try {
    const adapter = defaultAdapter();
    const account = await adapter.account();
    return (await adapter.keys()).some((key) => !/^(outbox|conflict):/.test(key)) ? account : null;
  } catch {
    return "unreadable";
  }
}

/**
 * **The app, opened with no server behind it** (M70, ADR-100 decisions 3 and 4):
 * the same chrome, router and screens as `(app)/layout.tsx`, for the account
 * that owns the device copy. The app lock is in front of it like anywhere else.
 */
export function OfflineShell() {
  // `undefined` until the device has been read. Nothing is drawn till then, which also keeps the
  // first client render the same as the static one, whatever address this is.
  const [account, setAccount] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (account === undefined) void savedAccount().then(setAccount);
  }, [account]);
  if (account === undefined) return null;
  // Nothing of the copy is drawn, so there is nothing for the lock to keep.
  // The router still goes over it: it is what leaves for the real page once the server answers.
  if (account === "unreadable") {
    return (
      <OfflineRouter cold account={null}>
        <PageContainer as="main">
          <Text variant="secondary">The trip saved on this phone could not be read.</Text>
          <Button onClick={() => setAccount(undefined)}>Try again</Button>
        </PageContainer>
      </OfflineRouter>
    );
  }
  return (
    <DeviceAccount.Provider value={account}>
      <PwaLockGate signedIn={account !== null} userId={account}>
        <AppShell noSessionCookie={false} served={null}>
          <OfflineRouter cold account={account}>
            <PageContainer as="main">
              <Text variant="secondary">
                {account === null
                  ? "No trip is saved on this phone. Open Caesura with a signal to save one."
                  : "This screen needs a connection."}
              </Text>
            </PageContainer>
          </OfflineRouter>
        </AppShell>
      </PwaLockGate>
    </DeviceAccount.Provider>
  );
}
