import { randomUUID } from "node:crypto";
import { expect, test } from "./fixtures/test";
import { signInAsDevUser } from "./helpers";

// A user of its own: signing out must not end the session the other specs share.
test.use({ storageState: { cookies: [], origins: [] } });

const newUser = () => `tabs${randomUUID().replace(/-/g, "").slice(0, 12)}`;

// KI-2026-12-21 and KI-2026-12-25.
test("sign-out needs a connection, and takes the browser's other tabs with it", async ({ page, context }) => {
  await signInAsDevUser(page, newUser());
  await page.goto("/home");
  const left = await context.newPage();
  await left.goto("/home");
  await expect(left.getByRole("button", { name: "Account menu" })).toBeVisible();

  await page.getByRole("button", { name: "Account menu" }).click();
  await context.setOffline(true);
  await page.getByRole("button", { name: "Sign out" }).click();
  const refusal = page.getByRole("dialog", { name: "You need a connection to sign out" });
  await expect(refusal).toBeVisible();
  await expect(left).toHaveURL(/\/home$/);

  await context.setOffline(false);
  await refusal.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("heading", { name: "Plan the trip together." })).toBeVisible();
  await expect(left).toHaveURL(/\/signin/);
});
