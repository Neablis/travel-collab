import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures/test";
import { addVirtualAuthenticator, createMappedTrip, openAccountPage, signInAsDevUser } from "./helpers";
import { e2eTripName } from "./tripNames";

// **M62 part 5, the installed app's idle lock** (D3b, D16), with a virtual
// authenticator. A preview cannot be installed, so the spec makes the page an
// installed app the way iOS says so (`navigator.standalone`), turns the lock on,
// and stands in for the idle time by moving the last activity back: fifteen
// minutes cannot be waited out. The lock opens to the passkey, over an open
// dialog too, and Sign out works.
//
// M70 part 8: with no signal the saved trip is locked too, and the passkey is
// checked on the device. That check opens the saved trip and nothing else.
//
// A fresh dev user, not the shared alice session: this account turns MFA on
// (`m62-passkey.spec.ts` records why).
test.use({ storageState: undefined });

const lockScreen = (page: Page) => page.getByRole("dialog", { name: "Caesura is locked" });

async function walkAway(page: Page, minutes: number) {
  await page.evaluate((ms) => window.localStorage.setItem("caesura_last_active", String(Date.now() - ms)), minutes * 60_000);
  await page.goto("/home");
}

test("the installed app locks after its idle time, a passkey opens it, and Sign out works", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window.navigator, "standalone", { value: true, configurable: true }));
  const username = `m62l${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  await signInAsDevUser(page, username);
  await addVirtualAuthenticator(page);

  // ---- a passkey, then the setting beside it ---------------------------------
  await openAccountPage(page, "security");
  const twoStep = page.getByRole("region", { name: "Two-step sign-in" });
  await twoStep.getByRole("button", { name: "Add a passkey" }).click();
  const sheet = page.getByRole("dialog", { name: "Save your recovery codes" });
  await sheet.getByRole("checkbox", { name: "I saved these" }).check();
  await sheet.getByRole("button", { name: "Done" }).click();
  await twoStep.getByRole("combobox", { name: "Lock after inactivity" }).selectOption({ label: "15 minutes" });

  // ---- it locks over an open dialog, without a relaunch, and Unlock still works -
  // A modal Radix dialog turns off pointer events on the body and traps focus,
  // so a lock drawn over one has to win both back. The dialog is still there after.
  await twoStep.getByRole("button", { name: "Turn off two-step sign-in" }).click();
  const confirmOff = page.getByRole("dialog", { name: "Turn off two-step sign-in?" });
  await expect(confirmOff).toBeVisible();
  await page.evaluate(() => {
    window.localStorage.setItem("caesura_last_active", String(Date.now() - 20 * 60_000));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(lockScreen(page)).toBeVisible();
  await lockScreen(page).getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(lockScreen(page)).toBeHidden();
  await expect(confirmOff).toBeVisible();
  await confirmOff.getByRole("button", { name: "Cancel" }).click();

  // ---- inside the idle time it stays open ------------------------------------
  await walkAway(page, 5);
  await expect(page.getByRole("heading", { name: "Your trips" })).toBeVisible();
  await expect(lockScreen(page)).toBeHidden();

  // ---- past it, the lock; the passkey opens it, and the session is the same ---
  await walkAway(page, 20);
  await expect(lockScreen(page)).toBeVisible();
  await lockScreen(page).getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(lockScreen(page)).toBeHidden();
  await expect(page).toHaveURL(/\/home$/);
  await expect(page.getByRole("heading", { name: "Your trips" })).toBeVisible();

  // ---- locked again, Sign out leaves for the landing --------------------------
  await walkAway(page, 20);
  await lockScreen(page).getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/$/);
});

/** The passkey public keys kept with the device copy. */
function keptKeys(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open("tc-device");
        open.onerror = () => reject(new Error("indexedDB.open failed"));
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains("meta")) return resolve(0);
          const got = db.transaction("meta").objectStore("meta").get("passkeys");
          got.onsuccess = () => resolve((got.result as unknown[] | undefined)?.length ?? 0);
          got.onerror = () => reject(new Error("reading the keys failed"));
        };
      }),
  );
}

/** Puts another key pair's public half where the passkey's was, so the passkey's signature no longer matches it. */
function swapKeptKey(page: Page): Promise<void> {
  return page.evaluate(async () => {
    const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", other.publicKey);
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open("tc-device");
      open.onerror = () => reject(new Error("indexedDB.open failed"));
      open.onsuccess = () => {
        const tx = open.result.transaction("meta", "readwrite");
        const meta = tx.objectStore("meta");
        const got = meta.get("passkeys");
        got.onsuccess = () => meta.put((got.result as object[]).map((key) => ({ ...key, jwk })), "passkeys");
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(new Error("writing the keys failed"));
      };
    });
  });
}

test("with no signal the passkey opens the saved trip, checked on the device, and only that", async ({ page, context }) => {
  test.slow();
  await page.addInitScript(() => Object.defineProperty(window.navigator, "standalone", { value: true, configurable: true }));
  await signInAsDevUser(page, `m70l${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`);
  await addVirtualAuthenticator(page);
  await openAccountPage(page, "security");
  const twoStep = page.getByRole("region", { name: "Two-step sign-in" });
  await twoStep.getByRole("button", { name: "Add a passkey" }).click();
  const sheet = page.getByRole("dialog", { name: "Save your recovery codes" });
  await sheet.getByRole("checkbox", { name: "I saved these" }).check();
  await sheet.getByRole("button", { name: "Done" }).click();
  await twoStep.getByRole("combobox", { name: "Lock after inactivity" }).selectOption({ label: "15 minutes" });

  const tripName = e2eTripName("OfflineLock");
  await createMappedTrip(page, tripName, 3, { startDate: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10) });
  await page.goto("/home");
  await expect(page.getByTestId("next-trip-hero").getByText(/^✓ Saved for offline/)).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  await expect.poll(() => keptKeys(page)).toBe(1);

  // ---- no signal, past the idle time: locked, and the passkey opens it --------
  await context.setOffline(true);
  expect(await page.evaluate(() => fetch("/api/health", { cache: "no-store" }).then(() => "reached", () => "failed"))).toBe("failed");
  const idleSince = await page.evaluate(() => {
    const at = String(Date.now() - 20 * 60_000);
    window.localStorage.setItem("caesura_last_active", at);
    return at;
  });
  await page.goto("/offline-trip");
  await expect(lockScreen(page)).toBeVisible();
  await lockScreen(page).getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(lockScreen(page)).toBeHidden();
  await page.getByRole("tab", { name: "Overview" }).click();
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();
  // Neither the unlock nor the tap counted as using the app.
  expect(await page.evaluate(() => window.localStorage.getItem("caesura_last_active"))).toBe(idleSince);

  // ---- a signature the kept key does not match stays locked -------------------
  await swapKeptKey(page);
  await page.reload();
  await lockScreen(page).getByRole("button", { name: "Unlock with passkey" }).click();
  await expect(lockScreen(page).getByRole("alert")).toHaveText("That passkey could not unlock the app. Try again.");
  await expect(lockScreen(page)).toBeVisible();

  // ---- the signal returns: the app is still locked, and the server is asked ---
  await context.setOffline(false);
  await page.goto("/home");
  await expect(lockScreen(page)).toBeVisible();
  const asked = page.waitForResponse((r) => r.url().endsWith("/api/mfa/verify") && r.request().postDataJSON().step === "verify");
  await lockScreen(page).getByRole("button", { name: "Unlock with passkey" }).click();
  expect((await asked).status()).toBe(200);
  await expect(lockScreen(page)).toBeHidden();
});
