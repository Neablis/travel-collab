import { CURRENT_PAGE_DOC_VERSION } from "@tc/contracts";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures/test";
import { boardHydrated, createMappedTrip } from "./helpers";
import { e2eTripName } from "./tripNames";

// M69 D4 and D5 (ADR-098 decisions 2 and 3): with no signal a notebook page is
// typed on and kept on the device, the board reads only, and a page somebody
// else saved meanwhile is a choice the person makes, never an overwrite. The
// service worker is controlling the page throughout and answers nothing.

const DAY = 24 * 60 * 60 * 1000;
const dateOnly = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const doc = (text: string) => ({
  v: CURRENT_PAGE_DOC_VERSION,
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

/** A trip under way with one written page, opened on that page and ready to lose its signal. */
async function openPage(page: Page): Promise<{ tripId: string; pageId: string; tripName: string }> {
  const tripName = e2eTripName("OfflineNotebook");
  const tripId = await createMappedTrip(page, tripName, 3, { startDate: dateOnly(Date.now() - DAY) });
  const created = await page.request.post(`/api/trips/${tripId}/pages`, {
    data: { title: "Packing", context: { tripId }, content: doc("Bring a coat.") },
  });
  expect(created.ok()).toBe(true);
  const pageId = ((await created.json()) as { page: { id: string } }).page.id;

  await page.goto(`/trips/${tripId}/pages/${pageId}`);
  await expect(page.getByRole("heading", { name: "Packing", level: 1 })).toBeVisible();
  // The worker registers after hydration and claims the page when it activates.
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  // The outbox lives in the device copy, which opens once the session is known.
  await expect.poll(() => page.evaluate(async () => (await indexedDB.databases()).some((db) => db.name === "tc-device"))).toBe(true);
  return { tripId, pageId, tripName };
}

/** Types `text` at the end of the page and ends the edit session, which is what commits it. */
async function typeOnPage(page: Page, text: string): Promise<void> {
  await page.getByRole("button", { name: "Edit page" }).click();
  await page.getByText("Bring a coat.").click();
  await page.keyboard.press("End");
  await page.keyboard.type(text);
  await page.getByRole("button", { name: "Done editing" }).click();
}

/** The page's words as the server holds them. */
async function serverText(request: APIRequestContext, tripId: string, pageId: string): Promise<string> {
  const response = await request.get(`/api/trips/${tripId}/pages/${pageId}`);
  return JSON.stringify(((await response.json()) as { page: { content: unknown } }).page.content);
}

const saveState = (page: Page) => page.getByTestId("page-save-state");

test("typing with no signal is kept on the device and saved when it returns", async ({ page, context }) => {
  test.slow();
  const { tripId, pageId } = await openPage(page);

  await context.setOffline(true);
  await typeOnPage(page, " And boots.");
  await expect(saveState(page)).toHaveText("Saved on this device");

  await context.setOffline(false);
  await expect(saveState(page)).toHaveText("Saved");
  await expect.poll(() => serverText(page.request, tripId, pageId)).toContain("Bring a coat. And boots.");
  await expect(page.getByTestId("conflict-bar")).toHaveCount(0);
});

// A hotel's or a train's Wi-Fi: the browser says it is online, and nothing reaches the server.
test("typing on Wi-Fi with no internet is kept on the device and saved when it works again", async ({ page }) => {
  test.slow();
  const { tripId, pageId } = await openPage(page);

  await page.route("**/api/**", (route) => route.abort("internetdisconnected"));
  await typeOnPage(page, " And boots.");
  await expect(saveState(page)).toHaveText("Saved on this device");
  expect(await page.evaluate(() => navigator.onLine)).toBe(true);

  await page.unroute("**/api/**");
  // No `online` event is coming: the queue tries again on its own.
  await expect(saveState(page)).toHaveText("Saved", { timeout: 30_000 });
  await expect.poll(() => serverText(page.request, tripId, pageId)).toContain("Bring a coat. And boots.");
  await expect(page.getByTestId("conflict-bar")).toHaveCount(0);
});

for (const [choice, kept] of [
  ["Keep mine", "Bring a coat. And boots."],
  ["Keep theirs", "Pack light."],
] as const) {
  test(`a page saved elsewhere meanwhile raises the conflict bar: ${choice}`, async ({ page, context, browser }) => {
    test.slow();
    const { tripId, pageId } = await openPage(page);
    const elsewhere = await browser.newContext({ storageState: await context.storageState() });
    try {
      await context.setOffline(true);
      await typeOnPage(page, " And boots.");
      await expect(saveState(page)).toHaveText("Saved on this device");

      const theirs = await elsewhere.request.patch(`/api/trips/${tripId}/pages/${pageId}`, { data: { content: doc("Pack light.") } });
      expect(theirs.ok()).toBe(true);
      await context.setOffline(false);

      const bar = page.getByTestId("conflict-bar");
      await expect(bar).toBeVisible();
      // Theirs is on screen and on the server: nothing was overwritten without asking.
      await expect(page.getByText("Pack light.")).toBeVisible();
      expect(await serverText(page.request, tripId, pageId)).toContain("Pack light.");
      await bar.getByRole("button", { name: "See both" }).click();
      await expect(bar.getByText("Bring a coat. And boots.")).toBeVisible();

      await bar.getByRole("button", { name: choice }).click();
      // Ten seconds with Undo, then it is done.
      await expect(bar.getByRole("button", { name: "Undo" })).toBeVisible();
      await expect(bar).toHaveCount(0, { timeout: 20_000 });
      await expect.poll(() => serverText(page.request, tripId, pageId)).toContain(kept);
      await expect(page.getByText(kept)).toBeVisible();
    } finally {
      await elsewhere.close();
    }
  });
}

test("the board refuses offline: it reads only and says Reconnect to edit", async ({ page, context }) => {
  test.slow();
  const tripName = e2eTripName("OfflineBoard");
  const tripId = await createMappedTrip(page, tripName, 3, { startDate: dateOnly(Date.now() - DAY) });
  await page.goto(`/trips/${tripId}`);
  await boardHydrated(page);
  await expect(page.getByRole("button", { name: /^Trip dates:/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);

  await context.setOffline(true);
  await expect(page.getByText("Reconnect to edit", { exact: true })).toBeVisible();
  // The controls that would edit the trip are gone with it, not left to fail.
  await expect(page.getByRole("button", { name: /^Trip dates:/ })).toHaveCount(0);

  await context.setOffline(false);
  await expect(page.getByText("Reconnect to edit", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Trip dates:/ })).toBeVisible();
});
