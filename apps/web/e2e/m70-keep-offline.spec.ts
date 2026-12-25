import { randomUUID } from "node:crypto";
import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures/test";
import { forwarder, type App } from "./forwarder";
import { createMappedTrip, signInAsDevUser } from "./helpers";
import { e2eTripName } from "./tripNames";

// M70 part 7 (D11, D15): *Keep offline*, in the trip's menu, saves a trip the app would not yet save
// by itself, and Home warns about one that is due and is not the one kept.

const DAY = 24 * 60 * 60 * 1000;
const dateOnly = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const PHONE = { width: 390, height: 844 };
const SAVED = /^✓ Saved for offline · /;
const FROM = /^Saves for offline when Caesura is opened from /;

/** *Keep offline*'s words start where the other items' do, ticked or not: no slot is held for the tick. */
async function expectAlignedLabel(page: Page): Promise<void> {
  const textLeft = (item: Element) => {
    const words = [...item.childNodes].find((node) => node.nodeType === Node.TEXT_NODE)!;
    const range = document.createRange();
    range.selectNodeContents(words);
    return range.getBoundingClientRect().left;
  };
  const settings = await page.getByRole("menuitem", { name: "Trip settings" }).evaluate(textLeft);
  const keep = await page.getByRole("menuitemcheckbox", { name: "Keep offline" }).evaluate(textLeft);
  expect(Math.abs(keep - settings)).toBeLessThan(1);
}

/** The desktop button's words start at its padding, ticked or not: the same fault beside the saved status. */
async function expectNoSlotOnButton(context: BrowserContext, tripId: string, pressed: boolean): Promise<void> {
  const page = await context.newPage();
  await page.goto(`/trips/${tripId}`);
  const button = page.getByRole("button", { name: "Keep offline", pressed });
  const indent = await button.evaluate((el) => {
    const words = [...el.childNodes].find((node) => node.nodeType === Node.TEXT_NODE)!;
    const range = document.createRange();
    range.selectNodeContents(words);
    const style = getComputedStyle(el);
    const start = el.getBoundingClientRect().left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
    return range.getBoundingClientRect().left - start;
  });
  expect(Math.abs(indent)).toBeLessThan(1);
  await page.close();
}

async function goOffline(context: BrowserContext, app: App): Promise<void> {
  await Promise.all(context.pages().map((page) => page.close()));
  await context.setOffline(true);
  await app.shut();
  // The witness: the worker itself has no network.
  const [worker] = context.serviceWorkers();
  const reached = await worker!.evaluate(() =>
    fetch("/api/health?keep", { cache: "no-store" }).then(
      () => "reached",
      () => "failed",
    ),
  );
  expect(reached).toBe("failed");
}

/** The app opened from scratch: with no signal the worker answers with the saved trip. */
async function opensTo(context: BrowserContext, tripName: string): Promise<void> {
  const page: Page = await context.newPage();
  await page.goto("/home");
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible({ timeout: 15_000 });
  await page.close();
}

test("a trip a month off is kept offline by hand, and a nearer one is warned about", async ({ browser, baseURL }) => {
  test.slow();
  const app = await forwarder(baseURL!);
  const context = await browser.newContext({ baseURL: app.origin, storageState: { cookies: [], origins: [] } });
  try {
    // A user of their own: which trip is saved depends on every trip the account has.
    const setup = await context.newPage();
    await signInAsDevUser(setup, `keep${randomUUID().replace(/-/g, "").slice(0, 12)}`);
    const farName = e2eTripName("Far");
    const farId = await createMappedTrip(setup, farName, 3, { startDate: dateOnly(Date.now() + 30 * DAY) });
    await setup.close();

    const home = await context.newPage();
    await home.goto("/home");
    const hero = home.getByTestId("next-trip-hero");
    const fromLine = hero.getByText(FROM);
    const savedLine = hero.getByText(SAVED);
    const inTrip = await context.newPage();
    await inTrip.setViewportSize(PHONE);
    await expect(fromLine).toBeVisible({ timeout: 60_000 });
    // Chosen inside the trip: Home's card menu has no such item.
    const keepOffline = async (tripId: string, checked: boolean, then: RegExp) => {
      await inTrip.goto(`/trips/${tripId}`);
      await inTrip.getByRole("button", { name: "Trip actions" }).click();
      await expectAlignedLabel(inTrip);
      await inTrip.getByRole("menuitemcheckbox", { name: "Keep offline", checked }).click();
      // The page that chose is the one saving, so it is waited on here.
      await inTrip.getByRole("button", { name: "Trip actions" }).click();
      await expect(inTrip.getByRole("menu").getByText(then)).toBeVisible({ timeout: 60_000 });
      await expectAlignedLabel(inTrip);
      await inTrip.keyboard.press("Escape");
    };
    await keepOffline(farId, false, SAVED);
    await home.reload();
    await expect(savedLine).toBeVisible({ timeout: 60_000 });
    // The ticked item hands back to the automatic choice, which saves nothing this far off.
    await keepOffline(farId, true, FROM);
    await home.reload();
    await expect(fromLine).toBeVisible({ timeout: 60_000 });
    await expectNoSlotOnButton(context, farId, false);
    await keepOffline(farId, false, SAVED);
    await home.reload();
    await expect(savedLine).toBeVisible({ timeout: 60_000 });
    await expectNoSlotOnButton(context, farId, true);
    await expect.poll(() => home.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);

    // A second far trip is chosen, and nothing of it arrives: the earlier one must still open.
    const otherName = e2eTripName("Other");
    const otherId = await createMappedTrip(await context.newPage(), otherName, 3, { startDate: dateOnly(Date.now() + 40 * DAY) });
    await inTrip.goto(`/trips/${otherId}`);
    await inTrip.getByRole("button", { name: "Trip actions" }).click();
    const keepOther = inTrip.getByRole("menuitemcheckbox", { name: "Keep offline" });
    await expect(keepOther).toBeVisible();
    let held = false;
    app.goSilent((path) => {
      const mine = path.startsWith(`/api/trips/${otherId}`);
      held ||= mine;
      return mine;
    });
    await home.reload();
    await expect(home.getByRole("button", { name: `Trip actions for ${otherName}` })).toBeVisible();
    await expect(savedLine).toBeVisible();
    // Another trip on the list and nothing due: no warning.
    await expect(home.getByText(/isn't saved for offline/)).toHaveCount(0);
    await keepOther.click();
    // A read of it is out, so the save has begun and cannot finish.
    await expect.poll(() => held).toBe(true);

    await goOffline(context, app);
    await opensTo(context, farName);

    app.goSilent(() => false);
    await app.reopen();
    await context.setOffline(false);
    const nearName = e2eTripName("Near");
    await createMappedTrip(await context.newPage(), nearName, 3, { startDate: dateOnly(Date.now() + 2 * DAY) });

    const again = await context.newPage();
    await again.goto("/home");
    const warning = again.getByText(`! ${nearName} starts in 2 days and isn't saved for offline.`);
    await expect(warning).toBeVisible({ timeout: 30_000 });
    await again.getByRole("button", { name: "Save it instead" }).click();
    await expect(warning).toBeHidden();
    await expect(again.getByTestId("next-trip-hero").getByText(/^✓ Saved for offline · /)).toBeVisible({ timeout: 60_000 });

    await goOffline(context, app);
    await opensTo(context, nearName);
  } finally {
    await context.close();
    await app.shut();
  }
});
