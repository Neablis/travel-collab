import { expect, test } from "./fixtures/test";
import { boardHydrated, createMappedTrip } from "./helpers";
import { e2eTripName } from "./tripNames";

// M70 part 5 (D14, D16, ADR-100 decision 6): the signal drops while the app is
// open and nothing switches by itself. The page stays readable and where it is,
// a tapped link is held, and only the bar's button opens the saved trip.
//
// `context.setOffline` does not cut the worker's own requests off, and nothing
// here depends on it: what the worker does with no network is
// `m70-cold-start.spec.ts`'s.

const DAY = 24 * 60 * 60 * 1000;
const dateOnly = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// The phone's tab bar is what links one view of a trip from another.
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test("with no signal the page stays through a wait and a tap, and the button opens the saved trip", async ({ page, context }) => {
  test.slow();
  const tripName = e2eTripName("OfflineBar");
  // Started yesterday and three days long, so today is inside it wherever the clock's day rolls over.
  const tripId = await createMappedTrip(page, tripName, 3, { startDate: dateOnly(Date.now() - DAY) });
  // The 30 seconds are run on the page's own clock.
  await page.clock.install();
  await page.goto("/home");
  await page.getByRole("link", { name: tripName }).click();
  await boardHydrated(page);
  // The worker controls the page, its set of files is whole, and the trip is on the device.
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          for (const name of await caches.keys()) {
            if (name.startsWith("caesura-code-") && (await (await caches.open(name)).match("/offline-complete"))) return true;
          }
          return false;
        }),
      { timeout: 60_000 },
    )
    .toBe(true);
  await expect
    .poll(() =>
      page.evaluate(
        (id) =>
          new Promise<boolean>((resolve) => {
            const open = indexedDB.open("tc-device");
            open.onsuccess = () => {
              if (!open.result.objectStoreNames.contains("entries")) return resolve(false);
              const keys = open.result.transaction("entries").objectStore("entries").getAllKeys();
              keys.onsuccess = () => resolve(keys.result.includes(`trip:${id}:detail`));
            };
          }),
        tripId,
      ),
    )
    .toBe(true);

  const board = page.getByRole("heading", { name: tripName, level: 1 });
  const bar = page.getByRole("status").filter({ hasText: "You're offline." });
  await page.evaluate(() => Object.assign(window, { sameDocument: true }));
  const address = page.url();

  await context.setOffline(true);
  await expect(bar).toBeVisible();
  await page.clock.runFor(30_000);
  await expect(board).toBeVisible();
  expect(page.url()).toBe(address);

  // Scrolled, the bar and the trip's pinned header stack: neither covers the other, on a phone or a desktop.
  const phone = page.viewportSize()!;
  for (const viewport of [phone, { width: 1280, height: 500 }]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => window.scrollTo(0, 400));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
    await expect
      .poll(async () => {
        const above = (await bar.boundingBox())!;
        const pinned = (await page.locator('header[aria-label="Trip"]').boundingBox())!;
        return pinned.y - (above.y + above.height);
      })
      .toBeGreaterThanOrEqual(-1);
    await page.evaluate(() => window.scrollTo(0, 0));
  }
  await page.setViewportSize(phone);

  await page.getByRole("navigation", { name: "Trip", exact: true }).getByRole("link", { name: "Your trips" }).click();
  await expect(bar).toContainText("That needs a connection.");
  await expect(board).toBeVisible();
  expect(page.url()).toBe(address);

  // Another view of the trip on screen needs no fetch, and still switches.
  await page.locator(`a[href="/trips/${tripId}?view=Plan"]`).click();
  await expect(page).toHaveURL(/view=Plan/);
  expect(await page.evaluate(() => "sameDocument" in window)).toBe(true);

  await bar.getByRole("button", { name: "Open saved trip" }).click();
  await expect(page).toHaveURL(/\/offline-trip/);
  await expect(page.getByRole("heading", { name: tripName })).toBeVisible();

  // The signal returning does not leave the saved trip.
  await context.setOffline(false);
  await expect(page.getByText("You're back online.")).toBeVisible();
  await expect(page).toHaveURL(/\/offline-trip/);
});

// Playbooks draws the same shell, so it holds links too: unheld, Next's fallback page load opens the saved trip.
test("with no signal a link tapped on Playbooks is held", async ({ page, context }) => {
  await page.goto("/playbooks");
  const address = page.url();
  const bar = page.getByRole("status").filter({ hasText: "You're offline." });
  await context.setOffline(true);
  await expect(bar).toBeVisible();
  await page.locator('a[href="/home"]').filter({ visible: true }).first().click();
  await expect(bar).toContainText("That needs a connection.");
  expect(page.url()).toBe(address);
  await context.setOffline(false);
});
