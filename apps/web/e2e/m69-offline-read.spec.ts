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

/** Whether the device copy holds the trip list, which is no trip's key. */
async function keptList(page: Page): Promise<boolean> {
  return page.evaluate(
    () =>
      new Promise<boolean>((resolve, reject) => {
        const open = indexedDB.open("tc-device");
        open.onerror = () => reject(new Error(open.error?.message ?? "indexedDB.open failed"));
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains("entries")) return resolve(false);
          const keys = db.transaction("entries").objectStore("entries").getAllKeys();
          keys.onsuccess = () => resolve(keys.result.includes("trips:list"));
          keys.onerror = () => reject(new Error(keys.error?.message ?? "getAllKeys failed"));
        };
      }),
  );
}

test("a trip under way reads offline: board, notebook list, a page, and back", async ({ page, context }) => {
  test.slow();
  const tripName = e2eTripName("OfflineRead");
  // Started yesterday and three days long, so today is inside it wherever the clock's day rolls over.
  const tripId = await createMappedTrip(page, tripName, 3, { startDate: dateOnly(Date.now() - DAY) });

  // In by a click from the trip list, as a person gets there: Next's own history listener is then already on the
  // page when the trip's router mounts, which a first load of the trip's address does not reproduce.
  await page.goto("/home");
  await page.getByRole("link", { name: tripName }).click();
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

  // Back through the same entries, drawn the same way, to the board itself, and forward to the notebook list.
  await page.goBack();
  await expect(page.getByRole("heading", { name: "Notebooks", exact: true, level: 1 })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();
  await expect(bar).toBeVisible();
  await page.goForward();
  await expect(page.getByRole("heading", { name: "Notebooks", exact: true, level: 1 })).toBeVisible();
  expect(page.url()).not.toContain("chrome-error");

  // The signal returns while on the notebook list, a screen the board under it is not: the router asks the server
  // for this address (`router.replace()`, a navigation request, not a prefetch) and ends on the same screen.
  const refreshed = page.waitForRequest((request) => {
    const url = new URL(request.url());
    const headers = request.headers();
    return url.pathname === `/trips/${tripId}/pages` && headers["rsc"] === "1" && headers["next-router-prefetch"] === undefined;
  });
  await context.setOffline(false);
  await refreshed;
  await expect(bar).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Notebooks", exact: true, level: 1 })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/trips/${tripId}/pages$`));
});

// PR 900 review: the entry Next pushed kept its own screen's tree, and after the reconnect's refresh Next no
// longer held that screen: back to it offline fetched, and ended on the browser's offline page.
test("back to a screen opened online still reads offline after the signal has been and gone", async ({ page, context }) => {
  test.slow();
  const tripName = e2eTripName("OfflineBack");
  const tripId = await createMappedTrip(page, tripName, 3, { startDate: dateOnly(Date.now() - DAY) });
  await page.goto("/home");
  await page.getByRole("link", { name: tripName }).click();
  await boardHydrated(page);
  await expect.poll(async () => (await keptKeys(page, tripId)).some((key) => key.includes(":pageView:"))).toBe(true);
  const list = page.getByRole("heading", { name: "Notebooks", exact: true, level: 1 });

  // Online, so the list's history entry is Next's own.
  await page.getByRole("button", { name: "Notebooks" }).click();
  await page.getByRole("link", { name: /Browse all notebooks/ }).click();
  await expect(list).toBeVisible();

  await context.setOffline(true);
  await page.getByRole("region", { name: "Your notebooks" }).getByRole("link", { name: /^Overview/ }).click();
  await expect(page.getByRole("heading", { name: /^Overview/, level: 1 })).toBeVisible();
  const refreshed = page.waitForResponse(
    (response) => response.request().headers()["rsc"] === "1" && new URL(response.url()).pathname.startsWith(`/trips/${tripId}/pages/`),
  );
  await context.setOffline(false);
  await (await refreshed).finished();
  const bar = page.getByText(/^Offline — /);
  await expect(bar).toHaveCount(0);

  await context.setOffline(true);
  await expect(bar).toBeVisible();
  await page.goBack();
  await expect(list).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("heading", { name: tripName, level: 1 })).toBeVisible();
  expect(page.url()).not.toContain("chrome-error");
});

// KI-2026-12-22-f: the reconnect refreshed an address Next held another screen's tree for, and Next then
// restored that screen's entry with this one's data: the list's address, the page still on screen.
test("online Back and Forward after an offline visit show the screen of the address", async ({ page, context }) => {
  test.slow();
  const tripName = e2eTripName("OfflineHistory");
  const tripId = await createMappedTrip(page, tripName, 3, { startDate: dateOnly(Date.now() - DAY) });
  await page.goto("/home");
  await page.getByRole("link", { name: tripName }).click();
  await boardHydrated(page);
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
  await expect.poll(async () => (await keptKeys(page, tripId)).some((key) => key.includes(":pageView:"))).toBe(true);
  const list = page.getByRole("heading", { name: "Notebooks", exact: true, level: 1 });
  const overview = page.getByRole("heading", { name: /^Overview/, level: 1 });
  const board = page.getByRole("heading", { name: tripName, level: 1 });

  await page.getByRole("button", { name: "Notebooks" }).click();
  await page.getByRole("link", { name: /Browse all notebooks/ }).click();
  await expect(list).toBeVisible();

  await context.setOffline(true);
  await page.getByRole("region", { name: "Your notebooks" }).getByRole("link", { name: /^Overview/ }).click();
  await expect(overview).toBeVisible();
  const refreshed = page.waitForResponse(
    (response) => response.request().headers()["rsc"] === "1" && new URL(response.url()).pathname.startsWith(`/trips/${tripId}/pages/`),
  );
  await context.setOffline(false);
  await (await refreshed).finished();
  await expect(page.getByText(/^Offline — /)).toHaveCount(0);
  await expect(overview).toBeVisible();

  await page.goBack();
  await expect(list).toBeVisible();
  await page.goBack();
  await expect(board).toBeVisible();
  await page.goForward();
  await expect(list).toBeVisible();
  await page.goForward();
  await expect(overview).toBeVisible();
  await page.goBack();
  await expect(list).toBeVisible();
});

// M69 last review: an entry drawn offline carries another screen's tree, also when the screen Next shows after
// the reconnect has its path and only the query differs. The phone's tab bar links one screen by `?view=`.
test("back to another view of a screen first drawn offline shows that screen", async ({ page, context }) => {
  test.slow();
  const tripName = e2eTripName("OfflineViews");
  const tripId = await createMappedTrip(page, tripName, 3, { startDate: dateOnly(Date.now() - DAY) });
  await page.goto("/home");
  await page.getByRole("link", { name: tripName }).click();
  await boardHydrated(page);
  await expect.poll(async () => (await keptKeys(page, tripId)).some((key) => key.includes(":pageView:"))).toBe(true);
  const board = page.getByRole("heading", { name: tripName, level: 1 });
  await page.getByRole("button", { name: "Notebooks" }).click();
  await page.getByRole("link", { name: /Browse all notebooks/ }).click();
  await page.getByRole("region", { name: "Your notebooks" }).getByRole("link", { name: /^Overview/ }).click();
  await expect(page.getByRole("heading", { name: /^Overview/, level: 1 })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });

  // The board drawn from the page, then another view of it: two entries holding the page's tree.
  await context.setOffline(true);
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link").first().click();
  await expect(board).toBeVisible();
  await page.locator(`a[href="/trips/${tripId}?view=Plan"]`).click();
  await expect(page).toHaveURL(/view=Plan/);
  const refreshed = page.waitForResponse(
    (response) => response.request().headers()["rsc"] === "1" && new URL(response.url()).pathname === `/trips/${tripId}`,
  );
  await context.setOffline(false);
  await (await refreshed).finished();
  await expect(page.getByText(/^Offline — /)).toHaveCount(0);

  await context.setOffline(true);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/trips/${tripId}$`));
  await expect(board).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Overview/, level: 1 })).toHaveCount(0);
});

// Mitchell's phone walk (2026-12-22): a swipe in airplane mode ended on the browser's offline page. Two swipes can
// load a document. Pull-to-refresh reloads this one: headless Chromium has no such gesture, so what is asserted is
// the style that turns it off. Back inside the document is Next's and the router's: it must not load anything.
test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("offline, pull-to-refresh is off and Back from the trip to Home stays in the app", async ({ page, context }) => {
    test.slow();
    const tripName = e2eTripName("OfflineSwipe");
    const tripId = await createMappedTrip(page, tripName, 3, { startDate: dateOnly(Date.now() - DAY) });
    await page.goto("/home");
    await page.getByRole("link", { name: tripName }).click();
    await boardHydrated(page);
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
    await expect.poll(async () => (await keptKeys(page, tripId)).some((key) => key.includes(":pageView:"))).toBe(true);
    const overscroll = () => page.evaluate(() => getComputedStyle(document.documentElement).overscrollBehaviorY);
    await expect.poll(overscroll).toBe("auto");

    await context.setOffline(true);
    await expect.poll(overscroll).toBe("contain");

    await page.goBack();
    await expect(page.getByRole("heading", { name: "Your trips", level: 1 })).toBeVisible();
    await expect.poll(overscroll).toBe("contain");

    await context.setOffline(false);
    await expect.poll(overscroll).toBe("auto");
  });

  // KI-2026-12-22-h: a tap on Home from a trip, and on a trip from there, ended on the browser's offline page. The
  // router sits above both now. A mark on `window` survives only while this is the same document.
  const entries: [string, (page: Page, tripId: string, tripName: string) => Promise<void>][] = [
    [
      "from Home",
      async (page, _tripId, tripName) => {
        await page.goto("/home");
        await page.getByRole("link", { name: tripName }).click();
      },
    ],
    ["straight onto the trip, Home never loaded", async (page, tripId) => void (await page.goto(`/trips/${tripId}`))],
  ];
  for (const [entry, enter] of entries) {
    test(`offline, Home and the trip read and swap without loading a document, entered ${entry}`, async ({ page, context }) => {
      test.slow();
      const tripName = e2eTripName("OfflineHome");
      const tripId = await createMappedTrip(page, tripName, 3, { startDate: dateOnly(Date.now() - DAY) });
      await enter(page, tripId, tripName);
      await boardHydrated(page);
      await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
      await expect.poll(async () => (await keptKeys(page, tripId)).some((key) => key.includes(":pageView:"))).toBe(true);
      // The list Home is drawn from is kept by the same warm.
      await expect.poll(() => keptList(page)).toBe(true);
      await page.evaluate(() => Object.assign(window, { sameDocument: true }));
      const sameDocument = () => page.evaluate(() => "sameDocument" in window);
      const home = page.getByRole("heading", { name: "Your trips", level: 1 });
      const board = page.getByRole("heading", { name: tripName, level: 1 });
      const card = page.getByRole("link", { name: tripName });

      await context.setOffline(true);
      await page.getByRole("navigation", { name: "Trip", exact: true }).getByRole("link", { name: "Your trips" }).click();
      await expect(home).toBeVisible();
      await expect(card).toBeVisible();
      await expect(page).toHaveURL(/\/home$/);

      await card.click();
      await expect(board).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/trips/${tripId}$`));
      await page.goBack();
      await expect(home).toBeVisible();
      await expect(card).toBeVisible();
      await page.goForward();
      await expect(board).toBeVisible();
      // And a trip tapped on a Home reached by Back.
      await page.goBack();
      await card.click();
      await expect(board).toBeVisible();
      expect(await sameDocument()).toBe(true);
    });
  }
});

