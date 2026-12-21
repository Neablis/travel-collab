import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures/test";
import { boardHydrated, createMappedTrip } from "./helpers";
import { e2eTripName } from "./tripNames";

// M69 D2 (ADR-098 decision 5): a trip under way is read with no signal. Opened
// online, it is kept on the device; with the browser offline, the board, the
// notebook list and a page are drawn by the trip's client router rather than
// fetched, so the browser's own offline page never appears. The service worker
// is controlling the page the whole time and answers nothing (it has no fetch
// listener, KI-2026-10-09-e): that it is there and the trip still reads is what
// shows the read does not lean on it.

const DAY = 24 * 60 * 60 * 1000;
const dateOnly = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The keys the device copy holds for this trip, read from IndexedDB itself. */
async function keptKeys(page: Page, tripId: string): Promise<string[]> {
  return page.evaluate(
    (id) =>
      new Promise<string[]>((resolve, reject) => {
        const open = indexedDB.open("tc-device");
        open.onerror = () => reject(new Error(open.error?.message ?? "indexedDB.open failed"));
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains("entries")) return resolve([]);
          const keys = db.transaction("entries").objectStore("entries").getAllKeys();
          keys.onsuccess = () => resolve(keys.result.map(String).filter((key) => key.startsWith(`trip:${id}:`)));
          keys.onerror = () => reject(new Error(keys.error?.message ?? "getAllKeys failed"));
        };
      }),
    tripId,
  );
}

test("a trip under way reads offline: board, notebook list, a page, and back", async ({ page, context }) => {
  test.slow();
  const tripName = e2eTripName("OfflineRead");
  // Started yesterday and three days long, so today is inside it wherever the clock's day rolls over.
  const tripId = await createMappedTrip(page, tripName, 3, { startDate: dateOnly(Date.now() - DAY) });

  await page.goto(`/trips/${tripId}`);
  await boardHydrated(page);
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();

  // The worker registers after hydration and claims the page when it activates.
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  // The copy is filled in the background once the board has loaded; wait for the last of it, a notebook page.
  await expect.poll(async () => (await keptKeys(page, tripId)).some((key) => key.includes(":pageView:"))).toBe(true);

  await context.setOffline(true);
  const bar = page.getByText(/^Offline — showing your trip as saved at \d\d:\d\d$/);
  await expect(bar).toBeVisible();

  // Board -> notebook list.
  await page.getByRole("button", { name: "Notebooks" }).click();
  await page.getByRole("link", { name: /Browse all notebooks/ }).click();
  await expect(page.getByRole("heading", { name: "Notebooks", exact: true, level: 1 })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/trips/${tripId}/pages$`));

  // Notebook list -> a page.
  await page.getByRole("region", { name: "Your notebooks" }).getByRole("link", { name: /^Overview/ }).click();
  await expect(page.getByRole("heading", { name: /^Overview/, level: 1 })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/trips/${tripId}/pages/[^/]+`));

  // Back through the same entries, drawn the same way, to the board itself.
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Notebooks", exact: true, level: 1 })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();
  await expect(bar).toBeVisible();
  expect(page.url()).not.toContain("chrome-error");

  // The signal returns: the router lets go of what it drew and asks the server (`router.refresh()`) for the address.
  const refreshed = page.waitForRequest((request) => new URL(request.url()).searchParams.has("_rsc"));
  await context.setOffline(false);
  await refreshed;
  await expect(bar).toHaveCount(0);
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();
});
