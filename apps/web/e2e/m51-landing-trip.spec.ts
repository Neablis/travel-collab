import { readFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_SUPER_CODE, fillInviteCode } from "./admission";
import { expect, test } from "./fixtures/test";

// KI-2026-10-22-a, M51 decision 10: *"can this actually kick off the onboarding
// and end with adding that real trip?"* The landing's Rome day, signed out,
// through sign-up, to a trip of the new account's own holding it.
//
// The real day under its real id, through the dev importer: the landing names
// that id in its committed snapshot, and this database holds no library.
const ROME = join(process.cwd(), "../../content/playbooks/3-days-in-rome-emperors-gladiators-the-layers-beneath.json");
const DAY = "3 days in Rome: emperors, gladiators & the layers beneath";

test("Make this your trip, on the landing, signs up into a trip holding the day", async ({ page, browser }) => {
  const seeded = await page.request.post("/api/dev/content/playbooks", { data: JSON.parse(readFileSync(ROME, "utf8")) });
  expect(seeded.ok(), await seeded.text()).toBe(true);

  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  try {
    const visitor = await context.newPage();
    await visitor.goto("/");
    await visitor
      .getByTestId("desktop-landing")
      .getByRole("region", { name: "Find a day worth borrowing." })
      .getByRole("link", { name: "Make this your trip" })
      .click();
    await expect(visitor).toHaveURL(/\/signup\?callbackUrl=/);
    await fillInviteCode(visitor, E2E_SUPER_CODE);
    // A name no earlier run or retry has signed up: an account with a trip is asked, not given one.
    await visitor.getByLabel("Username").fill(`landing-${Date.now().toString(36)}`);
    await visitor.getByRole("button", { name: /sign in with dev login/i }).click();

    await expect(visitor).toHaveURL(/\/trips\/[0-9a-f-]{36}/, { timeout: 20_000 });
    await expect(visitor.getByRole("heading", { name: DAY, level: 1 })).toBeVisible();
    const tripId = new URL(visitor.url()).pathname.split("/")[2]!;
    const trip = await visitor.request.get(`/api/trips/${tripId}`);
    expect(await trip.text()).toContain("The Colosseum, arena floor first");
  } finally {
    await context.close();
  }
});
